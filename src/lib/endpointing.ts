import type { EndpointingConfig } from './voice-config';

export type EndpointingSnapshot = {
  heardSpeechMs: number;
  silenceMs: number;
  partialStableMs: number;
  partialText: string;
};

const INCOMPLETE_TAIL = /(?:\.{2,}|…|,|:\s*|—\s*)$/u;
const QUESTION_TAIL = /[?？]\s*$/u;

export function partialLooksIncomplete(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (INCOMPLETE_TAIL.test(trimmed)) return true;
  const words = trimmed.split(/\s+/);
  const last = words[words.length - 1]?.toLowerCase() ?? '';
  if (['and', 'but', 'so', 'because', 'அப்புறம்', 'ஆனா'].includes(last)) return true;
  return false;
}

const SHORT_COMMAND = /^(wait|stop|actually|one second|இருங்க|ஒரு நிமிஷம்|रुकिए)[.!]?$/iu;

export function silenceThresholdMs(partialText: string, cfg: EndpointingConfig): number {
  const trimmed = partialText.trim();
  if (!trimmed) return cfg.normalSilenceMs;
  if (partialLooksIncomplete(trimmed)) return cfg.longPauseMs;
  if (QUESTION_TAIL.test(trimmed) || SHORT_COMMAND.test(trimmed)) return cfg.shortSilenceMs;
  const words = trimmed.split(/\s+/).length;
  if (words <= 2) return cfg.shortSilenceMs;
  return cfg.normalSilenceMs;
}

export function shouldFinalizeTurn(args: {
  heardSpeech: boolean;
  speechStartedAt: number;
  lastVoiceAt: number;
  now: number;
  partialText: string;
  partialUpdatedAt: number;
  cfg: EndpointingConfig;
}): boolean {
  if (!args.heardSpeech) return false;
  const speechMs = args.now - args.speechStartedAt;
  if (speechMs < args.cfg.minSpeechMs) return false;

  const silenceMs = args.now - args.lastVoiceAt;
  const partialStableMs = args.now - args.partialUpdatedAt;
  if (partialStableMs < args.cfg.partialStableMs) return false;

  const threshold = silenceThresholdMs(args.partialText, args.cfg);
  return silenceMs >= threshold;
}

export function endpointingSnapshot(args: {
  speechStartedAt: number;
  lastVoiceAt: number;
  now: number;
  partialText: string;
  partialUpdatedAt: number;
}): EndpointingSnapshot {
  return {
    heardSpeechMs: Math.max(0, args.now - args.speechStartedAt),
    silenceMs: Math.max(0, args.now - args.lastVoiceAt),
    partialStableMs: Math.max(0, args.now - args.partialUpdatedAt),
    partialText: args.partialText,
  };
}