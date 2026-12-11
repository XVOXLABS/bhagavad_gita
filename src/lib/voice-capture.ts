import {
  BARGE_IN_DEFAULTS,
  checkBargeIn,
  initialBargeInTracker,
  nextVadState,
  startVad,
  VAD,
  type BargeInTracker,
  type VadState,
} from './speech';
import { shouldFinalizeTurn } from './endpointing';
import { downsample } from './pcm-utils';
import type { EndpointingConfig } from './voice-config';

export { downsample } from './pcm-utils';

/** 16 kHz 16-bit WAV stays under the STT 2 MB cap for a ~55 s utterance. */
export const WAV_SAMPLE_RATE = 16_000;
export const MAX_UTTERANCE_MS = 55_000;
export const PRE_ROLL_MS = 800;

export type CaptureMode = 'released' | 'armed' | 'recording';

export type CaptureEvent =
  | { type: 'acquire' }
  | { type: 'beginUtterance'; reuseIfActive?: boolean }
  | { type: 'assistantSpeaking' }
  | { type: 'bargeIn' }
  | { type: 'utteranceComplete' }
  | { type: 'cancelUtterance' }
  | { type: 'release' };

export type CaptureState = {
  mode: CaptureMode;
  /** True while getUserMedia tracks are live. Independent of speaking vs listening. */
  micOpen: boolean;
  bargeInArmed: boolean;
  utteranceId: number;
  playbackGen: number;
};

export const CAPTURE_OFF: CaptureState = {
  mode: 'released',
  micOpen: false,
  bargeInArmed: false,
  utteranceId: 0,
  playbackGen: 0,
};

/**
 * Microphone ownership is session-scoped. Assistant playback only arms barge-in;
 * it never releases the stream.
 */
export function nextCaptureState(state: CaptureState, event: CaptureEvent): CaptureState {
  if (event.type === 'release') {
    return { ...CAPTURE_OFF, utteranceId: state.utteranceId, playbackGen: state.playbackGen };
  }

  switch (state.mode) {
    case 'released':
      if (event.type === 'acquire') {
        return { ...state, mode: 'armed', micOpen: true, bargeInArmed: false };
      }
      return state;

    case 'armed':
      if (event.type === 'beginUtterance') {
        return { ...state, mode: 'recording', bargeInArmed: false, utteranceId: state.utteranceId + 1 };
      }
      if (event.type === 'assistantSpeaking') {
        return { ...state, bargeInArmed: true, playbackGen: state.playbackGen + 1 };
      }
      if (event.type === 'bargeIn' && state.bargeInArmed) {
        return { ...state, mode: 'recording', bargeInArmed: false, utteranceId: state.utteranceId + 1 };
      }
      return state;

    case 'recording':
      if (event.type === 'beginUtterance') {
        if (event.reuseIfActive) return { ...state, bargeInArmed: false };
        return { ...state, bargeInArmed: false, utteranceId: state.utteranceId + 1 };
      }
      if (event.type === 'bargeIn') {
        return state;
      }
      if (event.type === 'assistantSpeaking') {
        return { ...state, mode: 'armed', bargeInArmed: true, playbackGen: state.playbackGen + 1 };
      }
      if (event.type === 'utteranceComplete' || event.type === 'cancelUtterance') {
        return { ...state, mode: 'armed', bargeInArmed: false };
      }
      return state;

    default:
      return state;
  }
}

export function rms(frame: ArrayLike<number>): number {
  const length = frame.length || 1;
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i];
  return Math.sqrt(sum / length);
}

export class PcmRingBuffer {
  readonly sampleRate: number;
  readonly capacity: number;
  private readonly data: Float32Array;
  private write = 0;
  private filled = 0;

  constructor(sampleRate: number, durationMs = PRE_ROLL_MS) {
    this.sampleRate = sampleRate;
    this.capacity = Math.max(1, Math.round((sampleRate * Math.min(durationMs, 1000)) / 1000));
    this.data = new Float32Array(this.capacity);
  }

  push(frame: ArrayLike<number>): void {
    for (let i = 0; i < frame.length; i += 1) {
      this.data[this.write] = frame[i];
      this.write = (this.write + 1) % this.capacity;
      if (this.filled < this.capacity) this.filled += 1;
    }
  }

  snapshot(): Float32Array {
    const out = new Float32Array(this.filled);
    const start = this.filled === this.capacity ? this.write : 0;
    for (let i = 0; i < this.filled; i += 1) {
      out[i] = this.data[(start + i) % this.capacity];
    }
    return out;
  }

  clear(): void {
    this.write = 0;
    this.filled = 0;
  }

  get sampleCount(): number {
    return this.filled;
  }

  get durationMs(): number {
    return (this.filled / this.sampleRate) * 1000;
  }
}

export class UtteranceBuffer {
  private chunks: Float32Array[] = [];
  samples = 0;
  readonly maxSamples: number;

  constructor(sampleRate: number, maxMs = MAX_UTTERANCE_MS) {
    this.maxSamples = Math.max(1, Math.round((sampleRate * maxMs) / 1000));
  }

  prepend(frame: Float32Array): void {
    if (frame.length === 0) return;
    this.chunks.unshift(frame);
    this.samples += frame.length;
    this.trim();
  }

