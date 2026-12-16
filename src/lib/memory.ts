export type MemoryCategory = 'life_context' | 'struggle' | 'commitment' | 'milestone';

export type CompanionMemory = {
  id: string;
  fact: string;
  category: MemoryCategory;
  createdAt: number;
  associatedVerse?: string;
  active: boolean;
  /** Unfinished situation Krishna may ask about on a later visit. */
  followUp?: boolean;
  /** Set after that one question has been offered. */
  askedAt?: number;
  /** Talk that created this memory. The same visit does not ask about it. */
  sourceSessionId?: string;
};

export const MEMORY_CATEGORIES: Record<
  MemoryCategory,
  { label: string; icon: string; description: string }
> = {
  life_context: {
    label: 'Life & Work',
    icon: '👤',
    description: 'Details about your life, work, family, or studies',
  },
  struggle: {
    label: 'Dilemmas & Feelings',
    icon: '🌧️',
    description: 'Inner struggles, doubts, and emotional situations you face',
  },
  commitment: {
    label: 'Spiritual Practices',
    icon: '🪷',
    description: 'Practices, reflections, and steps you committed to try',
  },
  milestone: {
    label: 'Growth & Realizations',
    icon: '🌟',
    description: 'Insights and breakthroughs you achieved on your journey',
  },
};

export const MEMORIES_KEY = 'gita.memories';
export const MEMORIES_EVENT = 'gita-memories-changed';
/** Follow-up threads stay on this device. Cloud memory sync does not store this flag. */
export const FOLLOWUPS_KEY = 'gita.followups';

export type OpenThread = {
  id: string;
  fact: string;
  createdAt: number;
  sourceSessionId?: string;
  askedAt?: number;
};
export const MAX_ACTIVE_MEMORIES = 25;

/** Generates clean unique ID for memories. */
export function memoryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Formats remembered facts into a natural context prompt for Krishna. */
export function formatMemoriesForPrompt(memories?: CompanionMemory[] | null, compact = false): string {
  if (!memories || memories.length === 0) return '';
  const active = memories
    .filter((m) => m && m.active !== false && m.fact?.trim() && !(m.followUp && !m.askedAt))
    .slice(0, compact ? 4 : 10);
  if (active.length === 0) return '';

  if (compact) {
    return `Known: ${active.map((m) => m.fact.trim()).join('; ')}`;
  }

  const lines = active.map((m) => {
    const verseNote = m.associatedVerse ? ` (related to Gita ${m.associatedVerse})` : '';
    return `- ${m.fact.trim()}${verseNote}`;
  });

  return [
    'What you remember about this person from earlier conversations (use with natural, warm familiarity like a true friend who remembers their journey; never recite mechanically):',
    ...lines,
  ].join('\n');
}

/** Client-side loader for memories stored in localStorage. */
export function readMemories(): CompanionMemory[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(MEMORIES_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data
      .filter((item): item is CompanionMemory => Boolean(item && typeof item.fact === 'string' && item.fact.trim()))
      .slice(0, 50);
  } catch {
    return [];
  }
}

/** Client-side writer for memories stored in localStorage. */
export function writeMemories(memories: CompanionMemory[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MEMORIES_KEY, JSON.stringify(memories.slice(0, 50)));
    queueMicrotask(() => window.dispatchEvent(new Event(MEMORIES_EVENT)));
  } catch {
    // Storage quota fallback
  }
}

/**
 * The newest unfinished thread from an earlier visit. The talk that created it is skipped,
 * and a thread is returned only until Krishna has been asked to bring it up once.
 */
