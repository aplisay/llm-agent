import { setupRealDatabase, teardownRealDatabase, databaseStarted } from './setup/database-test-wrapper.js';
import { buildRateComponents, BRIDGE_STT_ENGINES, STT_ENGINES, TTS_ENGINES, BUNDLED_TTS_PROVIDERS } from '../lib/rate-components.js';
import { resolveRowCost } from '../lib/rates.js';

// Phase-3 catalogue: the priceable-component roster /api/rate-components advertises,
// and a check that its match templates actually resolve through the Phase-2 engine
// (so the UI pre-creates lines that really price rows). buildRateComponents +
// resolveRowCost are pure; the DB lifecycle is only here because importing
// lib/rates.js initialises the shared database module.

beforeAll(async () => { await setupRealDatabase(); await databaseStarted; }, 30000);
afterAll(async () => { await teardownRealDatabase(); }, 30000);

const implementations = [
  { name: 'livekit', description: 'Livekit', hasWebRTC: true, hasTelephony: true },
  { name: 'jambonz', description: 'Jambonz', hasWebRTC: false, hasTelephony: true },
  { name: 'text', description: 'Text', hasWebRTC: false, hasTelephony: false }, // omitted (no transport)
];
const models = [
  { name: 'livekit:ultravox/ultravox-v0.6', description: 'Ultravox' },
  { name: 'livekit:openai/gpt-4o', description: 'GPT-4o' },
  { name: 'pipecat:xai/grok-voice-think-fast-2.0', description: 'Grok Voice' },
  { name: 'pipecat:elevenlabs/gemini-2.5-flash', description: 'ElevenLabs Agents' },
];

