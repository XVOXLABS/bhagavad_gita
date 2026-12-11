import assert from 'node:assert/strict';
import test from 'node:test';
import { GenerationController } from './generation-controller';

test('start cancels the previous generation idempotently', () => {
  const controller = new GenerationController();
  const first = controller.start('new_message');
  assert.equal(first.generationId, 1);
  assert.equal(first.signal.aborted, false);
  const second = controller.start('new_message');
  assert.equal(second.generationId, 2);
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
});

test('cancel does not affect a newer generation', () => {
  const controller = new GenerationController();
  const first = controller.start('new_message');
  const second = controller.start('correction');
  assert.equal(controller.cancel('barge_in'), 2);
  assert.equal(second.signal.aborted, true);
  const third = controller.start('new_message');
  assert.equal(third.generationId, 3);
  assert.equal(controller.isCurrent(first.generationId), false);
  assert.equal(controller.isCurrent(third.generationId), true);
});