/** Cooperative cancellation helpers for chat pipeline and providers. */

export type CancellationReason =
  | 'user_abort'
  | 'superseded'
  | 'timeout'
  | 'disconnect'
  | 'new_dialogue'
  | 'component_unmount';

export class PipelineCancelled extends Error {
  readonly reason: CancellationReason;
  constructor(reason: CancellationReason = 'user_abort') {
    super('pipeline_cancelled');
    this.name = 'PipelineCancelled';
    this.reason = reason;
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof PipelineCancelled) return true;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError') return true;
  return false;
}

export function cancellationReason(error: unknown, signal?: AbortSignal): CancellationReason {
  if (error instanceof PipelineCancelled) return error.reason;
  if (signal?.aborted && signal.reason === 'timeout') return 'timeout';
  return 'user_abort';
}

export function throwIfAborted(signal?: AbortSignal, stage?: string): void {
  if (!signal?.aborted) return;
  if (stage) {
    console.info(JSON.stringify({ event: 'pipeline_stage_cancelled', stage, reason: signal.reason ?? 'abort' }));
  }
  throw new PipelineCancelled('user_abort');
}

/** Combine user cancellation with an optional timeout (either can abort). */
export function mergeSignals(user?: AbortSignal, timeoutMs?: number): AbortSignal {
  const parts: AbortSignal[] = [];
  if (user) parts.push(user);
  if (timeoutMs && timeoutMs > 0) parts.push(AbortSignal.timeout(timeoutMs));
  if (parts.length === 0) return new AbortController().signal;
  if (parts.length === 1) return parts[0]!;
  return AbortSignal.any(parts);
}