describe('rate-components catalogue', () => {
  const comps = buildRateComponents({ implementations, models });
  const byKey = (k) => comps.find((c) => c.key === k);

  it('audio-path = handler × media; transport-less handler omitted; bridged sentinel present', () => {
    expect(byKey('audio-path:livekit:webrtc').match).toEqual({ technology: 'voice', provider: 'livekit', media: 'webrtc' });
    expect(byKey('audio-path:livekit:telephony')).toBeTruthy();
    expect(byKey('audio-path:jambonz:webrtc')).toBeUndefined(); // jambonz has no webrtc
    expect(byKey('audio-path:jambonz:telephony')).toBeTruthy();
    expect(byKey('audio-path:bridged-call')).toBeTruthy();
    expect(comps.some((c) => c.label === 'Text')).toBe(false);
  });

  it('Ultravox model is minute-billed on the voice detail; others token-billed on llm rows', () => {
    const uv = byKey('model:livekit:ultravox/ultravox-v0.6');
    expect(uv.units).toEqual(['minute']);
    expect(uv.match).toEqual({ technology: 'voice', detail: 'livekit:ultravox/ultravox-v0.6' });
    const gpt = byKey('model:livekit:openai/gpt-4o');
    expect(gpt.units).toEqual(['token']);
    expect(gpt.match).toEqual({ technology: 'llm', provider: 'openai', detail: 'openai/gpt-4o', unit: 'output_tokens' });
    // The Grok voice model bills per minute of audio too (docs/grok.md).
    const grok = byKey('model:pipecat:xai/grok-voice-think-fast-2.0');
    expect(grok.units).toEqual(['minute']);
    expect(grok.match).toEqual({ technology: 'voice', detail: 'pipecat:xai/grok-voice-think-fast-2.0' });
    // An ElevenLabs Agents row is a per-minute conversation (docs/elevenlabs-agents.md).
    const el = byKey('model:pipecat:elevenlabs/gemini-2.5-flash');
    expect(el.units).toEqual(['minute']);
    expect(el.match).toEqual({ technology: 'voice', detail: 'pipecat:elevenlabs/gemini-2.5-flash' });
  });

  it('advertises tts/stt engines with their billing units', () => {
    expect(comps.filter((c) => c.dim === 'tts' && !c.bundled).map((c) => c.match.provider).sort())
      .toEqual([...TTS_ENGINES].sort());
    expect(byKey('tts:elevenlabs').units).toEqual(['character', 'minute']);
    expect(byKey('stt:deepgram').units).toEqual(['minute', 'character']);
    // Every STT engine either worker can be pointed at, primary or auxiliary.
    expect(comps.filter((c) => c.key.startsWith('stt:')).map((c) => c.match.provider).sort()).toEqual([...STT_ENGINES].sort());
  });

  // A managed realtime bundle still meters the speech it synthesises, but that
  // audio is already paid for by the model's per-minute line. Advertising the
  // component is what lets a card carry an explicit ZERO for it — without one
  // the rows match nothing and sit on the customer's usage screen as minutes of
  // TTS marked "not priced", beside the call that already charged for them.
  it('advertises bundled realtime speech as a zero-priceable tts component', () => {
    // The Pipecat worker attributes a realtime model's own speech to the
    // model's vendor; Gemini Live is absent because google is also a TTS engine.
    expect([...BUNDLED_TTS_PROVIDERS].sort()).toEqual(['openai', 'ultravox', 'xai']);
    for (const provider of BUNDLED_TTS_PROVIDERS) {
      const c = byKey(`tts:${provider}`);
      expect(c.dim).toBe('tts');
      expect(c.bundled).toBe(true);
      expect(c.match).toEqual({ technology: 'tts', provider });
      // milliseconds is the unit the realtime workers actually emit (audio
      // duration, not characters), so it must be offered first.
      expect(c.units[0]).toBe('minute');
    }
    // A bundled provider is NOT one of the billable engines — listing it there
    // would invite a card that charges twice for the same audio.
    expect(TTS_ENGINES).not.toContain('ultravox');
  });

  it('advertises the auxiliary STT (options.stt.aux) as its own stt-aux component per engine', () => {
    const aux = comps.filter((c) => c.key.startsWith('stt-aux:'));
    expect(aux.map((c) => c.match.provider).sort()).toEqual([...STT_ENGINES].sort());
    expect(byKey('stt-aux:deepgram')).toEqual({
      dim: 'stt', key: 'stt-aux:deepgram', label: 'Auxiliary STT · deepgram',
      match: { technology: 'stt-aux', provider: 'deepgram' }, units: ['minute', 'character'], available: true,
    });
  });

  it('advertises the output audit STT (options.tts.output) as its own stt-output component per engine', () => {
    const out = comps.filter((c) => c.key.startsWith('stt-output:'));
    expect(out.map((c) => c.match.provider).sort()).toEqual([...STT_ENGINES].sort());
    expect(byKey('stt-output:deepgram')).toEqual({
      dim: 'stt', key: 'stt-output:deepgram', label: 'Output audit STT · deepgram',
      match: { technology: 'stt-output', provider: 'deepgram' }, units: ['minute', 'character'], available: true,
    });
    // …and it is priced only by its own line, never by the stt or stt-aux lines.
    const line = (comp, unit, priceMicros) => ({ dim: comp.dim, match: comp.match, unit, priceMicros });
    const row = { technology: 'stt-output', provider: 'deepgram', detail: 'deepgram/nova-3', unit: 'milliseconds', quantity: 60000 };
    const others = { detail: { lines: [line(byKey('stt:deepgram'), 'minute', 100000), line(byKey('stt-aux:deepgram'), 'minute', 70000)] } };
    expect(resolveRowCost(row, others).status).toBe('no_line');
    const own = { detail: { lines: [...others.detail.lines, line(byKey('stt-output:deepgram'), 'minute', 50000)] } };
    expect(resolveRowCost(row, own).costMicros).toBe(50000);
  });

  it('advertises the bridged-segment STT (options.bridgedTransferTranscribe) as its own stt-bridge component per engine', () => {
    const bridge = comps.filter((c) => c.key.startsWith('stt-bridge:'));
    expect(bridge.map((c) => c.match.provider).sort()).toEqual([...BRIDGE_STT_ENGINES].sort());
    // The voiceblender gateway's native providers as well as the agent STT engines.
    expect(BRIDGE_STT_ENGINES).toEqual(expect.arrayContaining([...STT_ENGINES, 'elevenlabs', 'azure']));
    expect(byKey('stt-bridge:elevenlabs')).toEqual({
      dim: 'stt', key: 'stt-bridge:elevenlabs', label: 'Bridged transfer STT · elevenlabs',
      match: { technology: 'stt-bridge', provider: 'elevenlabs' }, units: ['minute', 'character'], available: true,
    });
    // …priced only by its own line, never by the stt or side STT lines.
    const line = (comp, unit, priceMicros) => ({ dim: comp.dim, match: comp.match, unit, priceMicros });
    const row = { technology: 'stt-bridge', provider: 'deepgram', detail: 'deepgram/nova-3', unit: 'milliseconds', quantity: 60000 };
    const others = { detail: { lines: ['stt', 'stt-aux', 'stt-output'].map((t) => line(byKey(`${t}:deepgram`), 'minute', 100000)) } };
    expect(resolveRowCost(row, others).status).toBe('no_line');
    const own = { detail: { lines: [...others.detail.lines, line(byKey('stt-bridge:deepgram'), 'minute', 40000)] } };
    expect(resolveRowCost(row, own).costMicros).toBe(40000);
    // A voiceblender row names the provider only.
    const native = { technology: 'stt-bridge', provider: 'elevenlabs', unit: 'milliseconds', quantity: 60000 };
    const card = { detail: { lines: [line(byKey('stt-bridge:elevenlabs'), 'minute', 30000)] } };
    expect(resolveRowCost(native, card).costMicros).toBe(30000);
  });

  it('an stt-aux row is priced only by an stt-aux line, never by the primary stt line', () => {
    const line = (comp, unit, priceMicros) => ({ dim: comp.dim, match: comp.match, unit, priceMicros });
    const auxRow = { technology: 'stt-aux', provider: 'deepgram', detail: 'deepgram/nova-3', unit: 'milliseconds', quantity: 60000 };
    const primaryOnly = { detail: { lines: [line(byKey('stt:deepgram'), 'minute', 100000)] } };
    expect(resolveRowCost(auxRow, primaryOnly)).toEqual({ costMicros: null, status: 'no_line', breakdown: [] });
    const both = { detail: { lines: [
      line(byKey('stt:deepgram'), 'minute', 100000),
      line(byKey('stt-aux:deepgram'), 'minute', 70000),
    ] } };
    const { costMicros, status, breakdown } = resolveRowCost(auxRow, both);
    expect(status).toBe('matched');
    expect(costMicros).toBe(70000);
    expect(breakdown).toHaveLength(1);
    expect(breakdown[0].match).toEqual({ technology: 'stt-aux', provider: 'deepgram' });
    // …and the primary row is untouched by the aux line.
    const primaryRow = { ...auxRow, technology: 'stt' };
    expect(resolveRowCost(primaryRow, both).costMicros).toBe(100000);
  });

  it('the catalogue match templates resolve a real Ultravox voice row on BOTH dimensions', () => {
    const line = (comp, priceMicros) => ({ dim: comp.dim, match: comp.match, unit: 'minute', priceMicros });
    const card = { detail: { lines: [
      line(byKey('audio-path:livekit:webrtc'), 500000),
      line(byKey('model:livekit:ultravox/ultravox-v0.6'), 6000000),
    ] } };
    const row = { technology: 'voice', provider: 'livekit', detail: 'livekit:ultravox/ultravox-v0.6', unit: 'milliseconds', media: 'webrtc', quantity: 60000 };
    const { costMicros, breakdown } = resolveRowCost(row, card);
    expect(costMicros).toBe(6500000);
    expect(breakdown.map((b) => b.dim).sort()).toEqual(['audio-path', 'model']);
  });
});
