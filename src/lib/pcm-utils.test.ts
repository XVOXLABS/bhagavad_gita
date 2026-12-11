import assert from 'node:assert/strict';
import test from 'node:test';
import { downsample, floatToPcm16Le } from './pcm-utils';

test('48 kHz and 44.1 kHz frames become even-length little-endian PCM16', () => {
  for (const rate of [48_000, 44_100]) {
    const frame = new Float32Array(Math.floor(rate / 50));
    frame.fill(0.5);
    const down = downsample(frame, rate, 16_000);
    const pcm = floatToPcm16Le(down);
    assert.equal(pcm.byteLength % 2, 0);
    assert.equal(pcm.byteLength, down.length * 2);
    const sample = pcm[0]! | (pcm[1]! << 8);
    assert.ok(sample > 1000);
  }
});