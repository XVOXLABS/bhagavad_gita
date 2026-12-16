import { randomUUID } from 'node:crypto';
import { type DisplayVerse } from '@/lib/corpus';
import { extractMemories, safeErrorMessage } from '@/lib/llm';
import { type CompanionMemory, type MemoryCategory, MEMORY_CATEGORIES, selectOpenFollowUp } from '@/lib/memory';
import { type DevoteeProfile } from '@/lib/profile';
import { speakableText } from '@/lib/speech';
import { respond, type ChatResult } from '@/lib/pipeline';
import { CRISIS_MESSAGE, HELPLINES, mentionsCrisis } from '@/lib/safety';
import { clientKey, limits } from '@/lib/rate-limit';
import { isAbortError } from '@/lib/cancellation';
import { shouldExtractMemories } from '@/lib/memory-eligibility';
import { pipelineConfig } from '@/lib/pipeline-config';
import { logPipelineMetric } from '@/lib/pipeline-metrics';
import { canSpendTokens, estimateStageTokens } from '@/lib/token-budget';
import { appendSession, abandonDraftReply, applyPlaybackAck, clearSession, completeDraftReply, draftSpeechChunks, getSession, registerDraftReply, appendDraftChunk, setDraftLanguage, type PlaybackAck } from '@/lib/session';
import type { PipelineEvent } from '@/lib/stream-reply';
import { replyText, type Reply } from '@/lib/verify';

export const runtime = 'nodejs';
// Up to five model calls plus an embedding; the default serverless limit can be too short.
export const maxDuration = 60;

const MAX_MESSAGE_LENGTH = 2000;
const UNAVAILABLE_GUIDANCE = 'The reply could not be completed. Please try again.';

export type FinishedTurn = {
  status: ChatResult['status'];
  guidance: string;
  reply?: Reply;
  replyId?: string;
  verses: DisplayVerse[];
  language?: string;
  crisis: { message: string; helplines: typeof HELPLINES } | null;
  usage: { calls: number };
  error?: string;
  newMemories?: { fact: string; category: MemoryCategory; associatedVerse?: string; followUp?: boolean; sourceSessionId?: string }[];
  followUpAskedId?: string;
};

type ChatBody = {
  sessionId?: unknown;
  message?: unknown;
  reset?: unknown;
  stream?: unknown;
  profile?: unknown;
  memories?: unknown;
  generationId?: unknown;
  playbackAck?: unknown;
};

function parsePlaybackAck(raw: unknown): PlaybackAck | null {
  if (!raw || typeof raw !== 'object') return null;
  const ack = raw as Record<string, unknown>;
  const replyId = typeof ack.replyId === 'string' ? ack.replyId.trim() : '';
  const chunksHeard = typeof ack.chunksHeard === 'number' && Number.isFinite(ack.chunksHeard) ? Math.floor(ack.chunksHeard) : -1;
  if (!replyId || chunksHeard < 0 || chunksHeard > 40 || typeof ack.interrupted !== 'boolean') return null;
  return { replyId, chunksHeard, interrupted: ack.interrupted };
}

function parseMemories(raw: unknown): CompanionMemory[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((obj) => {
      const cat =
        typeof obj.category === 'string' && obj.category in MEMORY_CATEGORIES
          ? (obj.category as MemoryCategory)
          : 'struggle';
      return {
        id: typeof obj.id === 'string' ? obj.id : String(Date.now()),
        fact: String(obj.fact || '').slice(0, 200).trim(),
        category: cat,
        createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now(),
        associatedVerse: typeof obj.associatedVerse === 'string' ? obj.associatedVerse : undefined,
        active: obj.active !== false,
        followUp: obj.followUp === true,
        askedAt: typeof obj.askedAt === 'number' ? obj.askedAt : undefined,
        sourceSessionId: typeof obj.sourceSessionId === 'string' ? obj.sourceSessionId.slice(0, 80) : undefined,
      };
    })
    .filter((m) => m.fact.length >= 3)
    .slice(0, 30);
}

function parseProfile(raw: unknown): DevoteeProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const data = raw as Record<string, unknown>;
  const persona =
    data.persona === 'guru' || data.persona === 'margadarshi' ? data.persona : 'sakha';
  return {
    preferredName: typeof data.preferredName === 'string' ? data.preferredName.slice(0, 50).trim() : undefined,
    persona,
    language: typeof data.language === 'string' ? data.language.slice(0, 10).trim() : undefined,
    lifeContext: typeof data.lifeContext === 'string' ? data.lifeContext.slice(0, 200).trim() : undefined,
  };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function crisisBlock(crisis: boolean) {
  return crisis ? { message: CRISIS_MESSAGE, helplines: HELPLINES } : null;
}

