import { stitchThoughts } from './speech';
import { isValidContinuation } from './talk-reliability';

/** Hard cap so a noisy mic cannot loop supersede /api/chat. */
export const STITCH_MAX_PER_TURN = 2;

const CANCEL_PHRASES = new Set([
  'wait',
  'stop',
  'hold on',
  'one second',
  'stop krishna',
  'wait krishna',
  'இருங்க',
  'ஒரு நிமிஷம்',
  'நிறுத்து',
  'போதும்',
  'रुकिए',
  'रुको',
  'बस',
]);

export type StitchDecision =
  | { action: 'retry_listen'; reason: 'empty' }
  | { action: 'reject'; reason: string }
  | { action: 'cancel' }
  | { action: 'supersede'; merged: string };

export function looksLikeCancelPhrase(text: string): boolean {
  const clean = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?।॥…]+$/gu, '')
    .replace(/\s+/g, ' ');
  return CANCEL_PHRASES.has(clean);
}

/**
 * Single policy for add-on speech while Krishna is still generating a reply.
 * Used by Talk mode so production rules stay in one place.
 */
export function decideThinkingStitch(args: {
  additional: string;
  prior: string;
  lastSlice: string;
  stitchesUsed: number;
  chatPending: boolean;
}): StitchDecision {
  const additional = args.additional.trim();
  if (!additional) return { action: 'retry_listen', reason: 'empty' };
  if (additional === args.lastSlice) return { action: 'reject', reason: 'duplicate_transcript' };
  if (looksLikeCancelPhrase(additional)) return { action: 'cancel' };
  if (args.stitchesUsed >= STITCH_MAX_PER_TURN) return { action: 'reject', reason: 'stitch_limit' };
  if (!isValidContinuation(additional, args.prior)) return { action: 'reject', reason: 'low_quality' };
  if (!args.chatPending) return { action: 'reject', reason: 'no_pending_chat' };
  return { action: 'supersede', merged: stitchThoughts(args.prior, additional) };
}
