import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONVERSATION_IDLE,
  nextConversationState,
  VOICE_WATCHDOGS_MS,
  type ConversationState,
} from './conversation-machine';
import { TurnDiagnosticsTracker } from './turn-diagnostics';

test('authoritative lifecycle runs Idle -> Listening -> Transcribing -> Thinking -> Speaking -> Listening', () => {
  let s: ConversationState = CONVERSATION_IDLE;
  assert.equal(s.state, 'idle');

  s = nextConversationState(s, { type: 'start' });
  assert.equal(s.state, 'listening');
  const turn1 = s.turn;

  s = nextConversationState(s, { type: 'speech_ended' });
  assert.equal(s.state, 'transcribing');

  s = nextConversationState(s, { type: 'transcript_ready', text: 'I feel anxious', generationId: 1 });
  assert.equal(s.state, 'thinking');
  assert.equal(s.generationId, 1);

  s = nextConversationState(s, { type: 'speaking_started', generationId: 1, pauseAfterSpeaking: false });
  assert.equal(s.state, 'speaking');

  // Stale generation completion is ignored
  const stale = nextConversationState(s, { type: 'speaking_completed', generationId: 99 });
  assert.equal(stale.state, 'speaking');

  s = nextConversationState(s, { type: 'speaking_completed', generationId: 1 });
  assert.equal(s.state, 'listening');
  assert.ok(s.turn > turn1);
});

test('interrupt from idle (greeting barge-in before listen) enters listening', () => {
  const s = nextConversationState(CONVERSATION_IDLE, { type: 'interrupt' });
  assert.equal(s.state, 'listening');
  assert.equal(s.generationId, 0);
});

test('speaking_started is ignored while idle so greeting playback stays outside the turn machine', () => {
  const s = nextConversationState(CONVERSATION_IDLE, { type: 'speaking_started', generationId: 1 });
  assert.equal(s.state, 'idle');
});

test('interrupt during speaking or thinking invalidates prior generation and enters listening', () => {
  let s = nextConversationState(CONVERSATION_IDLE, { type: 'start' });
  s = nextConversationState(s, { type: 'transcript_ready', text: 'hello', generationId: 5 });
  s = nextConversationState(s, { type: 'speaking_started', generationId: 5 });
  assert.equal(s.state, 'speaking');

  s = nextConversationState(s, { type: 'interrupt' });
  assert.equal(s.state, 'listening');
  assert.equal(s.generationId, 0);

  // Late speaking_completed from generation 5 cannot affect the new turn
  const after = nextConversationState(s, { type: 'speaking_completed', generationId: 5 });
  assert.equal(after.state, 'listening');
});

test('error state recovers cleanly via recover or start and ignores stale generation failures', () => {
  let s = nextConversationState(CONVERSATION_IDLE, { type: 'start' });
  s = nextConversationState(s, { type: 'transcript_ready', text: 'help', generationId: 2 });

  // Failure from generation 1 is ignored
  s = nextConversationState(s, { type: 'fail', note: 'stale', generationId: 1 });
  assert.equal(s.state, 'thinking');

  s = nextConversationState(s, { type: 'fail', note: 'timeout', generationId: 2 });
  assert.equal(s.state, 'error');
  assert.equal(s.errorNote, 'timeout');

  s = nextConversationState(s, { type: 'recover' });
  assert.equal(s.state, 'listening');
  assert.equal(s.errorNote, '');
});

test('bounded watchdogs are strictly positive and finite', () => {
  for (const ms of Object.values(VOICE_WATCHDOGS_MS)) {
    assert.ok(Number.isFinite(ms) && ms >= 5_000 && ms <= 60_000);
  }
});

test('turn diagnostics records complete turn flags and stage durations without content', () => {
  const tracker = new TurnDiagnosticsTracker();
  tracker.startTurn(1, 'batch', 100);
  tracker.markSpeechDetected();
  tracker.markSpeechEnded(900);
  tracker.markUtteranceFinalized('batch', 1_500);
  tracker.markChatStarted(7, 1_510);
  tracker.markClaudeText(2_100);
  tracker.markTtsStarted(2_150);
  tracker.markPlaybackStarted(2_600);
  tracker.markPlaybackCompleted(6_600);

  const rec = tracker.latest();
  assert.ok(rec);
  assert.equal(rec.turnId, 1);
  assert.equal(rec.generationId, 7);
  assert.equal(rec.sttTransport, 'batch');
  assert.equal(rec.speechDetected, true);
  assert.equal(rec.utteranceFinalized, true);
  assert.equal(rec.chatStarted, true);
  assert.equal(rec.claudeReturnedText, true);
  assert.equal(rec.ttsStarted, true);
  assert.equal(rec.playbackStarted, true);
  assert.equal(rec.playbackCompleted, true);
  assert.equal(rec.failureReason, null);
  assert.equal(rec.stageDurationsMs.listeningMs, 800);
  assert.equal(rec.stageDurationsMs.transcribingMs, 600);
  assert.equal(rec.stageDurationsMs.firstTokenMs, 590);
  assert.equal(rec.stageDurationsMs.speakingMs, 4_000);
  assert.equal(rec.stageDurationsMs.totalMs, 6_500);
});
