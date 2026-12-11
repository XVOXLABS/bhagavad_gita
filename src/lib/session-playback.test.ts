import assert from 'node:assert/strict';
import test from 'node:test';
import { appendSession, applyPlaybackAck, clearSession, getSession } from './session';

test('interrupted playback replaces unheard assistant text and keeps citations', () => {
  clearSession('s1');
  appendSession('s1', [
    { role: 'user', content: 'What is karma?' },
    {
      role: 'assistant',
      content: 'Full guidance that was not all spoken.',
      replyId: 'r1',
      speechChunks: ['Heard this.', 'Not heard.'],
      citations: ['2.47'],
      delivery: 'generated',
    },
  ]);
  assert.equal(applyPlaybackAck('s1', { replyId: 'r1', chunksHeard: 1, interrupted: true }), true);
  const assistant = getSession('s1').find((item) => item.role === 'assistant');
  assert.equal(assistant?.delivery, 'interrupted');
  assert.match(assistant?.content ?? '', /Heard this/);
  assert.match(assistant?.content ?? '', /not spoken/);
  assert.equal(assistant?.citations?.[0], '2.47');
  assert.equal(applyPlaybackAck('s1', { replyId: 'r1', chunksHeard: 2, interrupted: false }), false);
  assert.equal(applyPlaybackAck('s1', { replyId: 'other', chunksHeard: 1, interrupted: true }), false);
});

test('typed history without an ack stays unchanged', () => {
  clearSession('s2');
  appendSession('s2', [{ role: 'user', content: 'Hello' }]);
  assert.equal(getSession('s2')[0]?.content, 'Hello');
});