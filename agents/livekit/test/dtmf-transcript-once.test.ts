import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  DEFAULT_API_CONNECT_OPTIONS,
  initializeLogger,
  llm,
  tts,
  voice,
  type APIConnectOptions,
} from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";

// Received keypad digits reach the model through generateReply({ userInput }), and the SDK
// itself reports that input as a ConversationItemAdded user item, which is what writes the
// transcript row. voice-agent-runtime's DTMF flush must not log the digits as well: it once
// did, and every keypad entry was logged twice (three times on Ultravox). If this test fails
// after an SDK upgrade, the flush has to log the digits by hand again.
// Offline: a real pipeline AgentSession with a fake LLM, TTS and audio output.
// run: npx tsx --test test/dtmf-transcript-once.test.ts

initializeLogger({ pretty: false, level: "fatal" });

const SAMPLE_RATE = 24000;

class ReplyLLM extends llm.LLM {
  requests: llm.ChatContext[] = [];
  label() {
    return "fake.LLM";
  }
  chat({ chatCtx, toolCtx, connOptions }: { chatCtx: llm.ChatContext; toolCtx?: llm.ToolContext; connOptions?: APIConnectOptions }) {
    this.requests.push(chatCtx.copy());
    return new ReplyStream(this, { chatCtx, toolCtx, connOptions: connOptions ?? DEFAULT_API_CONNECT_OPTIONS });
  }
}

class ReplyStream extends llm.LLMStream {
  protected async run() {
    this.queue.put({ id: "reply", delta: { role: "assistant", content: "you said one, two, three, four" } });
  }
}

class SilentTTS extends tts.TTS {
  label = "fake.TTS";
  constructor() {
    super(SAMPLE_RATE, 1, { streaming: true });
  }
  synthesize(): tts.ChunkedStream {
    throw new Error("not used");
  }
  stream({ connOptions }: { connOptions?: APIConnectOptions } = {}) {
    return new SilentStream(this, connOptions);
  }
}

class SilentStream extends tts.SynthesizeStream {
  label = "fake.SynthesizeStream";
  protected async run() {
    for await (const input of this.input) {
      if (input === tts.SynthesizeStream.FLUSH_SENTINEL) {
        this.markStarted();
        const samples = SAMPLE_RATE / 10;
        const frame = new AudioFrame(new Int16Array(samples), SAMPLE_RATE, 1, samples);
        this.queue.put({ requestId: "r", segmentId: "s", frame, final: true });
      }
    }
    this.queue.put(tts.SynthesizeStream.END_OF_STREAM);
  }
}

class FakeAudioOutput extends EventEmitter {
  readonly canPause = false;
  #capturing = false;
  async captureFrame() {
    if (!this.#capturing) {
      this.#capturing = true;
      this.emit("playbackStarted", { createdAt: Date.now() });
    }
  }
  flush() {
    this.#capturing = false;
  }
  clearBuffer() {
    this.#capturing = false;
  }
  async waitForPlayout() {
    return { playbackPosition: 0, interrupted: false };
  }
  onAttached() {}
  onDetached() {}
  pause() {}
  resume() {}
}

async function until(done: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("generateReply({ userInput }) reports the digits as one user item and sends them to the model once", async (t) => {
  const model = new ReplyLLM();
  const session = new voice.AgentSession({ llm: model, tts: new SilentTTS() });
  session.output.audio = new FakeAudioOutput() as any;
  const items: Array<{ role: string; text: string }> = [];
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
    if (item.type === "message") items.push({ role: item.role, text: item.textContent ?? "" });
  });
  await session.start({ agent: new voice.Agent({ instructions: "You read back keypad digits." }) });
  t.after(() => session.close());

  // What flushDtmfBuffer does with the buffered digits.
  session.generateReply({ userInput: "1234" });
  await until(() => items.some((i) => i.role === "assistant"), "the reply");

  assert.deepEqual(
    items.filter((i) => i.role === "user"),
    [{ role: "user", text: "1234" }],
  );
  const lastRequest = model.requests.at(-1)!;
  const userTexts = lastRequest.items
    .filter((i): i is llm.ChatMessage => i.type === "message" && i.role === "user")
    .map((m) => m.textContent);
  assert.deepEqual(userTexts, ["1234"]);
});
