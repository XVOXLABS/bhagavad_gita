import assert from 'node:assert/strict';
import test from 'node:test';
import { formatVoiceSummary, summarizeVoiceTurn } from './voice-turn-metrics';
import type { VoiceTrace } from './voice-telemetry';

test('missing clocks stay unavailable instead of zero', () => {
  const trace: VoiceTrace = { sessionId: 'session-123', turnId: 2 };
  const summary = summarizeVoiceTurn(trace, 'batch');
  assert.equal(summary.speechOnsetToFirstPartialMs, null);
  assert.match(formatVoiceSummary(summary), /unavailable/);
  assert.equal(summary.sttMode, 'batch');
});

test('local spans use the same clock', () => {
  const trace: VoiceTrace = {
    sessionId: 'session-123',
    turnId: 1,
    speechOnsetAt: 100,
    sttFirstPartialAt: 420,
    utteranceEndAt: 1_000,
    turnFinalizedAt: 1_600,
  };
  const summary = summarizeVoiceTurn(trace, 'realtime');
  assert.equal(summary.speechOnsetToFirstPartialMs, 320);
  assert.equal(summary.endOfSpeechToTurnFinalizedMs, 600);
});