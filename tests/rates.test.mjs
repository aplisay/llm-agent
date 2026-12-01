import {
  setupRealDatabase, teardownRealDatabase,
  UsageRecord, Organisation, User, Agent, Instance, Call, RateCard, Op, databaseStarted,
} from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import {
  resolveRowCost, toLineUnits, lineMatchesRow, resolveOrgRateName, validateRateLines,
  resolveRateCard, settle, costUsageRow, sweepUncostedRows,
  finaliseStaleSessions, attributeOrphanRow, previewRowCost,
  BILLING_INCREMENT_SECONDS, STALE_SESSION_HOURS,
} from '../lib/rates.js';
import { recordUsage, finaliseSession, finaliseCallUsage, recordCallSubagentUsage } from '../lib/usage.js';

// Phase-2 costing engine (lib/rates.js): the additive-by-dimension resolver,
// temporal rate lookup, the idempotent balance settle(), and the never-throw
// costUsageRow orchestrator.

// A minute-billed realtime (Ultravox) card: one voice/ms row is priced on BOTH
// audio-path (handler+media) AND model (the model id in `detail`).
const ULTRAVOX_CARD = {
  currency: 'gbp',
  detail: {
    lines: [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 },
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'telephony' }, unit: 'minute', priceMicros: 1_000_000 },
      { dim: 'audio-path', match: { technology: 'voice', detail: 'telephony:bridged-call', media: 'telephony' }, unit: 'minute', priceMicros: 1_000_000 },
      { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000 },
      { dim: 'model', match: { technology: 'llm', provider: 'openai', detail: 'openai/gpt-4o', unit: 'output_tokens' }, unit: 'token', priceMicros: 8_000 },
      { dim: 'tts', match: { technology: 'tts', provider: 'elevenlabs', unit: 'characters' }, unit: 'character', priceMicros: 100 },
      { dim: 'stt', match: { technology: 'stt', provider: 'deepgram', unit: 'milliseconds' }, unit: 'minute', priceMicros: 500_000 },
    ],
  },
};

const voiceRow = (over = {}) => ({
  technology: 'voice', provider: 'livekit', detail: 'livekit:ultravox/ultravox-v0.6',
  unit: 'milliseconds', media: 'webrtc', quantity: 60_000, ...over,
});

describe('rates: pure additive resolver', () => {
  it('toLineUnits converts ms/seconds to minutes; tokens/characters are 1:1', () => {
    expect(toLineUnits(60_000, 'milliseconds', 'minute')).toBe(1);
    expect(toLineUnits(90_000, 'milliseconds', 'minute')).toBeCloseTo(1.5);
    expect(toLineUnits(120, 'seconds', 'minute')).toBe(2);
    expect(toLineUnits(42, 'output_tokens', 'token')).toBe(42);
    expect(toLineUnits(900, 'characters', 'character')).toBe(900);
  });

  // Pins the published customer claim: calls are "billed in 6-second increments"
  // (docs/documentation-site-design.md in polite-ai). If this test breaks, the
  // docs are lying — change the docs claim before changing the behaviour.
  it('bills per-minute time in 6-second increments, rounding UP', () => {
    expect(BILLING_INCREMENT_SECONDS).toBe(6);
    // 61s → 66 billed seconds → 1.1 minutes, from either meter unit.
    expect(toLineUnits(61_000, 'milliseconds', 'minute')).toBeCloseTo(1.1);
    expect(toLineUnits(61, 'seconds', 'minute')).toBeCloseTo(1.1);
    // Exact multiples don't over-round; zero stays zero.
    expect(toLineUnits(66_000, 'milliseconds', 'minute')).toBeCloseTo(1.1);
    expect(toLineUnits(0, 'milliseconds', 'minute')).toBe(0);
    // Any non-zero duration bills at least one increment (0.1 min).
    expect(toLineUnits(1, 'milliseconds', 'minute')).toBeCloseTo(0.1);
    // End-to-end through the resolver: a 61s realtime call is rated as 1.1 min on
    // BOTH per-minute dimensions: 1.1 × (500_000 + 6_000_000) = 7_150_000.
    const { costMicros } = resolveRowCost(voiceRow({ quantity: 61_000 }), ULTRAVOX_CARD);
    expect(costMicros).toBe(7_150_000);
  });

  it('lineMatchesRow: key omission is wildcard; specified keys must equal', () => {
    expect(lineMatchesRow({}, voiceRow())).toBe(true);
    expect(lineMatchesRow({ technology: 'voice' }, voiceRow())).toBe(true);
    expect(lineMatchesRow({ provider: 'livekit', media: 'webrtc' }, voiceRow())).toBe(true);
    expect(lineMatchesRow({ media: 'telephony' }, voiceRow())).toBe(false);
    expect(lineMatchesRow({ detail: 'livekit:ultravox/ultravox-v0.6' }, voiceRow())).toBe(true);
  });

  it('prices ONE realtime voice/ms row on BOTH audio-path and model dimensions (additive)', () => {
    const { costMicros, status, breakdown } = resolveRowCost(voiceRow(), ULTRAVOX_CARD);
    // 1 minute: audio-path webrtc (500_000) + Ultravox model (6_000_000).
    expect(status).toBe('matched');
    expect(costMicros).toBe(6_500_000);
    expect(breakdown.map((b) => b.dim).sort()).toEqual(['audio-path', 'model']);
  });

  it('uses the leg media: a telephony consult leg picks the telephony audio-path line', () => {
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ media: 'telephony', quantity: 120_000 }), ULTRAVOX_CARD);
    // 2 minutes: telephony audio-path (1_000_000/min) + Ultravox model (6_000_000/min) = 14_000_000.
    expect(costMicros).toBe(14_000_000);
    const ap = breakdown.find((b) => b.dim === 'audio-path');
    expect(ap.priceMicros).toBe(1_000_000);
  });

  it('most-specific line wins within a dimension', () => {
    const card = { detail: { lines: [
      { dim: 'audio-path', match: { technology: 'voice' }, unit: 'minute', priceMicros: 999 },
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 },
    ] } };
    const { breakdown } = resolveRowCost(voiceRow(), card);
    expect(breakdown).toHaveLength(1);
    expect(breakdown[0].priceMicros).toBe(500_000);
  });

  it('the bridged tail leg matches the telephony:bridged-call audio-path line only (no model)', () => {
    const row = voiceRow({ detail: 'telephony:bridged-call', media: 'telephony', quantity: 60_000 });
    const { costMicros, breakdown } = resolveRowCost(row, ULTRAVOX_CARD);
    // Only audio-path (1_000_000/min); the model lines don't match the sentinel detail.
    expect(costMicros).toBe(1_000_000);
    expect(breakdown.map((b) => b.dim)).toEqual(['audio-path']);
  });

  it('prices a pipeline LLM token row on the model dimension (token 1:1)', () => {
    const row = { technology: 'llm', provider: 'openai', detail: 'openai/gpt-4o', unit: 'output_tokens', quantity: 1000 };
    const { costMicros, breakdown } = resolveRowCost(row, ULTRAVOX_CARD);
    expect(costMicros).toBe(8_000_000); // 1000 tokens * 8_000 µpence
    expect(breakdown[0].dim).toBe('model');
  });

  it('returns no_line + null cost when nothing matches', () => {
    const row = { technology: 'voice', provider: 'jambonz', detail: 'x', unit: 'milliseconds', media: 'telephony', quantity: 60_000 };
    const card = { detail: { lines: [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit' }, unit: 'minute', priceMicros: 1 },
    ] } };
    const out = resolveRowCost(row, card);
    expect(out.status).toBe('no_line');
    expect(out.costMicros).toBeNull();
  });

  it('rounds fractional micro-pence to an integer', () => {
    const card = { detail: { lines: [
      { dim: 'audio-path', match: { technology: 'voice' }, unit: 'minute', priceMicros: 7 },
    ] } };
    // 10_000ms rounds up to 12 billed seconds = 0.2 min; 7 * 0.2 = 1.4 -> 1
    expect(resolveRowCost(voiceRow({ quantity: 10_000 }), card).costMicros).toBe(1);
  });
});

