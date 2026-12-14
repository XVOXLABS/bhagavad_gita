/**
 * Browser flag. The property access must stay direct so Next.js inlines it.
 * Dynamic process.env lookups are empty in the client bundle.
 */
export function clientStreamingSttEnabled(): boolean {
  return process.env.NEXT_PUBLIC_GITA_STREAMING_STT === 'true';
}

/** Server routes can read either the private or public flag from the real environment. */
export function serverStreamingSttEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.GITA_STREAMING_STT === 'true' || env.NEXT_PUBLIC_GITA_STREAMING_STT === 'true';
}

/** Development-only Sanctuary diagnostics. Off unless explicitly enabled. */
export function voiceDebugEnabled(): boolean {
  return process.env.NEXT_PUBLIC_GITA_VOICE_DEBUG === 'true' && process.env.NODE_ENV !== 'production';
}

/**
 * Speak-while-thinking. Off by default. Enable NEXT_PUBLIC_GITA_THOUGHT_STITCHING=true
 * in staging first: extra speech during thinking is merged (max 2/turn) or wait/stop cancels.
 */
export function thoughtStitchingEnabled(): boolean {
  return process.env.NEXT_PUBLIC_GITA_THOUGHT_STITCHING === 'true';
}

export type EndpointingConfig = {
  shortSilenceMs: number;
  normalSilenceMs: number;
  longPauseMs: number;
  partialStableMs: number;
  minSpeechMs: number;
};

export const DEFAULT_ENDPOINTING: EndpointingConfig = {
  shortSilenceMs: 450,
  normalSilenceMs: 750,
  longPauseMs: 1_500,
  partialStableMs: 280,
  minSpeechMs: 120,
};

export function endpointingFromEnv(env: Record<string, string | undefined> = process.env): EndpointingConfig {
  const num = (key: string, fallback: number) => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    shortSilenceMs: num('GITA_ENDPOINT_SHORT_SILENCE_MS', DEFAULT_ENDPOINTING.shortSilenceMs),
    normalSilenceMs: num('GITA_ENDPOINT_NORMAL_SILENCE_MS', DEFAULT_ENDPOINTING.normalSilenceMs),
    longPauseMs: num('GITA_ENDPOINT_LONG_PAUSE_MS', DEFAULT_ENDPOINTING.longPauseMs),
    partialStableMs: num('GITA_ENDPOINT_PARTIAL_STABLE_MS', DEFAULT_ENDPOINTING.partialStableMs),
    minSpeechMs: num('GITA_ENDPOINT_MIN_SPEECH_MS', DEFAULT_ENDPOINTING.minSpeechMs),
  };
}

export const STT_REALTIME_MODEL = 'scribe_v2_realtime';
export const STT_PCM_RATE = 16_000;
export const STT_MAX_PENDING_BYTES = 64_000;
/** Official Scribe realtime processing starts after ~2s of audio; 900ms was forcing empty commits. */
export const STT_COMMIT_WAIT_MS = 2_200;
/** Warmup padding so the first short utterance still reaches the provider's 2s processing floor. */
export const STT_MIN_SESSION_SAMPLES = STT_PCM_RATE * 2;
export const STT_RECONNECT_MAX = 3;