/**
 * Usage ledger recording helpers — the single choke point through which every
 * producer (the agent-db ingest endpoint, the in-process Node LLM models, the
 * Ultravox webhook) writes metered consumption into `usage_records`.
 *
 * See `lib/database.js` `UsageRecord` for the row model. Each call records one
 * meter — (technology, provider, detail, unit) — for a session, updating the
 * existing row in place when provisional totals are reflushed. A meter is
 * identified within a session by its `meterKey`, so repeated flushes converge on
 * a single row; `finalised` marks the count complete.
 *
 * Recording must never throw: a metering failure must not break a live call or a
 * chat turn, so all errors are caught and logged and the helpers return null.
 *
 * @module lib/usage
 */
import { randomUUID } from 'crypto';
import { UsageRecord, User, Call, Sequelize } from './database.js';
import { costUsageRow } from './rates.js';
import defaultLogger from './logger.js';

/** usage_records.agent_id is a UUID column; anything else is unattributable. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Record (or update) a single usage meter for a session.
 *
 * On first sighting the row is created with `quantity`. On a later flush for the
 * same (sessionId, meterKey): `mode:'set'` replaces the quantity with the new
 * cumulative total (idempotent — what the workers post), `mode:'increment'` adds
 * `quantity` as a delta (what the in-process Node path posts per turn).
 *
 * @param {object} params
 * @param {string} [params.sessionId] session grouping key; defaults to `callId`
 * @param {string} [params.callId] originating call id (null for text agents)
 * @param {string} [params.organisationId]
 * @param {string} [params.userId]
 * @param {string} [params.agentId]
 * @param {string} params.technology broad category ('llm'|'tts'|'stt'|'stt-aux'|'stt-output'|'stt-bridge'|'voice'|'function'|…)
 * @param {string} [params.provider] vendor ('anthropic'|'elevenlabs'|…)
 * @param {string} [params.detail] detailed model/tech name
 * @param {string} params.unit unit of measure ('input_tokens'|'characters'|'milliseconds'|…)
 * @param {number} [params.quantity=0] cumulative total (mode 'set') or delta (mode 'increment')
 * @param {boolean} [params.finalised=false] mark the meter final (sticky — never unset)
 * @param {Date} [params.billedAt] the billing instant to freeze on the row; when unset it is
 *   resolved at costing (the call's start when the row carries a callId, else the row's creation)
 * @param {object} [params.metadata]
 * @param {'set'|'increment'} [params.mode='set'] replace vs add to the stored quantity
 * @param {object} [params.log]
 * @returns {Promise<UsageRecord|null>}
 */
