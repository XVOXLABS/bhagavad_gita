import assert from 'node:assert/strict';
import test from 'node:test';
import {
  abandonDraftReply,
  appendDraftChunk,
  findReplyChunk,
  registerDraftReply,
} from './session';

test('abandonDraftReply removes streaming chunks for cancelled generations', () => {
  const sessionId = 'test-session-cancel';
  const replyId = 'reply-cancel-1';
  registerDraftReply(sessionId, replyId, 'en');
  appendDraftChunk(replyId, 'Hello');
  assert.ok(findReplyChunk(sessionId, replyId, 0));
  abandonDraftReply(replyId);
  assert.equal(findReplyChunk(sessionId, replyId, 0), null);
});