import { lookup, toDisplay } from './corpus';
import type { ScoredVerse } from './retrieve';
import type { SelectionResult } from './verify';

/** Skip the select LLM when retrieval confidence is unusually clear. */
export function tryAutoSelectFromRanking(
  ranked: ScoredVerse[],
  allowedRefs: string[],
  minScore: number,
  minGap: number,
): SelectionResult | null {
  if (ranked.length === 0) return null;
  const top = ranked[0]!;
  if (ranked.length >= 2) {
    const gap = top.score - ranked[1]!.score;
    if (top.score < minScore || gap < minGap) return null;
  } else if (top.score < minScore) {
    return null;
  }
  if (!allowedRefs.includes(top.ref)) return null;
  const [chapter, verse] = top.ref.split('.').map(Number);
  const found = lookup(chapter, verse);
  if (!found) return null;
  return {
    status: 'answered',
    verses: [toDisplay(found)],
    dropped: [],
  };
}