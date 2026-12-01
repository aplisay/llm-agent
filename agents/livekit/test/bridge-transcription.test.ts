import { test } from "node:test";
import assert from "node:assert/strict";
import { stt } from "@livekit/agents";
import {
  parseBridgedTranscribeOption,
  armBridgedTranscription,
  bridgeSttAgent,
  resolveBridgeSttVendor,
  BridgeTranscriptCollector,
  BRIDGE_STT_TECHNOLOGY,
  CALLER,
  TARGET,
} from "../lib/bridge-transcription.js";

// Option parser, transcript collector, and the arm/pump/meter loop for
// options.bridgedTransferTranscribe.
// run: node --import tsx --test test/bridge-transcription.test.ts

const makeCall = () =>
  ({
    id: "call-1",
    userId: "user-1",
    organisationId: "org-1",
  }) as any;

test("parseBridgedTranscribeOption: absent/false/disabled give null", () => {
  assert.equal(parseBridgedTranscribeOption(undefined), null);
  assert.equal(parseBridgedTranscribeOption({}), null);
  assert.equal(
    parseBridgedTranscribeOption({ bridgedTransferTranscribe: false }),
    null,
  );
  assert.equal(
    parseBridgedTranscribeOption({
      bridgedTransferTranscribe: { enabled: false, provider: "deepgram" },
    }),
    null,
  );
  // Malformed shapes are off, not errors (lenient like pipecat).
  assert.equal(
    parseBridgedTranscribeOption({ bridgedTransferTranscribe: "yes" }),
    null,
  );
  assert.equal(
    parseBridgedTranscribeOption({ bridgedTransferTranscribe: ["deepgram"] }),
    null,
  );
});

test("parseBridgedTranscribeOption: true and object forms normalise", () => {
  assert.deepEqual(
    parseBridgedTranscribeOption({ bridgedTransferTranscribe: true }),
    { provider: "elevenlabs", language: null },
  );
  assert.deepEqual(
    parseBridgedTranscribeOption({ bridgedTransferTranscribe: {} }),
    { provider: "elevenlabs", language: null },
  );
  assert.deepEqual(
    parseBridgedTranscribeOption({
      bridgedTransferTranscribe: { provider: "deepgram", language: "en-GB" },
    }),
    { provider: "deepgram", language: "en-GB" },
  );
  // enabled: true is the explicit-on idiom.
  assert.deepEqual(
    parseBridgedTranscribeOption({
      bridgedTransferTranscribe: { enabled: true, language: " fr " },
    }),
    { provider: "elevenlabs", language: "fr" },
  );
});

test("collector: entries are speaker-labelled and batched onto the call record", async () => {
  const call = makeCall();
  const collector = new BridgeTranscriptCollector(call, false);
  await collector.add(CALLER, "  hello there  ");
  await collector.add(TARGET, "hi, how can I help");
  await collector.add(CALLER, ""); // empty finals are dropped
  assert.equal(collector.length, 2);

  const batched = (call as any).batchedTransactionLogs;
  assert.equal(batched.length, 2);
  assert.deepEqual(
    batched.map((e: any) => ({
      callId: e.callId,
      type: e.type,
      data: e.data,
      isFinal: e.isFinal,
    })),
    [
      { callId: "call-1", type: "user", data: "hello there", isFinal: true },
      {
        callId: "call-1",
        type: "agent",
        data: "hi, how can I help",
        isFinal: true,
      },
    ],
  );
  assert.equal(batched[0].userId, "user-1");
  assert.equal(batched[0].organisationId, "org-1");
});

test("collector: render merges chronologically across speakers", async () => {
  let clock = 0;
  const collector = new BridgeTranscriptCollector(makeCall(), false, () => clock);
  clock = 30;
  await collector.add(TARGET, "who is calling");
  clock = 10;
  await collector.add(CALLER, "hello");
  clock = 20;
  await collector.add(CALLER, "it's me");
  assert.equal(
    collector.render(),
    "> caller: hello\n> caller: it's me\n> transfer target: who is calling\n",
  );
});

test("collector: empty collector renders empty string", () => {
  const collector = new BridgeTranscriptCollector(makeCall(), false);
  assert.equal(collector.render(), "");
  assert.equal(collector.length, 0);
});

// ---- arm/pump loop and metering with fakes (no SDK connections) -----------

test("BRIDGE_STT_TECHNOLOGY is its own ledger technology", () => {
  assert.equal(BRIDGE_STT_TECHNOLOGY, "stt-bridge");
});

