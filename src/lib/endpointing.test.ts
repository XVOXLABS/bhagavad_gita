import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ENDPOINTING } from './voice-config';
import { partialLooksIncomplete, shouldFinalizeTurn, silenceThresholdMs } from './endpointing';

test('longer silence when partial looks incomplete', () => {
  assert.equal(silenceThresholdMs('I have a problem at work...', DEFAULT_ENDPOINTING), DEFAULT_ENDPOINTING.longPauseMs);
  assert.equal(silenceThresholdMs('What is karma?', DEFAULT_ENDPOINTING), DEFAULT_ENDPOINTING.shortSilenceMs);
});

test('finalizes question after short stable silence', () => {
  const now = 10_000;
  assert.equal(
    shouldFinalizeTurn({
      heardSpeech: true,
      speechStartedAt: now - 2_000,
      lastVoiceAt: now - 500,
      now,
      partialText: 'Krishna, what is karma?',
      partialUpdatedAt: now - 400,
      cfg: DEFAULT_ENDPOINTING,
    }),
    true,
  );
});

test('short stop commands use the short silence window', () => {
  assert.equal(silenceThresholdMs('Wait', DEFAULT_ENDPOINTING), DEFAULT_ENDPOINTING.shortSilenceMs);
  assert.equal(silenceThresholdMs('இருங்க', DEFAULT_ENDPOINTING), DEFAULT_ENDPOINTING.shortSilenceMs);
  assert.equal(silenceThresholdMs('रुकिए', DEFAULT_ENDPOINTING), DEFAULT_ENDPOINTING.shortSilenceMs);
});

test('holds turn during brief pause on incomplete clause', () => {
  const now = 10_000;
  assert.equal(partialLooksIncomplete('Krishna, I have a problem at work...'), true);
  assert.equal(
    shouldFinalizeTurn({
      heardSpeech: true,
      speechStartedAt: now - 4_000,
      lastVoiceAt: now - 700,
      now,
      partialText: 'Krishna, I have a problem at work...',
      partialUpdatedAt: now - 350,
      cfg: DEFAULT_ENDPOINTING,
    }),
    false,
  );
});