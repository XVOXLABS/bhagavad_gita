export type SessionMessage = {
  role: 'user' | 'assistant';
  content: string;
  citations?: string[];
  /** Language code the assistant replied in, so the next turn keeps it. */
  language?: string;
  /** Lets the voice route speak exactly this reply and nothing else. */
  replyId?: string;
  speech?: string;
  /** Sentence chunks that were eligible for speech, in order. */
  speechChunks?: string[];
  /** How much of the spoken reply the listener is treated as having heard. */
  delivery?: 'generated' | 'spoken' | 'interrupted';
  heardChunks?: number;
};

export type PlaybackAck = {
  replyId: string;
  chunksHeard: number;
  interrupted: boolean;
};

export function findReply(sessionId: string, replyId: string): { speech: string; language: string } | null {
  const turn = getSession(sessionId).find((item) => item.role === 'assistant' && item.replyId === replyId);
  return turn?.speech ? { speech: turn.speech, language: turn.language ?? 'en' } : null;
}

export function lastLanguage(history: SessionMessage[]): string | undefined {
  return [...history].reverse().find((turn) => turn.role === 'assistant' && turn.language)?.language;
}

export function lastCitations(history: SessionMessage[]): string[] {
  return [...history].reverse().find((turn) => turn.role === 'assistant' && turn.citations?.length)?.citations ?? [];
}

const MAX_MESSAGES = 8;

const globalStore = globalThis as unknown as {
  __gitaSessions?: Map<string, SessionMessage[]>;
  __gitaDrafts?: Map<string, ActiveDraft>;
};
const sessions = globalStore.__gitaSessions ?? new Map<string, SessionMessage[]>();
globalStore.__gitaSessions = sessions;

export type ActiveDraft = {
  replyId: string;
  sessionId: string;
  language: string;
  chunks: string[];
  createdAt: number;
};

const drafts = globalStore.__gitaDrafts ?? new Map<string, ActiveDraft>();
globalStore.__gitaDrafts = drafts;

export function registerDraftReply(sessionId: string, replyId: string, language = 'en'): void {
  const now = Date.now();
  for (const [key, val] of drafts.entries()) {
    if (now - val.createdAt > 300_000) drafts.delete(key);
  }
  drafts.set(replyId, {
    replyId,
    sessionId,
    language,
    chunks: [],
    createdAt: now,
  });
}

export function setDraftLanguage(replyId: string, language: string): void {
  const draft = drafts.get(replyId);
  if (draft && language.trim()) draft.language = language.trim();
}

export function appendDraftChunk(replyId: string, text: string): number {
  const draft = drafts.get(replyId);
  if (!draft) return -1;
  draft.chunks.push(text);
  return draft.chunks.length - 1;
}

export function findReplyChunk(sessionId: string, replyId: string, chunkIndex: number): { speech: string; language: string } | null {
  const draft = drafts.get(replyId);
  if (draft && draft.sessionId === sessionId && draft.chunks[chunkIndex]) {
    return { speech: draft.chunks[chunkIndex], language: draft.language };
  }
  return null;
}

export function completeDraftReply(replyId: string): void {
  const draft = drafts.get(replyId);
  if (draft) {
    draft.createdAt = Date.now() - 270_000;
  }
}

/** Drop an in-progress streamed reply so TTS/history cannot commit after cancellation. */
export function abandonDraftReply(replyId: string): void {
  drafts.delete(replyId);
}

export function getSession(sessionId: string): SessionMessage[] {
  return sessions.get(sessionId) ?? [];
}

export function clearSession(sessionId: string): void {
  sessions.delete(sessionId);
}

export function draftSpeechChunks(replyId: string): string[] {
  return [...(drafts.get(replyId)?.chunks ?? [])];
}

export function appendSession(sessionId: string, messages: SessionMessage[]): void {
  const next = [...getSession(sessionId), ...messages].slice(-MAX_MESSAGES);
  sessions.set(sessionId, next);
}

const INTERRUPTED_NOTE = '[The rest of this reply was not spoken because the listener interrupted.]';
const UNHEARD_NOTE = '[This reply was interrupted before it was spoken.]';

/**
 * Sentence-level delivery only. Unknown reply ids and repeat acks are ignored.
 * Citations stay on the message so follow-ups can still use the verse.
 */
export function applyPlaybackAck(sessionId: string, ack: PlaybackAck): boolean {
  if (!ack.replyId || ack.replyId.length > 80) return false;
  const history = getSession(sessionId);
  const index = history.findIndex((item) => item.role === 'assistant' && item.replyId === ack.replyId);
  if (index < 0) return false;
  const current = history[index]!;
  if (current.delivery === 'spoken' || current.delivery === 'interrupted') return false;

  const chunks = current.speechChunks ?? [];
  const heardCount = Math.max(0, Math.min(ack.chunksHeard, chunks.length || ack.chunksHeard));
  const heard = chunks.slice(0, heardCount).join(' ').trim();
  let content = current.content;
  let speech = current.speech;
  if (ack.interrupted) {
    speech = heard || '';
    content = heard ? `${heard}\n${INTERRUPTED_NOTE}` : UNHEARD_NOTE;
  }

  const next = [...history];
  next[index] = {
    ...current,
    content,
    speech,
    delivery: ack.interrupted ? 'interrupted' : 'spoken',
    heardChunks: ack.interrupted ? heardCount : chunks.length || heardCount,
  };
  sessions.set(sessionId, next);
  return true;
}
