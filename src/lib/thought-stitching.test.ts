import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideThinkingStitch,
  looksLikeCancelPhrase,
  STITCH_MAX_PER_TURN,
} from './thought-stitching';

test('cancel phrases include English, Tamil, and Hindi stop words', () => {
  assert.equal(looksLikeCancelPhrase('wait'), true);
  assert.equal(looksLikeCancelPhrase('Stop!'), true);
  assert.equal(looksLikeCancelPhrase('இருங்க'), true);
  assert.equal(looksLikeCancelPhrase('ஒரு நிமிஷம்.'), true);
  assert.equal(looksLikeCancelPhrase('रुकिए'), true);
  assert.equal(looksLikeCancelPhrase('and my manager keeps pressuring me'), false);
});

test('thinking stitch merges a valid add-on and supersedes the pending chat', () => {
  const first = decideThinkingStitch({
    additional: 'and my manager keeps pressuring me',
    prior: 'I am worried about my job',
    lastSlice: '',
    stitchesUsed: 0,
    chatPending: true,
  });
  assert.equal(first.action, 'supersede');
  if (first.action === 'supersede') {
    assert.equal(first.merged, 'I am worried about my job and my manager keeps pressuring me');
  }

  const second = decideThinkingStitch({
    additional: 'should I resign now',
    prior: 'I am worried about my job and my manager keeps pressuring me',
    lastSlice: 'and my manager keeps pressuring me',
    stitchesUsed: 1,
    chatPending: true,
  });
  assert.equal(second.action, 'supersede');
});

test('thinking stitch ignores empty, duplicate, and low-quality audio', () => {
  assert.equal(
    decideThinkingStitch({
      additional: '',
      prior: 'hello',
      lastSlice: '',
      stitchesUsed: 0,
      chatPending: true,
    }).action,
    'retry_listen',
  );
  assert.equal(
    decideThinkingStitch({
      additional: 'hello',
      prior: 'I am worried about my job',
      lastSlice: '',
      stitchesUsed: 0,
      chatPending: true,
    }).reason,
    'low_quality',
  );
  assert.equal(
    decideThinkingStitch({
      additional: 'and my manager keeps pressuring me',
      prior: 'I am worried about my job',
      lastSlice: 'and my manager keeps pressuring me',
      stitchesUsed: 0,
      chatPending: true,
    }).reason,
    'duplicate_transcript',
  );
});

test('thinking stitch cancels generation on wait/stop and respects the per-turn cap', () => {
  assert.equal(
    decideThinkingStitch({
      additional: 'wait',
      prior: 'I am worried about my job',
      lastSlice: '',
      stitchesUsed: 0,
      chatPending: true,
    }).action,
    'cancel',
  );
  assert.equal(
    decideThinkingStitch({
      additional: 'and my manager keeps pressuring me',
      prior: 'I am worried about my job',
      lastSlice: '',
      stitchesUsed: STITCH_MAX_PER_TURN,
      chatPending: true,
    }).reason,
    'stitch_limit',
  );
  assert.equal(
    decideThinkingStitch({
      additional: 'and my manager keeps pressuring me',
      prior: 'I am worried about my job',
      lastSlice: '',
      stitchesUsed: 0,
      chatPending: false,
    }).reason,
    'no_pending_chat',
  );
});

test('Tamil add-on during thinking merges into one user message', () => {
  const decision = decideThinkingStitch({
    additional: 'வேலை பிரச்சனை',
    prior: 'கிருஷ்ணா எனக்கு ஒரு doubt இருக்கு',
    lastSlice: '',
    stitchesUsed: 0,
    chatPending: true,
  });
  assert.equal(decision.action, 'supersede');
  if (decision.action === 'supersede') {
    assert.equal(decision.merged, 'கிருஷ்ணா எனக்கு ஒரு doubt இருக்கு வேலை பிரச்சனை');
  }
});
