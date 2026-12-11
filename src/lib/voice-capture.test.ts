import assert from 'node:assert/strict';
import test from 'node:test';
import { BARGE_IN_DEFAULTS, nextTalkState, type TalkState } from './speech';
import {
  CAPTURE_OFF,
  MAX_UTTERANCE_MS,
  PRE_ROLL_MS,
  PcmRingBuffer,
  UtteranceBuffer,
  bargeInThreshold,
  beginInterruptUtterance,
  canSubmitUtterance,
  concatPcm,
  downsample,
  encodeWav,
  nextCaptureState,
  pcmToSttBlob,
  processCaptureFrame,
  rms,
} from './voice-capture';

function tone(n: number, amplitude = 0.2): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amplitude * Math.sin(i / 8);
  return out;
}

function silence(n: number): Float32Array {
  return new Float32Array(n);
}

test('shared capture keeps the microphone open while the assistant speaks', () => {
  let state = nextCaptureState(CAPTURE_OFF, { type: 'acquire' });
  assert.equal(state.mode, 'armed');
  assert.equal(state.micOpen, true);

  state = nextCaptureState(state, { type: 'beginUtterance' });
  assert.equal(state.mode, 'recording');
  assert.equal(state.micOpen, true);

  state = nextCaptureState(state, { type: 'assistantSpeaking' });
  assert.equal(state.mode, 'armed');
  assert.equal(state.bargeInArmed, true);
  assert.equal(state.micOpen, true);

  const afterPlayback = nextCaptureState(state, { type: 'beginUtterance' });
  assert.equal(afterPlayback.micOpen, true);
  assert.equal(nextCaptureState(state, { type: 'release' }).micOpen, false);
});

test('permission-style acquire is required before recording', () => {
  const started = nextCaptureState(CAPTURE_OFF, { type: 'beginUtterance' });
  assert.equal(started.mode, 'released');
  assert.equal(started.micOpen, false);
  assert.equal(started.utteranceId, 0);
});

test('barge-in reuses the live stream and ignores a second interrupt of the same utterance', () => {
  let state = nextCaptureState(CAPTURE_OFF, { type: 'acquire' });
  state = nextCaptureState(state, { type: 'assistantSpeaking' });
  const first = nextCaptureState(state, { type: 'bargeIn' });
  assert.equal(first.mode, 'recording');
  assert.equal(first.bargeInArmed, false);
  assert.ok(first.utteranceId > state.utteranceId);

  const duplicate = nextCaptureState(first, { type: 'bargeIn' });
  assert.equal(duplicate.utteranceId, first.utteranceId);
  assert.equal(duplicate.mode, 'recording');

  const reused = nextCaptureState(first, { type: 'beginUtterance', reuseIfActive: true });
  assert.equal(reused.utteranceId, first.utteranceId);
});

test('pre-roll snapshot plus live frames assemble one utterance without duplicating the boundary', () => {
  const rate = 16_000;
  const ring = new PcmRingBuffer(rate, 800);
  const utterance = new UtteranceBuffer(rate);
  const lead = tone(400, 0.05);
  const spoken = tone(800, 0.25);
  ring.push(lead);
  ring.push(spoken);
  beginInterruptUtterance(ring, utterance, 1000);
  const rest = tone(200, 0.25);
  utterance.append(rest);
  const assembled = utterance.take();
  assert.equal(assembled.length, lead.length + spoken.length + rest.length);
  assert.equal(assembled[0], lead[0]);
  assert.equal(assembled[lead.length], spoken[0]);
  assert.equal(assembled[lead.length + spoken.length], rest[0]);
});

test('ring buffer is bounded to the configured pre-roll window', () => {
  const rate = 16_000;
  const ring = new PcmRingBuffer(rate, PRE_ROLL_MS);
  ring.push(tone(rate * 3));
  assert.ok(ring.sampleCount <= ring.capacity);
  assert.ok(ring.durationMs <= PRE_ROLL_MS + 1);
});

test('utterance buffer cannot grow past the STT size window', () => {
  const rate = 16_000;
  const buffer = new UtteranceBuffer(rate, MAX_UTTERANCE_MS);
  buffer.append(tone(rate * 80));
  assert.ok(buffer.samples <= buffer.maxSamples);
  assert.equal(buffer.full, true);
});

test('WAV encoding produces a valid mono header ElevenLabs can accept', () => {
  const samples = tone(320, 0.1);
  const blob = encodeWav(samples, 16_000);
  assert.equal(blob.type, 'audio/wav');
  return blob.arrayBuffer().then((raw) => {
    const bytes = new Uint8Array(raw);
    assert.equal(String.fromCharCode(...bytes.slice(0, 4)), 'RIFF');
    assert.equal(String.fromCharCode(...bytes.slice(8, 12)), 'WAVE');
    const view = new DataView(raw);
    assert.equal(view.getUint16(20, true), 1);
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(24, true), 16_000);
    assert.equal(view.getUint16(34, true), 16);
  });
});