function unavailable(crisis: boolean, calls: number, error?: string): FinishedTurn {
  return {
    status: 'unavailable' as const,
    guidance: UNAVAILABLE_GUIDANCE,
    verses: [],
    crisis: crisisBlock(crisis),
    usage: { calls },
    error,
  };
}

/** Saves the turn (with the text the TTS route may speak) and builds the response body. */
function finish(sessionId: string, message: string, result: ChatResult, existingReplyId?: string): FinishedTurn {
  if (result.debug.dropped.length > 0) {
    console.info(JSON.stringify({ event: 'citation_rejected', dropped: result.debug.dropped, status: result.status }));
  }
  if (result.status === 'unavailable') return unavailable(result.crisis, result.calls, result.debug.reason || 'unavailable');

  const guidance = replyText(result.reply);
  const replyId = existingReplyId || randomUUID();
  appendSession(sessionId, [
    { role: 'user', content: message },
    {
      role: 'assistant',
      content: guidance,
      citations: result.verses.map((verse) => `${verse.chapter}.${verse.verse}`),
      language: result.language,
      replyId,
      speech: speakableText(result.reply, result.crisis ? CRISIS_MESSAGE : undefined, result.language),
      speechChunks: draftSpeechChunks(replyId),
      delivery: 'generated',
    },
  ]);
  completeDraftReply(replyId);

  return {
    status: result.status,
    guidance,
    reply: result.reply,
    replyId,
    verses: result.verses,
    language: result.language,
    crisis: crisisBlock(result.crisis),
    usage: { calls: result.calls },
  };
}

function failed(message: string, error: unknown) {
  console.info(JSON.stringify({ event: 'chat_unavailable', detail: safeErrorMessage(error) }));
  return unavailable(mentionsCrisis(message), 0);
}

/** One JSON event per line: stage, verses, delta, reset, then a final "done" carrying the full reply. */
function closeStream(controller: ReadableStreamDefaultController<Uint8Array>, open: { current: boolean }): void {
  if (!open.current) return;
  open.current = false;
  try {
    controller.close();
  } catch {
    // Client already disconnected.
  }
}