test("resolveBridgeSttVendor: the agent's pipeline STT, with the transcribe language", () => {
  assert.deepEqual(resolveBridgeSttVendor({ id: "a", options: {} } as any), {
    vendor: "deepgram",
    detail: "deepgram/nova-3",
  });
  assert.deepEqual(
    resolveBridgeSttVendor({ id: "a", options: { stt: { vendor: "assemblyai" } } } as any, "en"),
    { vendor: "assemblyai", detail: "assemblyai/universal-streaming" },
  );
  const agent = { id: "a", options: { stt: { vendor: "deepgram", language: "en" } } } as any;
  assert.deepEqual((bridgeSttAgent(agent, "fr").options as any).stt, { vendor: "deepgram", language: "fr" });
  assert.equal(bridgeSttAgent(agent, null), agent);
  assert.equal(agent.options.stt.language, "en", "input not mutated");
});

test("resolveBridgeSttVendor: an STT that cannot be resolved falls back to its vendor, else deepgram", () => {
  const unresolvable = (vendor?: string) =>
    ({
      id: "a",
      options: {
        stt: {
          vendor,
          get language(): string {
            throw new Error("bad language");
          },
        },
      },
    }) as any;
  assert.deepEqual(resolveBridgeSttVendor(unresolvable("assemblyai")), { vendor: "assemblyai" });
  assert.deepEqual(resolveBridgeSttVendor(unresolvable()), { vendor: "deepgram" });
});

function fakeRoom() {
  const handlers = new Map<any, (...a: any[]) => void>();
  return {
    on(evt: any, cb: (...a: any[]) => void) {
      handlers.set(evt, cb);
    },
    off(evt: any) {
      handlers.delete(evt);
    },
    emit(evt: any, ...args: any[]) {
      handlers.get(evt)?.(...args);
    },
    handlerCount: () => handlers.size,
  } as any;
}

/** Minimal stand-in for stt.SpeechStream: emits one FINAL after N pushed frames. */
class FakeSpeechStream {
  pushed: any[] = [];
  flushes = 0;
  private queue: any[] = [];
  private waiters: Array<(r: IteratorResult<any>) => void> = [];
  private ended = false;
  constructor(private readonly finalAfterFrames: number, private readonly text: string) {}
  flush() {
    this.flushes += 1;
  }
  pushFrame(frame: any) {
    if (this.ended) throw new Error("input ended");
    this.pushed.push(frame);
    if (this.pushed.length === this.finalAfterFrames) {
      this.put({ type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text: this.text }] });
    }
  }
  private put(ev: any) {
    const w = this.waiters.shift();
    if (w) w({ value: ev, done: false });
    else this.queue.push(ev);
  }
  endInput() {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  close() {
    this.endInput();
  }
  next(): Promise<IteratorResult<any>> {
    if (this.queue.length) return Promise.resolve({ value: this.queue.shift(), done: false });
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((r) => this.waiters.push(r));
  }
  [Symbol.asyncIterator]() {
    return this;
  }
}

/** Fake stt.STT: an emitter (metrics_collected / error) around one stream. */
function fakeStt(stream: FakeSpeechStream) {
  const handlers = new Map<string, Set<(ev: any) => void>>();
  return {
    label: "fake.STT",
    closed: 0,
    stream: () => stream,
    async close() {
      this.closed += 1;
    },
    on(evt: string, cb: (ev: any) => void) {
      (handlers.get(evt) ?? handlers.set(evt, new Set()).get(evt)!).add(cb);
    },
    off(evt: string, cb: (ev: any) => void) {
      handlers.get(evt)?.delete(cb);
    },
    emit(evt: string, ev: any) {
      for (const cb of handlers.get(evt) ?? []) cb(ev);
    },
  } as any;
}

