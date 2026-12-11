import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultTpmBudget, llmProviderId, modelName } from './llm-config';
import { isLlmAuthError, isLlmRateLimited, isLlmTimeout, llmFailureReason } from './llm-errors';

test('provider id prefers an explicit LLM_PROVIDER, else Anthropic when its key is set', () => {
  assert.equal(llmProviderId({ LLM_PROVIDER: 'groq', ANTHROPIC_API_KEY: 'sk-ant-x' }), 'groq');
  assert.equal(llmProviderId({ ANTHROPIC_API_KEY: 'sk-ant-x' }), 'anthropic');
  assert.equal(llmProviderId({ GROQ_API_KEY: 'gsk_x' }), 'groq');
});

test('Anthropic defaults to Claude Haiku 5.5', () => {
  assert.equal(modelName({ LLM_PROVIDER: 'anthropic' }), 'claude-haiku-5-5');
  assert.equal(modelName({ LLM_PROVIDER: 'anthropic', ANTHROPIC_MODEL: 'claude-haiku-4-5' }), 'claude-haiku-4-5');
  assert.equal(modelName({ LLM_PROVIDER: 'groq' }), 'openai/gpt-oss-120b');
});

test('TPM budget is provider-aware and overridable', () => {
  assert.equal(defaultTpmBudget({ LLM_PROVIDER: 'anthropic' }), 50_000);
  assert.equal(defaultTpmBudget({ LLM_PROVIDER: 'groq' }), 8_000);
  assert.equal(defaultTpmBudget({ LLM_PROVIDER: 'anthropic', LLM_TPM_BUDGET: '20000' }), 20_000);
  assert.equal(defaultTpmBudget({ GROQ_TPM_BUDGET: '9000' }), 9_000);
});

test('auth and rate-limit errors are distinguished', () => {
  assert.equal(isLlmAuthError({ status: 401 }), true);
  assert.equal(isLlmAuthError(new Error('authentication_error: invalid api key')), true);
  assert.equal(isLlmAuthError({ status: 429 }), false);
  assert.equal(isLlmRateLimited({ status: 429 }), true);
  assert.equal(isLlmRateLimited({ status: 529 }), true);
  assert.equal(isLlmRateLimited({ status: 401 }), false);
  assert.equal(isLlmTimeout({ name: 'APIConnectionTimeoutError' }), true);
  assert.equal(llmFailureReason({ status: 401 }), 'auth_failed');
  assert.equal(llmFailureReason({ status: 429 }), 'rate_limited');
  assert.equal(llmFailureReason({ name: 'APIConnectionTimeoutError', message: 'timed out' }), 'timeout');
});
