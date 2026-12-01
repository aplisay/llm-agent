/**
 * The priceable-component catalogue (Phase 3) — the env-independent roster that
 * `/api/rate-components` advertises so the rate-card UI pre-creates correct lines.
 *
 * Built from in-tree constants (the handler registry + the metered TTS/STT
 * engines), NOT from live credentialed enumeration — every component is listed
 * regardless of which keys happen to be configured. Each component declares:
 *   - `dim`     the pricing dimension (audio-path | model | tts | stt);
 *   - `match`   the rate-line match TEMPLATE the row will carry (so a line keyed
 *               on it actually resolves — see lib/rates.js resolveRowCost);
 *   - `units`   the billing unit(s) the vendor actually bills on (the UI only
 *               offers a basis that has a live meter).
 *
 * The model dimension is PER-MODEL: a minute-billed managed realtime bundle
 * (Ultravox) is priced on its `voice` row's `detail`; every other model bills per
 * token on its `llm` rows. (A future model billed on BOTH is expressible — emit
 * two components; the schema/UI must not preclude it.)
 *
 * @module lib/rate-components
 */

/** TTS engines and the billing units each can be metered on (characters + audio ms). */
export const TTS_ENGINES = ['elevenlabs', 'cartesia', 'deepgram', 'google', 'neuphonic'];
/**
 * Zero-price native realtime speech under its model vendor so bundled usage settles matched rather than no_line.
 * Exclude google and elevenlabs, whose speech the workers do not meter at all, to avoid matching their paid
 * TTS rates; see docs/realtime-external-tts.md.
 */
export const BUNDLED_TTS_PROVIDERS = ['ultravox', 'openai', 'xai'];
/**
 * STT engines and their metered billing units (audio ms + transcript characters).
 * Every vendor either worker can be pointed at for the primary pipeline STT or the
 * auxiliary STT (options.stt.aux): assemblyai/cartesia via LiveKit Inference,
 * google via the Pipecat worker, deepgram on both.
 */
export const STT_ENGINES = ['deepgram', 'assemblyai', 'cartesia', 'google'];
/**
 * Engines the bridged-segment transcription (options.bridgedTransferTranscribe)
 * can run: the agent's own STT engine on the LiveKit worker and on Pipecat's
 * sipbridge, or the voiceblender gateway's native STT provider (the option's
 * `provider`: elevenlabs, deepgram or azure).
 */
export const BRIDGE_STT_ENGINES = [...STT_ENGINES, 'elevenlabs', 'azure'];

/** Split `<handler>:<vendor>/<model>` into its parts; `detail` is the post-handler id. */
function parseModelName(name) {
  const colon = name.indexOf(':');
  const detail = colon >= 0 ? name.slice(colon + 1) : name;
  const slash = detail.indexOf('/');
  const vendor = slash >= 0 ? detail.slice(0, slash) : detail;
  return { vendor, detail };
}

/**
 * A managed realtime bundle bills per minute on its voice row, not tokens:
 * Ultravox, OpenAI GPT-Live (a per-second session charge; its backend text
 * model is token-billed separately on the delegate's own `llm` rows, see
 * docs/gpt-live.md), the xAI Grok voice model (per minute of audio,
 * docs/grok.md; the token rows it reports stay unpriced) and the ElevenLabs
 * Agents rows (ElevenLabs bills the conversation per minute and passes the
 * LLM through; docs/elevenlabs-agents.md).
 */
export function isMinuteBilledModel(name) {
  return /ultravox|gpt-live|xai\/grok-voice|:elevenlabs\//i.test(name || '');
}

/**
 * Build the priceable-component catalogue.
 *
 * @param {object} opts
 * @param {Array}  opts.implementations handler classes ({ name, description, hasWebRTC, hasTelephony })
 * @param {Array}  opts.models          roster from handlers().models ({ name, description })
 * @returns {Array<object>} components
 */
