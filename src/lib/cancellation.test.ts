import assert from 'node:assert/strict';
import test from 'node:test';
import { isAbortError, PipelineCancelled, throwIfAborted } from './cancellation';

test('throwIfAborted throws PipelineCancelled when signal is aborted', () => {
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => throwIfAborted(controller.signal, 'situation'), (error: unknown) => {
    assert.equal(error instanceof PipelineCancelled, true);
    return true;
  });
});

test('isAbortError recognizes PipelineCancelled and AbortError', () => {
  assert.equal(isAbortError(new PipelineCancelled()), true);
  assert.equal(isAbortError(new DOMException('aborted', 'AbortError')), true);
  assert.equal(isAbortError(new Error('nope')), false);
});