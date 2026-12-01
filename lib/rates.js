/**
 * Costing engine (Phase 2) — values `usage_records` against named, date-ranged
 * {@link RateCard}s at transaction end and decrements {@link Organisation}.balance.
 *
 * Design (see docs/implementation/rate-cards-implementation-plan.md §2, §4):
 *  - **Cost-at-write / frozen.** Each finalised row is valued ONCE at its
 *    `billedAt` instant; later rate edits never move historical cost (rate cards
 *    are immutable once referenced — a price change is a new card).
 *  - **Additive, itemised by orthogonal dimension** (`audio-path | model | tts |
 *    stt`). A row's cost = Σ over dimensions of (most-specific matching line's
 *    price × the row quantity converted to that line's unit). One voice/ms row is
 *    priced on BOTH audio-path (handler+media) and model (the model id in
 *    `detail`) for a minute-billed realtime model; a pipeline call itemises across
 *    its separate voice / llm / tts / stt rows.
 *  - **Match = key omission is wildcard.** A line matches a row iff every
 *    *specified* `match` key equals the row's field; the most-specific (most keys)
 *    line wins within each dimension. `media` is only meaningful on voice rows.
 *  - **6-second increments.** Time-metered quantities priced per minute round the
 *    duration UP to the next {@link BILLING_INCREMENT_SECONDS} multiple before
 *    rating (matching destination tariffs' rounding) — the published billing claim.
 *    A minute line may also set `minimumSeconds`: a non-zero row then bills at
 *    least that long (see {@link applyMinimumSeconds}).
 *  - **Never throws.** A costing failure must never become a metering failure, so
 *    every public entry point is best-effort: a resolver throw stamps
 *    `costStatus='errored'` and leaves the quantity untouched.
 *  - **Idempotent settle.** balance -= (costMicros - appliedCostMicros) in one
 *    atomic statement, then appliedCostMicros = costMicros — convergent, so a
 *    reflush / per-row finalisation / nightly sweep all share it without
 *    double-applying. Both run in one transaction, and the row moves only from
 *    the applied amount that was read, so two copies settled at once apply once.
 *
 * All money is **micro-pence** (1e-6 GBP penny); GBP-only in v1.
 *
 * @module lib/rates
 */
import {
  Metadata as DefaultMetadata,
  UsageRecord as DefaultUsageRecord,
  RateCard as DefaultRateCard,
  Organisation as DefaultOrganisation,
  User as DefaultUser,
  Call as DefaultCall,
  Tariff as DefaultTariff,
  TariffPrefix as DefaultTariffPrefix,
} from './database.js';
import { resolveTariff, matchTariffPrefix, computeDestinationCost, normaliseDestination, roundUpSeconds } from './tariffs.js';
import { maybeFireBalanceCallbacks } from './balance-callback.js';
import defaultLogger from './logger.js';

/**
 * Billing increment for ANY time-metered quantity priced per minute: duration is
 * rounded UP to the next 6-second multiple before rating. This is the published
 * customer claim ("billed in 6-second increments" — docs/documentation-site-design.md
 * in polite-ai), so it applies to the headline per-minute dimensions here exactly as
 * it already does to destination tariffs (Tariff.roundingSeconds defaults to the
 * same 6). Changing it changes what customers are charged versus what the docs say.
 */
export const BILLING_INCREMENT_SECONDS = 6;

/**
 * Money scale: balances and costs are stored internally in **micro-pence**
 * (1e-6 GBP); a penny is 1e-2 GBP = **1e4** micro-pence. Convert at the API edge
 * (pennies, the Stripe/UI unit) ↔ internal (micros). One shared helper so the
 * scale lives in exactly one place (see the scale-assertion test).
 */
export const MICROS_PER_PENNY = 10000;
export function penniesToMicros(pennies) {
  return Math.round(Number(pennies) * MICROS_PER_PENNY);
}
export function microsToPennies(micros) {
  return micros == null ? null : Number(micros) / MICROS_PER_PENNY;
}

/**
 * The pricing dimensions; a card line declares exactly one. The first four use
 * exact-key matching (see resolveRowCost). `destination` is special: it prices a
 * carried outbound leg by LONGEST-PREFIX match on the row's normalised destination
 * against a NAMED tariff (resolved async in costUsageRow, not resolveRowCost).
 */
export const DIMENSIONS = ['audio-path', 'model', 'tts', 'stt', 'destination', 'extension', 'recording', 'transcription'];

/** Row fields a rate line may match on. `dim` is the grouping, NOT a match key. */
const MATCH_KEYS = ['technology', 'provider', 'detail', 'unit', 'media'];

/**
 * The phone system's own usage. A row of one of these technologies is priced
 * only by a line that names that technology, so a line written for agent
 * calls (by media, provider or unit alone) never prices it.
 */
export const PHONE_SYSTEM_TECHNOLOGIES = new Set(['pbx', 'extension', 'recording', 'transcription']);

/** The dimensions of the phone system, each for the rows of one technology. */
const DIMENSION_TECHNOLOGY = { extension: 'extension', recording: 'recording', transcription: 'transcription' };