export function buildRateComponents({ implementations = [], models = [] } = {}) {
  const components = [];

  // audio-path: handler × the media it transports (per minute).
  for (const h of implementations) {
    if (!h?.name || !(h.hasWebRTC || h.hasTelephony)) continue;
    const medias = [...(h.hasWebRTC ? ['webrtc'] : []), ...(h.hasTelephony ? ['telephony'] : [])];
    for (const media of medias) {
      components.push({
        dim: 'audio-path',
        key: `audio-path:${h.name}:${media}`,
        label: `${h.description || h.name} · ${media}`,
        match: { technology: 'voice', provider: h.name, media },
        units: ['minute'],
        available: true,
      });
    }
  }
  // The blind-bridge tail leg is a telephony passthrough priced by its sentinel.
  components.push({
    dim: 'audio-path',
    key: 'audio-path:bridged-call',
    label: 'Bridged telephony tail leg',
    match: { technology: 'voice', detail: 'telephony:bridged-call', media: 'telephony' },
    units: ['minute'],
    available: true,
  });

  // model: per roster model, classified by its real billing basis.
  for (const m of models) {
    if (!m?.name) continue;
    if (isMinuteBilledModel(m.name)) {
      components.push({
        dim: 'model',
        key: `model:${m.name}`,
        label: m.description || m.name,
        model: m.name,
        match: { technology: 'voice', detail: m.name },
        units: ['minute'],
        available: true,
      });
    } else {
      const { vendor, detail } = parseModelName(m.name);
      components.push({
        dim: 'model',
        key: `model:${m.name}`,
        label: m.description || m.name,
        model: m.name,
        match: { technology: 'llm', provider: vendor, detail, unit: 'output_tokens' },
        units: ['token'],
        available: true,
      });
    }
  }

  // tts / stt: per engine, the metered billing units (chars OR time, per engine).
  for (const provider of TTS_ENGINES) {
    components.push({
      dim: 'tts', key: `tts:${provider}`, label: `TTS · ${provider}`,
      match: { technology: 'tts', provider }, units: ['character', 'minute'], available: true,
    });
  }
  // Bundled realtime speech: metered, but already charged by the model's
  // per-minute line. Advertised so a card can zero-price it deliberately.
  for (const provider of BUNDLED_TTS_PROVIDERS) {
    components.push({
      dim: 'tts', key: `tts:${provider}`, label: `TTS · ${provider} (bundled in the model minute)`,
      match: { technology: 'tts', provider }, units: ['minute', 'character'],
      bundled: true, available: true,
    });
  }
  for (const provider of STT_ENGINES) {
    components.push({
      dim: 'stt', key: `stt:${provider}`, label: `STT · ${provider}`,
      match: { technology: 'stt', provider }, units: ['minute', 'character'], available: true,
    });
  }
  // stt-aux: the auxiliary ("second opinion") STT (options.stt.aux) runs a second
  // engine over the caller's audio alongside the primary stack — on realtime
  // models too, whose own recognition is bundled into the model charge. It is a
  // real, separate cost, so it is metered as its own technology rather than
  // folded into `stt`, and priced by its own lines (same engines, same units).
  // A card that carries no stt-aux line leaves those rows uncosted (no_line).
  for (const provider of STT_ENGINES) {
    components.push({
      dim: 'stt', key: `stt-aux:${provider}`, label: `Auxiliary STT · ${provider}`,
      match: { technology: 'stt-aux', provider }, units: ['minute', 'character'], available: true,
    });
  }
  // stt-output: the output audit STT (options.tts.output) runs an engine over the
  // agent's OWN audio — the same "own technology, own lines" reasoning as stt-aux.
  for (const provider of STT_ENGINES) {
    components.push({
      dim: 'stt', key: `stt-output:${provider}`, label: `Output audit STT · ${provider}`,
      match: { technology: 'stt-output', provider }, units: ['minute', 'character'], available: true,
    });
  }
  // stt-bridge: the transcription of the human↔human segment of a bridged
  // transfer (options.bridgedTransferTranscribe), on the bridged-call record.
  for (const provider of BRIDGE_STT_ENGINES) {
    components.push({
      dim: 'stt', key: `stt-bridge:${provider}`, label: `Bridged transfer STT · ${provider}`,
      match: { technology: 'stt-bridge', provider }, units: ['minute', 'character'], available: true,
    });
  }

  return components;
}

export default buildRateComponents;
