/**
 * Transcription of the human↔human segment of a bridged transfer
 * (`options.bridgedTransferTranscribe`).
 *
 * After a bridged transfer the AI has left the conversation, so nothing
 * transcribes the caller↔transfer-target conversation. When the option is
 * set the worker collects a speaker-labelled transcript of that segment:
 * the muted agent participant stays connected to the room after
 * `detachPrimaryAgentMediaAfterBridge` (the same connection the
 * bridgedTransferToAgent DTMF watch rides on), so this module opens one
 * rtc-node {@link AudioStream} per bridged human (the caller and the
 * transfer target are distinct room participants with their own audio
 * tracks) and pumps each into a side STT engine (aux-stt.ts
 * `startSideSttEngine`, the engine the auxiliary STT runs on).
 *
 * STT vendor selection mirrors the worker's own pipeline resolution: the
 * agent's configured `options.stt` via LiveKit Inference
 * (`inference.STT.fromModelString(resolvePipelineStt(agent))`, exactly what
 * AgentSession does with a string `stt`), defaulting to Deepgram when the
 * agent is a realtime model with no pipeline STT configured — the same
 * default as pipecat's `build_stt_service`. When
 * `LIVEKIT_PIPELINE_USE_PROVIDER_KEYS` is set the route is chosen as for the
 * pipeline STT (pipeline-routing.ts): the direct Deepgram plugin, or LiveKit
 * Inference for another vendor when the fallback is on. `options.
 * bridgedTransferTranscribe.provider` is IGNORED on LiveKit (it tunes the
 * voiceblender container's native STT); `language` is honoured best-effort
 * by threading it through the agent's STT options.
 *
 * Final utterances land in a {@link BridgeTranscriptCollector}, which posts
 * each one to the bridged-segment call record's transaction log (`user` =
 * caller, `agent` = transfer target — the B-party occupies the agent slot
 * of a two-party transcript) following the worker's streamed-vs-batched
 * convention (`instance.streamLog`), and renders the merged history for the
 * takeover agent's prompt.
 *
 * Usage is metered as `stt-bridge` rows on the bridged record: see
 * docs/call-transfers.md ("Billing the bridged-segment transcription").
 *
 * Everything here is best-effort: an STT failure must never disturb the
 * bridged call or the DTMF watch. See the pipecat reference implementation
 * (agents/pipecat/pipecat_aplisay/bridge_transcript.py) and
 * docs/call-transfers.md ("Transcribing the bridged segment").
 */

import { stt } from "@livekit/agents";
import { AudioStream, RoomEvent } from "@livekit/rtc-node";
import type { RemoteParticipant, Room, Track } from "@livekit/rtc-node";
import logger from "./logger.js";
import {
  addCallEndTask,
  createTransactionLog,
  saveUsage as defaultSaveUsage,
} from "./api-client.js";
import type { Agent, Call, UsageRecordPayload } from "./api-client.js";
import { buildStandaloneStt } from "./pipeline-routing.js";
import { sttUsageVendor, type VendorDetail } from "./usage-vendors.js";
import { waitForAudioTrack, waitForRemoteParticipant } from "./room-tracks.js";
import {
  errorText,
  frames,
  startSideSttEngine,
  type AuxAudioSource,
  type SideSttEngine,
} from "./aux-stt.js";

/** Speaker labels — the exact strings pipecat's collector renders. */
export const CALLER = "caller";
export const TARGET = "transfer target";

/** Ledger technology for bridged-segment STT usage rows (distinct from `stt` and `stt-aux`). */
export const BRIDGE_STT_TECHNOLOGY = "stt-bridge";

/** caller → "user", transfer target → "agent" (the B-party occupies the agent slot). */
const SPEAKER_LOG_TYPE: Record<string, string> = {
  [CALLER]: "user",
  [TARGET]: "agent",
};

/** Both bridged humans are telephony audio; STT streams resample as needed. */
const BRIDGE_STT_SAMPLE_RATE = 16000;

/** How long dispose() waits for the engines to stop before it writes the usage they reported. */
export const ENGINE_STOP_TIMEOUT_MS = 3_000;