test('downsampled PCM blob stays WAV even when native capture is 48 kHz', () => {
  const native = tone(4800, 0.2);
  const blob = pcmToSttBlob(native, 48_000);
  assert.equal(blob.type, 'audio/wav');
  const down = downsample(native, 48_000, 16_000);
  assert.ok(down.length < native.length);
  assert.equal(concatPcm([native]).length, native.length);
});

test('barge-in during playback captures pre-roll then waits for silence', () => {
  const rate = 16_000;
  const frame = 800;
  const ring = new PcmRingBuffer(rate, 800);
  const utterance = new UtteranceBuffer(rate);
  let state = nextCaptureState(nextCaptureState(CAPTURE_OFF, { type: 'acquire' }), { type: 'assistantSpeaking' });
  let barge = { sustainedMs: 0, triggered: false };
  let vad = null;
  const playbackStartedAt = 0;
  let confirmed = false;

  for (let t = 0; t < 12; t += 1) {
    const now = (t + 1) * ((frame / rate) * 1000);
    const result = processCaptureFrame({
      state,
      ring,
      utterance,
      vad,
      barge,
      frame: tone(frame, t < 2 ? 0.02 : 0.2),
      now,
      playbackStartedAt,
      sampleRate: rate,
      autoStop: true,
    });
    barge = result.barge;
    vad = result.vad;
    if (result.result.bargeIn && !confirmed) {
      confirmed = true;
      state = nextCaptureState(state, { type: 'bargeIn' });
      vad = beginInterruptUtterance(ring, utterance, now);
    }
  }

  assert.equal(confirmed, true);
  assert.equal(state.mode, 'recording');
  assert.ok(utterance.samples > 0);
  assert.equal(vad?.heardSpeech, true);
});

test('duplicate STT submit of the same utterance id is rejected', () => {
  assert.equal(
    canSubmitUtterance({ cancelled: false, heardSpeech: true, samples: 100, utteranceId: 3, submittedId: null }),
    true,
  );
  assert.equal(
    canSubmitUtterance({ cancelled: false, heardSpeech: true, samples: 100, utteranceId: 3, submittedId: 3 }),
    false,
  );
  assert.equal(
    canSubmitUtterance({ cancelled: true, heardSpeech: true, samples: 100, utteranceId: 4, submittedId: null }),
    false,
  );
  assert.equal(
    canSubmitUtterance({ cancelled: false, heardSpeech: false, samples: 100, utteranceId: 4, submittedId: null }),
    false,
  );
});

test('cancelled and stale playback generations do not keep barge-in armed after release', () => {
  let state = nextCaptureState(CAPTURE_OFF, { type: 'acquire' });
  state = nextCaptureState(state, { type: 'assistantSpeaking' });
  const gen = state.playbackGen;
  state = nextCaptureState(state, { type: 'bargeIn' });
  state = nextCaptureState(state, { type: 'release' });
  assert.equal(state.micOpen, false);
  assert.equal(state.mode, 'released');
  assert.equal(state.bargeInArmed, false);
  assert.equal(state.playbackGen, gen);
});

test('thinking stitch still increments turn; speaking interrupt is a new listen turn', () => {
  let thinking: TalkState = {
    mode: 'thinking',
    misses: 0,
    pauseAfterSpeaking: false,
    turn: 2,
    note: '',
  };
  thinking = nextTalkState(thinking, { type: 'stitch', text: 'more detail about work' });
  assert.equal(thinking.mode, 'thinking');
  assert.equal(thinking.turn, 3);

  const speaking: TalkState = {
    mode: 'speaking',
    misses: 0,
    pauseAfterSpeaking: false,
    turn: 4,
    note: '',
  };
  const interrupted = nextTalkState(speaking, { type: 'interrupt' });
  assert.equal(interrupted.mode, 'listening');
  const staleDone = nextTalkState(interrupted, { type: 'doneSpeaking' });
  assert.equal(staleDone.mode, 'listening');
  assert.equal(staleDone.turn, interrupted.turn);
});

test('grace threshold is higher only during startup, then normal barge-in threshold applies', () => {
  assert.equal(bargeInThreshold(0), BARGE_IN_DEFAULTS.graceThreshold);
  assert.equal(bargeInThreshold(BARGE_IN_DEFAULTS.startupGraceMs - 1), BARGE_IN_DEFAULTS.graceThreshold);
  assert.equal(bargeInThreshold(BARGE_IN_DEFAULTS.startupGraceMs), BARGE_IN_DEFAULTS.threshold);
  assert.ok(BARGE_IN_DEFAULTS.minDurationMs <= 180);
  assert.equal(BARGE_IN_DEFAULTS.postTriggerDelayMs, 0);
  assert.ok(BARGE_IN_DEFAULTS.startupGraceMs < 200);
  assert.ok(rms(tone(100, 0.2)) > rms(silence(100)));
});
