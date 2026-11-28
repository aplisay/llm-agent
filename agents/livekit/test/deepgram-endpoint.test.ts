import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { initializeLogger, type stt } from "@livekit/agents";

// DEEPGRAM_BASE_URL and DEEPGRAM_MIP_OPT_OUT: what the Deepgram plugin is given at each place that
// builds one, with the settings set and with them unset.
// run: tsx --test test/deepgram-endpoint.test.ts

initializeLogger({ pretty: false, level: "fatal" });

Object.assign(process.env, {
  DEEPGRAM_API_KEY: "made-up-deepgram-key",
  CARTESIA_API_KEY: "made-up-cartesia-key",
  OPENAI_API_KEY: "made-up-openai-key",
  LIVEKIT_API_KEY: "k",
  LIVEKIT_API_SECRET: "s",
  LIVEKIT_INFERENCE_URL: "http://127.0.0.1:9",
});
delete process.env.DEEPGRAM_BASE_URL;
delete process.env.DEEPGRAM_MIP_OPT_OUT;
globalThis.fetch = (async () => {
  throw new Error("no network in tests");
}) as typeof fetch;

// Every https request this file causes is recorded and failed before a socket opens. The ws
// library the plugin uses looks `https.request` up for each connection, so this sees the exact
// URL a Deepgram stream would ask for, and a retry can never reach Deepgram.
const requests: URL[] = [];
const waiting: Array<(url: URL) => void> = [];
(https as any).request = (options: any) => {
  const url = new URL(`https://${options.host}${options.path}`);
  requests.push(url);
  waiting.shift()?.(url);
  const req = Object.assign(new EventEmitter(), { end() {}, destroy() {}, abort() {}, setTimeout() {} });
  setImmediate(() => req.emit("error", new Error("stopped by the test")));
  return req;
};

/** The URL the engine's stream first asks for. */
async function streamUrl(engine: stt.STT): Promise<URL> {
  const seen = new Promise<URL>((resolve) => waiting.push(resolve));
  const stream = engine.stream();
  try {
    return await seen;
  } finally {
    stream.close();
  }
}

const deepgram = await import("@livekit/agents-plugin-deepgram");
const { default: logger } = await import("../lib/logger.js");
const { deepgramEndpoint, exitOnBadDeepgramSettings } = await import("../lib/deepgram-endpoint.js");
const { buildPipelineTts, createVoiceModelAndSession } = await import("../lib/voice-session-factory.js");
const { buildProviderPipelineTts } = await import("../lib/pipeline-provider-keys.js");
const { buildAuxStt, buildOutputStt } = await import("../lib/aux-stt.js");
const { buildBridgeStt } = await import("../lib/bridge-transcription.js");

const EU = { DEEPGRAM_BASE_URL: "https://api.eu.deepgram.com", DEEPGRAM_MIP_OPT_OUT: "true" };
const UNSET = { DEEPGRAM_BASE_URL: undefined, DEEPGRAM_MIP_OPT_OUT: undefined };
const KEYS_ON = { LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: "true" };
const KEYS_OFF = { LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: undefined };
const DEEPGRAM_TTS = { vendor: "deepgram", voice: "aura-asteria-en" };
const CARTESIA_TTS = { vendor: "cartesia", voice: "9626c31c-bec5-4cca-baa8-f8ba9e84c8bc" };

const makeAgent = (options: Record<string, unknown> = {}) =>
  ({ id: "agent-1", prompt: "You are a test agent.", options }) as any;

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.entries(env).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
  try {
    return await fn();
  } finally {
    Object.entries(saved).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
  }
}

const pipelineSession = (options: Record<string, unknown>) =>
  createVoiceModelAndSession({
    voiceMode: "pipeline",
    modelName: "livekit:openai/gpt-4o-mini",
    agent: makeAgent(options),
    call: { id: "call-1" } as any,
    tools: {} as any,
  }).session as any;

/** Each place the worker builds a Deepgram STT under provider keys. */
const sttEngines: Array<[string, () => stt.STT]> = [
  ["the agent's speech to text", () => pipelineSession({ tts: CARTESIA_TTS }).stt],
  ["the auxiliary transcript", () => buildAuxStt(makeAgent(), {})],
  ["the output audit", () => buildOutputStt(makeAgent(), {})],
  ["the bridged call transcript", () => buildBridgeStt(makeAgent(), "en-GB")],
];

/** Each place the worker builds a Deepgram TTS under provider keys. */
const ttsEngines: Array<[string, () => any]> = [
  ["the agent's text to speech", () => pipelineSession({ tts: DEEPGRAM_TTS }).tts],
  ["an external voice or a fallback announcement", () => buildPipelineTts(makeAgent({ tts: DEEPGRAM_TTS }))],
  ["the provider builder", () => buildProviderPipelineTts(makeAgent({ tts: DEEPGRAM_TTS }))],
];

