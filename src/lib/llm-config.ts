export type LlmProviderId = 'anthropic' | 'groq';

const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

export function llmProviderId(env: Record<string, string | undefined> = process.env): LlmProviderId {
  const explicit = env.LLM_PROVIDER?.trim().toLowerCase();
  if (explicit === 'groq' || explicit === 'anthropic') return explicit;
  if (env.ANTHROPIC_API_KEY?.trim()) return 'anthropic';
  return 'groq';
}

export function modelName(env: Record<string, string | undefined> = process.env): string {
  if (llmProviderId(env) === 'anthropic') {
    return env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  }
  return env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;
}

export function defaultTpmBudget(env: Record<string, string | undefined> = process.env): number {
  if (env.LLM_TPM_BUDGET) {
    const n = Number(env.LLM_TPM_BUDGET);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  if (env.GROQ_TPM_BUDGET) {
    const n = Number(env.GROQ_TPM_BUDGET);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return llmProviderId(env) === 'anthropic' ? 50_000 : 8_000;
}
