/** Interactive voice completions: fail fast rather than sleeping on Retry-After. */
export const LLM_CHAT_TIMEOUT_MS = 45_000;

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { status?: number }).status;
  return typeof status === 'number' ? status : undefined;
}

export function isLlmAuthError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 401 || status === 403) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /authentication_error|invalid.?api.?key|invalid x-api-key|unauthorized/i.test(message);
}

export function isLlmRateLimited(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 429 || status === 529) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b429\b/.test(message) || /rate.?limit|overloaded/i.test(message);
}

export function isLlmTimeout(error: unknown): boolean {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  if (/Timeout/i.test(name)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|ETIMEDOUT/i.test(message);
}

export function llmFailureReason(error: unknown): 'auth_failed' | 'rate_limited' | 'timeout' | null {
  if (isLlmAuthError(error)) return 'auth_failed';
  if (isLlmRateLimited(error)) return 'rate_limited';
  if (isLlmTimeout(error)) return 'timeout';
  return null;
}
