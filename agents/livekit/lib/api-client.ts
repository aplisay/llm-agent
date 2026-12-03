import logger from "./logger.js";

// Error types used by the LiveKit worker to decide how to signal failures.
// Keep these provider-agnostic so they can be interpreted at higher layers.
export class ApiRequestError extends Error {
  status: number;
  body: any;
  code?: string;
  scope?: string;
  details?: any;

  constructor(status: number, body: any, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.body = body;
    this.code = body?.code;
    this.scope = body?.scope;
    this.details = body?.details;
  }
}

// Busy-oriented error thrown by call.start() when the agent concurrency limit is exceeded.
// LiveKit uses the thrown error message to map to an intended SIP "busy" cause.
export class AgentConcurrencyLimitExceededBusyError extends Error {
  code = 'AGENT_CONCURRENCY_LIMIT_EXCEEDED';
  status = 429;
  scope?: string;
  details?: any;

  constructor(opts: { scope?: string; details?: any; originalError?: string } = {}) {
    const scopeSuffix = opts.scope ? ` [${opts.scope}]` : '';
    const original = opts.originalError ? ` - ${opts.originalError}` : '';
    super(`busy: AGENT_CONCURRENCY_LIMIT_EXCEEDED${scopeSuffix}${original}`);
    this.name = 'AgentConcurrencyLimitExceededBusyError';
    this.scope = opts.scope;
    this.details = opts.details;
  }
}

// API-related type definitions
export interface Instance {
  id: string;
  metadata?: Record<string, any>;
  Agent?: Agent;
  streamLog?: boolean;
  recording?: {
    enabled: boolean;
    key?: string;
  };
}

/** `options.stt.aux` and `options.tts.output`: the shape of `options.stt` plus `enabled`. */
export interface SideSttBlock {
  enabled?: boolean;
  language?: string;
  vendor?: string;
  formatted?: boolean;
  smart_format?: boolean;
  punctuate?: boolean;
  numerals?: boolean;
  no_delay?: boolean;
  endpointing?: number | false;
}

