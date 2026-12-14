import { stitchThoughts } from './speech';

const FILLER = new Set([
  'um',
  'uh',
  'hmm',
  'ah',
  'oh',
  'mm',
  'huh',
  'eh',
  'ஆ',
  'ம்',
  'ம்ம்',
  'ஹ்ம்',
  'ஓ',
  'अ',
  'हम्म',
]);

const INDIC_SCRIPT = /[\u0B80-\u0BFF\u0900-\u097F]/u;

/** Minimum extra speech to treat STT output as a deliberate continuation, not noise. */
export function isValidContinuation(additional: string, prior: string): boolean {
  const extra = additional.trim();
  if (!extra) return false;
  if (INDIC_SCRIPT.test(extra)) {
    if (extra.replace(/\s+/g, '').length < 3) return false;
  } else {
    if (extra.length < 4) return false;
    const words = extra.split(/\s+/).filter(Boolean);
    if (words.length < 2 && extra.length < 8) return false;
  }
  const normalized = extra.toLowerCase().replace(/[.,!?।॥]/gu, '').trim();
  if (FILLER.has(normalized)) return false;
  const priorTrim = prior.trim();
  const extraLower = extra.toLowerCase();
  if (priorTrim && priorTrim.toLowerCase().includes(extraLower)) return false;
  const merged = stitchThoughts(priorTrim, extra);
  if (merged === priorTrim) return false;
  return true;
}

export { isLlmAuthError, isLlmRateLimited, LLM_CHAT_TIMEOUT_MS } from './llm-errors';
import { isLlmRateLimited, LLM_CHAT_TIMEOUT_MS as CHAT_TIMEOUT } from './llm-errors';

/** @deprecated Use isLlmRateLimited. Kept for existing tests and logs. */
export function isGroqRateLimited(error: unknown): boolean {
  return isLlmRateLimited(error);
}

export const GROQ_CHAT_TIMEOUT_MS = CHAT_TIMEOUT;

/** Whether a queued continuation may run after the active generation finishes. */
export function shouldFlushContinuation(
  queued: { gen: number } | null,
  generationId: number,
  aborted: boolean,
  isActiveController: boolean,
): boolean {
  return Boolean(queued && queued.gen === generationId && !aborted && isActiveController);
}

export function clearContinuationForGeneration(
  queued: { gen: number; text: string } | null,
  generationId: number,
): { gen: number; text: string } | null {
  if (queued?.gen === generationId) return null;
  return queued;
}