export async function recordUsage({
  sessionId,
  callId = null,
  organisationId = null,
  userId = null,
  agentId = null,
  technology,
  provider = null,
  detail = null,
  unit,
  quantity = 0,
  finalised = false,
  billedAt = null,
  metadata = null,
  mode = 'set',
  log = defaultLogger,
} = {}) {
  sessionId = sessionId || callId;
  if (!sessionId || !technology || !unit) {
    log.warn({ sessionId, technology, unit }, 'recordUsage: missing sessionId/technology/unit; skipping');
    return null;
  }
  // Builtin agent ids are not UUIDs; record their usage without agent_id rather than losing the meter reading. See PR
  // #148.
  const agentIdColumn = agentId && UUID_RE.test(String(agentId)) ? agentId : null;
  const meterKey = UsageRecord.meterKey({ agentId, technology, provider, detail, unit });
  const qty = Math.trunc(Number(quantity) || 0);

  // A row with no organisation belongs to nobody: it can never be rated (there
  // is no rate history to resolve), never shows on the owning organisation's
  // usage screen, and never reaches a balance. Producers pass whatever the
  // principal carried, and a builtin-agent session opened on an auth path that
  // never loaded the org passes null (lib/set-builder-agent.js takes
  // `user.organisationId ?? null`). The user IS the attribution, so recover it
  // here — at the one choke point every producer crosses — rather than in each
  // of them. One extra read, only on the rows that would otherwise be orphaned.
  if (!organisationId && userId) {
    const owner = await User.findByPk(userId, { attributes: ['organisationId'] }).catch(() => null);
    if (owner?.organisationId) organisationId = owner.organisationId;
  }

  const apply = (agentIdValue) => UsageRecord.sequelize.transaction(async (transaction) => {
    const [record, created] = await UsageRecord.findOrCreate({
      where: { sessionId, meterKey },
      defaults: {
        sessionId, meterKey, callId, organisationId, userId,
        agentId: agentIdValue,
        technology, provider, detail, unit,
        quantity: qty,
        finalised: !!finalised,
        ...(billedAt ? { billedAt } : {}),
        metadata,
      },
      transaction,
    });
    if (created) {
      return record;
    }
    // Existing meter for this session: update in place.
    if (mode === 'increment' && qty) {
      await record.increment('quantity', { by: qty, transaction });
    }
    const updates = {};
    if (mode === 'set') updates.quantity = qty;
    if (finalised) updates.finalised = true;            // sticky-OR: never unset
    // Backfill identity/context that may only have arrived on a later flush.
    if (callId && !record.callId) updates.callId = callId;
    if (organisationId && !record.organisationId) updates.organisationId = organisationId;
    if (userId && !record.userId) updates.userId = userId;
    if (agentIdValue && !record.agentId) updates.agentId = agentIdValue;
    if (billedAt && !record.billedAt) updates.billedAt = billedAt;
    if (metadata) updates.metadata = metadata;
    if (Object.keys(updates).length) {
      await record.update(updates, { transaction });
    }
    await record.reload({ transaction });
    return record;
  });

  // Cost-at-finalisation: a finalised row is valued + settled exactly once
  // (idempotent, never-throw, isolated from the meter write above so a costing
  // failure can never become a metering failure). Provisional flushes aren't costed.
  const costed = async (record) => {
    if (record?.finalised) await costUsageRow(record, { log });
    return record;
  };

  // A client can delete its agent at hangup, before the worker's last usage flush
  // lands. Keep the meter with no agent, as the FK's ON DELETE SET NULL would have.
  const write = async () => {
    try {
      return await apply(agentIdColumn);
    } catch (err) {
      const constraint = String(err?.index || err?.original?.constraint || '');
      if (agentIdColumn && err instanceof Sequelize.ForeignKeyConstraintError && constraint.includes('agent_id')) {
        log.info({ sessionId, agentId: agentIdColumn, technology, unit }, 'recordUsage: agent no longer exists; recording without it');
        return apply(null);
      }
      throw err;
    }
  };

  try {
    return await costed(await write());
  } catch (err) {
    // Lost a findOrCreate race against a concurrent flush for the same meter;
    //  the row now exists, so retry once and the update path takes over.
    if (err instanceof Sequelize.UniqueConstraintError) {
      try {
        return await costed(await write());
      } catch (err2) {
        log.error(err2, 'recordUsage retry failed');
        return null;
      }
    }
    log.error(err, 'recordUsage failed');
    return null;
  }
}

// Maps the normalised LLM usage shape onto ledger units. Only non-zero counts
//  produce a row, so a provider that doesn't report cache tokens simply omits them.
const TOKEN_UNITS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['cacheReadTokens', 'cache_read_tokens'],
  ['cacheWriteTokens', 'cache_write_tokens'],
];

/**
 * Record LLM token usage as one ledger row per non-zero token unit. Keeps the
 * per-provider model files (anthropic/openai/vertex/…) from each having to know
 * the ledger shape.
 *
 * @param {object} params identity fields plus `provider`, `model`, and any of
 *   `inputTokens`/`outputTokens`/`cacheReadTokens`/`cacheWriteTokens`.
 * @returns {Promise<Array<UsageRecord|null>>}
 */
export async function recordLlmTokens({
  sessionId, callId, organisationId, userId, agentId,
  provider, model,
  inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0,
  mode = 'increment', finalised = false, billedAt = null, metadata = null, log = defaultLogger,
} = {}) {
  const counts = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  const results = [];
  for (const [key, unit] of TOKEN_UNITS) {
    const quantity = Math.trunc(Number(counts[key]) || 0);
    if (!quantity) continue;
    results.push(await recordUsage({
      sessionId, callId, organisationId, userId, agentId,
      technology: 'llm', provider, detail: model, unit,
      quantity, mode, finalised, billedAt, metadata, log,
    }));
  }
  return results;
}

/**
 * Record the token usage returned by `runSubagent` (an array of per-agent
 * entries — its own plus any bubbled-up nested subagents) against a session.
 * Used at the text-agent boundaries (the invoke / agent-db subagent endpoints
 * and the chat session), which own the session id.
 *
 * Increments by default so repeated invocations within the same session/call
 * accumulate rather than overwrite.
 *
 * @param {object} params
 * @param {string} [params.sessionId]
 * @param {string} [params.callId]
 * @param {string} [params.organisationId]
 * @param {string} [params.userId]
 * @param {Array<object>} [params.usage] entries from runSubagent's result.usage
 * @param {boolean} [params.finalised=false]
 * @param {Date} [params.billedAt] freeze the billing instant (an invocation that cites a call
 *   is priced when it runs, not when the call started)
 * @param {object} [params.log]
 * @returns {Promise<Array<UsageRecord|null>>}
 */