export interface Agent {
  id: string;
  userId: string;
  modelName: string;
  organisationId: string;
  /** 'interactive-audio' (default) or 'text' (headless subagent) */
  type?: string;
  /** Shortform label within an agent set */
  label?: string;
  name?: string;
  prompt?: string;
  /** Call metadata stated in the system prompt — see agent-lib/prompt-metadata.js. */
  promptMetadata?: { description?: string; from: string }[];
  options?: {
    /**
     * Optional opening greeting played right after the session starts.
     *
     * Note: for Ultravox realtime, prefer `vendorSpecific.ultravox.firstSpeakerSettings` for
     * provider-native greetings; this block is intended to be portable and primarily used
     * for pipeline and OpenAI realtime sessions.
     */
    greeting?: {
      /**
       * Fixed greeting text.
       * When set, the agent plays this exact line at session start (uninterruptible) and waits for playout.
       */
      text?: string;
      /**
       * LLM instructions for the greeting.
       * When set (and `text` is not set), the agent asks the model to greet the user accordingly.
       */
      instructions?: string;
    };
    /**
     * Optional override for LiveKit voice stack. When omitted, mode is derived from the
     * model id in `modelName` (see GET /models: `voiceStack` / `requiresSttTts`).
     */
    voiceMode?: 'realtime' | 'pipeline';
    /**
     * Optional maximum session duration for realtime LLMs (e.g. "305s").
     * Used by worker when constructing RealtimeModel.
     */
    maxDuration?: string;
    /**
     * Message the agent delivers when `maxDuration` is reached. Only consumed
     * by providers with a native wind-down message (Ultravox); other realtime
     * providers use the worker hard-stop with a generic prompt instead.
     */
    timeExceededMessage?: string;
    /**
     * Inter-digit DTMF timeout in milliseconds. Buffered DTMF digits are flushed
     * to the LLM after this period of keypad silence. Defaults to 1500ms.
     * Set to 0 to flush each digit individually (no buffering delay).
     */
    dtmfTimeout?: number;
    /**
     * DTMF digit that, when pressed, immediately flushes the buffered digits
     * (without itself being added to the buffer). Defaults to "#".
     * Set to an empty string to disable the immediate-send terminator.
     */
    dtmfTerminator?: string;
    /**
     * Inactivity "kick": while the call is live, if there has been no
     * conversational activity (no user speech and the agent is not speaking)
     * for `timeout`, the agent speaks `message` verbatim via TTS. Re-fires on
     * each further `timeout` of continued silence and resets on any activity.
     * Absent/malformed ⇒ feature off (behaviour unchanged).
     */
    inactivity?: {
      /** Idle timeout, seconds (number) or a string like "8s" (maxDuration convention). */
      timeout: number | string;
      /** Literal phrase spoken verbatim on each idle kick (deterministic, not an LLM prompt). */
      message: string;
      /**
       * End the call after the prompt has gone unanswered `INACTIVITY_PROMPT_COUNT`
       * times (3), instead of prompting indefinitely. Opt-in; absent/false keeps the
       * current behaviour exactly.
       *
       * Without this a leg that nobody hangs up is only reclaimed by the session
       * long-stop (the model's `maxDuration` + 5s), which can leave a caller — or an
       * abandoned transfer target — listening to silence for minutes.
       *
       * Applies on every platform, but is enforced in two different places, which
       * matters if you use consultative transfer:
       *  - Ultravox realtime: mapped to a provider-native `inactivityMessages`
       *    `endBehavior`, so Ultravox hangs up server-side. It has NO knowledge of a
       *    transfer in flight, so a caller held silently through a long consultation
       *    can be hung up on. Prefer leaving this off for agents that perform
       *    consultative transfers with long holds.
       *  - Everything else (pipeline TTS / OpenAI / Gemini realtime): enforced by us,
       *    and suppressed while a consult or transfer is in flight.
       */
      hangup?: boolean;
    };
    /** Sampling temperature for pipeline LLM (OpenAI / Google plugins). */
    temperature?: number;
    stt?: {
      /**
       * BCP-47 primary tag (e.g. `en`) for pipeline Inference STT.
       * Values like `any` / `multi` are treated as unspecified and default to `en` (or `LIVEKIT_PIPELINE_STT_LANG`).
       */
      language?: string;
      /**
       * STT vendor for LiveKit pipeline (e.g. `deepgram`, `assemblyai`, `cartesia`).
       * You may optionally scope the inference model (and language suffix) via `vendor/model[:lang]`,
       * e.g. `deepgram/nova-3:en` (defaults to language derived from `stt.language`).
       */
      vendor?: string;
      /** Ask for written form; see docs/stt-formatting.md and lib/stt-formatting.ts. */
      formatted?: boolean;
      /** Deepgram pass-through options (docs/stt-formatting.md). */
      smart_format?: boolean;
      punctuate?: boolean;
      numerals?: boolean;
      no_delay?: boolean;
      endpointing?: number | false;
      /**
       * Auxiliary ("second opinion") STT: a second engine run over the caller's
       * audio alongside the agent's own recognition, logged as `user-aux` and
       * metered as `stt-aux`. Same shape as `stt`; `enabled: false` switches it
       * off without removing the block. See lib/aux-stt.ts.
       */
      aux?: SideSttBlock;
    };
    tts?: {
    
      language?: string;
      /** Speaking-rate multiplier, 1 = the vendor's normal rate. See lib/tts-speed.ts. */
      speed?: number;
      /**
       * Output audit STT: an independent engine run over the agent's OWN audio,
       * logged as `agent-speech` and metered as `stt-output`. Same shape as
       * `stt`; `enabled: false` switches it off. See lib/output-stt.ts.
       */
      output?: SideSttBlock;
      /**
       * TTS vendor for LiveKit pipeline (e.g. cartesia, google, elevenlabs).
       * `google` uses Gemini TTS on Node (`@livekit/agents-plugin-google`), not Google Cloud
       * voice ids (`en-GB-Standard-O`). Map timbre with `LIVEKIT_PIPELINE_GEMINI_TTS_VOICE`
       * (global), `LIVEKIT_PIPELINE_GEMINI_TTS_VOICE_<LANG>_<REGION>` (e.g. `..._EN_GB`),
       * or `vendorSpecific.google.geminiVoiceName`. For a custom Inference TTS string, set
       * `LIVEKIT_PIPELINE_GOOGLE_TTS`.
       *
       * You may optionally scope the inference model via `vendor/model`, e.g. `deepgram/aura-2`
       * or `cartesia/sonic-3`. If you include a full `vendor/model:voice` string here, it wins.
       */
      vendor?: string;
      voice?: string;
    };
    /**
     * Optional regular expression pattern to filter outbound calls.
     * The regexp is anchored with ^ and $ to match the complete phone number.
     * Only outbound calls (via originate or transfer) where the destination number matches this pattern will be allowed.
     */
    outboundCallFilter?: string;
    /**
     * Custom prompt to be used by the TransferAgent during consultative transfers.
     * This allows customization of how the TransferAgent introduces the call and interacts with the transfer target.
     * The prompt can include the placeholder ${parentTranscript} which will be replaced with the conversation history.
     * If not specified, a default prompt will be used.
     * This can be overridden on a per-transfer basis by providing transferPrompt as a parameter to the transfer function call.
     */
    transferPrompt?: string;
    /**
     * Fallback configuration for this agent. Used by the LiveKit worker to decide
     * how to recover when the primary model fails to connect or run.
     *
     * Precedence:
     *  1. agent   - restart with a different agent.
     *  2. model   - restart the session with a different modelName.
     *  3. message - play a fixed TTS announcement at the caller.
     *  4. number  - transfer the call to this number using the builtin transfer function.
     */
    fallback?: {
      /**
       * Identifier of an alternative agent to use if the primary agent fails.
       */
      agent?: string;
      /**
       * Fallback model name to use if the primary model fails.
       */
      model?: string;
      /**
       * Fixed announcement played at the caller when no agent could be started.
       * Always an object — there is no bare-string shorthand.
       *
       * `vendor`/`voice`/`language` may be overridden so the announcement is
       * spoken by a stack that is known-good even when the agent's own is what
       * failed. A pipeline agent defaults them from its `options.tts`; a
       * realtime agent inherits only `language`, since its `tts.voice` names a
       * timbre of the model that no TTS can render. See
       * lib/fallback-message/CONTRACT.md.
       */
      message?: {
        text?: string;
        vendor?: string;
        voice?: string;
        language?: string;
      };
      /**
       * Fallback transfer destination (phone number or endpoint ID).
       */
      number?: string;
    };
    /**
     * Vendor-specific options for different providers.
     * Each vendor can have its own set of options that are passed through to the provider.
     */
    vendorSpecific?: {
      /**
       * Ultravox-specific options.
       * These options are passed directly to the Ultravox API when creating calls.
       */
      ultravox?: {
        /**
         * Experimental settings for Ultravox calls.
         * Example: { transcriptionProvider: "deepgram-nova-3" } or { transcriptionProvider: "ultravox" }
         */
        experimentalSettings?: {
          transcriptionProvider?: string;
          [key: string]: any;
        };
        /**
         * VAD settings forwarded to Ultravox `POST /api/calls` (`vadSettings`).
         * Durations use protobuf duration strings, e.g. `"0.384s"`.
         * @see https://docs.ultravox.ai/api-reference/calls/calls-post
         */
        vadSettings?: {
          turnEndpointDelay?: string;
          minimumTurnDuration?: string;
          minimumInterruptionDuration?: string;
          frameActivationThreshold?: number;
        };
        /**
         * Opening-turn behaviour (`firstSpeakerSettings`). Prefer this over the model-level
         * deprecated `firstSpeaker` enum; when set here, that enum is not sent on the create-call body.
         * Exactly one of `user` or `agent` should be set per Ultravox API.
         * @see https://docs.ultravox.ai/api-reference/calls/calls-post
         */
        firstSpeakerSettings?: {
          user?: {
            fallback?: {
              delay?: string;
              text?: string;
              prompt?: string;
            };
          };
          agent?: {
            uninterruptible?: boolean;
            text?: string;
            prompt?: string;
            delay?: string;
          };
        };
        /**
         * Messages spoken after cumulative periods of user inactivity (`inactivityMessages`).
         * Durations are protobuf-style strings (e.g. `"30s"`). See Ultravox docs for ordering and `endBehavior`.
         * @see https://docs.ultravox.ai/api-reference/calls/overview#inactivitymessages-5
         */
        inactivityMessages?: Array<{
          duration: string;
          message: string;
          endBehavior?:
            | 'END_BEHAVIOR_UNSPECIFIED'
            | 'END_BEHAVIOR_HANG_UP_SOFT'
            | 'END_BEHAVIOR_HANG_UP_STRICT';
        }>;
        [key: string]: any;
      };
      /**
       * Google / Gemini options for the LiveKit pipeline when using Gemini TTS.
       */
      google?: {
        /**
         * Prebuilt Gemini TTS voice name (e.g. Kore, Puck). Overrides env and Cloud-id defaults.
         */
        geminiVoiceName?: string;
      };
      [key: string]: any;
    };
    /**
     * Recording configuration for this agent.
     * Can be overridden at instance/listener level.
     */
    recording?: {
      enabled: boolean;
      key?: string;
    };
  };
  functions?: AgentFunction[];
  keys?: string[];
  /**
   * The organisation's custom voice that `options.tts.voice` names, when it is a ready one
   * (docs/custom-voices.md). The agent-db agent and instance reads add it.
   */
  customVoice?: CustomVoice | null;
}

