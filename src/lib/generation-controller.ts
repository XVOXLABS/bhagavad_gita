import type { CancellationReason } from './cancellation';

export type GenerationCancelReason =
  | CancellationReason
  | 'barge_in'
  | 'correction'
  | 'new_message'
  | 'explicit_stop';

/** Single owner for the active chat generation AbortController (client-side). */
export class GenerationController {
  private generationId = 0;
  private controller: AbortController | null = null;
  private lastCancelReason: GenerationCancelReason | null = null;

  /** Start a new generation; cancels any previous one idempotently. */
  start(reason: GenerationCancelReason = 'new_message'): { generationId: number; signal: AbortSignal } {
    this.cancelInternal(reason, true);
    this.generationId += 1;
    this.controller = new AbortController();
    return { generationId: this.generationId, signal: this.controller.signal };
  }

  /** Cancel the active generation without starting a new one. */
  cancel(reason: GenerationCancelReason): number | null {
    if (!this.controller) return null;
    const id = this.generationId;
    this.cancelInternal(reason, false);
    return id;
  }

  current(): number {
    return this.generationId;
  }

  isCurrent(generationId: number): boolean {
    return generationId === this.generationId;
  }

  signal(): AbortSignal | undefined {
    return this.controller?.signal;
  }

  lastReason(): GenerationCancelReason | null {
    return this.lastCancelReason;
  }

  private cancelInternal(reason: GenerationCancelReason, superseding: boolean): void {
    if (!this.controller || this.controller.signal.aborted) return;
    this.lastCancelReason = reason;
    this.controller.abort();
    if (!superseding) {
      this.controller = null;
    }
  }
}