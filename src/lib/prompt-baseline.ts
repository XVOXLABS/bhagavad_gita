import {
  CONVERSE_PROMPT,
  EXTRACT_MEMORY_PROMPT,
  SELECT_PROMPT,
  SITUATION_PROMPT,
  WRITE_PROMPT,
} from './prompt';
import { buildConverseUserContent, buildSituationUserContent } from './llm';
import type { CompanionMemory } from './memory';
import type { DevoteeProfile } from './profile';
import type { Situation } from './retrieve';
import type { SessionMessage } from './session';

/** Rough character counts for tokenizer estimates (not provider-accurate). */
export function promptCharBaseline(): Record<string, number> {
  return {
    situation: SITUATION_PROMPT.length,
    select: SELECT_PROMPT.length,
    write: WRITE_PROMPT.length,
    converse: CONVERSE_PROMPT.length,
    extract_memory: EXTRACT_MEMORY_PROMPT.length,
  };
}

/** Approximate tokens ≈ chars / 4 for English-heavy prompts. */
export function estimatePromptTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

export function estimateSituationRequestTokens(
  message: string,
  history: SessionMessage[] = [],
  profile?: DevoteeProfile | null,
): number {
  const user = buildSituationUserContent(message, history, profile);
  return estimatePromptTokensFromChars(SITUATION_PROMPT.length + user.length);
}

export function estimateConverseRequestTokens(
  message: string,
  situation: Situation,
  history: SessionMessage[] = [],
  profile?: DevoteeProfile | null,
  memories?: CompanionMemory[] | null,
): number {
  const user = buildConverseUserContent(message, situation, profile, memories);
  const historyChars = history.slice(-2).reduce((sum, turn) => sum + turn.content.length, 0);
  return estimatePromptTokensFromChars(CONVERSE_PROMPT.length + user.length + historyChars);
}