/** A custom voice as the API server resolves it for an agent (docs/custom-voices.md). */
export interface CustomVoice {
  id?: string;
  vendor?: string;
  method?: string;
  /** The vendor's voice id, e.g. `voice_123abc`. */
  voice?: string;
  name?: string;
  prompt?: string | null;
  locale?: string;
}

/**
 * Fetch an agent definition by ID from the main API.
 * Note: this is distinct from the /agent-db/* internal APIs used for calls.
 */
export async function getAgentById(agentId: string): Promise<Agent> {
  return makeApiRequest<Agent>(`/api/agents/${encodeURIComponent(agentId)}`);
}

/**
 * Fetch a full agent definition (including keys) via the internal agent-db API.
 * Used for in-call transfer_agent handover. Always pass the calling call's
 * organisation id so the server can refuse cross-tenant fetches.
 */
export async function getInternalAgentById(
  agentId: string,
  expectedOrganisationId?: string,
): Promise<Agent> {
  const query = new URLSearchParams({
    agentId,
    ...(expectedOrganisationId ? { expectedOrganisationId } : {}),
  });
  return makeApiRequest<Agent>(`/api/agent-db/agent?${query.toString()}`);
}

/**
 * Invoke a `text` type agent as a subagent via the internal agent-db API.
 * Returns the subagent's result payload (the arguments it passed to its
 * builtin `result` function).
 */
