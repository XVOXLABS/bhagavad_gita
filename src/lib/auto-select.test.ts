import assert from 'node:assert/strict';
import test from 'node:test';
import { tryAutoSelectFromRanking } from './auto-select';

test('auto-select accepts a clear semantic winner', () => {
  const ranked = [
    { ref: '2.47', score: 0.82 },
    { ref: '2.48', score: 0.61 },
  ];
  const result = tryAutoSelectFromRanking(ranked, ['2.47', '2.48'], 0.68, 0.055);
  assert.equal(result?.status, 'answered');
  assert.equal(result?.verses[0]?.chapter, 2);
});

test('auto-select rejects ambiguous rankings', () => {
  const ranked = [
    { ref: '2.47', score: 0.62 },
    { ref: '2.48', score: 0.6 },
  ];
  assert.equal(tryAutoSelectFromRanking(ranked, ['2.47', '2.48'], 0.68, 0.055), null);
});