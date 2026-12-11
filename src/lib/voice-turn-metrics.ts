import type { VoiceTrace } from './voice-telemetry';

export type DurationMs = number | null;

export type VoiceTurnSummary = {
  sessionId: string;
  turnId: number;
  utteranceId?: number;
  generationId?: number;
  sttMode: 'realtime' | 'batch' | 'fallback' | 'off';
  speechOnsetToFirstPartialMs: DurationMs;
  endOfSpeechToTurnFinalizedMs: DurationMs;
  sttConnectionMs: DurationMs;
  commitToCommittedMs: DurationMs;
  bargeInToPlaybackStopMs: DurationMs;
  endOfSpeechToPlaybackStartMs: DurationMs;
};

function span(from: number | undefined, to: number | undefined): DurationMs {
  if (from === undefined || to === undefined) return null;
  return Math.round(to - from);
}

/** Local monotonic spans only. Missing clocks stay null, never zero. */
export function summarizeVoiceTurn(
  trace: VoiceTrace,
  sttMode: VoiceTurnSummary['sttMode'],
): VoiceTurnSummary {
  return {
    sessionId: trace.sessionId,
    turnId: trace.turnId,
    utteranceId: trace.utteranceId,
    generationId: trace.generationId,
    sttMode,
    speechOnsetToFirstPartialMs: span(trace.speechOnsetAt, trace.sttFirstPartialAt),
    endOfSpeechToTurnFinalizedMs: span(trace.utteranceEndAt, trace.turnFinalizedAt),
    sttConnectionMs: span(trace.sttConnectionStartedAt, trace.sttConnectionReadyAt),
    commitToCommittedMs: span(trace.sttCommitAt, trace.sttSegmentCommittedAt),
    bargeInToPlaybackStopMs: span(trace.bargeInAt, trace.playbackStopAt),
    endOfSpeechToPlaybackStartMs: span(trace.utteranceEndAt, trace.firstAudioAt),
  };
}

export function formatVoiceSummary(summary: VoiceTurnSummary): string {
  const ms = (value: DurationMs) => (value === null ? 'unavailable' : `${value} ms`);
  return [
    `stt=${summary.sttMode}`,
    `session=${summary.sessionId.slice(0, 8) || 'none'}`,
    `turn=${summary.turnId}`,
    `onset_to_partial=${ms(summary.speechOnsetToFirstPartialMs)}`,
    `speech_end_to_final=${ms(summary.endOfSpeechToTurnFinalizedMs)}`,
    `stt_connect=${ms(summary.sttConnectionMs)}`,
    `commit=${ms(summary.commitToCommittedMs)}`,
    `barge_to_stop=${ms(summary.bargeInToPlaybackStopMs)}`,
    `speech_end_to_playback_start=${ms(summary.endOfSpeechToPlaybackStartMs)}`,
  ].join('\n');
}