/**
 * Where the Deepgram plugin sends speech, and whether each request opts out of
 * Deepgram's Model Improvement Program: DEEPGRAM_BASE_URL and
 * DEEPGRAM_MIP_OPT_OUT. With both unset the plugin keeps its own defaults
 * (api.deepgram.com, mip_opt_out=false), as before.
 *
 * The voiceblender media engine, which agents/pipecat/deploy/k8s/overlays/voiceblender
 * runs beside the Pipecat worker, reads the same two names from the same settings
 * bundle, and that overlay's scripts/start.sh starts it only with these spellings,
 * compared as written. So the workers accept exactly those, and refuse anything
 * else, an empty value included. Same rules as
 * agents/pipecat/pipecat_aplisay/deepgram_endpoint.py.
 */
import logger from "./logger.js";

export const EU_BASE_URL = "https://api.eu.deepgram.com";

export interface DeepgramEndpoint {
  /** `https://api.eu.deepgram.com`: the TTS plugin's `baseUrl`. */
  httpBase?: string;
  /** `wss://api.eu.deepgram.com`: the STT plugin's `baseUrl`, its WebSocket base. */
  wsBase?: string;
  /** Set only when DEEPGRAM_MIP_OPT_OUT is set, to `true`. */
  mipOptOut?: true;
}

/** Throws on a value it does not know, so a mistyped setting never sends speech anywhere. */
export function deepgramEndpoint(env: NodeJS.ProcessEnv = process.env): DeepgramEndpoint {
  const base = env.DEEPGRAM_BASE_URL;
  const optOut = env.DEEPGRAM_MIP_OPT_OUT;
  if (base !== undefined && base !== EU_BASE_URL && base !== `${EU_BASE_URL}/`) {
    throw new Error(`DEEPGRAM_BASE_URL must be ${EU_BASE_URL} when it is set, or be unset`);
  }
  if (optOut !== undefined && optOut !== "true") {
    throw new Error("DEEPGRAM_MIP_OPT_OUT must be true when it is set, or be unset");
  }
  return {
    ...(base !== undefined ? { httpBase: EU_BASE_URL, wsBase: "wss://api.eu.deepgram.com" } : {}),
    ...(optOut !== undefined ? { mipOptOut: true as const } : {}),
  };
}

/** True when either setting is set: a Deepgram stage on LiveKit Inference ignores both. */
export function deepgramEndpointSet(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DEEPGRAM_BASE_URL !== undefined || env.DEEPGRAM_MIP_OPT_OUT !== undefined;
}

/** At worker start: stop on a value the Deepgram clients would refuse, before any call. */
export function exitOnBadDeepgramSettings(
  env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  try {
    deepgramEndpoint(env);
  } catch (e) {
    logger.error({ err: (e as Error).message }, `refusing to start: ${(e as Error).message}`);
    exit(1);
  }
}
