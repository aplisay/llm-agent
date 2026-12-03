/**
 * Which of the caller session's transcript items are logged while a transfer is
 * in progress. Only a blind transfer holds items back, and only while its tool
 * call runs. A consultative transfer holds nothing back: the caller stays in
 * this room talking to this agent while the TransferAgent talks to the target
 * in the consult room.
 *
 * A blind transfer sets the flag as soon as its tool runs, but the turn that
 * asked for it can land later: Ultravox and OpenAI Realtime send the caller's
 * final transcript with or after the tool call, and the SDK adds the agent's
 * message only when its playout ends. Those items still pass.
 */

/** How long after the transfer request the caller's late transcript is still accepted. */
export const LATE_USER_TRANSCRIPT_MS = 3000;

export type TransferTranscriptGate = {
  /**
   * Call when the transfer tool is invoked, before the transfer handler runs.
   * Returns the function to call when the tool call ends. `operation` is the
   * tool's own argument; absent means blind, as in the transfer handler.
   */
  noteTransferRequested(operation?: string): () => void;
  /**
   * Whether an item may be logged. `createdAt` is the SDK's ChatMessage time, which
   * for an agent message is when its speech started.
   */
  allows(item: { role: string; createdAt?: number }): boolean;
};

export function createTransferTranscriptGate(opts: {
  /** The worker's in-progress flag, which a blind transfer's handler sets once it starts. */
  transferInProgress: () => boolean;
  now?: () => number;
}): TransferTranscriptGate {
  const now = opts.now ?? Date.now;
  let requestedAt: number | undefined;
  // A count, not a flag: the handler refuses a second request while one runs,
  // and that refused call ends while the first is still running.
  let blindCalls = 0;
  return {
    noteTransferRequested(operation) {
      if ((operation || "blind") !== "blind") return () => {};
      requestedAt = now();
      blindCalls++;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        blindCalls--;
      };
    },
    allows({ role, createdAt }) {
      if (blindCalls === 0 || requestedAt === undefined || !opts.transferInProgress()) return true;
      if (role === "user") return now() - requestedAt <= LATE_USER_TRANSCRIPT_MS;
      return createdAt !== undefined && createdAt < requestedAt;
    },
  };
}