test("the settings, read: only the spellings the Pipecat pod's engine start check lets through", () => {
  assert.deepEqual(deepgramEndpoint({}), {});
  assert.deepEqual(deepgramEndpoint(EU), {
    httpBase: "https://api.eu.deepgram.com",
    wsBase: "wss://api.eu.deepgram.com",
    mipOptOut: true,
  });
  assert.deepEqual(deepgramEndpoint({ DEEPGRAM_BASE_URL: "https://api.eu.deepgram.com/" }), {
    httpBase: "https://api.eu.deepgram.com",
    wsBase: "wss://api.eu.deepgram.com",
  });
  assert.deepEqual(deepgramEndpoint({ DEEPGRAM_MIP_OPT_OUT: "true" }), { mipOptOut: true });
  // Compared as written, as the engine does: no trimming, no case folding, set means set.
  for (const bad of ["", " https://api.eu.deepgram.com", "https://api.eu.deepgram.com ", "https://api.eu.deepgram.com\t",
    "HTTPS://api.eu.deepgram.com", "https://API.eu.deepgram.com", "http://api.eu.deepgram.com", "wss://api.eu.deepgram.com",
    "api.eu.deepgram.com", "https://api.eu.deepgram.com:443", "https://api.eu.deepgram.com/v1", "https://api.eu.deepgram.com//",
    "https://api.deepgram.com", "https://api.us.deepgram.com", "https://api.eu.deepgram.com.example.test"]) {
    assert.throws(() => deepgramEndpoint({ DEEPGRAM_BASE_URL: bad }), /DEEPGRAM_BASE_URL must be https:\/\/api\.eu\.deepgram\.com when it is set/, JSON.stringify(bad));
  }
  for (const bad of ["", "false", "True", "TRUE", "1", "yes", "on", "true ", " true"]) {
    assert.throws(() => deepgramEndpoint({ DEEPGRAM_MIP_OPT_OUT: bad }), /DEEPGRAM_MIP_OPT_OUT must be true when it is set/, JSON.stringify(bad));
  }
});

test("at worker start: a value it does not know stops the worker, unset and the EU values do not", () => {
  const exits: number[] = [];
  const exit = (code: number) => void exits.push(code);
  exitOnBadDeepgramSettings({}, exit);
  exitOnBadDeepgramSettings(EU, exit);
  assert.deepEqual(exits, []);
  exitOnBadDeepgramSettings({ DEEPGRAM_MIP_OPT_OUT: "1" }, exit);
  exitOnBadDeepgramSettings({ DEEPGRAM_BASE_URL: "" }, exit);
  assert.deepEqual(exits, [1, 1]);
});

for (const [name, build] of sttEngines) {
  test(`${name}: the EU host and the opt-out with the settings set, the plugin's defaults without`, async () => {
    const eu = await withEnv({ ...KEYS_ON, ...EU }, () => streamUrl(build()));
    assert.equal(`${eu.host}${eu.pathname}`, "api.eu.deepgram.com/v1/listen");
    assert.equal(eu.searchParams.get("mip_opt_out"), "true");

    const today = await withEnv({ ...KEYS_ON, ...UNSET }, () => streamUrl(build()));
    assert.equal(`${today.host}${today.pathname}`, "api.deepgram.com/v1/listen");
    assert.equal(today.searchParams.get("mip_opt_out"), "false");
  });
}

for (const [name, build] of ttsEngines) {
  test(`${name}: the EU host and the opt-out with the settings set, the plugin's defaults without`, async () => {
    const eu = await withEnv({ ...KEYS_ON, ...EU }, build);
    assert.ok(eu instanceof deepgram.TTS);
    // `opts` is private in the plugin's types. The plugin builds every URL from it.
    const opts = (engine: unknown) => (engine as { opts: { baseUrl: string; mipOptOut: boolean } }).opts;
    assert.deepEqual({ baseUrl: opts(eu).baseUrl, mipOptOut: opts(eu).mipOptOut }, {
      baseUrl: "https://api.eu.deepgram.com",
      mipOptOut: true,
    });

    const today = await withEnv({ ...KEYS_ON, ...UNSET }, build);
    assert.deepEqual({ baseUrl: opts(today).baseUrl, mipOptOut: opts(today).mipOptOut }, {
      baseUrl: "https://api.deepgram.com",
      mipOptOut: false,
    });
  });
}

test("a value it does not know: no Deepgram client is built", async () => {
  for (const env of [{ DEEPGRAM_MIP_OPT_OUT: "1" }, { DEEPGRAM_BASE_URL: "http://api.eu.deepgram.com" }, { DEEPGRAM_BASE_URL: "" }]) {
    await withEnv({ ...KEYS_ON, ...UNSET, ...env }, () => {
      assert.throws(() => buildBridgeStt(makeAgent()), /DEEPGRAM_/);
      assert.throws(() => buildProviderPipelineTts(makeAgent({ tts: DEEPGRAM_TTS })), /DEEPGRAM_/);
    });
  }
});

test("a Deepgram stage on LiveKit Inference says the settings do not reach it", async () => {
  const warnings = async (env: Record<string, string | undefined>) => {
    const lines: string[] = [];
    const saved = logger.warn;
    (logger as any).warn = (_fields: unknown, msg: string) => lines.push(msg);
    try {
      await withEnv(env, () => pipelineSession({ tts: CARTESIA_TTS }));
    } finally {
      (logger as any).warn = saved;
    }
    return lines.filter((msg) => msg.includes("DEEPGRAM_BASE_URL"));
  };
  assert.deepEqual(await warnings({ ...KEYS_OFF, ...EU }), [
    "pipeline stt: deepgram runs on LiveKit Inference, which DEEPGRAM_BASE_URL and DEEPGRAM_MIP_OPT_OUT do not reach",
  ]);
  assert.deepEqual(await warnings({ ...KEYS_OFF, ...UNSET }), []);
  assert.deepEqual(await warnings({ ...KEYS_ON, ...EU }), []);
});

test("no request in this file went anywhere but the stand-in", () => {
  assert.ok(requests.length > 0);
  assert.deepEqual([...new Set(requests.map((url) => url.host))].sort(), ["api.deepgram.com", "api.eu.deepgram.com"]);
});