export function selectOpenFollowUp(
  memories?: CompanionMemory[] | null,
  sessionId?: string,
): CompanionMemory | null {
  if (!memories || memories.length === 0) return null;
  const open = memories.filter(
    (m) =>
      m &&
      m.active !== false &&
      m.followUp === true &&
      !m.askedAt &&
      Boolean(m.fact?.trim()) &&
      (!sessionId || !m.sourceSessionId || m.sourceSessionId !== sessionId),
  );
  if (open.length === 0) return null;
  return open.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/** One instruction line. Krishna asks once, in the person's language, and skips it if they already raised it. */
export function formatFollowUpForPrompt(memory: CompanionMemory | null): string {
  if (!memory?.fact?.trim()) return '';
  return `Earlier visit, still open. Ask once, gently, in their language, and only if this message does not already talk about it: ${memory.fact.trim()}`;
}

/** Marks the offered thread so the next visit does not ask again. */
export function markFollowUpAsked(memories: CompanionMemory[], id: string, now = Date.now()): CompanionMemory[] {
  return memories.map((m) => (m.id === id ? { ...m, followUp: true, askedAt: now } : m));
}

export function readFollowUps(): OpenThread[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(FOLLOWUPS_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data.filter((item): item is OpenThread => Boolean(item && typeof item.fact === 'string' && item.fact.trim()));
  } catch {
    return [];
  }
}

export function writeFollowUps(threads: OpenThread[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FOLLOWUPS_KEY, JSON.stringify(threads.slice(0, 10)));
  } catch {
    // Storage quota fallback
  }
}

/** Keeps one unasked thread per new unfinished situation. */
export function rememberFollowUps(
  incoming: { fact: string; followUp?: boolean; sourceSessionId?: string }[],
): void {
  const next = [...readFollowUps()];
  const now = Date.now();
  for (const item of incoming) {
    const fact = item.fact?.trim();
    if (!item.followUp || !fact) continue;
    const lower = fact.toLowerCase();
    if (next.some((thread) => thread.fact.toLowerCase() === lower)) continue;
    next.unshift({
      id: memoryId(),
      fact,
      createdAt: now,
      sourceSessionId: item.sourceSessionId,
    });
  }
  writeFollowUps(next);
}

export function markThreadAsked(id: string, now = Date.now()): void {
  writeFollowUps(readFollowUps().map((thread) => (thread.id === id ? { ...thread, askedAt: now } : thread)));
}

/** Puts device-local follow-up flags back onto memories before they are sent to Krishna. */
export function applyFollowUps(memories: CompanionMemory[]): CompanionMemory[] {
  const threads = readFollowUps();
  if (threads.length === 0) return memories;
  return memories.map((memory) => {
    const thread = threads.find((item) => item.fact.trim().toLowerCase() === memory.fact.trim().toLowerCase());
    if (!thread) return memory;
    return {
      ...memory,
      id: thread.id,
      followUp: true,
      askedAt: thread.askedAt,
      sourceSessionId: thread.sourceSessionId,
    };
  });
}

/** Merges newly extracted memories into existing ones, avoiding duplicates. */
export function mergeMemories(
  existing: CompanionMemory[],
  incoming: { fact: string; category?: MemoryCategory; associatedVerse?: string; followUp?: boolean; sourceSessionId?: string }[],
): CompanionMemory[] {
  const next = [...existing];
  const now = Date.now();

  for (const item of incoming) {
    const cleanFact = item.fact.trim();
    if (!cleanFact || cleanFact.length < 5) continue;

    // Check similarity / duplicate
    const lower = cleanFact.toLowerCase();
    const duplicate = next.some((m) => {
      const existingLower = m.fact.toLowerCase();
      return (
        existingLower === lower ||
        (existingLower.includes(lower) && lower.length > 20) ||
        (lower.includes(existingLower) && existingLower.length > 20)
      );
    });

    if (!duplicate) {
      next.unshift({
        id: memoryId(),
        fact: cleanFact,
        category: item.category || 'struggle',
        createdAt: now,
        associatedVerse: item.associatedVerse,
        active: true,
        followUp: item.followUp === true,
        sourceSessionId: item.sourceSessionId,
      });
    }
  }

  return next.slice(0, MAX_ACTIVE_MEMORIES);
}