describe('rates: per-line minimumSeconds', () => {
  // Minimum on the model and audio-path lines only; the token line has none.
  const MIN_CARD = { detail: { lines: [
    { dim: 'audio-path', match: { technology: 'voice', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000, minimumSeconds: 60 },
    { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000, minimumSeconds: 60 },
    { dim: 'model', match: { technology: 'llm', unit: 'output_tokens' }, unit: 'token', priceMicros: 8_000 },
  ] } };
  const byDim = (breakdown) => Object.fromEntries(breakdown.map((b) => [b.dim, b]));

  it('bills a sub-minute row at the minimum on each line that sets it', () => {
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ quantity: 20_000 }), MIN_CARD);
    // 20 s → 1 minute on both lines: 500_000 + 6_000_000.
    expect(costMicros).toBe(6_500_000);
    for (const b of breakdown) {
      expect(b.quantity).toBe(1);
      expect(b).toMatchObject({ minimumSeconds: 60, minimumApplied: true });
    }
  });

  it('a row exactly at the minimum bills the minimum, minimumApplied false', () => {
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ quantity: 60_000 }), MIN_CARD);
    expect(costMicros).toBe(6_500_000);
    expect(byDim(breakdown).model).toMatchObject({ quantity: 1, minimumSeconds: 60, minimumApplied: false });
  });

  it('above the minimum, bills in 6-second increments as before', () => {
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ quantity: 61_000 }), MIN_CARD);
    // 61 s → 66 s = 1.1 min, same as a line with no minimum.
    expect(costMicros).toBe(7_150_000);
    expect(byDim(breakdown).model.quantity).toBeCloseTo(1.1);
    expect(byDim(breakdown).model.minimumApplied).toBe(false);
  });

  it('a zero-duration row still bills nothing', () => {
    const { costMicros, status, breakdown } = resolveRowCost(voiceRow({ quantity: 0 }), MIN_CARD);
    expect(status).toBe('matched');
    expect(costMicros).toBe(0);
    for (const b of breakdown) expect(b).toMatchObject({ quantity: 0, costMicros: 0, minimumApplied: false });
  });

  it('a line without the field is unchanged: no minimum and no extra breakdown keys', () => {
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ quantity: 20_000 }), ULTRAVOX_CARD);
    // 20 s rounds to 24 s = 0.4 min: 0.4 × (500_000 + 6_000_000).
    expect(costMicros).toBe(2_600_000);
    for (const b of breakdown) {
      expect(b.quantity).toBeCloseTo(0.4);
      expect(b).not.toHaveProperty('minimumSeconds');
      expect(b).not.toHaveProperty('minimumApplied');
    }
  });

  it('only lines that set it get the minimum (token line on the same card has none)', () => {
    const row = { technology: 'llm', provider: 'openai', detail: 'openai/gpt-4o', unit: 'output_tokens', quantity: 10 };
    const { costMicros, breakdown } = resolveRowCost(row, MIN_CARD);
    expect(costMicros).toBe(80_000);
    expect(breakdown[0]).not.toHaveProperty('minimumSeconds');
  });

  it('minimumSeconds: 0 behaves like no minimum', () => {
    const card = { detail: { lines: [
      { dim: 'audio-path', match: { technology: 'voice' }, unit: 'minute', priceMicros: 600_000, minimumSeconds: 0 },
    ] } };
    const { costMicros, breakdown } = resolveRowCost(voiceRow({ quantity: 20_000 }), card);
    expect(costMicros).toBe(240_000); // 0.4 min
    expect(breakdown[0]).toMatchObject({ minimumSeconds: 0, minimumApplied: false });
  });

  it('applies to a seconds-metered row too', () => {
    const card = { detail: { lines: [
      { dim: 'stt', match: { technology: 'stt' }, unit: 'minute', priceMicros: 600_000, minimumSeconds: 30 },
    ] } };
    const row = { technology: 'stt', provider: 'deepgram', unit: 'seconds', quantity: 7 };
    expect(resolveRowCost(row, card).costMicros).toBe(300_000); // 0.5 min
  });

  it('ignores a minimum on a non-minute line written past the validator', () => {
    const card = { detail: { lines: [
      { dim: 'model', match: { technology: 'llm' }, unit: 'token', priceMicros: 1, minimumSeconds: 60 },
    ] } };
    const row = { technology: 'llm', unit: 'output_tokens', quantity: 5 };
    const { costMicros, breakdown } = resolveRowCost(row, card);
    expect(costMicros).toBe(5);
    expect(breakdown[0]).not.toHaveProperty('minimumSeconds');
  });

  it('validateRateLines accepts a non-negative minimum on a minute line only', () => {
    const line = (over) => ({ lines: [{ dim: 'model', match: {}, unit: 'minute', priceMicros: 1, ...over }] });
    expect(validateRateLines(line({}))).toBeNull();
    expect(validateRateLines(line({ minimumSeconds: 60 }))).toBeNull();
    expect(validateRateLines(line({ minimumSeconds: 0 }))).toBeNull();
    expect(validateRateLines(line({ minimumSeconds: null }))).toBeNull();
    expect(validateRateLines(line({ minimumSeconds: -1 }))).toMatch(/non-negative number/);
    expect(validateRateLines(line({ minimumSeconds: '60' }))).toMatch(/non-negative number/);
    expect(validateRateLines(line({ minimumSeconds: Infinity }))).toMatch(/non-negative number/);
    expect(validateRateLines(line({ unit: 'token', minimumSeconds: 60 }))).toMatch(/only valid on a unit 'minute' line/);
    expect(validateRateLines({ lines: [{ dim: 'destination', tariff: 'uk', minimumSeconds: 60 }] }))
      .toMatch(/only valid on a unit 'minute' line/);
  });
});

