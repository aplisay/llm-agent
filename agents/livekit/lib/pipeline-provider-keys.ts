/**
 * When `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS` is set, the voice pipeline uses
 * provider plugins and your API keys (Deepgram, OpenAI, Google, ElevenLabs, Cartesia)
 * instead of LiveKit Inference (`inference.*` + agent-gateway).
 *
 * Each builder has a `provider*Key` function that names the variable it needs.
 * pipeline-routing.ts reads those to choose a route per stage, so keep the two in step.
 * A stage these builders cannot build runs on Inference, so their own errors for an
 * unsupported vendor or a missing key are reached only when a builder is called directly.
 */
import type { llm, stt, tts } from "@livekit/agents";
import * as cartesia from "@livekit/agents-plugin-cartesia";
import * as deepgram from "@livekit/agents-plugin-deepgram";
import * as elevenlabs from "@livekit/agents-plugin-elevenlabs";
import * as google from "@livekit/agents-plugin-google";
import * as openai from "@livekit/agents-plugin-openai";
import type { Agent } from "./api-client.js";
import {
  inferTtsVendor,
  langToSttSuffix,
  resolvePipelineStt,
  resolvePipelineTts,
} from "./pipeline-inference-options.js";
import logger from "./logger.js";
import { deepgramPluginFormatting } from "./stt-formatting.js";
import { deepgramEndpoint } from "./deepgram-endpoint.js";
import { deepgramTtsSpeed, ttsSpeedFor } from "./tts-speed.js";

function truthyEnv(v: string | undefined): boolean {
  const s = (v || "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

/** Use `@livekit/agents-plugin-*` + env API keys instead of LiveKit Inference for the STT–LLM–TTS pipeline. */
export function pipelineUsesProviderApiKeys(): boolean {
  return truthyEnv(process.env.LIVEKIT_PIPELINE_USE_PROVIDER_KEYS);
}

// Deepgram refuses the connection (400) for region tags it has no model for, such as
// en-IE, en-CA or fi-FI, so only its published regional variants are sent as such.
// https://developers.deepgram.com/docs/models-languages-overview
const DEEPGRAM_REGIONAL_LANGUAGES = new Set([
  "en-US", "en-GB", "en-AU", "en-NZ", "en-IN",
  "es-419", "fr-CA", "de-CH", "pt-BR", "pt-PT", "nl-BE",
  "zh-CN", "zh-TW", "zh-HK",
]);
// BCP-47 base codes Deepgram knows by another name.
const DEEPGRAM_LANGUAGE_ALIASES: Record<string, string> = { nb: "no" };

/** The `language` sent to the Deepgram plugin for the agent's `options.stt.language`. */
export function deepgramSttLanguage(agent: Agent): string {
  const raw = agent.options?.stt?.language?.trim();
  if (!raw) return "en-US";
  const m = /^([a-z]{2})[-_]([a-z]{2}|419)$/i.exec(raw);
  if (m) {
    const tag = `${m[1]!.toLowerCase()}-${m[2]!.toUpperCase()}`;
    if (DEEPGRAM_REGIONAL_LANGUAGES.has(tag)) return tag;
  }
  const primary = langToSttSuffix(raw);
  if (primary === "en") return "en-US";
  return DEEPGRAM_LANGUAGE_ALIASES[primary] ?? primary;
}

const DEEPGRAM_STT = /^deepgram\/([^:]+):(.+)$/;

/** The variable the direct STT builder needs, or undefined when no plugin builds this agent's STT. */
export function providerSttKey(agent: Agent): string | undefined {
  return DEEPGRAM_STT.test(resolvePipelineStt(agent)) ? "DEEPGRAM_API_KEY" : undefined;
}

/** The Deepgram model and language the direct STT builder asks for. Usage rows name this model. */
export function providerSttModel(agent: Agent): { model: string; language: string } {
  const configured = resolvePipelineStt(agent);
  const m = DEEPGRAM_STT.exec(configured);
  if (!m) {
    throw new Error(
      `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: STT must be Deepgram (got "${configured}"). Set options.stt.vendor to "deepgram" or "deepgram/<model>:<lang>"`,
    );
  }
  return { model: m[1]!, language: deepgramSttLanguage(agent) };
}

/** `longPause`: the caller-side auxiliary engine, which waits longer for a pause (docs/stt-formatting.md). */
export function buildProviderPipelineStt(
  agent: Agent,
  { longPause = false, stage = "stt" }: { longPause?: boolean; stage?: string } = {},
): stt.STT {
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: DEEPGRAM_API_KEY is missing or empty (set it in the environment or .env loaded before the agent runs).",
    );
  }
  const { model, language } = providerSttModel(agent);
  const formatting = deepgramPluginFormatting(model, agent.options?.stt, longPause, stage);
  if (Object.keys(formatting).length > 0) {
    logger.info({ stage, model, formatting }, `${stage}: Deepgram STT settings ${JSON.stringify(formatting)}`);
  }
  const { wsBase, mipOptOut } = deepgramEndpoint();
  if (wsBase || mipOptOut) logger.info({ stage, baseUrl: wsBase, mipOptOut }, `${stage}: Deepgram STT endpoint`);
  // Pass apiKey at construct time: the Deepgram plugin snapshots env in its module defaults when first imported.
  return new deepgram.STT({
    apiKey,
    model: model as never,
    language,
    detectLanguage: false,
    // The plugin types endpointing as a number but sends `endpointing || false`, so false passes through.
    ...(formatting as { endpointing?: number }),
    ...(wsBase ? { baseUrl: wsBase } : {}),
    ...(mipOptOut ? { mipOptOut } : {}),
  });
}

