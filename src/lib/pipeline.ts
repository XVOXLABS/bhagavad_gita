import { lookup, toDisplay, type DisplayVerse } from './corpus';
import { embedQuery } from './embed';
import { extractSituation, safeErrorMessage, selectVerses, writeConversation, writeReply } from './llm';
import { type CompanionMemory } from './memory';
import { type DevoteeProfile } from './profile';
import {
  FALLBACK_CONVERSE,
  FIXED_LEAD_IN,
  RESTATE_NOTE,
  RETRY_BAD_CITATIONS,
  RETRY_DIFFERENT_VERSE,
  RETRY_GUIDANCE_LEAK,
  RETRY_NOT_JSON,
  SAFE_NO_MATCH,
} from './prompt';
import { buildShortlist, queryText, rankVerses, shortlistTargetSize, type Shortlist, type Situation } from './retrieve';
import { isAbortError, throwIfAborted } from './cancellation';
import { mentionsCrisis } from './safety';
import { tryAutoSelectFromRanking } from './auto-select';
import { pipelineConfig } from './pipeline-config';
import { logPipelineMetric } from './pipeline-metrics';
import { detectFastIntent, routeIntent } from './intent-router';
import { bindReservation, estimateStageTokens, releaseUnusedReservation, reservationStatus, reserveStages, reserveTokens } from './token-budget';
import { llmFailureReason } from './llm-errors';
import { CONVERSE_KEYS, REPLY_KEYS, SentenceGate, type PipelineEvent } from './stream-reply';
import { lastCitations, lastLanguage, type SessionMessage } from './session';
import {
  citesOnlyPrior,
  evaluateSelection,
  fallbackSituation,
  guidanceLeaks,
  needsVerse,
  parseConversation,
  parseReply,
  parseSelection,
  parseSituation,
  replyLeaks,
  stripEchoedInput,
  tidyOpener,
  type Reply,
  type SelectionResult,
} from './verify';

export type ChatResult = {
  status: 'answered' | 'no_strong_match' | 'conversation' | 'unavailable';
  reply: Reply;
  verses: DisplayVerse[];
  crisis: boolean;
  language: string;
  calls: number;
  debug: {
    situation: Situation;
    shortlist: string[];
    mode: Shortlist['mode'] | 'none';
    reason: string;
    dropped: string[];
  };
};

export type Emit = (event: PipelineEvent) => void;

export type RespondContext = {
  signal?: AbortSignal;
  sessionId?: string;
  replyId?: string;
  clientGenerationId?: number;
};

const EMPTY_REPLY: Reply = { acknowledge: '', connection: '', step: '' };

function logPipelineStage(
  stage: string,
  phase: 'started' | 'completed' | 'cancelled',
  ctx?: RespondContext,
): void {
  const name =
    phase === 'cancelled' ? 'pipeline_stage_cancelled' : phase === 'started' ? 'pipeline_stage_started' : 'pipeline_stage_completed';
  console.info(
    JSON.stringify({
      event: name,
      stage,
      sessionId: ctx?.sessionId,
      replyId: ctx?.replyId,
      clientGenerationId: ctx?.clientGenerationId,
    }),
  );
}

function logProviderFailure(step: string, reason: 'auth_failed' | 'rate_limited' | 'timeout'): void {
  const event = reason === 'auth_failed' ? 'llm_auth_failed' : reason === 'rate_limited' ? 'llm_rate_limited' : 'llm_timeout';
  console.info(JSON.stringify({ event, step }));
}

function refsOf(verses: DisplayVerse[]): string[] {
  return verses.map((verse) => `${verse.chapter}.${verse.verse}`);
}

function versesFor(refs: string[]): DisplayVerse[] {
  return refs.flatMap((ref) => {
    const [chapter, verse] = ref.split('.').map(Number);
    const found = lookup(chapter, verse);
    return found ? [toDisplay(found)] : [];
  });
}