/** Whether a line may price a row at all, before its match keys are compared. */
function lineMayPrice(line, row) {
  const own = DIMENSION_TECHNOLOGY[line.dim];
  if (own && row.technology !== own) return false;
  if (PHONE_SYSTEM_TECHNOLOGIES.has(row.technology) && line.match?.technology !== row.technology) return false;
  return true;
}

/**
 * Structural validation of a RateCard `detail` ({ lines: [...] }) for the CRUD
 * write path. Returns an error string, or null when valid. (The semantic
 * same-meter double-charge guardrail is UI-guided; this is the persistence gate.)
 */
export function validateRateLines(detail) {
  if (detail == null) return null;
  if (typeof detail !== 'object' || Array.isArray(detail) || !Array.isArray(detail.lines)) {
    return 'detail must be an object of the form { lines: [...] }';
  }
  for (let i = 0; i < detail.lines.length; i += 1) {
    const line = detail.lines[i];
    if (!line || typeof line !== 'object') return `line ${i}: must be an object`;
    if (!DIMENSIONS.includes(line.dim)) return `line ${i}: dim must be one of ${DIMENSIONS.join('|')}`;
    if (line.match != null && (typeof line.match !== 'object' || Array.isArray(line.match))) {
      return `line ${i}: match must be an object`;
    }
    if (line.minimumSeconds != null) {
      if (typeof line.minimumSeconds !== 'number' || !Number.isFinite(line.minimumSeconds) || line.minimumSeconds < 0) {
        return `line ${i}: minimumSeconds must be a non-negative number`;
      }
      if (line.dim === 'destination' || line.unit !== 'minute') {
        return `line ${i}: minimumSeconds is only valid on a unit 'minute' line`;
      }
    }
    if (DIMENSION_TECHNOLOGY[line.dim] && line.match?.technology !== DIMENSION_TECHNOLOGY[line.dim]) {
      return `line ${i}: a ${line.dim} line must match technology '${DIMENSION_TECHNOLOGY[line.dim]}'`;
    }
    if (line.dim === 'destination') {
      // A destination line prices via a NAMED tariff (a longest-prefix deck), not
      // an inline unit/priceMicros: the per-call connect + per-minute rates live on
      // the tariff's prefix rows. Exactly one destination line is meaningful.
      if (typeof line.tariff !== 'string' || !line.tariff) return `line ${i}: destination line requires a tariff name`;
      continue;
    }
    if (typeof line.unit !== 'string' || !line.unit) return `line ${i}: unit is required`;
    if (!Number.isFinite(Number(line.priceMicros))) return `line ${i}: priceMicros must be a number`;
  }
  return null;
}

/**
 * Convert a metered `quantity` (in the row's meter `unit`) into the rate line's
 * billing `unit`. Only time needs scaling (ms/seconds → minute); token and
 * character counts are 1:1 with their billing unit (a line matches a specific
 * token unit, e.g. `output_tokens`, priced per `token`).
 *
 * Time → minute conversions round the duration UP to the next
 * {@link BILLING_INCREMENT_SECONDS} multiple first, so every per-minute-priced
 * line bills in 6-second increments (any non-zero duration bills at least one
 * increment). A quantity already in minutes is trusted as-is.
 *
 * @returns {number} quantity expressed in `lineUnit` (may be fractional)
 */
export function toLineUnits(quantity, rowUnit, lineUnit, { daysInMonth } = {}) {
  const q = Number(quantity) || 0;
  // A part month is metered in days and priced by the month: the days over the
  // length of that month. A row without a valid month length is not priced.
  if (lineUnit === 'month' && rowUnit === 'day') {
    const days = Number(daysInMonth);
    return days >= 28 && days <= 31 ? q / days : NaN;
  }
  if (lineUnit === 'minute') {
    if (rowUnit === 'milliseconds') return roundUpSeconds(q / 1000, BILLING_INCREMENT_SECONDS) / 60;
    if (rowUnit === 'seconds') return roundUpSeconds(q, BILLING_INCREMENT_SECONDS) / 60;
    return q; // already minutes
  }
  return q;
}

/**
 * Apply a per-minute line's optional `minimumSeconds` to a quantity already in
 * minutes (and already rounded by {@link toLineUnits}). A positive quantity bills
 * at least the minimum; zero stays zero, so a call that never connected costs
 * nothing. With `minimumSeconds: 60` a 20 s row bills 1 minute and a 61 s row
 * bills 1.1 minutes (66 s, the next 6-second step).
 *
 * @returns {number} minutes to bill
 */
export function applyMinimumSeconds(minutes, minimumSeconds) {
  const floor = (Number(minimumSeconds) || 0) / 60;
  return minutes > 0 && floor > minutes ? floor : minutes;
}

/** A line matches iff every *specified* match key equals the row's field. */
export function lineMatchesRow(match = {}, row = {}) {
  for (const key of MATCH_KEYS) {
    if (match[key] === undefined || match[key] === null) continue; // wildcard
    if (row[key] !== match[key]) return false;
  }
  return true;
}

/** Specificity = number of specified match keys (more specific wins within a dim). */
function lineSpecificity(match = {}) {
  return MATCH_KEYS.reduce((n, k) => n + (match[k] !== undefined && match[k] !== null ? 1 : 0), 0);
}

