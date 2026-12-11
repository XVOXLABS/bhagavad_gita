import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateConverseRequestTokens,
  estimatePromptTokensFromChars,
  estimateSituationRequestTokens,
  promptCharBaseline,
} from './prompt-baseline';
import type { Situation } from './retrieve';

const companion: Situation = {
  intent: 'companion',
  replyLanguage: 'en',
  emotions: [],
  situation: '',
  need: '',
  themes: [],
  crisis: false,
  continuesPrevious: false,
};

test('situation and converse system prompts stay compact', () => {
  const baseline = promptCharBaseline();
  assert.ok(estimatePromptTokensFromChars(baseline.situation) <= 500, `situation ${baseline.situation}`);
  assert.ok(estimatePromptTokensFromChars(baseline.converse) <= 450, `converse ${baseline.converse}`);
});

test('ordinary conversation request payloads stay near the input-token targets', () => {
  const message = 'Krishna, I feel very bad today';
  const situationTokens = estimateSituationRequestTokens(message, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hello, friend. How is your heart today?' },
  ]);
  const converseTokens = estimateConverseRequestTokens(
    message,
    companion,
    [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello, friend. How is your heart today?' },
    ],
    { preferredName: 'Mani', persona: 'sakha' },
  );
  assert.ok(situationTokens <= 550, `situation request ${situationTokens}`);
  assert.ok(converseTokens <= 1_000, `converse request ${converseTokens}`);
});