/** `n` 20 ms frames at 16 kHz, one per event-loop turn. */
async function* audioFrames(n: number) {
  for (let i = 0; i < n; i++) {
    await new Promise((r) => setImmediate(r));
    yield { sampleRate: 16000, samplesPerChannel: 320, channels: 1 } as any;
  }
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const bridgedCall = () =>
  ({
    id: "bridged-1",
    userId: "user-1",
    organisationId: "org-1",
    agentId: "agent-1",
  }) as any;

/** Arm with fakes: one engine per leg, keyed by the participant whose track it reads. */
function armWithFakes(
  legs: Record<string, FakeSpeechStream>,
  opts: { resolveTrack?: (identity: string) => Promise<any> } = {},
) {
  const room = fakeRoom();
  const call = bridgedCall();
  const engines: Record<string, any> = {};
  const saved: any[][] = [];
  const endTasks: Array<() => Promise<void>> = [];
  let nextLeg = "";
  const handle = armBridgedTranscription({
    room,
    roomName: "room-1",
    callerIdentity: "caller-id",
    targetIdentity: "target-id",
    bridgedCall: call,
    agent: { id: "agent-1", options: {} } as any,
    transcribe: { provider: "elevenlabs", language: null },
    streamLog: false,
    deps: {
      // The target's track resolves a timer tick after the caller's, so the
      // caller's engine is always built first and `nextLeg` cannot be overwritten.
      resolveTrack: async (_room, identity) => {
        const track = opts.resolveTrack
          ? await opts.resolveTrack(identity)
          : await new Promise((r) => setTimeout(() => r({ identity }), identity === "target-id" ? 5 : 0));
        nextLeg = identity;
        return track as any;
      },
      buildStt: () => (engines[nextLeg] = fakeStt(legs[nextLeg]!)),
      openAudioStream: () => Object.assign(audioFrames(5), { cancel: async () => {} }),
      saveUsage: async (records) => void saved.push(records),
      addCallEndTask: (c, task) => {
        assert.equal(c, call);
        endTasks.push(task);
      },
    },
  });
  return { room, call, engines, saved, endTasks, handle };
}

test("armBridgedTranscription: both legs transcribed; their usage is written once as stt-bridge rows on the bridged record", async () => {
  const caller = new FakeSpeechStream(3, " hello there ");
  const target = new FakeSpeechStream(2, "how can I help");
  const { room, call, engines, saved, endTasks, handle } = armWithFakes({
    "caller-id": caller,
    "target-id": target,
  });
  assert.equal(endTasks.length, 1, "ending the bridged record waits for the usage write");

  await waitFor(
    () => (call.batchedTransactionLogs?.length ?? 0) === 2,
    "both finals",
  );
  assert.match(handle.render(), /> caller: hello there\n/);
  assert.match(handle.render(), /> transfer target: how can I help\n/);

  // Only what each engine reports sending to the vendor is metered.
  assert.equal(handle.usage.milliseconds, 0);
  engines["caller-id"].emit("metrics_collected", { type: "stt_metrics", audioDurationMs: 1200 });
  engines["target-id"].emit("metrics_collected", { type: "stt_metrics", audioDurationMs: 800 });
  assert.equal(handle.usage.milliseconds, 2000);
  assert.equal(handle.usage.characters, "hello there".length + "how can I help".length);
  assert.equal(saved.length, 0, "nothing written while the bridge is up");

  await endTasks[0]!();
  assert.equal(caller.flushes, 1, "each engine is asked for its last usage interval");
  assert.equal(target.flushes, 1);
  assert.equal(engines["caller-id"].closed, 1);
  assert.equal(engines["target-id"].closed, 1);
  assert.equal(room.handlerCount(), 0, "room listeners removed");

  const common = {
    sessionId: "bridged-1",
    callId: "bridged-1",
    organisationId: "org-1",
    userId: "user-1",
    agentId: "agent-1",
    technology: "stt-bridge",
    provider: "deepgram",
    detail: "deepgram/nova-3",
    mode: "set",
    finalised: true,
  };
  assert.deepEqual(saved, [
    [
      { ...common, unit: "milliseconds", quantity: 2000 },
      { ...common, unit: "characters", quantity: "hello there".length + "how can I help".length },
    ],
  ]);

  // The leg's own disconnect handler and the record's end share one dispose.
  await handle.dispose();
  await endTasks[0]!();
  assert.equal(saved.length, 1, "written once");
});

test("armBridgedTranscription: engines that accept no audio (e.g. rejected credentials) write no rows", async () => {
  const { saved, handle } = armWithFakes({
    "caller-id": new FakeSpeechStream(99, "never"),
    "target-id": new FakeSpeechStream(99, "never"),
  });
  await new Promise((r) => setTimeout(r, 50));
  await handle.dispose();
  assert.deepEqual(handle.usage, { milliseconds: 0, characters: 0 });
  assert.equal(saved.length, 0);
});

test("armBridgedTranscription: a bridged leg leaving disposes it and writes the usage", async () => {
  const { RoomEvent } = await import("@livekit/rtc-node");
  const caller = new FakeSpeechStream(99, "never");
  const { room, engines, saved } = armWithFakes({
    "caller-id": caller,
    "target-id": new FakeSpeechStream(99, "never"),
  });
  await waitFor(() => Boolean(engines["caller-id"] && engines["target-id"]), "both engines");
  engines["caller-id"].emit("metrics_collected", { type: "stt_metrics", audioDurationMs: 500 });

  room.emit(RoomEvent.ParticipantDisconnected, { identity: "someone-else" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.length, 0, "another participant leaving does not stop it");

  room.emit(RoomEvent.ParticipantDisconnected, { info: { identity: "target-id" } });
  await waitFor(() => saved.length === 1, "the usage write");
  assert.deepEqual(
    saved[0].map((r: any) => [r.unit, r.quantity]),
    [["milliseconds", 500]],
  );
  assert.equal(caller.flushes, 1);
});

test("armBridgedTranscription: disposed before the tracks resolve, no engine starts and nothing is written", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const { engines, saved, handle } = armWithFakes(
    {
      "caller-id": new FakeSpeechStream(1, "x"),
      "target-id": new FakeSpeechStream(1, "y"),
    },
    { resolveTrack: async (identity) => (await gate, { identity }) },
  );
  await handle.dispose();
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Object.keys(engines), []);
  assert.equal(saved.length, 0);
});