/**
 * Pure additive resolver: value one usage row against a rate card's lines.
 *
 * For each dimension present in the card, pick the most-specific line that
 * matches the row (ties broken deterministically by line order — the card
 * validator forbids genuinely ambiguous equal-specificity lines), convert the row
 * quantity to that line's unit, and SUM the per-dimension costs.
 *
 * @param {object} row     { technology, provider, detail, unit, media, quantity }
 * @param {object} card    a RateCard (uses `detail.lines`)
 * @returns {{ costMicros: number|null, status: 'matched'|'no_line', breakdown: Array }}
 */
export function resolveRowCost(row, card) {
  const lines = Array.isArray(card?.detail?.lines) ? card.detail.lines : [];
  const breakdown = [];
  let costMicros = 0;

  for (const dim of DIMENSIONS) {
    // `destination` is not an exact-key dimension — it's a longest-prefix tariff
    // match resolved async in costUsageRow (needs a DB read). Skip it here.
    if (dim === 'destination') continue;
    // Candidate lines for this dimension that match the row, most-specific first
    // (stable: equal specificity keeps card line order).
    const candidates = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line && line.dim === dim && lineMayPrice(line, row) && lineMatchesRow(line.match, row))
      .sort((a, b) => lineSpecificity(b.line.match) - lineSpecificity(a.line.match) || a.index - b.index);

    const best = candidates[0]?.line;
    if (!best) continue;

    const metered = toLineUnits(row.quantity, row.unit, best.unit, { daysInMonth: row.metadata?.daysInMonth });
    // The write path rejects minimumSeconds off a minute line; the unit check
    // here also covers cards written straight to the database.
    const hasMinimum = best.minimumSeconds != null && best.unit === 'minute';
    const quantity = hasMinimum ? applyMinimumSeconds(metered, best.minimumSeconds) : metered;
    if (!Number.isFinite(quantity)) continue;
    const lineMicros = Math.round((Number(best.priceMicros) || 0) * quantity);
    costMicros += lineMicros;
    breakdown.push({
      dim,
      match: best.match,
      unit: best.unit,
      priceMicros: Number(best.priceMicros) || 0,
      quantity,
      costMicros: lineMicros,
      ...(hasMinimum && {
        minimumSeconds: Number(best.minimumSeconds) || 0,
        minimumApplied: quantity > metered,
      }),
    });
  }

  return breakdown.length
    ? { costMicros, status: 'matched', breakdown }
    : { costMicros: null, status: 'no_line', breakdown: [] };
}

/**
 * Destination (carrier-passthrough) cost for a carried outbound leg — the telco
 * dimension. The card's `destination` line names a tariff; load the tariff
 * effective @billedAt and LONGEST-PREFIX-match the row's frozen normalised
 * destination (`row.metadata.destination`, stamped only on billable legs — see D3),
 * then charge, via {@link computeDestinationCost}: a flat call-start cost + a
 * per-prefix connect fee + the peak/off-peak per-minute rate (chosen by the call
 * start time in the tariff's timezone/schedule) over the duration rounded UP to the
 * tariff's rounding increment (our 6-second cost-recovery policy). Additive with the
 * exact-dimension cost. Returns null when the card has no destination line, the row
 * isn't destination-billable, or no tariff/prefix matches.
 *
 * @returns {Promise<{costMicros:number, entry:object}|null>}
 */
export async function resolveDestinationCost(row, card, billedAt, {
  Tariff = DefaultTariff, TariffPrefix = DefaultTariffPrefix,
} = {}) {
  const lines = Array.isArray(card?.detail?.lines) ? card.detail.lines : [];
  const destLine = lines.find((l) => l && l.dim === 'destination' && l.tariff);
  const raw = row?.metadata?.destinationRaw;
  if (!destLine || !raw) return null;
  const tariff = await resolveTariff(destLine.tariff, billedAt, { Tariff });
  if (!tariff) return null;
  // Normalise the frozen dialled number with the TARIFF's own home country, then
  // longest-prefix-match its (immutable) deck.
  const number = normaliseDestination(raw, { defaultCountry: tariff.defaultCountry });
  if (!number) return null;
  const prefixRow = await matchTariffPrefix(tariff.id, number, { TariffPrefix });
  if (!prefixRow) return null;
  const c = computeDestinationCost(tariff, prefixRow, { billedAt, durationMs: row.quantity });
  const startIso = (tariff.startDate instanceof Date ? tariff.startDate : new Date(tariff.startDate)).toISOString();
  return {
    costMicros: c.costMicros,
    entry: {
      dim: 'destination', tariff: tariff.name, tariffStart: startIso, number, prefix: prefixRow.prefix,
      peak: c.peak, callStartMicros: c.callStartMicros, connectMicros: c.connectMicros,
      perMinuteMicros: c.perMinuteMicros, minimumMicros: c.minimumMicros,
      billedSeconds: c.billedSeconds, minutes: c.minutes, costMicros: c.costMicros,
    },
  };
}

