import assert from 'node:assert/strict';
import test from 'node:test';
import { routeIntent } from './intent-router';
import type { SessionMessage } from './session';

test('follow-up fast route when a verse was already cited', () => {
  const history: SessionMessage[] = [
    { role: 'user', content: 'I feel afraid of failing at work' },
    { role: 'assistant', content: 'Stay steady in action.', citations: ['2.47'], language: 'en' },
  ];
  const routed = routeIntent('Explain that in simple Tamil', history, 'en');
  assert.equal(routed.situation?.intent, 'follow_up');
  assert.equal(routed.route, 'fast_follow_up');
});

test('problems beginning with hi still require LLM classification', () => {
  const routed = routeIntent('hi I lost my father last month', [], 'en');
  assert.equal(routed.situation, null);
  assert.equal(routed.route, 'llm_situation');
});

test('ordinary low-risk chat skips situation classification', () => {
  assert.equal(routeIntent('Krishna, I feel very bad today', [], 'en').situation?.intent, 'companion');
  assert.equal(routeIntent('எனக்கு ஒரு மாதிரி கவலையா இருக்கு கிருஷ்ணா', [], 'ta').situation?.intent, 'companion');
  assert.equal(routeIntent('how are you krishna', [], 'en').situation?.intent, 'companion');
  assert.equal(routeIntent('What does the Bhagavad Gita say about attachment?', [], 'en').route, 'llm_situation');
  assert.equal(routeIntent('how are you going to live with this betrayal', [], 'en').route, 'llm_situation');
});