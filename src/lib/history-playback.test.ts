import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlaybackDeliveryTracker } from './history-playback';

test('playback delivery tracker marks interrupted replies without claiming word accuracy', () => {
  const tracker = createPlaybackDeliveryTracker();
  tracker.begin('reply-1');
  tracker.onChunkStarted();
  tracker.onChunkStarted();
  tracker.markInterrupted();
  const snapshot = tracker.snapshot();
  assert.deepEqual(snapshot, { replyId: 'reply-1', chunksHeard: 2, interrupted: true });
});