function parseLivekitModelName(modelName: string): { plugin: string; modelId: string } {
  const m = modelName.match(/^livekit:([^/]+)\/(.+)$/);
  if (!m) {
    throw new Error(
      `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: expected modelName livekit:<plugin>/<model> (got "${modelName}")`,
    );
  }
  return { plugin: m[1]!.toLowerCase(), modelId: m[2]! };
}

/** The variable the direct LLM builder needs, or undefined when no plugin builds this model. */
export function providerLlmKey(modelName: string): string | undefined {
  const plugin = /^livekit:([^/]+)\/.+$/.exec(modelName)?.[1]?.toLowerCase();
  if (plugin === "openai") return "OPENAI_API_KEY";
  if (plugin === "google") {
    // Vertex AI signs in with the service account, so the project is what must be set.
    return process.env.GOOGLE_GENAI_USE_VERTEXAI === "true" ? "GOOGLE_CLOUD_PROJECT" : "GOOGLE_API_KEY";
  }
  return undefined;
}

export function buildProviderPipelineLlm(
  agent: Agent,
  modelName: string,
): llm.LLM {
  const { plugin, modelId } = parseLivekitModelName(modelName);
  const temperature =
    typeof agent.options?.temperature === "number"
      ? agent.options.temperature
      : undefined;

  if (plugin === "google") {
    return new google.LLM({
      model: modelId,
      temperature,
      vertexai: process.env.GOOGLE_GENAI_USE_VERTEXAI === "true",
      project: process.env.GOOGLE_CLOUD_PROJECT,
      location: process.env.GOOGLE_CLOUD_LOCATION,
    });
  }
  if (plugin === "openai") {
    return new openai.LLM({
      model: modelId,
      temperature,
      strictToolSchema: false,
    });
  }
  throw new Error(
    `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: unsupported LLM plugin "${plugin}" in ${modelName}. Use livekit:google/... or livekit:openai/...`,
  );
}

function ttsPrimaryLanguage(agent: Agent): string | undefined {
  const t = agent.options?.tts?.language?.trim();
  if (t) return t.split("-")[0]!.toLowerCase();
  return langToSttSuffix(agent.options?.stt?.language);
}

function deepgramAuraModelFromSuffix(suffix: string): string {
  const s = suffix.trim().toLowerCase();
  if (!s) return "aura-asteria-en";
  if (s.startsWith("aura-")) return s;
  return `aura-${s}-en`;
}

function buildDeepgramPluginTts(model: string, agent: Agent): tts.TTS {
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: DEEPGRAM_API_KEY is required for Deepgram TTS (aura).",
    );
  }
  const { httpBase, mipOptOut } = deepgramEndpoint();
  if (httpBase || mipOptOut) logger.info({ stage: "tts", baseUrl: httpBase, mipOptOut }, "tts: Deepgram TTS endpoint");
  return new deepgram.TTS({
    apiKey,
    model,
    speed: deepgramTtsSpeed(agent, model),
    ...(httpBase ? { baseUrl: httpBase } : {}),
    ...(mipOptOut ? { mipOptOut } : {}),
  });
}

