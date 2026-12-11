/**
 * Client-side playback delivery tracking. Server session history may still commit when the
 * pipeline completes, which can be earlier than audible playback — use `interrupted` for UI hints.
 */
export type PlaybackDelivery = {
  replyId: string;
  chunksHeard: number;
  interrupted: boolean;
};

export function createPlaybackDeliveryTracker() {
  let active: PlaybackDelivery | null = null;
  return {
    begin(replyId: string) {
      active = { replyId, chunksHeard: 0, interrupted: false };
    },
    onChunkStarted() {
      if (active) active.chunksHeard += 1;
    },
    markInterrupted() {
      if (active) active.interrupted = true;
    },
    snapshot(): PlaybackDelivery | null {
      return active ? { ...active } : null;
    },
    clear() {
      active = null;
    },
  };
}