/**
 * Validate an `Organisation.rateHistory` ([{ name, startDate }]) on assignment:
 * a sorted-by-startDate list, no duplicate startDates, and EVERY entry's name has
 * a rate card covering its startDate. Returns an error string, or null when valid
 * (null/[] history = untracked, allowed). Async — checks covering cards.
 */
export async function validateRateHistory(history, { RateCard = DefaultRateCard } = {}) {
  if (history == null) return null;
  if (!Array.isArray(history)) return 'rateHistory must be an array of { name, startDate }';
  let prev = -Infinity;
  const seen = new Set();
  for (let i = 0; i < history.length; i += 1) {
    const e = history[i];
    if (!e || typeof e.name !== 'string' || !e.name || e.startDate == null) {
      return `entry ${i}: { name, startDate } required`;
    }
    const t = new Date(e.startDate).valueOf();
    if (Number.isNaN(t)) return `entry ${i}: invalid startDate`;
    if (seen.has(t)) return `entry ${i}: duplicate startDate`;
    if (t < prev) return 'rateHistory must be sorted by startDate ascending';
    seen.add(t);
    prev = t;
    // eslint-disable-next-line no-await-in-loop
    const card = await resolveRateCard(e.name, new Date(e.startDate), { RateCard });
    if (!card) return `entry ${i}: no rate card "${e.name}" covers ${e.startDate}`;
  }
  return null;
}

/**
 * The org's assigned rate-name at `billedAt`: the `rateHistory` entry with the
 * greatest `startDate <= billedAt`. Returns null when untracked / not-yet-assigned.
 *
 * @param {object} org      Organisation (uses `rateHistory` [{name,startDate}])
 * @param {Date}   billedAt
 * @returns {string|null}
 */
export function resolveOrgRateName(org, billedAt) {
  const history = Array.isArray(org?.rateHistory) ? org.rateHistory : [];
  const at = billedAt instanceof Date ? billedAt.valueOf() : new Date(billedAt).valueOf();
  let best = null;
  let bestStart = -Infinity;
  for (const entry of history) {
    if (!entry?.name || entry.startDate == null) continue;
    const start = new Date(entry.startDate).valueOf();
    if (start <= at && start >= bestStart) {
      bestStart = start;
      best = entry.name;
    }
  }
  return best;
}

/**
 * The RateCard for `name` effective at `billedAt`: stored interval is
 * [startDate, endDate) with a null endDate open until a later same-name card
 * supersedes. Same-name cards MAY overlap (the EXCLUDE constraint was dropped at
 * schema v59, as it was for tariffs at v53), so several may match — the greatest
 * `startDate <= billedAt` wins. That ORDER BY is the disambiguation, not a
 * tie-break: a later card takes over from its own start with no need to
 * end-date the incumbent, which is what makes superseding an in-use card
 * possible at all. Unique (name, startDate) stops two cards sharing a start,
 * which is the one case the ordering could not resolve.
 *
 * @returns {Promise<RateCard|null>}
 */
export async function resolveRateCard(name, billedAt, { RateCard = DefaultRateCard, Op } = {}) {
  if (!name) return null;
  const op = Op || RateCard.sequelize.Sequelize.Op;
  const at = billedAt instanceof Date ? billedAt : new Date(billedAt);
  return RateCard.findOne({
    where: {
      name,
      startDate: { [op.lte]: at },
      [op.or]: [{ endDate: null }, { endDate: { [op.gt]: at } }],
    },
    order: [['startDate', 'DESC']],
  });
}

/**
 * The rate card actually IN FORCE for a principal at `at` — the single
 * resolution every "what am I charged?" question must go through.
 *
 * Mirrors {@link costUsageRow} exactly, and that is the whole point: the
 * per-user rate override (Phase 5) wins over the organisation's, then the
 * covering card is picked by {@link resolveRateCard} (greatest
 * `start_date <= at`, since same-name cards may overlap from schema v59). Any
 * surface that re-implements this selection will eventually quote a customer a
 * different card from the one their usage is valued against.
 *
 * Both halves are reported separately because they are DIFFERENT states: no
 * `rateName` means the org was never assigned a rate (usage meters but never
 * charges — `cost_status='no_rate'`), whereas a `rateName` with no `card` means
 * the assigned name has no version covering `at`. Neither is an error.
 *
 * @param {object} principal  { organisationId, userId, at }
 * @returns {Promise<{rateName: string|null, card: RateCard|null}>}
 */
export async function resolveEffectiveRateCard({ organisationId, userId, at = new Date() }, {
  Organisation = DefaultOrganisation, User = DefaultUser, RateCard = DefaultRateCard,
} = {}) {
  const org = organisationId ? await Organisation.findByPk(organisationId) : null;
  const user = userId
    ? await User.findByPk(userId, { attributes: ['rateHistory'] }).catch(() => null)
    : null;
  const rateName = (user && resolveOrgRateName(user, at)) || resolveOrgRateName(org, at);
  if (!rateName) return { rateName: null, card: null };
  return { rateName, card: await resolveRateCard(rateName, at, { RateCard }) };
}

