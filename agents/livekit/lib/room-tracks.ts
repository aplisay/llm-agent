/**
 * Resolve a room participant and its subscribed audio track, waiting for
 * either to appear. Shared by the side STT engines that tap a participant's
 * audio: the auxiliary STT (aux-stt.ts) and the bridged-segment
 * transcription (bridge-transcription.ts).
 */

import { RoomEvent, TrackKind } from "@livekit/rtc-node";
import type {
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
  Track,
} from "@livekit/rtc-node";
import logger from "./logger.js";

/** How long to wait for a participant / its audio track to appear. */
const TRACK_WAIT_TIMEOUT_MS = 15000;

function findRemoteParticipant(
  room: Room,
  identity: string,
): RemoteParticipant | undefined {
  for (const p of room.remoteParticipants.values()) {
    if (p?.identity === identity) return p;
  }
  return undefined;
}

/** Resolve a room participant by identity, waiting for it to join if needed. */
export function waitForRemoteParticipant(
  room: Room,
  identity: string,
  timeoutMs: number = TRACK_WAIT_TIMEOUT_MS,
): Promise<RemoteParticipant> {
  const existing = findRemoteParticipant(room, identity);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, onConnected);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(`participant ${identity} did not join within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    const onConnected = (p: RemoteParticipant) => {
      if (p?.identity === identity) {
        cleanup();
        resolve(p);
      }
    };
    room.on(RoomEvent.ParticipantConnected, onConnected);
    // Close the check-then-listen race.
    const now = findRemoteParticipant(room, identity);
    if (now) {
      cleanup();
      resolve(now);
    }
  });
}

function subscribedAudioTrack(
  participant: RemoteParticipant,
): Track | undefined {
  for (const pub of participant.trackPublications.values()) {
    if (pub.kind === TrackKind.KIND_AUDIO && pub.track) return pub.track;
  }
  return undefined;
}

/**
 * Resolve the participant's subscribed audio track. The worker connects
 * with AutoSubscribe.SUBSCRIBE_ALL (ctx.connect() default), so tracks
 * normally arrive subscribed; ask explicitly (setSubscribed) and wait on
 * RoomEvent.TrackSubscribed otherwise.
 */
export function waitForAudioTrack(
  room: Room,
  participant: RemoteParticipant,
  timeoutMs: number = TRACK_WAIT_TIMEOUT_MS,
): Promise<Track> {
  const existing = subscribedAudioTrack(participant);
  if (existing) return Promise.resolve(existing);
  for (const pub of participant.trackPublications.values()) {
    if (pub.kind === TrackKind.KIND_AUDIO) {
      try {
        (pub as RemoteTrackPublication).setSubscribed(true);
      } catch (e) {
        logger.debug(
          { e, identity: participant.identity },
          "waitForAudioTrack: setSubscribed failed",
        );
      }
    }
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      room.off(RoomEvent.TrackSubscribed, onSubscribed);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `no subscribed audio track for ${participant.identity} within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    const onSubscribed = (
      track: RemoteTrack,
      _publication: RemoteTrackPublication,
      p: RemoteParticipant,
    ) => {
      if (p?.identity === participant.identity && track.kind === TrackKind.KIND_AUDIO) {
        cleanup();
        resolve(track);
      }
    };
    room.on(RoomEvent.TrackSubscribed, onSubscribed);
    // Close the check-then-listen race.
    const now = subscribedAudioTrack(participant);
    if (now) {
      cleanup();
      resolve(now);
    }
  });
}
