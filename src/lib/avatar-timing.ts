/** 24 kHz × 16-bit × mono: PCM LiveAvatar LITE expects. */
export const PCM_BYTES_PER_SECOND = 48_000;

/** LiveAvatar buffers some audio before the face moves. */
export const RENDER_LEAD_MS = 800;

/**
 * LiveAvatar sends no per-chunk "done" for streamed agent audio, so the end is estimated
 * from bytes sent: lead-in plus audio duration.
 */
export function speechEndsAt(firstChunkAt: number, bytes: number): number {
  return firstChunkAt + RENDER_LEAD_MS + (bytes / PCM_BYTES_PER_SECOND) * 1000;
}

/** First chunk ~400 ms, later chunks ~1 s (matches HeyGen SDK chunking). */
export const PCM_FIRST_CHUNK_BYTES = 19_200;
export const PCM_STREAM_CHUNK_BYTES = 48_000;

/**
 * Network chunks can split a 16-bit sample in half. Returns the whole samples to send now
 * and the odd byte to carry into the next chunk.
 */
export function evenChunk(carry: Uint8Array | null, chunk: Uint8Array): { send: Uint8Array; carry: Uint8Array | null } {
  const joined = carry ? new Uint8Array(carry.length + chunk.length) : chunk;
  if (carry) {
    joined.set(carry, 0);
    joined.set(chunk, carry.length);
  }
  const usable = joined.length - (joined.length % 2);
  return {
    send: joined.subarray(0, usable),
    carry: usable < joined.length ? joined.slice(usable) : null,
  };
}

export type AvatarState = 'idle' | 'connecting' | 'ready' | 'speaking' | 'ended' | 'failed';

export type AvatarEvent = 'connect' | 'connected' | 'speak' | 'spoke' | 'closed' | 'error' | 'disconnect';

/**
 * The face's life cycle. "ended" (session limit or server close) and "failed" both mean
 * Krishna carries on with voice only; a new connect can start another session later.
 */
export function nextAvatarState(state: AvatarState, event: AvatarEvent): AvatarState {
  switch (event) {
    case 'connect':
      return state === 'ready' || state === 'speaking' ? state : 'connecting';
    case 'connected':
      return state === 'connecting' ? 'ready' : state;
    case 'speak':
      return state === 'ready' ? 'speaking' : state;
    case 'spoke':
      return state === 'speaking' ? 'ready' : state;
    case 'closed':
      return state === 'idle' ? 'idle' : 'ended';
    case 'error':
      return 'failed';
    case 'disconnect':
      return 'idle';
  }
}

/** Only a live, idle face takes a new reply; anything else falls back to the voice-only path. */
export function canSpeak(state: AvatarState): boolean {
  return state === 'ready';
}