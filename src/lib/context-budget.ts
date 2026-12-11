import type { SessionMessage } from './session';

export type BudgetedTurn = { role: 'user' | 'assistant'; content: string };

const MAX_ASSISTANT_CHARS = 420;
const MAX_USER_CHARS = 600;

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

/** Recent turns within a character budget (newest preserved). */
export function budgetedHistory(
  history: SessionMessage[],
  maxChars: number,
  maxTurns = 6,
): BudgetedTurn[] {
  const recent = history.slice(-maxTurns);
  const out: BudgetedTurn[] = [];
  let used = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]!;
    const cap = turn.role === 'assistant' ? MAX_ASSISTANT_CHARS : MAX_USER_CHARS;
    const content = clip(turn.content, cap);
    const cost = content.length + 8;
    if (used + cost > maxChars && out.length > 0) break;
    out.unshift({ role: turn.role, content });
    used += cost;
  }
  return out;
}