/** Normalised `options.bridgedTransferTranscribe`. `provider` is unused on LiveKit. */
export interface BridgedTranscribeConfig {
  provider: string;
  language: string | null;
}

/**
 * Normalise `options.bridgedTransferTranscribe` to null (off) or
 * `{provider, language}`. Lenient — the server validated the shape at save
 * time. Mirrors pipecat's `parse_transcribe_option`: absent/false/
 * `enabled:false` → off; `true` → defaults.
 */
export function parseBridgedTranscribeOption(
  options: any,
): BridgedTranscribeConfig | null {
  const raw = options?.bridgedTransferTranscribe;
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { provider: "elevenlabs", language: null };
  if (typeof raw !== "object" || Array.isArray(raw) || raw.enabled === false) {
    return null;
  }
  return {
    provider: String(raw.provider || "elevenlabs"),
    language: typeof raw.language === "string" && raw.language.trim()
      ? raw.language.trim()
      : null,
  };
}

/**
 * Accumulates final utterances from the two bridged humans (mirrors
 * pipecat's BridgeTranscriptCollector).
 *
 * `call` is the bridged-segment call record (`telephony:bridged-call`) the
 * entries are logged against; `streamLog` follows the worker's convention
 * (live POST per entry when `instance.streamLog`, otherwise batched onto
 * the record's `batchedTransactionLogs`, flushed by `call.end()`).
 */
export class BridgeTranscriptCollector {
  private readonly entries: Array<{
    at: number;
    speaker: string;
    text: string;
  }> = [];

  constructor(
    private readonly call: Call,
    private readonly streamLog: boolean,
    /** Injectable monotonic clock (tests). */
    private readonly now: () => number = () => performance.now(),
  ) {}

  get length(): number {
    return this.entries.length;
  }

  async add(speaker: string, text: string): Promise<void> {
    const trimmed = (text || "").trim();
    if (!trimmed) return;
    this.entries.push({ at: this.now(), speaker, text: trimmed });
    const entry = {
      userId: this.call.userId,
      organisationId: this.call.organisationId,
      callId: this.call.id,
      type: SPEAKER_LOG_TYPE[speaker] ?? "user",
      data: trimmed,
      isFinal: true,
      createdAt: new Date(),
    };
    if (this.streamLog) {
      try {
        await createTransactionLog(entry);
      } catch (e) {
        logger.warn(
          { e, callId: this.call.id },
          "bridgedTransferTranscribe: transcript log post failed",
        );
      }
    } else {
      const batched = ((this.call as any).batchedTransactionLogs ??= []);
      batched.push(entry);
    }
  }

  /**
   * Merged, chronologically ordered `> caller:` / `> transfer target:`
   * lines — same shape as `${parentTranscript}` and pipecat's render().
   */
  render(): string {
    return [...this.entries]
      .sort((a, b) => a.at - b.at)
      .map((e) => `> ${e.speaker}: ${e.text}\n`)
      .join("");
  }
}

/** The agent with the transcribe option's `language` (if any) overriding its STT language. */
export function bridgeSttAgent(agent: Agent, language?: string | null): Agent {
  if (!language) return agent;
  return {
    ...agent,
    options: {
      ...(agent.options || {}),
      stt: { ...((agent.options as any)?.stt || {}), language },
    },
  } as Agent;
}

/**
 * A fresh STT instance for one bridged human, safe to run alongside
 * anything else. Reuses the agent's configured STT vendor exactly as the
 * pipeline does — `inference.STT.fromModelString(resolvePipelineStt(...))`
 * (what AgentSession does with a string `stt`), whose default is Deepgram
 * nova-3 when `options.stt` is absent (realtime models) — or the direct
 * Deepgram plugin under LIVEKIT_PIPELINE_USE_PROVIDER_KEYS (routed as
 * pipeline-routing.ts routes the pipeline STT). A `language` from the
 * transcribe option overrides the agent's STT language.
 */
export function buildBridgeStt(agent: Agent, language?: string | null): stt.STT {
  return buildStandaloneStt(bridgeSttAgent(agent, language), "bridge-stt");
}