  append(frame: ArrayLike<number>): void {
    if (frame.length === 0) return;
    const copy = frame instanceof Float32Array ? frame.slice() : Float32Array.from(frame);
    this.chunks.push(copy);
    this.samples += copy.length;
    this.trim();
  }

  take(): Float32Array {
    const out = concatPcm(this.chunks);
    this.clear();
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.samples = 0;
  }

  get full(): boolean {
    return this.samples >= this.maxSamples;
  }

  private trim(): void {
    if (this.samples <= this.maxSamples) return;
    const extra = this.samples - this.maxSamples;
    let dropped = 0;
    while (dropped < extra && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (dropped + first.length <= extra) {
        this.chunks.shift();
        dropped += first.length;
      } else {
        const keep = first.subarray(extra - dropped);
        this.chunks[0] = keep.slice();
        dropped = extra;
      }
    }
    this.samples = this.maxSamples;
  }
}

export function concatPcm(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** 16-bit PCM WAV. Valid for ElevenLabs Scribe; never concatenate WebM containers. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clipped = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = clipped < 0 ? Math.round(clipped * 0x8000) : Math.round(clipped * 0x7fff);
  }
  const bytes = pcm.byteLength;
  const buffer = new ArrayBuffer(44 + bytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + bytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, bytes, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return new Blob([buffer], { type: 'audio/wav' });
}

export function pcmToSttBlob(samples: Float32Array, nativeRate: number): Blob {
  const speech = downsample(samples, nativeRate, WAV_SAMPLE_RATE);
  return encodeWav(speech, nativeRate < WAV_SAMPLE_RATE ? nativeRate : WAV_SAMPLE_RATE);
}

export function startVadFromSpeech(now: number): VadState {
  return { startedAt: now, heardSpeech: true, lastVoiceAt: now, stop: false, reason: '' };
}

export function bargeInThreshold(msSincePlayback: number): number {
  return msSincePlayback < BARGE_IN_DEFAULTS.startupGraceMs
    ? BARGE_IN_DEFAULTS.graceThreshold
    : BARGE_IN_DEFAULTS.threshold;
}

export type FrameResult = {
  rms: number;
  bargeIn: boolean;
  utteranceEnded: boolean;
  speechOnset: boolean;
};

/**
 * One audio callback: fill the ring buffer, optionally assemble an utterance,
 * and detect barge-in without a second microphone.
 */
export function processCaptureFrame(args: {
  state: CaptureState;
  ring: PcmRingBuffer;
  utterance: UtteranceBuffer;
  vad: VadState | null;
  barge: BargeInTracker;
  frame: ArrayLike<number>;
  now: number;
  playbackStartedAt: number;
  sampleRate: number;
  autoStop: boolean;
  endpointing?: {
    partialText: string;
    partialUpdatedAt: number;
    cfg: EndpointingConfig;
  };
}): { vad: VadState | null; barge: BargeInTracker; result: FrameResult } {
  const { state, ring, utterance, frame, now, playbackStartedAt, sampleRate, autoStop, endpointing } = args;
  let { vad, barge } = args;

  ring.push(frame);
  const level = rms(frame);
  const frameMs = (frame.length / sampleRate) * 1000;
  let bargeIn = false;
  let utteranceEnded = false;
  let speechOnset = false;

  if (state.mode === 'recording' && vad) {
    const before = vad.heardSpeech;
    if (endpointing && autoStop) {
      vad = nextVadState(vad, level, now, false);
      if (vad.heardSpeech && !before) speechOnset = true;
      utterance.append(frame);
      if (
        now - vad.startedAt >= VAD.maxMs ||
        (!vad.heardSpeech && now - vad.startedAt >= VAD.noSpeechMs) ||
        utterance.full ||
        shouldFinalizeTurn({
          heardSpeech: vad.heardSpeech,
          speechStartedAt: vad.startedAt,
          lastVoiceAt: vad.lastVoiceAt,
          now,
          partialText: endpointing.partialText,
          partialUpdatedAt: endpointing.partialUpdatedAt,
          cfg: endpointing.cfg,
        })
      ) {
        utteranceEnded = true;
      }
    } else {
      vad = nextVadState(vad, level, now, autoStop);
      if (vad.heardSpeech && !before) speechOnset = true;
      utterance.append(frame);
      if (vad.stop || utterance.full) utteranceEnded = true;
    }
  } else if (state.bargeInArmed && state.mode === 'armed') {
    const threshold = bargeInThreshold(now - playbackStartedAt);
    barge = checkBargeIn(barge, level, frameMs, threshold, BARGE_IN_DEFAULTS.minDurationMs);
    if (barge.triggered) bargeIn = true;
  }

  return { vad, barge, result: { rms: level, bargeIn, utteranceEnded, speechOnset } };
}

export function beginInterruptUtterance(
  ring: PcmRingBuffer,
  utterance: UtteranceBuffer,
  now: number,
): VadState {
  utterance.clear();
  const preRoll = ring.snapshot();
  utterance.prepend(preRoll);
  return startVadFromSpeech(now);
}

export function resetBargeTracker(): BargeInTracker {
  return initialBargeInTracker();
}

export function canSubmitUtterance(args: {
  cancelled: boolean;
  heardSpeech: boolean;
  samples: number;
  utteranceId: number;
  submittedId: number | null;
}): boolean {
  if (args.cancelled || !args.heardSpeech || args.samples <= 0) return false;
  if (args.submittedId === args.utteranceId) return false;
  return true;
}