describe('rates: resolveOrgRateName (temporal)', () => {
  const hist = [
    { name: 'launch', startDate: '2026-01-01T00:00:00Z' },
    { name: 'q2', startDate: '2026-04-01T00:00:00Z' },
  ];
  it('picks the entry with the greatest startDate <= billedAt', () => {
    expect(resolveOrgRateName({ rateHistory: hist }, new Date('2026-02-15T00:00:00Z'))).toBe('launch');
    expect(resolveOrgRateName({ rateHistory: hist }, new Date('2026-05-01T00:00:00Z'))).toBe('q2');
  });
  it('returns null before any assignment / when untracked', () => {
    expect(resolveOrgRateName({ rateHistory: hist }, new Date('2025-12-01T00:00:00Z'))).toBeNull();
    expect(resolveOrgRateName({}, new Date())).toBeNull();
  });
});

describe('rates: settle + resolveRateCard + costUsageRow (DB-backed)', () => {
  const PREFIX = `rate-test-${randomUUID()}-`;
  let orgId, userId, agentId, instanceId;

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;
    orgId = randomUUID();
    userId = randomUUID();
    agentId = randomUUID();
    instanceId = randomUUID();
    await Organisation.create({ id: orgId, name: 'Rates Org' });
    await User.create({
      id: userId, name: 'Rates User', email: `rate-${userId}@example.com`,
      emailVerified: true, phone: '', phoneVerified: false, picture: '', role: 'owner', organisationId: orgId,
    });
    await Agent.create(
      { id: agentId, name: 'Rates Agent', modelName: 'livekit:ultravox/ultravox-v0.6', userId, organisationId: orgId },
      { validate: false },
    );
    await Instance.create({ id: instanceId, agentId, type: 'livekit', userId, organisationId: orgId });
  }, 30000);

  afterEach(async () => {
    await UsageRecord.destroy({ where: { organisationId: orgId } });
    await RateCard.destroy({ where: { name: { [Op.like]: `${PREFIX}%` } } });
    await Organisation.update({ rateHistory: null, balance: null }, { where: { id: orgId } });
    await User.update({ rateHistory: null }, { where: { id: userId } });
  });

  afterAll(async () => {
    await UsageRecord.destroy({ where: { organisationId: orgId } });
    await RateCard.destroy({ where: { name: { [Op.like]: `${PREFIX}%` } } });
    await Organisation.destroy({ where: { id: orgId } });
    await teardownRealDatabase();
  }, 30000);

  const mkRow = (over = {}) => UsageRecord.create({
    sessionId: randomUUID(), meterKey: randomUUID(), organisationId: orgId, userId,
    technology: 'voice', provider: 'livekit', detail: 'livekit:ultravox/ultravox-v0.6',
    unit: 'milliseconds', media: 'webrtc', quantity: 60_000, finalised: true, ...over,
  });

  it('resolveRateCard picks the card whose [start,end) covers billedAt', async () => {
    const name = `${PREFIX}eff`;
    await RateCard.create({ name, startDate: new Date('2026-01-01Z'), endDate: new Date('2026-04-01Z') });
    await RateCard.create({ name, startDate: new Date('2026-04-01Z') }); // open
    expect((await resolveRateCard(name, new Date('2026-02-01Z'), { RateCard })).endDate).toBeTruthy();
    expect((await resolveRateCard(name, new Date('2026-06-01Z'), { RateCard })).endDate).toBeNull();
    expect(await resolveRateCard(name, new Date('2025-06-01Z'), { RateCard })).toBeNull();
  });

  it('settle decrements balance by the delta and is idempotent on re-run', async () => {
    await Organisation.update({ balance: 10_000_000 }, { where: { id: orgId } });
    const org = await Organisation.findByPk(orgId);
    const row = await mkRow({ costMicros: 6_500_000, appliedCostMicros: 0 });

    await settle(row, org);
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(3_500_000);
    expect(Number((await row.reload()).appliedCostMicros)).toBe(6_500_000);

    // Re-run with the SAME cost is a no-op (delta 0).
    await settle(row, await Organisation.findByPk(orgId));
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(3_500_000);
  });

  it('settle applies only the difference on a re-cost (convergent)', async () => {
    await Organisation.update({ balance: 10_000_000 }, { where: { id: orgId } });
    const row = await mkRow({ costMicros: 6_500_000, appliedCostMicros: 0 });
    await settle(row, await Organisation.findByPk(orgId));
    // Re-cost lower: balance should be refunded the difference.
    await row.update({ costMicros: 4_000_000 });
    await settle(row, await Organisation.findByPk(orgId));
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(6_000_000); // 10M - 4M
    expect(Number((await row.reload()).appliedCostMicros)).toBe(4_000_000);
  });

  it('settle is a no-op when balance is untracked (null)', async () => {
    const org = await Organisation.findByPk(orgId); // balance null
    const row = await mkRow({ costMicros: 6_500_000 });
    await settle(row, org);
    expect((await Organisation.findByPk(orgId)).balance).toBeNull();
    expect(Number((await row.reload()).appliedCostMicros)).toBe(0);
  });

  it('costUsageRow: stamps cost + breakdown, sets matched, decrements balance', async () => {
    const name = `${PREFIX}live`;
    await RateCard.create({
      name, startDate: new Date('2026-01-01Z'),
      detail: { lines: [
        { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 },
        { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000 },
      ] },
    });
    await Organisation.update(
      { rateHistory: [{ name, startDate: '2026-01-01T00:00:00Z' }], balance: 20_000_000 },
      { where: { id: orgId } },
    );
    const call = await Call.create({
      instanceId, agentId, organisationId: orgId, userId, callerId: 'WebRTC', calledId: 'WebRTC',
      platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6',
    });
    await call.update({ startedAt: new Date('2026-02-01T12:00:00Z') });
    const row = await mkRow({ callId: call.id, quantity: 60_000 });

    await costUsageRow(row);
    const fresh = await row.reload();
    expect(fresh.costStatus).toBe('matched');
    expect(Number(fresh.costMicros)).toBe(6_500_000);
    expect(fresh.rateName).toBe(name);
    expect(new Date(fresh.billedAt).toISOString()).toBe('2026-02-01T12:00:00.000Z');
    expect(fresh.metadata.costBreakdown).toHaveLength(2);
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(13_500_000);
  });

  it('costUsageRow: no assigned rate -> costStatus no_rate, cost null, billedAt stamped', async () => {
    const call = await Call.create({
      instanceId, agentId, organisationId: orgId, userId, callerId: 'WebRTC', calledId: 'WebRTC',
      platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6',
    });
    await call.update({ startedAt: new Date('2026-03-01T09:00:00Z') });
    const row = await mkRow({ callId: call.id });
    await costUsageRow(row);
    const fresh = await row.reload();
    expect(fresh.costStatus).toBe('no_rate');
    expect(fresh.costMicros).toBeNull();
    expect(fresh.billedAt).toBeTruthy();
  });

  it('costUsageRow: a per-user rate override wins over the org rate', async () => {
    const orgCard = `${PREFIX}org`;
    const userCard = `${PREFIX}user`;
    const line = (priceMicros) => ({ lines: [{ dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros }] });
    await RateCard.create({ name: orgCard, startDate: new Date('2026-01-01Z'), detail: line(100_000) });
    await RateCard.create({ name: userCard, startDate: new Date('2026-01-01Z'), detail: line(999_000) });
    await Organisation.update({ rateHistory: [{ name: orgCard, startDate: '2026-01-01T00:00:00Z' }], balance: 50_000_000 }, { where: { id: orgId } });
    await User.update({ rateHistory: [{ name: userCard, startDate: '2026-01-01T00:00:00Z' }] }, { where: { id: userId } });
    const call = await Call.create({ instanceId, agentId, organisationId: orgId, userId, callerId: 'WebRTC', calledId: 'WebRTC', platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6' });
    await call.update({ startedAt: new Date('2026-02-01T12:00:00Z') });
    const row = await mkRow({ callId: call.id, quantity: 60_000 });

    await costUsageRow(row);
    const fresh = await row.reload();
    expect(fresh.rateName).toBe(userCard);       // the user override won over the org
    expect(Number(fresh.costMicros)).toBe(999_000);
    // …and the ORG's balance is what gets settled (per-user pricing, org wallet).
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(50_000_000 - 999_000);
  });

  // --- cost-at-finalisation WIRING (the triggers, not just the engine) ---

  const assignRate = async (name, lines, balance) => {
    await RateCard.create({ name, startDate: new Date('2026-01-01Z'), detail: { lines } });
    await Organisation.update(
      { rateHistory: [{ name, startDate: '2026-01-01T00:00:00Z' }], balance },
      { where: { id: orgId } },
    );
  };

  it('Call.end() costs the voice row end-to-end and decrements balance', async () => {
    const name = `${PREFIX}e2e`;
    await assignRate(name, [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'telephony' }, unit: 'minute', priceMicros: 1_000_000 },
      { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000 },
    ], 50_000_000);
    const call = await Call.create({
      instanceId, agentId, organisationId: orgId, userId, callerId: '441234567890', calledId: '447700900000',
      platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6',
    });
    // Deterministic 60s duration: without an explicit endedAt, end() stamps
    // `new Date()` itself, so every ms between the two clock reads leaks into
    // the costed duration (7M µp/min ≈ 117 µp/ms) — a CI-speed-dependent flake.
    const startedAt = new Date(Date.now() - 60_000);
    call.startedAt = startedAt; // 1 minute
    await call.end(undefined, { endedAt: new Date(startedAt.valueOf() + 60_000) });

    const row = await UsageRecord.findOne({ where: { callId: call.id, technology: 'voice' } });
    expect(row.costStatus).toBe('matched');
    expect(row.media).toBe('telephony');
    expect(Number(row.costMicros)).toBe(7_000_000); // telephony 1M + Ultravox 6M
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(43_000_000);
  });

  // Subagent rows (GPT-Live client delegation, `subagent` functions) have no end
  // signal of their own: before Call.end() finalised them they stayed provisional.
  describe('subagent token rows on a call', () => {
    const haiku = (unit, priceMicros) => (
      { dim: 'model', match: { technology: 'llm', provider: 'anthropic', detail: 'claude-haiku-4-5', unit }, unit: 'token', priceMicros }
    );
    const LINES = [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'telephony' }, unit: 'minute', priceMicros: 1_000_000 },
      { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000 },
      haiku('input_tokens', 1_000), haiku('output_tokens', 5_000), haiku('cache_read_tokens', 100),
    ];
    let delegateId;
    const delegation = (tokens) => [{ agentId: delegateId, provider: 'anthropic', model: 'claude-haiku-4-5', ...tokens }];
    const llmRows = (callId) => UsageRecord.findAll({ where: { callId, technology: 'llm' }, order: [['unit', 'ASC']] });
    const balance = async () => Number((await Organisation.findByPk(orgId)).balance);

    beforeAll(async () => {
      delegateId = randomUUID();
      await Agent.create(
        { id: delegateId, name: 'Delegate', modelName: 'text:anthropic/claude-haiku-4-5', userId, organisationId: orgId },
        { validate: false },
      );
    });

    // A one-minute phone call that started 60 s ago, on a card with a later version
    // starting 30 s ago that doubles the input price. Rows must take the first version.
    const startCall = async (name) => {
      await assignRate(name, LINES, 50_000_000);
      await RateCard.create({
        name, startDate: new Date(Date.now() - 30_000),
        detail: { lines: [...LINES.slice(0, 2), haiku('input_tokens', 2_000), ...LINES.slice(3)] },
      });
      const call = await Call.create({
        instanceId, agentId, organisationId: orgId, userId, callerId: '441234567890', calledId: '447700900000',
        platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6',
      });
      const startedAt = new Date(Date.now() - 60_000);
      await call.update({ startedAt });
      return { call, startedAt, endedAt: new Date(startedAt.valueOf() + 60_000) };
    };

    it('Call.end() finalises and prices them on the card in force at the call start', async () => {
      const { call, startedAt, endedAt } = await startCall(`${PREFIX}sub-end`);
      await recordCallSubagentUsage({ callId: call.id, organisationId: orgId, usage: delegation({ inputTokens: 3_000, outputTokens: 250 }) });
      for (const r of await llmRows(call.id)) {
        expect(r).toMatchObject({ sessionId: call.id, agentId: delegateId, finalised: false, costStatus: null });
      }

      await call.end(undefined, { endedAt });
      const rows = await llmRows(call.id);
      expect(rows.map((r) => [r.unit, r.finalised, r.costStatus, Number(r.costMicros)])).toEqual([
        ['input_tokens', true, 'matched', 3_000_000], ['output_tokens', true, 'matched', 1_250_000],
      ]);
      for (const r of rows) expect(new Date(r.billedAt).valueOf()).toBe(startedAt.valueOf());
      expect(await balance()).toBe(50_000_000 - 7_000_000 - 4_250_000);
    });

    it('a delegation that finishes after Call.end() is priced, and only the difference is settled', async () => {
      const { call, startedAt, endedAt } = await startCall(`${PREFIX}sub-late`);
      await recordCallSubagentUsage({ callId: call.id, organisationId: orgId, usage: delegation({ inputTokens: 3_000, outputTokens: 250 }) });
      await call.end(undefined, { endedAt });
      expect(await balance()).toBe(50_000_000 - 7_000_000 - 4_250_000);

      // Adds to the two priced rows, and brings a unit the call has no row for yet.
      await recordCallSubagentUsage({
        callId: call.id, organisationId: orgId, usage: delegation({ inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 500 }),
      });
      const rows = await llmRows(call.id);
      expect(rows.map((r) => [r.unit, Number(r.quantity), r.finalised, r.costStatus, Number(r.costMicros), Number(r.appliedCostMicros)])).toEqual([
        ['cache_read_tokens', 500, true, 'matched', 50_000, 50_000],
        ['input_tokens', 4_000, true, 'matched', 4_000_000, 4_000_000],
        ['output_tokens', 350, true, 'matched', 1_750_000, 1_750_000],
      ]);
      for (const r of rows) expect(new Date(r.billedAt).valueOf()).toBe(startedAt.valueOf());
      expect(await balance()).toBe(50_000_000 - 7_000_000 - 5_800_000);

      // Ending the call again moves nothing.
      await call.end(undefined, { endedAt });
      expect(await balance()).toBe(50_000_000 - 7_000_000 - 5_800_000);
    });

    it('two finalisers at once price each row once', async () => {
      const { call } = await startCall(`${PREFIX}sub-race`);
      await recordCallSubagentUsage({ callId: call.id, organisationId: orgId, usage: delegation({ inputTokens: 3_000, outputTokens: 250 }) });
      const counts = await Promise.all([finaliseCallUsage(call.id), finaliseCallUsage(call.id)]);
      expect(counts[0] + counts[1]).toBe(2);
      expect(await balance()).toBe(50_000_000 - 4_250_000);
    });

    it('without a callId the invocation is its own session and is priced at once', async () => {
      await assignRate(`${PREFIX}sub-nocall`, LINES, 50_000_000);
      await recordCallSubagentUsage({ organisationId: orgId, usage: delegation({ inputTokens: 3_000, outputTokens: 250 }) });
      const rows = await UsageRecord.findAll({ where: { organisationId: orgId, technology: 'llm' }, order: [['unit', 'ASC']] });
      expect(rows.map((r) => [r.unit, r.callId, r.finalised, r.costStatus, Number(r.costMicros)])).toEqual([
        ['input_tokens', null, true, 'matched', 3_000_000], ['output_tokens', null, true, 'matched', 1_250_000],
      ]);
      expect(rows[0].sessionId).toBe(rows[1].sessionId);
      expect(await balance()).toBe(50_000_000 - 4_250_000);
    });
  });

  it('RateCard is immutable once referenced; cosmetic edits + unreferenced cards are free', async () => {
    const startDate = new Date('2026-01-01Z');
    await RateCard.create({ name: `${PREFIX}imm`, startDate, detail: { lines: [] } });
    await RateCard.create({ name: `${PREFIX}free`, startDate, detail: { lines: [] } });
    // A costed usage row pins the referenced card (rateName + rateCardStart).
    await mkRow({ rateName: `${PREFIX}imm`, rateCardStart: startDate, costMicros: 1, costStatus: 'matched' });

    // Each fetch is a fresh instance (clean changed-state), as a real API request is.
    const imm = () => RateCard.findOne({ where: { name: `${PREFIX}imm` } });
    const free = () => RateCard.findOne({ where: { name: `${PREFIX}free` } });

    await expect((await imm()).update({ detail: { lines: [{ dim: 'model', match: {}, unit: 'minute', priceMicros: 1 }] } }))
      .rejects.toThrow(/immutable once referenced/);
    await expect((await imm()).update({ startDate: new Date('2026-02-01Z') })).rejects.toThrow(/immutable/);
    // Cosmetic edit on the referenced card is allowed.
    await expect((await imm()).update({ description: 'note' })).resolves.toBeTruthy();
    // The unreferenced card can have its pricing edited freely.
    await expect((await free()).update({ detail: { lines: [{ dim: 'model', match: {}, unit: 'minute', priceMicros: 5 }] } }))
      .resolves.toBeTruthy();
  });

  it('finaliseSession costs the session’s finalised text rows', async () => {
    const name = `${PREFIX}text`;
    await assignRate(name, [
      { dim: 'model', match: { technology: 'llm', provider: 'anthropic', detail: 'claude-opus-4-8', unit: 'output_tokens' }, unit: 'token', priceMicros: 4_000 },
    ], 20_000_000);
    const sessionId = randomUUID();
    // A provisional (un-finalised) increment row — not costed until the session ends.
    await recordUsage({
      sessionId, organisationId: orgId, userId,
      technology: 'llm', provider: 'anthropic', detail: 'claude-opus-4-8', unit: 'output_tokens',
      quantity: 1000, mode: 'increment', finalised: false,
      metadata: { startedAt: '2026-02-01T00:00:00Z' },
    });
    const before = await UsageRecord.findOne({ where: { sessionId } });
    expect(before.costStatus).toBeNull(); // not costed while provisional

    await finaliseSession(sessionId);
    const after = await UsageRecord.findOne({ where: { sessionId } });
    expect(after.finalised).toBe(true);
    expect(after.costStatus).toBe('matched');
    expect(Number(after.costMicros)).toBe(4_000_000); // 1000 tokens * 4_000
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(16_000_000);
  });

  it('sweepUncostedRows backfills uncosted + re-costs no_rate, leaving matched frozen', async () => {
    const name = `${PREFIX}sweep`;
    await assignRate(name, [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 },
      { dim: 'model', match: { technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' }, unit: 'minute', priceMicros: 6_000_000 },
    ], 100_000_000);
    const call = await Call.create({
      instanceId, agentId, organisationId: orgId, userId, callerId: 'WebRTC', calledId: 'WebRTC',
      platform: 'livekit', modelName: 'livekit:ultravox/ultravox-v0.6',
    });
    await call.update({ startedAt: new Date('2026-02-01T12:00:00Z') });

    const uncosted = await mkRow({ callId: call.id, quantity: 60_000 });                                  // costStatus null
    const noRate = await mkRow({ callId: call.id, quantity: 60_000, costStatus: 'no_rate' });             // pre-rate
    const frozen = await mkRow({ callId: call.id, quantity: 60_000, costStatus: 'matched', costMicros: 123, appliedCostMicros: 123 });

    const res = await sweepUncostedRows();
    expect(res.costed).toBeGreaterThanOrEqual(2);
    expect((await uncosted.reload()).costStatus).toBe('matched');
    expect((await noRate.reload()).costStatus).toBe('matched');
    expect(Number((await frozen.reload()).costMicros)).toBe(123); // untouched (not scanned)
    // 100M - 6.5M (uncosted) - 6.5M (no_rate) = 87M; the frozen row was never settled here.
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(87_000_000);
  });

  // The gap that made the documented backstop not one. lib/text-chat.js
  // `teardown` says a process exit inside the re-attach grace is "covered by the
  // nightly uncosted-row sweep" — but the sweep only ever selected `finalised:
  // true`, and a session that dies before teardown never sets it. Those meters
  // were therefore invisible to the one thing that was supposed to catch them,
  // and sat on the customer's usage screen counted as "not priced" forever.
  it('sweep finalises meters abandoned by a session that never tore down, then costs them', async () => {
    const name = `${PREFIX}stale`;
    await assignRate(name, [
      { dim: 'model', match: { technology: 'llm', provider: 'openai', detail: 'gpt-5.6-terra', unit: 'output_tokens' }, unit: 'token', priceMicros: 2_000 },
    ], 50_000_000);
    const stale = await mkRow({
      technology: 'llm', provider: 'openai', detail: 'gpt-5.6-terra', unit: 'output_tokens',
      media: null, quantity: 1_000, finalised: false,
      metadata: { startedAt: '2026-02-01T00:00:00Z' },
    });
    // Age it past the staleness window the way time would. Raw SQL because
    // Sequelize owns updatedAt and will not let a model write move it.
    await UsageRecord.sequelize.query(
      'UPDATE usage_records SET updated_at = :ts WHERE id = :id',
      { replacements: { ts: new Date(Date.now() - (STALE_SESSION_HOURS + 1) * 3600_000), id: stale.id } },
    );

    const res = await sweepUncostedRows();
    expect(res.finalised).toBeGreaterThanOrEqual(1);
    const after = await stale.reload();
    expect(after.finalised).toBe(true);
    expect(after.costStatus).toBe('matched');
    expect(Number(after.costMicros)).toBe(2_000_000);
  });

  // The other half of the same guarantee: a session that is still running must
  // NOT be finalised early. A `matched` row is never re-costed, so finalising a
  // live meter would freeze an under-count and every later token would be
  // metered but never charged.
  it('sweep leaves a still-active session alone', async () => {
    const fresh = await mkRow({
      technology: 'llm', provider: 'openai', detail: 'gpt-5.6-terra', unit: 'output_tokens',
      media: null, quantity: 500, finalised: false,
    });
    expect(await finaliseStaleSessions()).toBe(0);
    expect((await fresh.reload()).finalised).toBe(false);
  });

  // A row that metered against a user but no organisation belongs to nobody: it
  // can never resolve a rate history, never appears on the owning org's usage
  // screen, and never reaches a balance. The user is the attribution.
  it('sweep re-attributes an orphaned row from its user, then rates it', async () => {
    const name = `${PREFIX}orphan`;
    await assignRate(name, [
      { dim: 'model', match: { technology: 'llm', provider: 'openai', detail: 'gpt-5.6-terra', unit: 'output_tokens' }, unit: 'token', priceMicros: 1_000 },
    ], 50_000_000);
    const orphan = await UsageRecord.create({
      sessionId: randomUUID(), meterKey: randomUUID(), organisationId: null, userId,
      technology: 'llm', provider: 'openai', detail: 'gpt-5.6-terra', unit: 'output_tokens',
      quantity: 100, finalised: true, metadata: { startedAt: '2026-02-01T00:00:00Z' },
    });
    expect(await attributeOrphanRow(orphan)).toBe(true);
    expect((await orphan.reload()).organisationId).toBe(orgId);
    await costUsageRow(orphan);
    expect((await orphan.reload()).costStatus).toBe('matched');
  });

  // A backfill that will settle real money has to be previewable first.
  it('dryRun reports what the sweep would do and writes nothing', async () => {
    const name = `${PREFIX}dry`;
    await assignRate(name, [
      { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 },
    ], 100_000_000);
    const row = await mkRow({ metadata: { startedAt: '2026-02-01T00:00:00Z' } });

    const res = await sweepUncostedRows({ dryRun: true });
    expect(res.byStatus.matched).toBeGreaterThanOrEqual(1);
    const after = await row.reload();
    expect(after.costStatus).toBeNull();
    expect(after.costMicros).toBeNull();
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(100_000_000); // untouched

    // …and the preview agrees with what the real sweep then does.
    const preview = await previewRowCost(row);
    await costUsageRow(row);
    expect((await row.reload()).costStatus).toBe(preview.status);
    expect(Number((await row.reload()).costMicros)).toBe(preview.costMicros);
  });

  const WEBRTC_LINE = { dim: 'audio-path', match: { technology: 'voice', provider: 'livekit', media: 'webrtc' }, unit: 'minute', priceMicros: 500_000 };

  // Walks every page the way a caller does: the next page starts after lastId.
  const sweepAll = async (opts) => {
    const total = { scanned: 0, costed: 0, costMicros: 0, finalised: 0, attributed: 0, pages: 0 };
    let afterId;
    for (;;) {
      const page = await sweepUncostedRows({ ...opts, afterId });
      for (const k of ['scanned', 'costed', 'costMicros', 'finalised', 'attributed']) total[k] += page[k];
      total.pages += 1;
      afterId = page.lastId;
      if (page.done) return total;
    }
  };

  // Rows that can never be priced stay unpriced and come first in id order.
  // Before the cursor, a page full of them was read again on every call, so
  // the sweep never reached a row it could price.
  it('the cursor walks past rows that can never be priced', async () => {
    await assignRate(`${PREFIX}cursor`, [WEBRTC_LINE], null);
    const stuck = [];
    for (let i = 0; i < 5; i += 1) {
      stuck.push(await mkRow({ billedAt: new Date('2025-06-01T00:00:00Z'), costStatus: 'no_rate' }));
    }
    const priceable = await mkRow({ billedAt: new Date('2026-02-01T00:00:00Z'), costStatus: 'no_rate' });

    const first = await sweepUncostedRows({ organisationId: orgId, limit: 3 });
    expect(first).toMatchObject({ scanned: 3, costed: 0, done: false, lastId: String(stuck[2].id) });

    const total = await sweepAll({ organisationId: orgId, limit: 3 });
    expect(total).toMatchObject({ scanned: 6, costed: 1, costMicros: 500_000 });
    expect((await priceable.reload()).costStatus).toBe('matched');
    for (const r of stuck) expect((await r.reload()).costStatus).toBe('no_rate');
  });

  it('since, until and organisationId limit what the sweep reads', async () => {
    const name = `${PREFIX}scope`;
    await assignRate(name, [WEBRTC_LINE], null);
    const otherOrgId = randomUUID();
    await Organisation.create({ id: otherOrgId, name: 'Rates Other Org', rateHistory: [{ name, startDate: '2026-01-01T00:00:00Z' }] });
    try {
      const inside = await mkRow({ billedAt: new Date('2026-02-10T00:00:00Z') });
      const before = await mkRow({ billedAt: new Date('2026-01-31T23:59:59Z') });
      const atUntil = await mkRow({ billedAt: new Date('2026-03-01T00:00:00Z') });
      const orphan = await mkRow({ organisationId: null, billedAt: new Date('2026-02-11T00:00:00Z') });
      const other = await mkRow({ organisationId: otherOrgId, userId: null, billedAt: new Date('2026-02-10T00:00:00Z') });

      const res = await sweepUncostedRows({
        organisationId: orgId, since: '2026-02-01T00:00:00Z', until: '2026-03-01T00:00:00Z',
      });
      expect(res).toMatchObject({ scanned: 2, costed: 2, costMicros: 1_000_000, attributed: 1, done: true });
      expect((await inside.reload()).costStatus).toBe('matched');
      expect(await orphan.reload()).toMatchObject({ costStatus: 'matched', organisationId: orgId });
      expect((await before.reload()).costStatus).toBeNull();
      expect((await atUntil.reload()).costStatus).toBeNull();
      expect((await other.reload()).costStatus).toBeNull();
    } finally {
      await UsageRecord.destroy({ where: { organisationId: otherOrgId } });
      await Organisation.destroy({ where: { id: otherOrgId } });
    }
  });

  it('a dry run walks every page, totals the cost it would write and writes nothing', async () => {
    await assignRate(`${PREFIX}drywalk`, [WEBRTC_LINE], 10_000_000);
    const rows = [];
    for (let i = 0; i < 4; i += 1) rows.push(await mkRow({ billedAt: new Date('2026-02-01T00:00:00Z') }));

    const total = await sweepAll({ organisationId: orgId, limit: 3, dryRun: true });
    expect(total).toMatchObject({ scanned: 4, costed: 4, costMicros: 2_000_000, pages: 2 });
    for (const r of rows) expect((await r.reload()).costStatus).toBeNull();
    expect(Number((await Organisation.findByPk(orgId)).balance)).toBe(10_000_000);
  });

  it('abandoned meters in scope are finalised then priced; a dry run only counts them', async () => {
    await assignRate(`${PREFIX}stalescope`, [WEBRTC_LINE], null);
    const stale = await mkRow({ finalised: false, billedAt: new Date('2026-02-01T00:00:00Z') });
    const live = await mkRow({ finalised: false, billedAt: new Date('2026-02-01T00:00:00Z') });
    await UsageRecord.sequelize.query(
      'UPDATE usage_records SET updated_at = :ts WHERE id = :id',
      { replacements: { ts: new Date(Date.now() - (STALE_SESSION_HOURS + 1) * 3600_000), id: stale.id } },
    );

    const dry = await sweepUncostedRows({ organisationId: orgId, dryRun: true });
    expect(dry).toMatchObject({ scanned: 1, finalised: 1, costed: 1 });
    expect((await stale.reload()).finalised).toBe(false);

    const real = await sweepUncostedRows({ organisationId: orgId });
    expect(real).toMatchObject({ scanned: 1, finalised: 1, costed: 1 });
    expect(await stale.reload()).toMatchObject({ finalised: true, costStatus: 'matched' });
    expect(await live.reload()).toMatchObject({ finalised: false, costStatus: null });
  });
});
