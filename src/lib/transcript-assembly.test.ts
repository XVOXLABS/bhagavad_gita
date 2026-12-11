import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCommitted,
  applyPartial,
  assembledText,
  emptyAssembly,
  isDuplicateTurn,
} from './transcript-assembly';

test('assembles committed segments in order and applies partial revisions', () => {
  let assembly = emptyAssembly(0);
  assembly = applyPartial(assembly, 'hello', 100);
  assembly = applyPartial(assembly, 'hello world', 200);
  assembly = applyCommitted(assembly, 'hello world', 300);
  assembly = applyPartial(assembly, 'again', 400);
  assert.equal(assembledText(assembly), 'hello world again');
  assembly = applyCommitted(assembly, 'hello world', 500);
  assert.equal(assembly.committed.length, 1);
});

test('rejects duplicate normalized turns', () => {
  assert.equal(isDuplicateTurn('  Hello   World ', 'hello world'), true);
  assert.equal(isDuplicateTurn('New thought', 'hello world'), false);
});