/** Canonical billing `{vendor, detail}` for the bridged-segment engines. */
export function resolveBridgeSttVendor(agent: Agent, language?: string | null): VendorDetail {
  try {
    return sttUsageVendor(bridgeSttAgent(agent, language));
  } catch {
    const configured = (agent?.options as any)?.stt?.vendor;
    const vendor =
      typeof configured === "string"
        ? configured.split("/")[0]?.split(":")[0]?.trim().toLowerCase()
        : undefined;
    // Deepgram is what buildBridgeStt runs when the agent names no STT.
    return { vendor: vendor || "deepgram" };
  }
}

/** Live bridged-segment transcription: snapshot for the takeover prompt + teardown. */
export interface BridgeTranscriptionHandle {
  /** Chronologically merged `> caller:` / `> transfer target:` lines so far. */
  render(): string;
  /** Stop both engines and write their `stt-bridge` usage. Idempotent. */
  dispose(): Promise<void>;
  /** Usage so far, summed over both legs. */
  readonly usage: { milliseconds: number; characters: number };
}

export interface ArmBridgedTranscriptionParams {
  /** The worker's connected RTC room (ctx.room). */
  room: Room;
  /** Server-side room name, for logging. */
  roomName: string;
  /** Identity of the original caller participant. */
  callerIdentity?: string | null;
  /** Identity of the bridged transfer-target participant. */
  targetIdentity: string;
  /** The telephony:bridged-call record covering the caller↔target bridge. */
  bridgedCall: Call;
  /** The transferring agent — source of the STT vendor configuration. */
  agent: Agent;
  transcribe: BridgedTranscribeConfig;
  /** instance.streamLog: live transaction-log POST per utterance vs batch. */
  streamLog: boolean;
  /** Injection points (tests). */
  deps?: {
    buildStt?: (agent: Agent, language?: string | null) => stt.STT;
    resolveTrack?: (room: Room, identity: string) => Promise<Track>;
    openAudioStream?: (track: Track) => AuxAudioSource;
    saveUsage?: (records: UsageRecordPayload[]) => Promise<unknown>;
    addCallEndTask?: (call: Call, task: () => Promise<void>) => void;
  };
}

async function defaultResolveTrack(room: Room, identity: string): Promise<Track> {
  const participant = await waitForRemoteParticipant(room, identity);
  return waitForAudioTrack(room, participant);
}

function defaultOpenAudioStream(track: Track): AuxAudioSource {
  return new AudioStream(track, {
    sampleRate: BRIDGE_STT_SAMPLE_RATE,
    numChannels: 1,
  }) as unknown as AuxAudioSource;
}

/**
 * Arm bridged-segment transcription: one STT engine per bridged human,
 * fed from that participant's room audio track. Self-disposes when either
 * bridged leg disconnects or the room connection drops; the takeover path
 * disposes it explicitly, and ending the bridged record disposes it and
 * waits for its usage write. Never throws: transcription is best-effort.
 */