/**
 * Metadata key holding the platform-wide DEFAULT rate NAME. A brand-new
 * organisation with no explicit `rateHistory` is stamped with this name at
 * creation (see {@link defaultRateHistoryEntry}), so no org is ever silently
 * left uncosted. Stored as a NAME (not an id/flag) because rate cards are
 * temporal + immutable: an org's rate is always keyed by name and resolved to
 * the covering version at cost time. Absent/empty value = "no platform default"
 * (the pre-existing untracked behaviour). Singleton — mirrors `dbVersion`.
 */
export const DEFAULT_RATE_KEY = 'defaultRateName';

/**
 * The platform-wide default rate NAME, or null when none is configured.
 * @returns {Promise<string|null>}
 */
export async function getDefaultRateName({ Metadata = DefaultMetadata } = {}) {
  const row = await Metadata.findOne({ where: { key: DEFAULT_RATE_KEY } });
  const value = row?.value;
  return (typeof value === 'string' && value) ? value : null;
}

/**
 * Validate a candidate platform-default rate name. null / '' is VALID (clears the
 * default). A non-empty name must have a rate card COVERING `now` — so we never
 * pin the platform to a name that would resolve to nothing. Mirrors the
 * error-string-or-null contract of {@link validateRateHistory}.
 * @returns {Promise<string|null>} an error message, or null when valid.
 */
export async function validateDefaultRateName(name, { RateCard = DefaultRateCard, now = new Date() } = {}) {
  if (name == null || name === '') return null; // clear the default
  if (typeof name !== 'string') return 'defaultRateName must be a string or null';
  const card = await resolveRateCard(name, now, { RateCard });
  if (!card) return `no rate card "${name}" covers ${now.toISOString()}`;
  return null;
}

/**
 * Set (or, with null/'' , clear) the platform-wide default rate name. Idempotent
 * upsert of the {@link DEFAULT_RATE_KEY} singleton — does NOT validate; callers
 * should run {@link validateDefaultRateName} first (the API route does).
 * @returns {Promise<string|null>} the stored name (null when cleared).
 */
export async function setDefaultRateName(name, { Metadata = DefaultMetadata } = {}) {
  const value = (typeof name === 'string' && name) ? name : null;
  await Metadata.upsert({ key: DEFAULT_RATE_KEY, value });
  return value;
}

/**
 * The rate-history entry a NEW organisation should start on: the platform
 * default, as a single `[{ name, startDate: now }]` timeline. Returns null when
 * no default is configured OR the configured name has no card covering `now`
 * (defensive: never stamp an org with a name that would fail validation / resolve
 * to nothing — fall back to the untracked/uncosted default instead). Used by both
 * org-creation paths (admin create + self-signup provisional org).
 * @returns {Promise<Array<{name:string, startDate:string}>|null>}
 */
export async function defaultRateHistoryEntry({ Metadata = DefaultMetadata, RateCard = DefaultRateCard, now = new Date() } = {}) {
  const name = await getDefaultRateName({ Metadata });
  if (!name) return null;
  const card = await resolveRateCard(name, now, { RateCard });
  if (!card) return null;
  return [{ name, startDate: now.toISOString() }];
}

/**
 * Canonical billing instant for a row: the interaction START. Voice/worker rows
 * resolve it from their Call (`startedAt`, falling back createdAt → row.created_at,
 * never dereferencing a null startedAt); text rows use the `metadata.startedAt`
 * anchor. Frozen once set on the row.
 *
 * @returns {Promise<Date>}
 */
export async function resolveBilledAt(row, { Call = DefaultCall } = {}) {
  if (row.billedAt) return row.billedAt;
  if (row.callId) {
    const call = await Call.findByPk(row.callId, { attributes: ['startedAt', 'createdAt'] });
    if (call) return call.startedAt || call.createdAt || row.createdAt || new Date();
  }
  const anchor = row.metadata?.startedAt;
  if (anchor) return new Date(anchor);
  return row.createdAt || new Date();
}

/**
 * Apply a row's frozen cost to its organisation's balance, idempotently.
 *
 * In ONE atomic statement: `balance -= (costMicros - appliedCostMicros)`; then set
 * `appliedCostMicros = costMicros`. Convergent — a reflush with a recomputed cost
 * applies only the difference, and re-running with no change is a no-op. Skipped
 * when the balance is untracked (null) or the row has no cost (unmatched/errored).
 *
 * @returns {Promise<void>}
 */
export async function settle(row, org, { transaction } = {}) {
  if (!org || org.balance === null || org.balance === undefined) return null; // untracked
  if (row.costMicros === null || row.costMicros === undefined) return null;   // nothing to apply
  const previous = Number(org.balance) || 0;
  const applied = Number(row.appliedCostMicros) || 0;
  const cost = Number(row.costMicros) || 0;
  const delta = cost - applied;
  if (delta === 0) return { previous, next: previous };
  const apply = async (t) => {
    // The row moves from the applied amount this copy read, or not at all: two
    // copies of one row settled at once draw its cost once.
    const [moved] = await row.constructor.update(
      { appliedCostMicros: cost },
      { where: { id: row.id, appliedCostMicros: applied }, transaction: t, hooks: false },
    );
    if (moved !== 1) return null;
    // Atomic, not read-then-save: SQL `balance = balance - :by` regardless of the
    // in-memory value, so concurrent settles on the same org never lose a write.
    await org.decrement('balance', { by: delta, transaction: t });
    return true;
  };
  const done = transaction ? await apply(transaction) : await row.sequelize.transaction(apply);
  if (!done) return null;
  row.setDataValue('appliedCostMicros', cost);
  // The balance movement, for edge-triggered balance callbacks. `previous` is the
  // in-memory pre-settle value (best-effort under concurrency — see balance-callback).
  return { previous, next: previous - delta };
}

