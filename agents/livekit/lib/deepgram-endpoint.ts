/**
 * Where the Deepgram plugin sends speech, and whether each request opts out of
 * Deepgram's Model Improvement Program: DEEPGRAM_BASE_URL and
 * DEEPGRAM_MIP_OPT_OUT. With both unset the plugin keeps its own defaults
 * (api.deepgram.com, mip_opt_out=false), as before.
 *
 * The engine in the Pipecat pod reads the same two names. Same rules as
 * agents/pipecat/pipecat_aplisay/deepgram_endpoint.py.
 */

export interface DeepgramEndpoint {
  /** `https://host[:port]`: the TTS plugin's `baseUrl`. */
  httpBase?: string;
  /** `wss://host[:port]`: the STT plugin's `baseUrl`. */
  wsBase?: string;
  /** Set only when DEEPGRAM_MIP_OPT_OUT is `true`. */
  mipOptOut?: true;
}

const BASE_URL = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)\/?$/;

/** Throws on a value it does not know, so a mistyped setting never sends speech anywhere. */
export function deepgramEndpoint(env: NodeJS.ProcessEnv = process.env): DeepgramEndpoint {
  const endpoint: DeepgramEndpoint = {};
  const base = env.DEEPGRAM_BASE_URL;
  if (base) {
    const host = BASE_URL.exec(base)?.[1];
    if (!host) {
      throw new Error(
        `DEEPGRAM_BASE_URL must be an https address with no path, such as https://api.eu.deepgram.com (got "${base}")`,
      );
    }
    endpoint.httpBase = `https://${host}`;
    endpoint.wsBase = `wss://${host}`;
  }
  const optOut = env.DEEPGRAM_MIP_OPT_OUT;
  // `true` is the one spelling the Pipecat pod's engine start check lets through.
  if (optOut === "true") endpoint.mipOptOut = true;
  else if (optOut && optOut !== "false") {
    throw new Error(`DEEPGRAM_MIP_OPT_OUT must be true or false (got "${optOut}")`);
  }
  return endpoint;
}

/** True when either setting is set: a Deepgram stage on LiveKit Inference ignores both. */
export function deepgramEndpointSet(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DEEPGRAM_BASE_URL || env.DEEPGRAM_MIP_OPT_OUT);
}