export async function recordSubagentUsage({
  sessionId, callId = null, organisationId = null, userId = null,
  usage = [], finalised = false, billedAt = null, log = defaultLogger,
} = {}) {
  const results = [];
  for (const entry of usage || []) {
    if (!entry) continue;
    const recorded = await recordLlmTokens({
      sessionId, callId, organisationId, userId,
      agentId: entry.agentId, provider: entry.provider, model: entry.model,
      inputTokens: entry.inputTokens, outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens, cacheWriteTokens: entry.cacheWriteTokens,
      mode: 'increment', finalised, billedAt, log,
    });
    results.push(...recorded);
  }
  return results;
}

/**
 * Record a subagent's token usage for the voice call that invoked it (the
 * internal agent-db subagent endpoint). The rows join the call's session and are
 * finalised and priced when the call ends ({@link finaliseCallUsage}), on the
 * card in force at the call's start. Best-effort; never throws.
 *
 * @param {object} params
 * @param {string} [params.callId] the calling call leg; without one the
 *   invocation is its own session and is finalised at once
 * @param {string} [params.organisationId]
 * @param {Array<object>} [params.usage] entries from runSubagent's result.usage
 * @param {object} [params.log]
 * @returns {Promise<void>}
 */
export async function recordCallSubagentUsage({
  callId = null, organisationId = null, usage = [], log = defaultLogger,
} = {}) {
  try {
    if (!callId) {
      await recordSubagentUsage({ sessionId: randomUUID(), organisationId, usage, finalised: true, log });
      return;
    }
    await recordSubagentUsage({ sessionId: callId, callId, organisationId, usage, log });
    // A delegation can finish after Call.end() has finalised the call's meters.
    // Checked after the write: Call.end() saves endedAt before it finalises, so
    // one of the two always finalises these rows.
    const call = await Call.findByPk(callId, { attributes: ['id', 'endedAt'] });
    if (call?.endedAt) await finaliseCallUsage(callId, { log });
  } catch (err) {
    log.error(err, 'recordCallSubagentUsage failed');
  }
}

/**
 * Record an array of meter readings (used by the agent-db ingest endpoint).
 * Sequential to avoid lock contention on the same meter rows; each record's own
 * failure is isolated (returns null for that entry).
 *
 * @param {Array<object>} records recordUsage param objects
 * @param {object} [opts]
 * @returns {Promise<Array<UsageRecord|null>>}
 */
export async function recordUsageBatch(records = [], { log = defaultLogger } = {}) {
  const out = [];
  for (const record of records) {
    out.push(await recordUsage({ ...record, log }));
  }
  return out;
}

/**
 * Mark every not-yet-finalised meter for a session as finalised. The
 * transaction-end signal for producers that accumulate in place and never set
 * `finalised` per-row — notably interactive text-chat, whose only end signal is
 * the websocket close. Best-effort; never throws.
 *
 * @param {string} sessionId
 * @param {object} [opts]
 * @param {object} [opts.log]
 * @returns {Promise<number>} number of rows finalised
 */
export async function finaliseSession(sessionId, { log = defaultLogger } = {}) {
  if (!sessionId) return 0;
  try {
    const [count] = await UsageRecord.update(
      { finalised: true },
      { where: { sessionId, finalised: false } },
    );
    // Cost the session's finalised-but-uncosted rows (those this call flipped, plus
    // any earlier per-row finalisations not yet valued). Per-row never-throw; rows
    // already costed (matched/no_rate/errored) are skipped — the sweep retries those.
    const uncosted = await UsageRecord.findAll({ where: { sessionId, finalised: true, costStatus: null } });
    for (const row of uncosted) {
      await costUsageRow(row, { log });
    }
    return count || 0;
  } catch (err) {
    log.error(err, 'finaliseSession failed');
    return 0;
  }
}

/**
 * Finalise and cost the meters of an ended call that no producer finalised.
 * The workers finalise their own meters before they end the call, so in
 * practice this is the subagent token rows (`api/paths/agent-db/subagent.js`),
 * which have no end signal of their own. Called by `Call.end()`, and by the
 * subagent endpoint when a delegation finishes after the call has ended.
 * Best-effort; never throws.
 *
 * @param {string} callId the call leg id, which is the session id of its meters
 * @param {object} [opts]
 * @param {object} [opts.log]
 * @returns {Promise<number>} number of rows finalised
 */
export async function finaliseCallUsage(callId, { log = defaultLogger } = {}) {
  if (!callId) return 0;
  try {
    // Costs only the rows this UPDATE flipped. Unlike finaliseSession, two
    // concurrent callers (Call.end and a late delegation) never cost the same row.
    const [count, rows] = await UsageRecord.update(
      { finalised: true },
      { where: { sessionId: callId, finalised: false }, returning: true },
    );
    for (const row of rows || []) {
      await costUsageRow(row, { log });
    }
    return count || 0;
  } catch (err) {
    log.error(err, 'finaliseCallUsage failed');
    return 0;
  }
}

export default recordUsage;