/**
 * Cost ONE usage row and settle it — idempotent and never-throw.
 *
 * 1. resolve `billedAt`; resolve the org's rate-name @billedAt; resolve the
 *    RateCard effective @billedAt.
 * 2. additive-resolve → costMicros + per-line breakdown (stamped in metadata for
 *    `/usage` itemisation).
 * 3. stamp billedAt/costMicros/currency/rateName/rateCardStart/costStatus; on a
 *    resolver throw → costStatus='errored', costMicros untouched (the quantity is
 *    never rolled back — costing is isolated from metering).
 * 4. settle() against Organisation.balance.
 *
 * @param {UsageRecord} row a finalised usage row (instance)
 * @param {object} [deps] injectable models (tests)
 * @returns {Promise<UsageRecord|null>} the row, or null if it could not be loaded
 */
export async function costUsageRow(row, {
  UsageRecord = DefaultUsageRecord,
  RateCard = DefaultRateCard,
  Organisation = DefaultOrganisation,
  User = DefaultUser,
  Call = DefaultCall,
  Tariff = DefaultTariff,
  TariffPrefix = DefaultTariffPrefix,
  log = defaultLogger,
} = {}) {
  if (!row) return null;
  try {
    const billedAt = await resolveBilledAt(row, { Call });

    const org = row.organisationId
      ? await Organisation.findByPk(row.organisationId)
      : null;
    // Per-user rate override (Phase 5): the user's own rateHistory wins when it
    // covers billedAt; otherwise fall back to the organisation's rate. The balance
    // settled is still the ORG's — per-user pricing, org wallet.
    const user = row.userId
      ? await User.findByPk(row.userId, { attributes: ['rateHistory'] }).catch(() => null)
      : null;
    const rateName = (user && resolveOrgRateName(user, billedAt)) || resolveOrgRateName(org, billedAt);
    const card = rateName ? await resolveRateCard(rateName, billedAt, { RateCard }) : null;

    if (!card) {
      // No assigned / covering card — record the anchor + outcome, leave cost null.
      await row.update({ billedAt, costStatus: 'no_rate' });
      return row;
    }

    // Exact-dimension cost (sync) + the additive destination/carrier cost (async
    // tariff longest-prefix match). A row with only a destination match still costs.
    const base = resolveRowCost(row, card);
    const dest = await resolveDestinationCost(row, card, billedAt, { Tariff, TariffPrefix });
    let costMicros = base.costMicros;
    let status = base.status;
    const breakdown = [...base.breakdown];
    if (dest) {
      costMicros = (costMicros ?? 0) + dest.costMicros;
      breakdown.push(dest.entry);
      status = 'matched';
    }
    await row.update({
      billedAt,
      costMicros,
      currency: card.currency || 'gbp',
      rateName: card.name,
      rateCardStart: card.startDate,
      costStatus: status,
      metadata: { ...(row.metadata || {}), costBreakdown: breakdown },
    });

    if (org) {
      const moved = await settle(row, org);
      // Edge-triggered balanceLow / balanceNegative callbacks (never-throw).
      if (moved) await maybeFireBalanceCallbacks(org, moved.previous, moved.next, { log });
    }
    return row;
  } catch (err) {
    // Never let a costing failure surface — flag for the sweep to retry, and
    // leave the metered quantity intact.
    log.error(err, 'costUsageRow failed; flagging errored');
    try {
      await row.update({ costStatus: 'errored' });
    } catch (err2) {
      log.error(err2, 'costUsageRow: failed to flag errored');
    }
    return row;
  }
}

/**
 * How long a not-yet-finalised meter must have sat untouched before the sweep
 * treats its session as over and finalises it itself.
 *
 * A producer that is still running flushes continuously — the text-chat path
 * accumulates every turn, the workers re-post cumulative totals — so silence is
 * the only end-of-transaction signal available for a session whose own teardown
 * never ran (pod eviction, a process exit inside the 15-minute re-attach grace,
 * a dropped websocket that never came back). 24 hours is deliberately far longer
 * than any legitimate gap: finalising EARLY would freeze an under-count, because
 * a `matched` row is never re-costed, and a late flush would then move the
 * quantity without moving the price.
 */
export const STALE_SESSION_HOURS = Number(process.env.USAGE_STALE_SESSION_HOURS || 24);

/**
 * Attribute a row that metered against a user but no organisation.
 *
 * `usage_records.organisation_id` is populated by whatever the producer knew at
 * the time; a principal whose `organisationId` was not resolved (a builtin agent
 * session opened on an auth path that never loaded it — see
 * lib/set-builder-agent.js) writes the whole session's usage with a null org.
 * Such a row belongs to nobody: it can never be rated, never appears on the
 * owning organisation's usage screen, and never reaches a balance. The user IS
 * the attribution, so recover the org from them.
 *
 * @returns {Promise<boolean>} true when the row was re-attributed
 */
