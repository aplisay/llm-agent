import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTransferTranscriptGate,
  LATE_USER_TRANSCRIPT_MS,
} from "../lib/transfer-transcript-gate.js";

// While a blind transfer holds the caller's transcript, the turn that asked for
// the transfer must still be logged: Ultravox delivers the caller's final
// transcript after the transfer tool call (staging, 2026-10-14: 0.18 s after).
// A consultative transfer holds nothing back: the caller is still talking to
// the agent while the TransferAgent talks to the target in another room.
// run: npx tsx --test test/transfer-transcript-gate.test.ts

function setup() {
  let clock = 10_000;
  let inProgress = false;
  const gate = createTransferTranscriptGate({
    transferInProgress: () => inProgress,
    now: () => clock,
  });
  return {
    gate,
    at: (ms: number) => (clock = ms),
    setInProgress: (value: boolean) => (inProgress = value),
    /** A blind transfer: the handler sets the flag at once and clears it before its tool call ends. */
    startTransfer: () => {
      const callEnded = gate.noteTransferRequested("blind");
      inProgress = true;
      return () => {
        inProgress = false;
        callEnded();
      };
    },
  };
}

test("everything passes when no transfer is in progress", () => {
  const { gate } = setup();
  assert.equal(gate.allows({ role: "user" }), true);
  assert.equal(gate.allows({ role: "assistant", createdAt: 1 }), true);
});

test("the caller's transcript that arrives just after the transfer tool call is logged", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer();
  at(20_181);
  assert.equal(gate.allows({ role: "user" }), true);
  at(20_000 + LATE_USER_TRANSCRIPT_MS);
  assert.equal(gate.allows({ role: "user" }), true);
});

test("the caller's speech later in the transfer stays held back", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer();
  at(20_000 + LATE_USER_TRANSCRIPT_MS + 1);
  assert.equal(gate.allows({ role: "user" }), false);
});

test("an absent operation is a blind transfer, as in the transfer handler", () => {
  const { gate, at, setInProgress } = setup();
  at(20_000);
  gate.noteTransferRequested();
  setInProgress(true);
  at(30_000);
  assert.equal(gate.allows({ role: "user" }), false);
});

test("agent speech that started before the transfer request is logged when its playout ends", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer();
  at(22_500);
  assert.equal(gate.allows({ role: "assistant", createdAt: 19_200 }), true);
});

test("agent speech that started after the transfer request stays held back", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer();
  at(20_400);
  assert.equal(gate.allows({ role: "assistant", createdAt: 20_100 }), false);
  assert.equal(gate.allows({ role: "assistant" }), false);
});

test("a consultative transfer holds nothing back while the consultation runs", () => {
  const { gate, at, setInProgress } = setup();
  at(20_000);
  const callEnded = gate.noteTransferRequested("consultative");
  // The tool call returns once the target answers; the flag is set then and
  // stays set until the target accepts or declines.
  at(35_000);
  setInProgress(true);
  callEnded();
  at(60_000);
  assert.equal(gate.allows({ role: "user" }), true);
  assert.equal(gate.allows({ role: "assistant", createdAt: 55_000 }), true);
  assert.equal(gate.allows({ role: "assistant" }), true);
});

test("a blind request refused during a consultation does not hold the consultation back", () => {
  const { gate, at, setInProgress } = setup();
  gate.noteTransferRequested("consultative")();
  setInProgress(true);
  at(40_000);
  gate.noteTransferRequested("blind")();
  at(50_000);
  assert.equal(gate.allows({ role: "user" }), true);
  assert.equal(gate.allows({ role: "assistant", createdAt: 45_000 }), true);
});

test("a refused second request does not end the running blind transfer's hold", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer();
  at(21_000);
  const refusedCallEnded = gate.noteTransferRequested("blind");
  refusedCallEnded();
  refusedCallEnded();
  at(30_000);
  assert.equal(gate.allows({ role: "user" }), false);
});

test("the window follows the latest transfer request", () => {
  const { gate, at, startTransfer } = setup();
  at(20_000);
  startTransfer()();
  at(60_000);
  startTransfer();
  at(60_200);
  assert.equal(gate.allows({ role: "user" }), true);
  assert.equal(gate.allows({ role: "assistant", createdAt: 30_000 }), true);
  assert.equal(gate.allows({ role: "assistant", createdAt: 60_100 }), false);
});
