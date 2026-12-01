import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { initializeLogger } from "@livekit/agents";
import { buildRealtimeLlmOptions } from "../lib/voice-session-factory.js";
import { RealtimeModel } from "../plugins/ultravox/src/realtime/realtime_model.js";
import { UltravoxClient } from "../plugins/ultravox/src/realtime/ultravox_client.js";

// Ultravox sends each user_text_message back as a `role: user, medium: text` transcript.
// The SDK logs the message when it sends it (keypad digits through generateReply's
// userInput), so the plugin must not pass the echo on as a user transcription: that made a
// third copy of every keypad entry in the transcript.
// run: npx tsx --test test/ultravox-text-echo.test.ts

initializeLogger({ pretty: false, level: process.env.TEST_LOG || "fatal" });

const ULTRAVOX = "livekit:ultravox/ultravox-v0.7";
const voiceAgent = { prompt: "You are a test agent.", options: { tts: { vendor: "ultravox" } }, functions: [] } as any;
const textOutputAgent = { prompt: "You are a test agent.", options: { tts: { vendor: "cartesia" } }, functions: [] } as any;

const userText = (ordinal: number, text: string) =>
  ({ type: "transcript", role: "user", medium: "text", ordinal, text, delta: null, final: true });
const userVoice = (ordinal: number, text: string) =>
  ({ type: "transcript", role: "user", medium: "voice", ordinal, text, delta: null, final: true });
const userVoiceDelta = (ordinal: number, delta: string, final = false) =>
  ({ type: "transcript", role: "user", medium: "voice", ordinal, delta, final });
const agentText = (ordinal: number, text: string) =>
  ({ type: "transcript", role: "agent", medium: "text", ordinal, text, delta: null, final: true });
const state = (s: string) => ({ type: "state", state: s });

/** A session joined to a stand-in Ultravox; records final user transcriptions and barge-ins. */
async function session(t: TestContext, agent: any) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const { port } = wss.address() as AddressInfo;
  t.mock.method(UltravoxClient.prototype, "createCall", async () => ({ callId: "uv-test", joinUrl: `ws://127.0.0.1:${port}/` }));
  t.mock.method(UltravoxClient.prototype, "deleteCall", async () => {});
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });

  const model = new RealtimeModel({ ...buildRealtimeLlmOptions(ULTRAVOX, agent, "call-1"), apiKey: "test-key" } as any);
  const connected = once(wss, "connection") as Promise<[WebSocket]>;
  const s = model.session();
  const created = once(s as any, "session_created");
  const transcripts: string[] = [];
  const bargeIns: string[] = [];
  s.on("input_audio_transcription_completed", (e: any) => e.isFinal && transcripts.push(e.transcript));
  s.on("input_speech_started", () => bargeIns.push("started"));
  await s.updateTools({
    lookup: { description: "lookup", parameters: { type: "object", properties: {} }, execute: async () => "{}" },
  } as any);
  const [socket] = await connected;
  await created;
  await new Promise((resolve) => setImmediate(resolve));

  /** Send `frames`, then a marker user turn, and wait until the session has handled the marker. */
  const replay = async (frames: object[]) => {
    for (const frame of frames) socket.send(JSON.stringify(frame));
    const marker = `END-${Math.random()}`;
    await new Promise<void>((resolve) => {
      const onDone = (e: any) => {
        if (e.transcript !== marker) return;
        s.off("input_audio_transcription_completed", onDone);
        resolve();
      };
      s.on("input_audio_transcription_completed", onDone);
      socket.send(JSON.stringify(userVoice(1000, marker)));
    });
    transcripts.pop();
  };
  return { s, transcripts, bargeIns, replay };
}

test("the echo of keypad digits sent as text is not a user transcription", async (t) => {
  const { s, transcripts, replay } = await session(t, voiceAgent);
  // The staging order: the echo, the reply, the caller speaking.
  await replay([userText(1, "1234"), agentText(2, "you said one, two, three, four"), userVoice(3, "Thanks")]);
  await s.close();
  assert.deepEqual(transcripts, ["Thanks"]);
});

test("an echo arriving mid spoken turn does not cut that turn short", async (t) => {
  const { s, transcripts, replay } = await session(t, voiceAgent);
  await replay([userVoiceDelta(3, "Sorry, can"), userText(4, "1234"), userVoiceDelta(3, " you repeat that?", true)]);
  await s.close();
  assert.deepEqual(transcripts, ["Sorry, can you repeat that?"]);
});

test("in text-output mode the echo does not interrupt the agent", async (t) => {
  const { s, bargeIns, replay } = await session(t, textOutputAgent);
  await replay([agentText(2, "Please key in the code."), state("listening"), userText(3, "1234")]);
  await s.close();
  // The end marker is itself a new user turn, so it raises the only one.
  assert.equal(bargeIns.length, 1);
});