/** Streams verified sentences of a JSON reply to `emit` as the model writes it; null when not streaming. */
function streamer(
  emit: Emit | undefined,
  keys: typeof REPLY_KEYS,
  language: string,
  sanskrit: string[] = [],
  userMessage = '',
) {
  if (!emit) return null;
  const gate = new SentenceGate(keys, language, sanskrit, userMessage);
  return {
    gate,
    onText: (soFar: string) => {
      for (const delta of gate.push(soFar)) {
        emit({ type: 'delta', ...delta });
      }
    },
  };
}

export { detectFastIntent } from './intent-router';

function logBudgetExceeded(stage: string, ctx: RespondContext | undefined, estimate: number): void {
  logPipelineMetric('token_budget_exceeded', {
    stage,
    sessionId: ctx?.sessionId,
    clientGenerationId: ctx?.clientGenerationId,
    estimate,
  });
}

/**
 * Runs the whole reply. With `emit`, progress, the chosen verse and the reply's verified sentences are
 * reported as they happen; the returned result is still the final, authoritative reply.
 */
export async function respond(
  message: string,
  history: SessionMessage[],
  emit?: Emit,
  profile?: DevoteeProfile | null,
  memories?: CompanionMemory[] | null,
  ctx?: RespondContext,
): Promise<ChatResult> {
  const signal = ctx?.signal;
  throwIfAborted(signal, 'pipeline_start');
  let calls = 0;
  const priorRefs = [...new Set(history.flatMap((turn) => turn.citations ?? []))];
  const previousLanguage = lastLanguage(history) ?? profile?.language;

  logPipelineStage('understanding', 'started', ctx);
  emit?.({ type: 'stage', stage: 'understanding' });

  const routed = pipelineConfig().v3Optimizations
    ? routeIntent(message, history, previousLanguage)
    : { situation: detectFastIntent(message, previousLanguage), route: 'legacy' };
  if (routed.situation) {
    logPipelineMetric('intent_routed', {
      route: routed.route,
      intent: routed.situation.intent,
      sessionId: ctx?.sessionId,
      clientGenerationId: ctx?.clientGenerationId,
    });
  }

  let situation: Situation;
  let queryVectorPromise: Promise<Float32Array | null> | null = null;
  const holds = new Map<string, string>();

  const holdStage = (stage: string): string | null => {
    if (!pipelineConfig().v3Optimizations) return null;
    const existing = holds.get(stage);
    if (existing && reservationStatus(existing) === 'open') return existing;
    const id = reserveTokens({
      estimate: estimateStageTokens(stage),
      stage,
      sessionId: ctx?.sessionId,
      generationId: ctx?.clientGenerationId,
    });
    if (!id) {
      logBudgetExceeded(stage, ctx, estimateStageTokens(stage));
      return null;
    }
    holds.set(stage, id);
    return id;
  };

  if (routed.situation) {
    situation = routed.situation;
  } else {
    // Optional speculative embedding (disabled by default during stabilization so non-verse turns never call Jina).
    if (pipelineConfig().speculativeEmbedEnabled) {
      queryVectorPromise = embedQuery(message, signal).catch((error) => {
        if (isAbortError(error)) throw error;
        return null;
      });
    }

    try {
      throwIfAborted(signal, 'before_situation');
      const admitted = pipelineConfig().v3Optimizations
        ? reserveStages([
            {
              estimate: estimateStageTokens('situation'),
              stage: 'situation',
              sessionId: ctx?.sessionId,
              generationId: ctx?.clientGenerationId,
            },
            {
              estimate: estimateStageTokens('converse'),
              stage: 'converse',
              sessionId: ctx?.sessionId,
              generationId: ctx?.clientGenerationId,
            },
          ])
        : null;
      if (pipelineConfig().v3Optimizations && !admitted) {
        logBudgetExceeded('situation+converse', ctx, estimateStageTokens('situation') + estimateStageTokens('converse'));
        return {
          status: 'unavailable',
          reply: EMPTY_REPLY,
          verses: [],
          crisis: mentionsCrisis(message),
          language: previousLanguage ?? 'en',
          calls,
          debug: { situation: fallbackSituation(message, previousLanguage), shortlist: [], mode: 'none', reason: 'token_budget', dropped: [] },
        };
      }
      if (admitted) {
        holds.set('situation', admitted[0]!);
        holds.set('converse', admitted[1]!);
      }
      logPipelineMetric('llm_call_started', { stage: 'situation', sessionId: ctx?.sessionId });
      calls += 1;
      situation = parseSituation(
        await bindReservation(holds.get('situation'), () => extractSituation(message, history, profile, signal)),
        message,
        previousLanguage,
      );
      logPipelineMetric('llm_call_completed', { stage: 'situation', sessionId: ctx?.sessionId });
    } catch (error) {
      if (isAbortError(error)) throw error;
      const providerReason = llmFailureReason(error);
      if (providerReason) {
        logProviderFailure('situation', providerReason);
        return {
          status: 'unavailable',
          reply: EMPTY_REPLY,
          verses: [],
          crisis: mentionsCrisis(message),
          language: previousLanguage ?? 'en',
          calls,
          debug: { situation: fallbackSituation(message, previousLanguage), shortlist: [], mode: 'none', reason: providerReason, dropped: [] },
        };
      }
      console.info(JSON.stringify({ event: 'situation_failed', detail: safeErrorMessage(error) }));
      situation = fallbackSituation(message, previousLanguage);
    }
  }

  throwIfAborted(signal, 'after_situation');
  logPipelineStage('understanding', 'completed', ctx);

  const crisis = mentionsCrisis(message) || situation.crisis;
  if (crisis) situation = { ...situation, intent: 'problem', crisis: true };
  const language = situation.replyLanguage;
  emit?.({ type: 'language', language });
  const debug: ChatResult['debug'] = { situation, shortlist: [], mode: 'none', reason: '', dropped: [] };
  console.info(JSON.stringify({ event: 'intent', intent: situation.intent, language, crisis }));

  // A language switch re-expresses the last guidance; it is not a new situation.
  const priorCite = lastCitations(history);
  const restate =
    situation.intent === 'language_request' && priorCite.length > 0 && previousLanguage !== language;
  // "Explain that" stays on the verse already given instead of starting a new search.
  const stayOnVerse = situation.intent === 'follow_up' && priorCite.length > 0;

  if (!needsVerse(situation.intent) && !restate && !stayOnVerse) {
    logPipelineStage('converse', 'started', ctx);
    emit?.({ type: 'stage', stage: 'writing' });
    const live = streamer(emit, CONVERSE_KEYS, language, [], message);
    let text: string | null = null;
    try {
      throwIfAborted(signal, 'before_converse');
      const converseHold = holdStage('converse');
      if (pipelineConfig().v3Optimizations && !converseHold) {
        return {
          status: 'unavailable',
          reply: EMPTY_REPLY,
          verses: [],
          crisis: false,
          language,
          calls,
          debug,
        };
      }
      logPipelineMetric('llm_call_started', { stage: 'converse', sessionId: ctx?.sessionId });
      calls += 1;
      text = parseConversation(
        await bindReservation(converseHold, () =>
          writeConversation(message, history, situation, live?.onText, profile, memories, signal, ctx?.sessionId),
        ),
      );
    } catch (error) {
      if (isAbortError(error)) throw error;
      const providerReason = llmFailureReason(error);
      if (providerReason) {
        logProviderFailure('converse', providerReason);
        if (live?.gate.emitted) emit?.({ type: 'reset' });
        debug.reason = providerReason;
        return {
          status: 'unavailable',
          reply: EMPTY_REPLY,
          verses: [],
          crisis: false,
          language,
          calls,
          debug,
        };
      }
      console.info(JSON.stringify({ event: 'converse_failed', detail: safeErrorMessage(error) }));
    }
    if (!text || live?.gate.leaked || guidanceLeaks(text, language)) {
      if (live?.gate.emitted) emit?.({ type: 'reset' });
      text = FALLBACK_CONVERSE;
    }
    text = stripEchoedInput(text, message, language);
    text = tidyOpener(text);
    logPipelineStage('converse', 'completed', ctx);
    return {
      status: 'conversation',
      reply: { acknowledge: text, connection: '', step: '' },
      verses: [],
      crisis: false,
      language: text === FALLBACK_CONVERSE ? 'en' : language,
      calls,
      debug,
    };
  }

  const unusedConverse = holds.get('converse');
  if (unusedConverse && reservationStatus(unusedConverse) === 'open') {
    releaseUnusedReservation(unusedConverse);
    holds.delete('converse');
  }

  let verses: DisplayVerse[];
  if (restate || stayOnVerse) {
    verses = versesFor(priorCite);
  } else {
    throwIfAborted(signal, 'before_search');
    logPipelineStage('search', 'started', ctx);
    emit?.({ type: 'stage', stage: 'searching' });
    const searchStarted = Date.now();
    const queryVector = queryVectorPromise
      ? await queryVectorPromise
      : await embedQuery(queryText(message, situation), signal);
    throwIfAborted(signal, 'after_embedding');
    const rankedInput = {
      message,
      situation,
      queryVector,
      pinnedRefs: situation.continuesPrevious ? priorRefs : [],
    };
    const { ranked } = rankVerses(rankedInput);
    const shortlist = buildShortlist(rankedInput);
    logPipelineMetric('retrieval_duration_ms', {
      ms: Date.now() - searchStarted,
      sessionId: ctx?.sessionId,
    });
    logPipelineMetric('retrieval_shortlist_size', {
      size: shortlist.refs.length,
      mode: shortlist.mode,
      sessionId: ctx?.sessionId,
    });
    debug.shortlist = shortlist.refs;
    debug.mode = shortlist.mode;
    console.info(
      JSON.stringify({ event: 'verse_shortlist', mode: shortlist.mode, count: shortlist.refs.length, refs: shortlist.refs.slice(0, 8) }),
    );

    async function select(note?: string): Promise<{ result: SelectionResult; reason: string } | null> {
      throwIfAborted(signal, 'before_select');
      const selectHold = holdStage('select');
      if (pipelineConfig().v3Optimizations && !selectHold) return null;
      logPipelineMetric('llm_call_started', { stage: 'select', sessionId: ctx?.sessionId });
      calls += 1;
      const parsed = parseSelection(
        await bindReservation(selectHold, () => selectVerses(message, situation, shortlist, priorRefs, note, signal)),
      );
      if (!parsed) return null;
      const result = evaluateSelection(parsed, shortlist.refs);
      debug.dropped.push(...result.dropped);
      logPipelineMetric('llm_call_completed', { stage: 'select', sessionId: ctx?.sessionId });
      return { result, reason: parsed.reason };
    }

    let chosen: { result: SelectionResult; reason: string } | null;
    logPipelineStage('select', 'started', ctx);
    emit?.({ type: 'stage', stage: 'choosing' });
    const cfg = pipelineConfig();
    try {
      const auto =
        cfg.v3Optimizations && cfg.autoSelectEnabled
          ? tryAutoSelectFromRanking(ranked, shortlist.refs, cfg.autoSelectMinScore, cfg.autoSelectMinGap)
          : null;
      if (auto?.status === 'answered') {
        chosen = { result: auto, reason: 'auto_rank' };
        logPipelineMetric('llm_call_skipped', { stage: 'select', reason: 'auto_rank', sessionId: ctx?.sessionId });
      } else {
        chosen = await select();
        if (!chosen || chosen.result.status === 'needs_citations') {
          throwIfAborted(signal, 'before_select_retry');
          chosen = await select(chosen ? RETRY_BAD_CITATIONS : RETRY_NOT_JSON);
        }
        if (
          cfg.v3Optimizations &&
          !cfg.skipSelectVariationRetry &&
          chosen?.result.status === 'answered' &&
          !situation.continuesPrevious &&
          citesOnlyPrior(message, priorRefs, refsOf(chosen.result.verses))
        ) {
          throwIfAborted(signal, 'before_select_variation');
          const varied = await select(RETRY_DIFFERENT_VERSE);
          if (varied?.result.status === 'answered' && !citesOnlyPrior(message, priorRefs, refsOf(varied.result.verses))) {
            chosen = varied;
          }
        }
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      const providerReason = llmFailureReason(error);
      if (providerReason) {
        logProviderFailure('select', providerReason);
        debug.reason = providerReason;
      } else {
        console.info(JSON.stringify({ event: 'select_failed', detail: safeErrorMessage(error) }));
      }
      return { status: 'unavailable', reply: EMPTY_REPLY, verses: [], crisis, language, calls, debug };
    }
    logPipelineStage('select', 'completed', ctx);
    verses = chosen?.result.status === 'answered' ? chosen.result.verses : [];
    debug.reason = chosen?.reason ?? '';
  }

  const status: ChatResult['status'] = verses.length > 0 ? 'answered' : 'no_strong_match';
  const sanskrit = verses.map((verse) => verse.sanskrit);
  const baseNote = restate
    ? RESTATE_NOTE
    : stayOnVerse
      ? 'The person is asking about the guidance and verse already given. Explain that same teaching more simply. Do not switch to a new verse or invent a new life story.'
      : undefined;

  throwIfAborted(signal, 'before_write');
  logPipelineStage('write', 'started', ctx);
  emit?.({ type: 'verses', verses, crisis });
  emit?.({ type: 'stage', stage: 'writing' });
  // With no verse the connection is dropped below, so it is never streamed either.
  const keys = verses.length > 0 ? REPLY_KEYS : REPLY_KEYS.filter((entry) => entry.field !== 'connection');
  const live = streamer(emit, keys, language, sanskrit, message);

  let reply: Reply | null = null;
  try {
    const writeHold = holdStage('write');
    if (pipelineConfig().v3Optimizations && !writeHold) {
      return { status: 'unavailable', reply: EMPTY_REPLY, verses, crisis, language, calls, debug };
    }
    logPipelineMetric('llm_call_started', { stage: 'write', sessionId: ctx?.sessionId });
    calls += 1;
    reply = parseReply(
      await bindReservation(writeHold, () =>
        writeReply(message, history, situation, verses, crisis, baseNote, live?.onText, profile, memories, signal, ctx?.sessionId),
      ),
    );
    logPipelineMetric('llm_call_completed', { stage: 'write', sessionId: ctx?.sessionId });
    if (!reply || live?.gate.leaked || replyLeaks(reply, language, sanskrit)) {
      if (live?.gate.emitted) emit?.({ type: 'reset' });
      throwIfAborted(signal, 'before_write_retry');
      calls += 1;
      const note = [baseNote, reply ? RETRY_GUIDANCE_LEAK : RETRY_NOT_JSON].filter(Boolean).join('\n\n');
      reply = parseReply(
        await writeReply(message, history, situation, verses, crisis, note, undefined, profile, memories, signal, ctx?.sessionId),
      );
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    const providerReason = llmFailureReason(error);
    if (providerReason) {
      logProviderFailure('write', providerReason);
      if (live?.gate.emitted) emit?.({ type: 'reset' });
      debug.reason = providerReason;
      return { status: 'unavailable', reply: EMPTY_REPLY, verses, crisis, language, calls, debug };
    }
    console.info(JSON.stringify({ event: 'write_failed', detail: safeErrorMessage(error) }));
    reply = null;
  }
  let replyLanguage = language;
  if (!reply || replyLeaks(reply, language, sanskrit)) {
    reply = { acknowledge: verses.length > 0 ? FIXED_LEAD_IN : SAFE_NO_MATCH, connection: '', step: '' };
    replyLanguage = 'en';
  }
  if (verses.length === 0) reply = { ...reply, connection: '' };
  reply = { ...reply, acknowledge: tidyOpener(stripEchoedInput(reply.acknowledge, message, replyLanguage)) };

  logPipelineStage('write', 'completed', ctx);
  logPipelineMetric('turn_llm_call_count', { calls, sessionId: ctx?.sessionId, clientGenerationId: ctx?.clientGenerationId });
  return { status, reply, verses, crisis, language: replyLanguage, calls, debug };
}
