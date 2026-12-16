import { defaultTpmBudget } from './llm-config';

/** Phase 3 pipeline tuning — overridable via environment. */

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function flag(raw: string | undefined, defaultOn = true): boolean {
  if (raw === undefined || raw === '') return defaultOn;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

export type PipelineConfig = {
  v3Optimizations: boolean;
  shortlistCompact: number;
  shortlistMedium: number;
  shortlistFull: number;
  autoSelectEnabled: boolean;
  autoSelectMinScore: number;
  autoSelectMinGap: number;
  llmTpmBudget: number;
  groqTpmBudget: number;
  tpmSafetyRatio: number;
  historyCharBudget: number;
  skipSelectVariationRetry: boolean;
  /** Saves a short fact after a personal talk, including one open thread for the next visit. */
  memoryExtractionEnabled: boolean;
  /** Optional speculative embedding before situation classification; disabled by default during stabilization. */
  speculativeEmbedEnabled: boolean;
  /**
   * Select prompt uses meaning, themes, helps-when, and not-for only.
   * The English translation stays on the write call, which is what Krishna speaks from.
   */
  compactSelectDocument: boolean;
};

export function pipelineConfig(env: Record<string, string | undefined> = process.env): PipelineConfig {
  return {
    v3Optimizations: flag(env.GITA_PIPELINE_V3, true),
    shortlistCompact: positiveInt(env.GITA_SHORTLIST_COMPACT, 8),
    shortlistMedium: positiveInt(env.GITA_SHORTLIST_MEDIUM, 10),
    shortlistFull: positiveInt(env.GITA_SHORTLIST_FULL, 18),
    autoSelectEnabled: flag(env.GITA_AUTO_SELECT, true),
    autoSelectMinScore: Number(env.GITA_AUTO_SELECT_MIN_SCORE ?? '0.68'),
    autoSelectMinGap: Number(env.GITA_AUTO_SELECT_MIN_GAP ?? '0.055'),
    llmTpmBudget: defaultTpmBudget(env),
    groqTpmBudget: defaultTpmBudget(env),
    tpmSafetyRatio: Number(env.LLM_TPM_SAFETY_RATIO ?? env.GROQ_TPM_SAFETY_RATIO ?? '0.82'),
    historyCharBudget: positiveInt(env.GITA_HISTORY_CHAR_BUDGET, 2_400),
    skipSelectVariationRetry: flag(env.GITA_SKIP_SELECT_VARIATION, true),
    memoryExtractionEnabled: flag(env.GITA_MEMORY_EXTRACTION, true),
    speculativeEmbedEnabled: flag(env.GITA_SPECULATIVE_EMBED, false),
    compactSelectDocument: flag(env.GITA_COMPACT_SELECT_DOC, true),
  };
}

/** Static baseline call counts (pre–Phase 3 design) for comparison docs and tests. */
export const LEGACY_CALL_PROFILE = {
  greeting: { situation: 0, converse: 1, select: 0, write: 0, memory: 1, max: 2 },
  companion: { situation: 0, converse: 1, select: 0, write: 0, memory: 1, max: 2 },
  problem: { situation: 1, select: '1-3', write: '1-2', memory: 1, max: 7 },
  followUpOnVerse: { situation: 0, select: 0, write: 1, memory: 0, max: 2 },
} as const;