export async function attributeOrphanRow(row, { User = DefaultUser } = {}) {
  if (!row || row.organisationId || !row.userId) return false;
  const user = await User.findByPk(row.userId, { attributes: ['organisationId'] }).catch(() => null);
  if (!user?.organisationId) return false;
  await row.update({ organisationId: user.organisationId });
  return true;
}

/**
 * Finalise meters whose session has demonstrably stopped producing.
 *
 * The costing path is cost-at-FINALISATION, so a row that never gets
 * `finalised` is never valued — and {@link sweepUncostedRows} only ever looked
 * at finalised rows, which left the "process exit during the re-attach grace"
 * case (documented in lib/text-chat.js `teardown` as covered by the sweep)
 * covered by nothing at all. A meter untouched for {@link STALE_SESSION_HOURS}
 * has no producer left to flush it, so its running total IS its final total.
 *
 * With `ids`, only those rows are candidates; the staleness test still applies,
 * so a row that a producer touched after the caller read it is left alone.
 *
 * @returns {Promise<number>} rows finalised
 */
export async function finaliseStaleSessions({
  UsageRecord = DefaultUsageRecord,
  hours = STALE_SESSION_HOURS,
  limit = 5000,
  now = new Date(),
  ids,
  log = defaultLogger,
} = {}) {
  const { Op } = UsageRecord.sequelize.Sequelize;
  const cutoff = new Date(now.getTime() - hours * 3600_000);
  if (ids) {
    if (!ids.length) return 0;
    const [count] = await UsageRecord.update(
      { finalised: true },
      { where: { id: { [Op.in]: ids }, finalised: false, updatedAt: { [Op.lt]: cutoff } } },
    );
    if (count) log.info({ count, hours }, 'rates sweep: finalised stale (abandoned) session meters');
    return count || 0;
  }
  // Bounded by id through a subselect: in steady state this matches only the
  // handful of sessions abandoned since the last run, but the FIRST run over a
  // table that has never been swept could match everything, and an unbounded
  // UPDATE would hold write locks across the lot. `finalised` is not indexed;
  // the bound keeps the one-off cost predictable. Re-run to drain.
  const stale = await UsageRecord.findAll({
    attributes: ['id'],
    where: { finalised: false, updatedAt: { [Op.lt]: cutoff } },
    order: [['id', 'ASC']],
    limit,
  });
  if (!stale.length) return 0;
  const [count] = await UsageRecord.update(
    { finalised: true },
    { where: { id: { [Op.in]: stale.map((r) => r.id) } } },
  );
  if (count) log.info({ count, hours }, 'rates sweep: finalised stale (abandoned) session meters');
  return count || 0;
}

/**
 * Reconciliation sweep — cost every finalised row not yet settled to a price:
 * never-costed rows (`costMicros IS NULL`, incl. `no_rate`/`no_line`) and rows
 * flagged for retry (`errored`). This is now FIVE tools in one:
 *  - **finalise** meters abandoned by a session that never tore down cleanly
 *    ({@link finaliseStaleSessions}) — without this the rows below never become
 *    eligible at all, which is why the documented backstop was not one;
 *  - **attribute** rows written with a user but no organisation
 *    ({@link attributeOrphanRow}) — an unattributed row can never be rated;
 *  - **backfill** historical rows from before costing went live;
 *  - **retry** transient resolver failures;
 *  - **re-cost-on-correction** — a row left `no_rate` (org had no covering card
 *    at the time) is valued once a covering / superseding card is assigned.
 *
 * `matched` rows are NOT re-costed — their cost is frozen (cost-at-write). settle
 * is convergent, so running this repeatedly never double-applies.
 *
 * One call reads one page of at most `limit` rows in id order, after `afterId`.
 * Pass the returned `lastId` as the next `afterId` until `done`. The cursor is
 * what lets the sweep get past rows that can never be priced (an org with no
 * rate, a meter with no line): without it every call read the same first page.
 *
 * `since` / `until` bound the billing instant (billed_at, or created_at for a
 * row never costed), half open. `organisationId` limits the sweep to one org,
 * including rows with no org whose user belongs to it.
 *
 * `dryRun` resolves and reports every row WITHOUT writing a cost or moving a
 * balance — the preflight for a backfill that will settle real money. In a dry
 * run `finalised` counts the abandoned meters a real run would finalise.
 *
 * @returns {Promise<{ scanned: number, costed: number, costMicros: number, finalised: number, attributed: number, byStatus: object, lastId: string|null, done: boolean }>}
 */
