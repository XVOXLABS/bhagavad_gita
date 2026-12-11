import { MAX_SILENT_TURNS } from './speech';

export type ConversationStateName =
  | 'idle'
  | 'listening'
  | 'transcribing'
  | 'thinking'
  | 'speaking'
  | 'error';

export type ConversationState = {
  state: ConversationStateName;
  turn: number;
  generationId: number;
  misses: number;
  pauseAfterSpeaking: boolean;
  errorNote: string;
};

export type ConversationEvent =
  | { type: 'start' }
  | { type: 'speech_ended' }
  | { type: 'transcript_ready'; text: string; generationId: number }
  | { type: 'silence' }
  | { type: 'speaking_started'; generationId: number; pauseAfterSpeaking?: boolean }
  | { type: 'speaking_completed'; generationId: number }
  | { type: 'interrupt' }
  | { type: 'fail'; note: string; generationId?: number }
  | { type: 'recover' }
  | { type: 'stop' };

export const CONVERSATION_IDLE: ConversationState = {
  state: 'idle',
  turn: 0,
  generationId: 0,
  misses: 0,
  pauseAfterSpeaking: false,
  errorNote: '',
};

export const VOICE_WATCHDOGS_MS = {
  listening: 50_000,
  transcribing: 15_000,
  thinking: 35_000,
  speakingStart: 15_000,
  speakingTotal: 60_000,
} as const;

function enterListening(prev: ConversationState, misses = 0): ConversationState {
  return {
    state: 'listening',
    turn: prev.turn + 1,
    generationId: 0,
    misses,
    pauseAfterSpeaking: false,
    errorNote: '',
  };
}

/**
 * Single authoritative voice conversation lifecycle:
 * Idle -> Listening -> Transcribing -> Thinking -> Speaking -> Listening
 * Error is recoverable via `recover`, `interrupt`, or `start`.
 * Microphone lifecycle remains independent of this state machine.
 */
export function nextConversationState(
  curr: ConversationState,
  event: ConversationEvent,
): ConversationState {
  if (event.type === 'stop') {
    return { ...CONVERSATION_IDLE, turn: curr.turn };
  }

  if (event.type === 'interrupt') {
    return enterListening(curr, 0);
  }

  if (event.type === 'fail') {
    if (
      event.generationId !== undefined &&
      curr.generationId !== 0 &&
      event.generationId !== curr.generationId
    ) {
      return curr;
    }
    return {
      ...curr,
      state: 'error',
      generationId: 0,
      pauseAfterSpeaking: false,
      errorNote: event.note || 'Voice turn failed. Tap to continue.',
    };
  }

  switch (curr.state) {
    case 'idle':
      if (event.type === 'start') return enterListening(curr, 0);
      return curr;

    case 'error':
      if (event.type === 'start' || event.type === 'recover') return enterListening(curr, 0);
      return curr;

    case 'listening':
      if (event.type === 'speech_ended') {
        return { ...curr, state: 'transcribing', errorNote: '' };
      }
      if (event.type === 'transcript_ready') {
        if (!event.text.trim()) return nextConversationState(curr, { type: 'silence' });
        return {
          ...curr,
          state: 'thinking',
          generationId: event.generationId,
          misses: 0,
          pauseAfterSpeaking: false,
          errorNote: '',
        };
      }
      if (event.type === 'silence') {
        const misses = curr.misses + 1;
        return misses >= MAX_SILENT_TURNS
          ? {
              ...curr,
              state: 'idle',
              generationId: 0,
              misses,
              errorNote: 'I am here whenever you are ready. Tap to continue.',
            }
          : enterListening(curr, misses);
      }
      return curr;

    case 'transcribing':
      if (event.type === 'transcript_ready') {
        if (!event.text.trim()) return nextConversationState(curr, { type: 'silence' });
        return {
          ...curr,
          state: 'thinking',
          generationId: event.generationId,
          misses: 0,
          pauseAfterSpeaking: false,
          errorNote: '',
        };
      }
      if (event.type === 'silence') {
        const misses = curr.misses + 1;
        return misses >= MAX_SILENT_TURNS
          ? {
              ...curr,
              state: 'idle',
              generationId: 0,
              misses,
              errorNote: 'I am here whenever you are ready. Tap to continue.',
            }
          : enterListening(curr, misses);
      }
      return curr;

    case 'thinking':
      if (event.type === 'speaking_started') {
        if (curr.generationId !== 0 && event.generationId !== curr.generationId) return curr;
        return {
          ...curr,
          state: 'speaking',
          generationId: event.generationId,
          pauseAfterSpeaking: Boolean(event.pauseAfterSpeaking),
          errorNote: '',
        };
      }
      if (event.type === 'start') return enterListening(curr, 0);
      return curr;

    case 'speaking':
      if (event.type === 'speaking_started') {
        if (curr.generationId !== 0 && event.generationId !== curr.generationId) return curr;
        return {
          ...curr,
          pauseAfterSpeaking:
            event.pauseAfterSpeaking !== undefined
              ? event.pauseAfterSpeaking
              : curr.pauseAfterSpeaking,
        };
      }
      if (event.type === 'speaking_completed') {
        if (curr.generationId !== 0 && event.generationId !== curr.generationId) return curr;
        return curr.pauseAfterSpeaking
          ? {
              ...curr,
              state: 'idle',
              generationId: 0,
              pauseAfterSpeaking: false,
              errorNote: 'Tap to continue when you are ready.',
            }
          : enterListening(curr, 0);
      }
      if (event.type === 'start') return enterListening(curr, 0);
      return curr;

    default:
      return curr;
  }
}
