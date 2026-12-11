import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetedHistory } from './context-budget';
import type { SessionMessage } from './session';

test('budgetedHistory clips long assistant turns', () => {
  const long = 'word '.repeat(200).trim();
  const history: SessionMessage[] = [
    { role: 'user', content: 'Help me with duty' },
    { role: 'assistant', content: long },
    { role: 'user', content: 'Explain that' },
  ];
  const turns = budgetedHistory(history, 900, 6);
  const assistant = turns.find((t) => t.role === 'assistant');
  assert.ok(assistant);
  assert.ok(assistant.content.length < long.length);
});