export async function invokeSubagent(
  agentId: string,
  input: Record<string, unknown>,
  metadata: CallMetadata | undefined,
  context: { organisationId: string; callId?: string },
): Promise<unknown> {
  const data = await makeApiRequest<{ result: unknown; complete: boolean }>(
    `/api/agent-db/subagent`,
    {
      method: 'POST',
      body: JSON.stringify({
        agentId,
        input,
        metadata,
        organisationId: context.organisationId,
        callId: context.callId,
      }),
    },
  );
  return data?.result;
}

export interface AgentFunction {
  name: string;
  description: string;
  input_schema: {
    properties: Record<string, {
      type: string;
      required?: boolean;
      [key: string]: any;
    }>;
    // JSON-Schema style top-level required list (the set builder emits this;
    // some definitions instead set `required: true` on each property).
    required?: string[];
  };
  // How the shared function handler dispatches this function:
  // "stub" | "rest" | "builtin". Consumed untyped by function-handler.js;
  // modelled here so callers can classify a call (e.g. builtin vs function).
  implementation?: string;
  // For builtins, the platform builtin name (e.g. "transfer_agent", "hangup").
  platform?: string;
}

export interface Call {
  id: string;
  parentId?: string;
  userId: string;
  organisationId: string;
  instanceId: string;
  agentId: string;
  platform: string;
  platformCallId?: string;
  calledId?: string;
  callerId?: string;
  modelName?: string;
  options?: any;
  metadata?: {
    aplisay?: {
      callerId?: string;
      calledId?: string;
      fallbackNumbers?: string[];
      model?: string;
      callId?: string;
      [key: string]: any;
    };
    [key: string]: any;
  };
  start(): Promise<void>;
  end(reason?: string, transactionLogs?: unknown[], options?: CallEndOptions): Promise<void>;
}

