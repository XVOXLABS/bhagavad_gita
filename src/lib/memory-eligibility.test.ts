import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldExtractMemories } from './memory-eligibility';

test('greetings skip memory extraction', () => {
  assert.equal(shouldExtractMemories('hello Krishna how are you', 'greeting', 'conversation'), false);
});

test('personal dilemma may extract memory', () => {
  assert.equal(
    shouldExtractMemories('I am anxious about leaving my job for family duty', 'problem', 'answered'),
    true,
  );
});

test('follow-up explanations skip memory', () => {
  assert.equal(shouldExtractMemories('Explain that verse in Tamil please', 'follow_up', 'answered'), false);
});