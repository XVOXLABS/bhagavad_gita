import { AsyncLocalStorage } from 'node:async_hooks';
import { pipelineConfig } from './pipeline-config';

type WindowEntry = { tokens: number; at: number };

export type ReservationStatus = 'open' | 'settled' | 'cancelled' | 'released' | 'expired';

export type TokenReservation = {
  id: string;
  sessionId?: string;
  generationId?: number;
  stage: string;
  estimate: number;
  createdAt: number;
  expiresAt: number;
  status: ReservationStatus;
};

type ReservationInput = {
  estimate: number;
  stage: string;
  sessionId?: string;
  generationId?: number;
  now?: number;
};

const MINUTE_MS = 60_000;

const globalStore = globalThis as unknown as {
  __gitaTokenWindow?: WindowEntry[];
  __gitaReservations?: Map<string, TokenReservation>;
  __gitaReservationSeq?: number;
};
const window = globalStore.__gitaTokenWindow ?? [];
globalStore.__gitaTokenWindow = window;
const reservations = globalStore.__gitaReservations ?? new Map<string, TokenReservation>();
globalStore.__gitaReservations = reservations;
const reservationSlot = new AsyncLocalStorage<string>();

function prune(now = Date.now()): void {
  while (window.length > 0 && now - window[0]!.at > MINUTE_MS) window.shift();
}

function expireOpen(now = Date.now()): void {
  for (const entry of reservations.values()) {
    if (entry.status === 'open' && now >= entry.expiresAt) entry.status = 'expired';
  }
}

function pendingReserved(now = Date.now()): number {
  expireOpen(now);
  let sum = 0;
  for (const entry of reservations.values()) {
    if (entry.status === 'open') sum += entry.estimate;
  }
  return sum;
}

function nextId(): string {
  const seq = (globalStore.__gitaReservationSeq ?? 0) + 1;
  globalStore.__gitaReservationSeq = seq;
  return `rsv_${seq}`;
}

export function resetTokenWindowForTests(): void {
  window.length = 0;
  reservations.clear();
  globalStore.__gitaReservationSeq = 0;
}

export function tokensUsedInWindow(now = Date.now()): number {
  prune(now);
  return window.reduce((sum, entry) => sum + entry.tokens, 0);
}

export function pendingTokenReservations(now = Date.now()): number {
  return pendingReserved(now);
}

export function canSpendTokens(estimate: number, now = Date.now()): boolean {
  const { llmTpmBudget, groqTpmBudget, tpmSafetyRatio } = pipelineConfig();
  const ceiling = Math.floor((llmTpmBudget || groqTpmBudget) * tpmSafetyRatio);
  return tokensUsedInWindow(now) + pendingReserved(now) + estimate <= ceiling;
}

export function reservationStatus(id: string): ReservationStatus | null {
  return reservations.get(id)?.status ?? null;
}

/** Hold estimated capacity before provider work starts. In-process only. */
export function reserveTokens(input: ReservationInput): string | null {
  const now = input.now ?? Date.now();
  if (!canSpendTokens(input.estimate, now)) return null;
  const id = nextId();
  reservations.set(id, {
    id,
    sessionId: input.sessionId,
    generationId: input.generationId,
    stage: input.stage,
    estimate: input.estimate,
    createdAt: now,
    expiresAt: now + MINUTE_MS,
    status: 'open',
  });
  return id;
}

/** Reserve every stage or none, so classification cannot be admitted without an answer. */
export function reserveStages(inputs: ReservationInput[]): string[] | null {
  const now = inputs[0]?.now ?? Date.now();
  const total = inputs.reduce((sum, input) => sum + input.estimate, 0);
  if (!canSpendTokens(total, now)) return null;
  const ids: string[] = [];
  for (const input of inputs) {
    const id = reserveTokens({ ...input, now });
    if (!id) {
      for (const created of ids) releaseUnusedReservation(created, now);
      return null;
    }
    ids.push(id);
  }
  return ids;
}

function consume(id: string, tokens: number, status: 'settled' | 'cancelled', now: number): boolean {
  const entry = reservations.get(id);
  if (!entry || entry.status !== 'open') return false;
  entry.status = status;
  if (tokens > 0) {
    prune(now);
    window.push({ tokens, at: now });
  }
  return true;
}

/** Replace the estimate with actual usage. A second call does not apply twice. */
export function settleReservation(id: string, actualTokens: number | null, now = Date.now()): boolean {
  const entry = reservations.get(id);
  if (!entry || entry.status !== 'open') return false;
  const counted = actualTokens === null || actualTokens <= 0 ? entry.estimate : actualTokens;
  return consume(id, counted, 'settled', now);
}

/**
 * A cancelled provider call may already have been billed.
 * The estimate stays in the window until it ages out. It is not refunded.
 */
export function cancelReservation(id: string, now = Date.now()): boolean {
  const entry = reservations.get(id);
  if (!entry || entry.status !== 'open') return false;
  return consume(id, entry.estimate, 'cancelled', now);
}

/** Drop a hold that never reached a provider. */
export function releaseUnusedReservation(id: string, now = Date.now()): boolean {
  const entry = reservations.get(id);
  if (!entry || entry.status !== 'open') return false;
  expireOpen(now);
  entry.status = 'released';
  return true;
}

export function expireTokenReservations(now = Date.now()): void {
  expireOpen(now);
}

export function bindReservation<T>(id: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  if (!id) return fn();
  return reservationSlot.run(id, fn);
}

export function currentReservationId(): string | undefined {
  return reservationSlot.getStore();
}

export function recordTokenUsage(promptTokens: number, completionTokens: number, now = Date.now()): void {
  const total = promptTokens + completionTokens;
  const id = currentReservationId();
  if (id && settleReservation(id, total > 0 ? total : null, now)) return;
  if (total <= 0) return;
  prune(now);
  window.push({ tokens: total, at: now });
}

export function noteReservationCancelled(): void {
  const id = currentReservationId();
  if (id) cancelReservation(id);
}

export function estimateStageTokens(stage: string): number {
  switch (stage) {
    case 'situation':
      return 550;
    case 'select':
      return 2_200;
    case 'write':
      return 3_200;
    case 'converse':
      return 1_100;
    case 'extract_memory':
      return 850;
    default:
      return 1_500;
  }
}