export interface CallEndOptions {
  /** When the call really ended, as a `performance.now()` reading. The default is when end() is called. */
  endedAt?: number;
}

export interface CallMetadata {
  [key: string]: any;
}

export interface OutboundInfo {
  toNumber: string;
  fromNumber: string;
  aplisayId?: string;
  instanceId?: string;
}

export interface TrunkInfo {
  id: string;
  name?: string | null;
  outbound: boolean;
  flags?: {
    canRefer?: boolean;
    // When true, transfers on this trunk default to SIP REFER instead of the
    // bridged default for SIP trunk calls.
    forceReferTransfer?: boolean;
    [key: string]: any;
  } | null;
}

export interface PhoneNumberInfo {
  number: string;
  handler: string;
  instanceId?: string | null;
  organisationId?: string | null;
  outbound?: boolean;
  aplisayId?: string | null;
  trunk?: TrunkInfo | null;
  provisioned?: boolean;
  /**
   * Eagerly-loaded ownership view of the bound listener (set when
   * `agent-db/phone-endpoints?number=...` resolves the number to a single
   * row). Required for `userOwnsPhoneNumber` to authorise a no-org caller's
   * use of a pool number that they have claimed via a listener.
   */
  Instance?: {
    id: string;
    userId?: string | null;
    organisationId?: string | null;
  } | null;
  [key: string]: any;
}

export interface PhoneRegistrationInfo {
  id: string;
  name?: string | null;
  handler: string;
  username?: string | null;
  /** B2BUA gateway host/IP for registration SIP (same role as sipHXLkRealIp on inbound legs). */
  b2buaId?: string | null;
  status?: string;
  state?: string;
  outbound?: boolean;
  organisationId?: string | null;
  instanceId?: string | null;
  registrar?: string | null;
  options?: {
    transport?: string;
    displayNumber?: string;
    [key: string]: any;
  } | null;
  [key: string]: any;
}

export type PhoneEndpointInfo = PhoneNumberInfo | PhoneRegistrationInfo;

export interface InvocationLogPayload {
  userId: string;
  organisationId: string;
  callId: string;
  subsystem?: string;
  log: any;
}

// Get the API base URL from environment variable
function getApiBaseUrl(): string {
  const serviceBaseUri = process.env.SERVICE_BASE_URI;
  
  if (!serviceBaseUri) {
    throw new Error('SERVICE_BASE_URI environment variable is required');
  }
  
  return serviceBaseUri;
}

// Make an HTTP request to the API
async function makeApiRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const url = `${baseUrl}${endpoint}`;
  const sharedToken = process.env.SHARED_API_TOKEN;
  
  
  try {
    //logger.debug({ url, method: options.method || 'GET', options }, 'Making API request');
    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
        ...(sharedToken && { 'x-shared-token': sharedToken }),
        ...options.headers,
      },
      ...options,
    });

    if (!response.ok) {
      const errorText = await response.text();
      const logFn = response.status === 404 ? logger.info.bind(logger) : response.status < 500 ? logger.warn.bind(logger) : logger.error.bind(logger);
      logFn(
        {
          url,
          status: response.status,
          statusText: response.statusText,
          error: errorText,
        },
        'API request failed',
      );

      let body: any = null;
      try {
        body = JSON.parse(errorText);
      } catch {
        // If we can't parse JSON, keep a minimal structure.
        body = { raw: errorText };
      }

      // Include the server's error detail in the message so callers (and the
      // agent/diagnosis loop that surfaces this as a function result) see the
      // real cause, not just a generic "500 Internal Server Error".
      const detail = body?.error || body?.message || body?.raw;
      throw new ApiRequestError(
        response.status,
        body,
        `API request failed: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`,
      );
    }

    const data = await response.json();
    //logger.debug({ url, status: response.status }, 'API request successful');
    return data;
  } catch (error) {
    // Log Error objects under err so pino includes message, stack and cause; other keys serialize them as {}. See PR
    // #188.
    if (!(error instanceof ApiRequestError)) {
      // An abort is the caller's own timeout (see setup-lookup.ts), not a fault.
      const level = (error as Error)?.name === 'AbortError' ? 'warn' : 'error';
      logger[level]({ url, err: error }, 'API request error');
    }
    throw error;
  }
}