// Checked against Cartesia's /tts/bytes on 2026-09-30. Keep in step with SONIC_3_LANGUAGES in lib/voices/cartesia.js.
const SONIC_3_LANGUAGES: ReadonlySet<string> = new Set([
  "ar", "bg", "bn", "cs", "da", "de", "el", "en", "es", "fi", "fr", "gu", "he", "hi", "hr", "hu", "id",
  "it", "ja", "ka", "kn", "ko", "ml", "mr", "ms", "nl", "no", "pa", "pl", "pt", "ro", "ru", "sk", "sv",
  "ta", "te", "th", "tl", "tr", "uk", "vi", "zh",
]);

function cartesiaLanguage(agent: Agent): string {
  const p = ttsPrimaryLanguage(agent) || "en";
  return SONIC_3_LANGUAGES.has(p) ? p : "en";
}

/** The vendor name the direct TTS builder matches on. A scoped `vendor/model` matches nothing. */
function providerTtsVendor(agent: Agent): string {
  const t = agent.options?.tts;
  return (t?.vendor || (t?.voice ? inferTtsVendor(t.voice) : "")).toLowerCase();
}

/** The variable the direct TTS builder needs, or undefined when no plugin builds this agent's TTS. */
export function providerTtsKey(agent: Agent): string | undefined {
  const vendor = providerTtsVendor(agent);
  // The plugin reads ELEVEN_API_KEY. worker.ts copies ELEVENLABS_API_KEY into it at start.
  if (vendor === "elevenlabs") return "ELEVEN_API_KEY";
  if (vendor === "cartesia") return "CARTESIA_API_KEY";
  if (vendor === "deepgram" && resolvePipelineTts(agent).startsWith("deepgram/aura-2:")) {
    return "DEEPGRAM_API_KEY";
  }
  return undefined;
}

/**
 * The vendor and model the direct TTS builder gives its plugin, or undefined when no plugin
 * builds this agent's TTS. Usage rows name this model, so the builder must not choose another.
 */
export function providerTtsModel(agent: Agent): { vendor: string; model: string } | undefined {
  const vendor = providerTtsVendor(agent);
  if (vendor === "elevenlabs") {
    return { vendor, model: process.env.LIVEKIT_PIPELINE_ELEVENLABS_MODEL?.trim() || "eleven_turbo_v2_5" };
  }
  if (vendor === "cartesia") {
    return { vendor, model: process.env.LIVEKIT_PIPELINE_CARTESIA_TTS_MODEL?.trim() || "sonic-3" };
  }
  if (vendor === "deepgram") {
    const ttsStr = resolvePipelineTts(agent);
    if (ttsStr.startsWith("deepgram/aura-2:")) {
      return { vendor, model: deepgramAuraModelFromSuffix(ttsStr.slice(ttsStr.lastIndexOf(":") + 1)) };
    }
  }
  return undefined;
}

/**
 * Direct-provider TTS (ElevenLabs, Cartesia, Deepgram Aura). Google Gemini TTS is handled separately in `voice-session-factory`.
 */
export function buildProviderPipelineTts(agent: Agent): tts.TTS {
  const t = agent.options?.tts;
  const vendor = providerTtsVendor(agent);
  const model = providerTtsModel(agent)?.model;

  if (vendor === "elevenlabs") {
    const voiceRaw = String(t?.voice || "").trim();
    const id = voiceRaw.includes(":")
      ? voiceRaw.split(":").pop()!.trim()
      : voiceRaw;
    const speed = ttsSpeedFor(agent, "elevenlabs");
    return new elevenlabs.TTS({
      voiceId: id,
      model: model as never,
      language: ttsPrimaryLanguage(agent),
      // The plugin's type requires stability and similarity_boost; ElevenLabs does not.
      ...(speed !== undefined ? { voiceSettings: { speed } as elevenlabs.VoiceSettings } : {}),
    });
  }
  if (vendor === "cartesia") {
    const voiceRaw = String(t?.voice || "").trim();
    const id = voiceRaw.includes(":")
      ? voiceRaw.split(":").pop()!.trim()
      : voiceRaw;
    return new cartesia.TTS({
      voice: id,
      model: model!,
      language: cartesiaLanguage(agent),
      speed: ttsSpeedFor(agent, "cartesia"),
    });
  }
  if (vendor === "deepgram") {
    if (model) return buildDeepgramPluginTts(model, agent);
    throw new Error(
      `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: Deepgram TTS expects options.tts.vendor to be "deepgram/aura-2" (or voice config to infer deepgram) so it resolves to deepgram/aura-2:... (got "${resolvePipelineTts(agent)}")`,
    );
  }

  throw new Error(
    `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS: TTS vendor "${vendor || "unknown"}" is not supported for direct API keys. Use elevenlabs, cartesia, deepgram (aura-2), or google (Gemini TTS path).`,
  );
}
