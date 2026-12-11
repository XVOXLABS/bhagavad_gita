export type VoiceMetricName =
  | 'mic_ready'
  | 'mic_acquired'
  | 'speech_onset'
  | 'user_speech_started'
  | 'barge_in'
  | 'playback_stop'
  | 'utterance_end'
  | 'user_speech_ended'
  | 'stt_start'
  | 'stt_done'
  | 'stt_connection_started'
  | 'stt_connection_ready'
  | 'stt_first_partial'
  | 'stt_segment_committed'
  | 'turn_finalized'
  | 'first_audio'
  | 'audio_playback_started'
  | 'audio_playback_stopped';

export type VoiceTrace = {
  sessionId: string;
  turnId: number;
  utteranceId?: number;
  generationId?: number;
  micAcquiredAt?: number;
  speechOnsetAt?: number;
  bargeInAt?: number;
  playbackStopAt?: number;
  utteranceEndAt?: number;
  sttConnectionStartedAt?: number;
  sttConnectionReadyAt?: number;
  sttFirstPartialAt?: number;
  sttSegmentCommittedAt?: number;
  sttCommitAt?: number;
  turnFinalizedAt?: number;
  sttStartAt?: number;
  sttDoneAt?: number;
  firstAudioAt?: number;
};

function round(value: number): number {
  return Math.round(value);
}

function delta(from: number | undefined, to: number): number | undefined {
  if (from === undefined) return undefined;
  return round(to - from);
}

/** Structured diagnostics only: ids, timestamps, and durations. Never audio or transcript text. */
export function logVoiceMetric(name: VoiceMetricName, trace: VoiceTrace, at = nowMs()): void {
  const payload: Record<string, unknown> = {
    event: 'voice_metric',
    name,
    sessionId: trace.sessionId,
    turnId: trace.turnId,
    utteranceId: trace.utteranceId,
    generationId: trace.generationId,
    t: round(at),
  };

  if (name === 'barge_in') {
    payload.onsetToBargeInMs = delta(trace.speechOnsetAt, at);
  } else if (name === 'playback_stop' || name === 'audio_playback_stopped') {
    payload.onsetToPlaybackStopMs = delta(trace.speechOnsetAt, at);
    payload.bargeInToPlaybackStopMs = delta(trace.bargeInAt, at);
  } else if (name === 'stt_start') {
    payload.utteranceEndToSttMs = delta(trace.utteranceEndAt, at);
  } else if (name === 'stt_first_partial') {
    payload.speechOnsetToFirstPartialMs = delta(trace.speechOnsetAt, at);
  } else if (name === 'turn_finalized' || name === 'user_speech_ended') {
    payload.speechOnsetToTurnFinalizedMs = delta(trace.speechOnsetAt, at);
    payload.utteranceEndToTurnFinalizedMs = delta(trace.utteranceEndAt, at);
  } else if (name === 'first_audio' || name === 'audio_playback_started') {
    payload.utteranceEndToFirstAudioMs = delta(trace.utteranceEndAt, at);
  }

  console.info(JSON.stringify(payload));
}

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}