export async function sweepUncostedRows({
  UsageRecord = DefaultUsageRecord,
  User = DefaultUser,
  limit = 500,
  finaliseStale = true,
  dryRun = false,
  since,
  until,
  organisationId,
  afterId,
  hours = STALE_SESSION_HOURS,
  now = new Date(),
  log = defaultLogger,
} = {}) {
  const { Op } = UsageRecord.sequelize.Sequelize;
  const { sequelize } = UsageRecord;
  const cutoff = new Date(now.getTime() - hours * 3600_000);
  const anchor = sequelize.literal('COALESCE("UsageRecord"."billed_at", "UsageRecord"."created_at")');

  const scope = [];
  if (afterId != null) scope.push({ id: { [Op.gt]: afterId } });
  if (since) scope.push(sequelize.where(anchor, { [Op.gte]: new Date(since) }));
  if (until) scope.push(sequelize.where(anchor, { [Op.lt]: new Date(until) }));
  if (organisationId) {
    scope.push({
      [Op.or]: [
        { organisationId },
        {
          organisationId: null,
          userId: { [Op.in]: sequelize.literal(`(SELECT id FROM users WHERE organisation_id = ${sequelize.escape(organisationId)})`) },
        },
      ],
    });
  }

  // Abandoned meters are read in the same page as finalised ones, so they
  // follow the cursor and the scope instead of a separate unbounded pass.
  const rows = await UsageRecord.findAll({
    where: {
      [Op.and]: [
        ...scope,
        { [Op.or]: [{ costMicros: null }, { costStatus: { [Op.in]: ['no_rate', 'errored'] } }] },
        {
          [Op.or]: [
            { finalised: true },
            ...(finaliseStale ? [{ finalised: false, updatedAt: { [Op.lt]: cutoff } }] : []),
          ],
        },
      ],
    },
    order: [['id', 'ASC']],
    limit,
  });

  const staleIds = rows.filter((r) => !r.finalised).map((r) => r.id);
  let finalised = staleIds.length;
  if (!dryRun && staleIds.length) {
    finalised = await finaliseStaleSessions({ UsageRecord, hours, now, ids: staleIds, log });
  }
  // A stale row that a producer touched after the read was not finalised: leave
  // it for a later sweep rather than price a meter that is still running.
  const notFinalised = new Set();
  if (!dryRun && finalised < staleIds.length) {
    const still = await UsageRecord.findAll({ attributes: ['id'], where: { id: { [Op.in]: staleIds }, finalised: false } });
    for (const r of still) notFinalised.add(String(r.id));
  }

  let costed = 0;
  let costMicros = 0;
  let attributed = 0;
  const byStatus = {};
  for (const row of rows) {
    if (notFinalised.has(String(row.id))) continue;
    if (!dryRun && await attributeOrphanRow(row, { User })) attributed += 1;
    let status;
    let micros;
    if (dryRun) {
      ({ status, costMicros: micros } = await previewRowCost(row, { User, log }));
    } else {
      await costUsageRow(row, { log });
      status = row.costStatus;
      micros = row.costMicros;
    }
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (status === 'matched') {
      costed += 1;
      costMicros += Number(micros) || 0;
    }
  }
  const lastId = rows.length ? String(rows[rows.length - 1].id) : (afterId != null ? String(afterId) : null);
  const done = rows.length < limit;
  if (rows.length) {
    log.info({ scanned: rows.length, costed, costMicros, finalised, attributed, byStatus, dryRun, lastId, done },
      'rates sweep: costed uncosted/errored rows');
  }
  return { scanned: rows.length, costed, costMicros, finalised, attributed, byStatus, lastId, done };
}

/**
 * What {@link costUsageRow} WOULD stamp on this row, without writing anything.
 * Shares the resolution so a dry run cannot drift from the real thing; the org
 * is resolved from the user exactly as {@link attributeOrphanRow} would, so the
 * preview reflects the attribution the real sweep is about to perform.
 *
 * @returns {Promise<{ status: string, costMicros: number|null, rateName: string|null }>}
 */
export async function previewRowCost(row, {
  RateCard = DefaultRateCard,
  Organisation = DefaultOrganisation,
  User = DefaultUser,
  Call = DefaultCall,
  Tariff = DefaultTariff,
  TariffPrefix = DefaultTariffPrefix,
  log = defaultLogger,
} = {}) {
  try {
    const billedAt = await resolveBilledAt(row, { Call });
    const user = row.userId
      ? await User.findByPk(row.userId, { attributes: ['rateHistory', 'organisationId'] }).catch(() => null)
      : null;
    const organisationId = row.organisationId || user?.organisationId || null;
    const org = organisationId ? await Organisation.findByPk(organisationId) : null;
    const rateName = (user && resolveOrgRateName(user, billedAt)) || resolveOrgRateName(org, billedAt);
    const card = rateName ? await resolveRateCard(rateName, billedAt, { RateCard }) : null;
    if (!card) return { status: 'no_rate', costMicros: null, rateName: rateName || null };
    const base = resolveRowCost(row, card);
    const dest = await resolveDestinationCost(row, card, billedAt, { Tariff, TariffPrefix });
    const costMicros = dest ? (base.costMicros ?? 0) + dest.costMicros : base.costMicros;
    return {
      status: dest ? 'matched' : base.status,
      costMicros,
      rateName: card.name,
    };
  } catch (err) {
    log.error(err, 'previewRowCost failed');
    return { status: 'errored', costMicros: null, rateName: null };
  }
}

export default costUsageRow;