function streamReply(
  request: Request,
  sessionId: string,
  message: string,
  profile?: DevoteeProfile,
  memories?: CompanionMemory[],
  clientGenerationId?: number,
): Response {
  const encoder = new TextEncoder();
  const replyId = randomUUID();
  registerDraftReply(sessionId, replyId, profile?.language || 'en');

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const open = { current: true };
      const send = (event: unknown) => {
        if (!open.current || request.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          open.current = false;
        }
      };

      // Emit initial replyId right away so client can prepare pipelining
      send({ type: 'init', replyId });

      const emit = (event: PipelineEvent) => {
        if (event.type === 'delta') {
          const chunkIndex = appendDraftChunk(replyId, event.text);
          send({ ...event, replyId, chunkIndex });
        } else if (event.type === 'language') {
          setDraftLanguage(replyId, event.language);
          send(event);
        } else if (event.type === 'verses') {
          send({ ...event, crisis: crisisBlock(event.crisis), replyId });
        } else {
          send(event);
        }
      };

      const pipelineCtx = {
        signal: request.signal,
        sessionId,
        replyId,
        clientGenerationId,
      };

      try {
        const result = await respond(message, getSession(sessionId), emit, profile, memories, pipelineCtx);
        if (request.signal.aborted) {
          abandonDraftReply(replyId);
          console.info(
            JSON.stringify({
              event: 'generation_cancelled',
              sessionId,
              replyId,
              clientGenerationId,
              reason: 'client_abort_after_respond',
            }),
          );
          closeStream(controller, open);
          return;
        }
        const done = finish(sessionId, message, result, replyId);
        send({ type: 'done', ...done });
        console.info(
          JSON.stringify({
            event: 'generation_completed',
            sessionId,
            replyId,
            clientGenerationId,
            status: done.status,
          }),
        );

        const offeredFollowUp = selectOpenFollowUp(memories, sessionId);
        if (done.status !== 'unavailable' && offeredFollowUp && open.current && !request.signal.aborted) {
          send({ type: 'follow_up_asked', id: offeredFollowUp.id });
        }

        if (done.status !== 'unavailable' && !request.signal.aborted && pipelineConfig().memoryExtractionEnabled) {
          const eligible = shouldExtractMemories(message, result.debug.situation.intent, done.status);
          const budgetOk = canSpendTokens(estimateStageTokens('extract_memory'));
          if (eligible && budgetOk) {
            const verseKey = result.verses.length > 0 ? `${result.verses[0].chapter}.${result.verses[0].verse}` : undefined;
            const newMemories = (await extractMemories(message, done.guidance, memories, verseKey, request.signal)).map(
              (item) => ({ ...item, sourceSessionId: sessionId }),
            );
            if (newMemories.length > 0 && open.current && !request.signal.aborted) {
              send({ type: 'memories', newMemories });
            }
          } else {
            logPipelineMetric('memory_extraction_skipped', {
              sessionId,
              reason: eligible ? 'token_budget' : 'ineligible',
              intent: result.debug.situation.intent,
            });
          }
        } else if (done.status !== 'unavailable' && !request.signal.aborted) {
          logPipelineMetric('memory_extraction_skipped', {
            sessionId,
            reason: 'disabled_by_flag',
            intent: result.debug.situation.intent,
          });
        } else if (request.signal.aborted) {
          console.info(JSON.stringify({ event: 'memory_extraction_skipped', sessionId, replyId, reason: 'aborted' }));
        }
      } catch (error) {
        if (isAbortError(error) || request.signal.aborted) {
          abandonDraftReply(replyId);
          console.info(
            JSON.stringify({
              event: 'generation_cancelled',
              sessionId,
              replyId,
              clientGenerationId,
              reason: isAbortError(error) ? 'pipeline_abort' : 'client_abort',
            }),
          );
          console.info(JSON.stringify({ event: 'history_commit_skipped', sessionId, replyId, reason: 'cancelled' }));
          closeStream(controller, open);
          return;
        }
        const done = failed(message, error);
        send({ type: 'done', ...done });
      }

      closeStream(controller, open);
    },
  });

  return new Response(body, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  let body: ChatBody;
  try {
    body = (await request.json()) as ChatBody;
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }

  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 80) {
    return json({ error: 'A session id is required.' }, 400);
  }

  if (body.reset === true) {
    clearSession(sessionId);
    return json({ status: 'reset' });
  }

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return json({ error: 'Message is empty.' }, 400);
  if (message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: 'Message is too long.' }, 400);
  }

  const profile = parseProfile(body.profile);
  const memories = parseMemories(body.memories);

  if (!limits.chat(clientKey(request))) {
    return json(
      {
        status: 'unavailable',
        guidance: 'Please wait a moment and speak with me again.',
        verses: [],
        crisis: crisisBlock(mentionsCrisis(message)),
        usage: { calls: 0 },
        error: 'rate_limited',
      },
      429,
    );
  }

  const playbackAck = parsePlaybackAck(body.playbackAck);
  if (playbackAck) {
    const applied = applyPlaybackAck(sessionId, playbackAck);
    console.info(JSON.stringify({ event: 'playback_ack', sessionId, applied, interrupted: playbackAck.interrupted, chunksHeard: playbackAck.chunksHeard }));
  }

  const clientGenerationId = typeof body.generationId === 'number' ? body.generationId : undefined;

  if (body.stream === true) return streamReply(request, sessionId, message, profile, memories, clientGenerationId);

  try {
    const result = await respond(message, getSession(sessionId), undefined, profile, memories, {
      signal: request.signal,
      sessionId,
      clientGenerationId,
    });
    if (request.signal.aborted) {
      console.info(JSON.stringify({ event: 'history_commit_skipped', sessionId, reason: 'cancelled' }));
      return json({ status: 'cancelled' as const }, 499);
    }
    let done = finish(sessionId, message, result);
    if (done.status !== 'unavailable' && !request.signal.aborted) {
      const offeredFollowUp = selectOpenFollowUp(memories, sessionId);
      if (offeredFollowUp) done = { ...done, followUpAskedId: offeredFollowUp.id };
      if (pipelineConfig().memoryExtractionEnabled) {
        const eligible = shouldExtractMemories(message, result.debug.situation.intent, done.status);
        if (eligible && canSpendTokens(estimateStageTokens('extract_memory'))) {
          const verseKey = result.verses.length > 0 ? `${result.verses[0].chapter}.${result.verses[0].verse}` : undefined;
          const newMemories = (await extractMemories(message, done.guidance, memories, verseKey, request.signal)).map(
            (item) => ({ ...item, sourceSessionId: sessionId }),
          );
          if (newMemories.length > 0) {
            done = { ...done, newMemories };
          }
        } else {
          logPipelineMetric('memory_extraction_skipped', { sessionId, reason: eligible ? 'token_budget' : 'ineligible' });
        }
      }
    }
    return json(done);
  } catch (error) {
    if (isAbortError(error) || request.signal.aborted) {
      console.info(JSON.stringify({ event: 'history_commit_skipped', sessionId, reason: 'cancelled' }));
      return json({ status: 'cancelled' as const }, 499);
    }
    return json(failed(message, error));
  }
}
