export type TranscriptAssembly = {
  committed: string[];
  partial: string;
  partialUpdatedAt: number;
};

export function emptyAssembly(now = 0): TranscriptAssembly {
  return { committed: [], partial: '', partialUpdatedAt: now };
}

export function applyPartial(assembly: TranscriptAssembly, text: string, now: number): TranscriptAssembly {
  const partial = text.trim();
  if (partial === assembly.partial) return assembly;
  return { ...assembly, partial, partialUpdatedAt: now };
}

export function applyCommitted(assembly: TranscriptAssembly, text: string, now: number): TranscriptAssembly {
  const segment = text.trim();
  if (!segment) return assembly;
  const last = assembly.committed[assembly.committed.length - 1];
  if (last === segment) return { ...assembly, partial: '', partialUpdatedAt: now };
  return {
    committed: [...assembly.committed, segment],
    partial: '',
    partialUpdatedAt: now,
  };
}

export function assembledText(assembly: TranscriptAssembly): string {
  const parts = [...assembly.committed];
  const partial = assembly.partial.trim();
  if (partial) parts.push(partial);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Reject duplicate turn text against a prior submission (normalized). */
export function isDuplicateTurn(text: string, prior: string | null): boolean {
  if (!prior || !text) return false;
  return normalizeTurn(text) === normalizeTurn(prior);
}

function normalizeTurn(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}