/** Decision returned by the platform's outbound destination authorisation. */
export interface OutboundAuthorisation {
  allowed: boolean;
  code:
    | "ok"
    | "agent_filter"
    | "default_filter"
    | "trunk_filter"
    | "not_rateable"
    | "invalid_destination";
  reason: string | null;
  /** True when the leg egresses one of the platform's own (carrier-cost) trunks. */
  chargeable: boolean;
  trunkId: string | null;
  /** Canonical +E.164 form of the destination, when it is a dialable number. */
  destination: string | null;
  tariff?: string;
  prefix?: string;
}

/**
 * Ask the platform whether this destination may be dialled on this leg.
 *
 * The policy is SERVER-side (lib/outbound-authorisation.js) because only the API
 * server can see the trunk's operator filter and the organisation's rating deck:
 * on a chargeable (our-carrier) trunk the agent's own `options.outboundCallFilter`
 * may only narrow the operator policy, never widen it. The worker must therefore
 * never re-implement this check, and must fail CLOSED if the call throws — the
 * caller treats a transport failure as a refusal.
 */
export async function authoriseOutboundDestination(params: {
  calledId: string;
  /** Caller-ID for the leg; lets the platform resolve the egress trunk when aplisayId isn't known. */
  callerId?: string | null;
  agentId?: string;
  agentOptions?: Record<string, any> | null;
  organisationId?: string | null;
  userId?: string | null;
  aplisayId?: string | null;
  outboundTrunkId?: string | null;
  registrationOriginated?: boolean;
}): Promise<OutboundAuthorisation> {
  return makeApiRequest<OutboundAuthorisation>(`/api/agent-db/outbound-authorisation`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

// Get instance by ID from the API
export async function getInstanceById(instanceId: string): Promise<any> {
  return makeApiRequest(`/api/agent-db/instance?instanceId=${instanceId}`);
}

// Get phone numbers from the API
export async function getPhoneNumbers(handler?: string): Promise<any[]> {
  const query = handler ? `?handler=${encodeURIComponent(handler)}` : '';
  return makeApiRequest(`/api/agent-db/phone-numbers${query}`);
}

// Get phone endpoint by ID (PhoneRegistration)
export async function getPhoneEndpointById(id: string): Promise<PhoneRegistrationInfo | null> {
  try {
    const result = await makeApiRequest<{ items: PhoneRegistrationInfo[] }>(
      `/api/agent-db/phone-endpoints?id=${encodeURIComponent(id)}`
    );
    return result?.items?.[0] || null;
  } catch (error) {
    logger.error({ id, err: error }, 'Failed to get phone endpoint by id');
    return null;
  }
}

// Get phone endpoint by number (PhoneNumber)
// If trunkId is provided, validates that the call arrived on the correct trunk
export async function getPhoneEndpointByNumber(
  number: string,
  trunkId?: string | null
): Promise<PhoneNumberInfo | null> {
  try {
    let url = `/api/agent-db/phone-endpoints?number=${encodeURIComponent(number)}`;
    if (trunkId) {
      url += `&trunkId=${encodeURIComponent(trunkId)}`;
    }
    const result = await makeApiRequest<{ items: PhoneNumberInfo[] }>(url);
    return result?.items?.[0] || null;
  } catch (error: any) {
    // If it's a trunk mismatch error, re-throw it
    if (error?.message?.includes('Trunk mismatch')) {
      throw error;
    }
    logger.error({ number, trunkId, err: error }, 'Failed to get phone endpoint by number');
    return null;
  }
}

// Mark a phone number as provisioned (or not) in the platform after LiveKit sync
export async function setPhoneNumberProvisioned(
  number: string,
  provisioned: boolean
): Promise<void> {
  try {
    await makeApiRequest<{ success: boolean }>(
      `/api/agent-db/phone-endpoints/${encodeURIComponent(number)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ provisioned })
      }
    );
  } catch (error) {
    logger.error({ number, provisioned, err: error }, 'Failed to update phone number provisioning state');
  }
}


// Create a new call record
let beforeCallEnd: ((call: Call) => Promise<void>) | null = null;

/**
 * Work every call.end() awaits before it sends the end request; the runtime
 * corrects transcript times there (user-turn-corrections.ts). A job process
 * runs one job, so there is one hook; null removes it.
 */
export function setBeforeCallEnd(hook: ((call: Call) => Promise<void>) | null): void {
  beforeCallEnd = hook;
}

const callEndTasks = new WeakMap<object, Array<() => Promise<void>>>();
const callEndTasksTaken = new WeakSet<object>();

/** How long end() waits for a call's end tasks before it ends the call anyway. */
export const CALL_END_TASKS_TIMEOUT_MS = 5_000;

/**
 * Work this call's end() awaits before the end request, so the job cannot exit
 * first. A task added after end() has taken its tasks runs at once.
 */
export function addCallEndTask(call: Call, task: () => Promise<void>): void {
  if (callEndTasksTaken.has(call)) {
    void task().catch((err) => {
      logger.warn({ callId: call.id, err }, "call end task failed");
    });
    return;
  }
  const tasks = callEndTasks.get(call) ?? [];
  tasks.push(task);
  callEndTasks.set(call, tasks);
}

export async function createCall(callData: {
  id?: string;
  parentId?: string;
  userId: string;
  organisationId: string;
  instanceId: string;
  agentId: string;
  platform: string;
  platformCallId?: string;
  calledId?: string;
  callerId?: string;
  modelName?: string;
  outboundTrunkId?: string;
  options?: any;
  metadata?: any;
}): Promise<any> {
  const call = await makeApiRequest('/api/agent-db/call', {
    method: 'POST',
    body: JSON.stringify(callData)
  }) as any;
  
  // Add start() and end() methods to the call object
  const startOnce = async () => {
    logger.debug({ call }, "logging starting call");
    try {
      return await makeApiRequest(`/api/agent-db/call/${call.id}/start`, {
        method: 'POST',
        body: JSON.stringify({
          userId: call.userId,
          organisationId: call.organisationId
        })
      });
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        err.status === 429 &&
        err.code === 'AGENT_CONCURRENCY_LIMIT_EXCEEDED'
      ) {
        throw new AgentConcurrencyLimitExceededBusyError({
          scope: err.scope,
          details: err.details,
          originalError: err.body?.error ?? err.body?.raw,
        });
      }
      throw err;
    }
  };
  // A fallback retry starts the same call again. The API would reset startedAt
  // and send the customer's start hook a second time, so a call starts once;
  // a failed start (e.g. busy) can be tried again.
  let started: Promise<unknown> | null = null;
  call.start = () => {
    started ??= startOnce().catch((err) => {
      started = null;
      throw err;
    });
    return started;
  };
  
  call.end = async (reason?: string, transactionLogs?: Array<{
    userId: string;
    organisationId: string;
    callId: string;
    type: string;
    data?: string;
    isFinal?: boolean;
    createdAt?: Date;
  }>, options?: CallEndOptions) => {
    // Make this function idempotent - if already called, return the existing promise
    if ((call as any)._endCalled) {
      logger.debug({ callId: call.id, reason }, "call.end() already called, returning existing promise");
      return (call as any)._endPromise;
    }

    // Mark as called and store the promise
    (call as any)._endCalled = true;

    logger.debug({ call, reason, transactionLogCount: transactionLogs?.length }, "logging ending call");
    const endCalledAt = performance.now();
    const realEnd = options?.endedAt;
    const endedAt =
      typeof realEnd === "number" && Number.isFinite(realEnd) ? Math.min(realEnd, endCalledAt) : endCalledAt;
    // Stored before any await, so a concurrent end() gets this same promise.
    const endPromise = (async () => {
      await beforeCallEnd?.(call).catch((err) => {
        logger.warn({ callId: call.id, err }, "before-end hook failed; ending the call anyway");
      });
      const tasks = (callEndTasks.get(call) ?? []).splice(0);
      callEndTasksTaken.add(call);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(
          tasks.map((task) =>
            task().catch((err) => {
              logger.warn({ callId: call.id, err }, "call end task failed; ending the call anyway");
            }),
          ),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.warn({ callId: call.id }, "call end tasks timed out; ending the call anyway");
            resolve();
          }, CALL_END_TASKS_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      const body: any = {
        reason,
        userId: call.userId,
        organisationId: call.organisationId,
        // The API dates the end this long before the request arrives, so the
        // waits above, and teardown before end(), do not lengthen the call.
        endDelayMs: Math.round(performance.now() - endedAt),
      };
      // Use provided transactionLogs, or fall back to batched logs on call object
      const logsToSend = transactionLogs || (call as any).batchedTransactionLogs;
      if (logsToSend && logsToSend.length > 0) {
        // Convert Date objects to ISO strings for JSON serialization
        body.transactionLogs = logsToSend.map((log: any) => ({
          ...log,
          createdAt: log.createdAt instanceof Date
            ? log.createdAt.toISOString()
            : log.createdAt ? new Date(log.createdAt).toISOString() : undefined
        }));
      }
      const corrections: Array<{ id: number; createdAt: Date }> | undefined =
        (call as any).transactionLogCorrections;
      if (corrections?.length) {
        body.transactionLogCorrections = corrections.map(({ id, createdAt }) => ({
          id,
          createdAt: createdAt.toISOString(),
        }));
      }
      return makeApiRequest(`/api/agent-db/call/${call.id}/end`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
    })();

    (call as any)._endPromise = endPromise;
    
    // Handle errors to ensure the promise is still stored even on failure
    return endPromise.catch((error) => {
      logger.error({ callId: call.id, err: error }, "error in call.end(), but keeping promise for idempotency");
      throw error;
    });
  };
  
  return call;
}

export async function endCallById(callId: string, reason?: string): Promise<any> {
  return makeApiRequest(`/api/agent-db/call/${callId}/end`, {
    method: 'POST',
    body: JSON.stringify({ reason })
  });
}

export async function setCallRecordingData(
  callId: string,
  recordingId: string,
  encryptionKey?: string,
): Promise<void> {
  const body: any = { recordingId };
  if (encryptionKey) {
    body.encryptionKey = encryptionKey;
  }
  await makeApiRequest(`/api/agent-db/call/${encodeURIComponent(callId)}/recording`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

// Create a new transaction log record
export async function createTransactionLog(transactionData: {
  userId: string;
  organisationId: string;
  callId: string;
  type: string;
  data?: string;
  isFinal?: boolean;
  createdAt?: Date;
}): Promise<any> {
  // we don't log status change events
  if (transactionData.type === 'status') {
    return null;
  }
  
  // Prepare the request body, converting Date to ISO string if present
  const requestBody: any = { ...transactionData };
  if (requestBody.createdAt instanceof Date) {
    requestBody.createdAt = requestBody.createdAt.toISOString();
  } else if (requestBody.createdAt) {
    // If it's already a string or other format, ensure it's a valid ISO string
    requestBody.createdAt = new Date(requestBody.createdAt).toISOString();
  }
  
  return makeApiRequest('/api/agent-db/transaction-log', {
    method: 'POST',
    body: JSON.stringify(requestBody)
  });
}

// Create a new invocation log record (compressed and stored server-side)
export async function saveInvocationLog(payload: InvocationLogPayload): Promise<any> {
  return makeApiRequest('/api/agent-db/invocation-log', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// One metered unit reading for the platform usage ledger.
export interface UsageRecordPayload {
  sessionId?: string;
  callId?: string;
  organisationId?: string;
  userId?: string;
  agentId?: string;
  technology: string;
  provider?: string;
  detail?: string;
  unit: string;
  quantity: number;
  finalised?: boolean;
  mode?: 'set' | 'increment';
  metadata?: any;
}

// Post one or more usage meters (LLM tokens, TTS characters, STT audio, …) to
// the platform usage ledger (POST /api/agent-db/usage). Accepts a single record
// or an array; never throws fatally for the caller (errors are logged upstream).
export async function saveUsage(
  records: UsageRecordPayload | UsageRecordPayload[],
): Promise<any> {
  const body = Array.isArray(records) ? { records } : records;
  return makeApiRequest('/api/agent-db/usage', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}



export { getApiBaseUrl, makeApiRequest };
