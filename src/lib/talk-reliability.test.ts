import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearContinuationForGeneration,
  isGroqRateLimited,
  isValidContinuation,
  shouldFlushContinuation,
} from './talk-reliability';

test('empty or filler STT does not qualify as continuation', () => {
  assert.equal(isValidContinuation('', 'hello world'), false);
  assert.equal(isValidContinuation('um', 'hello world'), false);
  assert.equal(isValidContinuation('ok', 'hello world'), false);
});

test('genuine continuation requires meaningful new words', () => {
  assert.equal(
    isValidContinuation('and my manager keeps pressuring me', 'I am worried about my job'),
    true,
  );
  assert.equal(isValidContinuation('hello', 'I am worried about my job'), false);
});

test('Tamil and Hindi add-ons do not require English word spacing', () => {
  assert.equal(isValidContinuation('வேலை', 'கிருஷ்ணா எனக்கு ஒரு doubt இருக்கு'), true);
  assert.equal(isValidContinuation('பதற்றம் அதிகமா இருக்கு', 'கிருஷ்ணா'), true);
  assert.equal(isValidContinuation('नौकरी', 'कृष्णा मुझे बात करनी है'), true);
  assert.equal(isValidContinuation('ம்', 'கிருஷ்ணா'), false);
});

test('duplicate continuation is rejected', () => {
  const prior = 'Krishna I feel lost';
  assert.equal(isValidContinuation('Krishna I feel lost', prior), false);
});

test('isGroqRateLimited detects status 429', () => {
  assert.equal(isGroqRateLimited({ status: 429 }), true);
  assert.equal(isGroqRateLimited(new Error('429 rate limit')), true);
  assert.equal(isGroqRateLimited({ status: 500 }), false);
  assert.equal(isGroqRateLimited({ status: 401 }), false);
});

test('shouldFlushContinuation requires matching generation and live controller', () => {
  const queued = { gen: 2, text: 'merged thought' };
  assert.equal(shouldFlushContinuation(queued, 2, false, true), true);
  assert.equal(shouldFlushContinuation(queued, 3, false, true), false);
  assert.equal(shouldFlushContinuation(queued, 2, true, true), false);
  assert.equal(shouldFlushContinuation(null, 2, false, true), false);
});

test('stale generation cannot clear a newer continuation queue', () => {
  const newer = { gen: 5, text: 'newer' };
  assert.deepEqual(clearContinuationForGeneration(newer, 4), newer);
  assert.deepEqual(clearContinuationForGeneration(newer, 5), null);
});