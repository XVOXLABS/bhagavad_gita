import assert from 'node:assert/strict';
import test from 'node:test';
import { PipelineCancelled } from './cancellation';
import { respond } from './pipeline';

test('respond rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => respond('I feel anxious about my job', [], undefined, undefined, undefined, { signal: controller.signal }),
    (error: unknown) => error instanceof PipelineCancelled,
  );
});

test('fast-intent path still honours cancellation before converse', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => respond('how are you', [], undefined, undefined, undefined, { signal: controller.signal }),
    (error: unknown) => error instanceof PipelineCancelled,
  );
});