export function armBridgedTranscription(
  params: ArmBridgedTranscriptionParams,
): BridgeTranscriptionHandle {
  const {
    room,
    roomName,
    callerIdentity,
    targetIdentity,
    bridgedCall,
    agent,
    transcribe,
    streamLog,
  } = params;
  const buildStt = params.deps?.buildStt ?? buildBridgeStt;
  const resolveTrack = params.deps?.resolveTrack ?? defaultResolveTrack;
  const openAudioStream = params.deps?.openAudioStream ?? defaultOpenAudioStream;
  const saveUsage = params.deps?.saveUsage ?? defaultSaveUsage;
  const onCallEnd = params.deps?.addCallEndTask ?? addCallEndTask;

  const collector = new BridgeTranscriptCollector(bridgedCall, streamLog);
  const vendor = resolveBridgeSttVendor(agent, transcribe.language);
  const usage = { milliseconds: 0, characters: 0 };
  const engines: SideSttEngine[] = [];
  let disposed = false;
  let disposing: Promise<void> | null = null;
  const cleanups: Array<() => void> = [];

  const writeUsage = async (): Promise<void> => {
    const records: UsageRecordPayload[] = (["milliseconds", "characters"] as const)
      .filter((unit) => usage[unit] > 0)
      .map((unit) => ({
        sessionId: bridgedCall.id,
        callId: bridgedCall.id,
        organisationId: bridgedCall.organisationId,
        userId: bridgedCall.userId,
        agentId: bridgedCall.agentId,
        technology: BRIDGE_STT_TECHNOLOGY,
        provider: vendor.vendor,
        detail: vendor.detail,
        unit,
        quantity: Math.round(usage[unit]),
        mode: "set",
        finalised: true,
      }));
    if (!records.length) return;
    try {
      await saveUsage(records);
    } catch (e) {
      logger.warn(
        { err: errorText(e), roomName, bridgedCallId: bridgedCall.id },
        "bridgedTransferTranscribe: usage write failed",
      );
    }
  };

  const dispose = (): Promise<void> => {
    if (disposing) return disposing;
    disposing = (async () => {
      disposed = true;
      room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
      room.off(RoomEvent.Disconnected, onRoomDisconnected);
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch (e) {
          logger.debug({ e, roomName }, "bridgedTransferTranscribe: cleanup step failed");
        }
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(engines.map((engine) => engine.dispose())),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.warn({ roomName }, "bridgedTransferTranscribe: engines did not stop in time; writing the usage reported so far");
            resolve();
          }, ENGINE_STOP_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      await writeUsage();
      logger.info(
        { roomName, entries: collector.length, ...usage },
        "bridgedTransferTranscribe: transcription disposed",
      );
    })();
    return disposing;
  };

  const onParticipantDisconnected = (p: RemoteParticipant): void => {
    const identity = p?.identity ?? (p as any)?.info?.identity;
    if (
      identity === targetIdentity ||
      (callerIdentity && identity === callerIdentity)
    ) {
      void dispose();
    }
  };
  const onRoomDisconnected = (): void => {
    void dispose();
  };
  room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
  room.on(RoomEvent.Disconnected, onRoomDisconnected);
  onCallEnd(bridgedCall, dispose);

  const runLeg = async (identity: string, speaker: string): Promise<void> => {
    try {
      const track = await resolveTrack(room, identity);
      if (disposed) return;

      const sttInstance = buildStt(agent, transcribe.language);
      let engineStopped = false;
      const engine = startSideSttEngine({
        label: "bridgedTransferTranscribe",
        roomName,
        subject: `${speaker} (${identity})`,
        stt: sttInstance,
        onTranscript: (text) => void collector.add(speaker, text),
        onUsage: (unit, quantity) => {
          usage[unit] += quantity;
        },
        onEngineStopped: () => {
          engineStopped = true;
        },
      });
      // No await since the disposed check above, so a later dispose() waits for this engine.
      engines.push(engine);
      const audio = openAudioStream(track);
      cleanups.push(() => {
        void audio.cancel?.().catch?.(() => {});
      });
      logger.info(
        { roomName, identity, speaker, label: sttInstance.label },
        "bridgedTransferTranscribe: STT stream armed for bridged leg",
      );
      for await (const frame of frames(audio)) {
        if (disposed || engineStopped) break;
        engine.push(frame);
      }
    } catch (e) {
      // Best-effort: a failed leg must not disturb the bridge, the other
      // leg's transcription, or the DTMF watch.
      if (!disposed) {
        logger.warn(
          { err: errorText(e), roomName, identity, speaker },
          "bridgedTransferTranscribe: leg transcription failed (continuing without it)",
        );
      }
    }
  };

  if (callerIdentity) {
    void runLeg(callerIdentity, CALLER);
  } else {
    logger.warn(
      { roomName },
      "bridgedTransferTranscribe: no caller identity; transcribing target leg only",
    );
  }
  void runLeg(targetIdentity, TARGET);

  logger.info(
    { roomName, callerIdentity, targetIdentity, language: transcribe.language, streamLog },
    "bridgedTransferTranscribe: bridged-segment transcription armed",
  );

  return {
    render: () => collector.render(),
    dispose,
    get usage() {
      return { ...usage };
    },
  };
}
