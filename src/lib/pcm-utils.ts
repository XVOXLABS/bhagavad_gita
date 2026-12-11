import { STT_PCM_RATE } from './voice-config';

export function downsample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  if (fromRate < toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    const count = Math.max(1, end - start);
    for (let j = start; j < end; j += 1) sum += input[j];
    out[i] = sum / count;
  }
  return out;
}

export function floatToPcm16Le(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const clipped = Math.max(-1, Math.min(1, samples[i]));
    const value = clipped < 0 ? Math.round(clipped * 0x8000) : Math.round(clipped * 0x7fff);
    out[i * 2] = value & 0xff;
    out[i * 2 + 1] = (value >> 8) & 0xff;
  }
  return out;
}

export function frameToSttPcm(frame: Float32Array, nativeRate: number): Uint8Array {
  const speech =
    nativeRate === STT_PCM_RATE ? frame : downsample(frame, nativeRate, STT_PCM_RATE);
  return floatToPcm16Le(speech);
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary);
  }
  const Buf = (globalThis as { Buffer?: { from(input: Uint8Array): { toString(enc: string): string } } }).Buffer;
  return Buf ? Buf.from(bytes).toString('base64') : '';
}