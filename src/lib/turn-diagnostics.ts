import type { ConversationStateName } from './conversation-machine';
import { nowMs } from './voice-telemetry';

export type SttTransport = 'realtime' | 'batch' | 'fallback' | 'off';

export type TurnStageDurations = {
  listeningMs: number | null;
  transcribingMs: number | null;
  thinkingMs: number | null;
  firstTokenMs: number | null;
  ttsStartMs: number | null;
  speakingMs: number | null;
  totalMs: number | null;
};

/**
 * Per-turn runtime failure diagnostic record.
 * Never stores credentials, tokens, or raw user/assistant conversation text.
 */
export type TurnDiagnosticRecord = {
  turnId: number;
  generationId: number;
  state: ConversationStateName;
  sttTransport: SttTransport;
  speechDetected: boolean;
  utteranceFinalized: boolean;
  chatStarted: boolean;
  claudeReturnedText: boolean;
  ttsStarted: boolean;
  playbackStarted: boolean;
  playbackCompleted: boolean;
  interrupted: boolean;
  failureReason: string | null;
  stageDurationsMs: TurnStageDurations;
};

type InternalTurn = TurnDiagnosticRecord & {
  startedAt: number;
  speechEndedAt: number | null;
  chatStartedAt: number | null;
  firstTokenAt: number | null;
  ttsStartedAt: number | null;
  playbackStartedAt: number | null;
  finishedAt: number | null;
};

const MAX_RECORDS = 20;

function diff(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null;
  return Math.max(0, Math.round(to - from));
}

export class TurnDiagnosticsTracker {
  private readonly records: InternalTurn[] = [];
  private active: InternalTurn | null = null;

  startTurn(turnId: number, sttTransport: SttTransport, at = nowMs()): TurnDiagnosticRecord {
    const rec: InternalTurn = {
      turnId,
      generationId: 0,
      state: 'listening',
      sttTransport,
      speechDetected: false,
      utteranceFinalized: false,
      chatStarted: false,
      claudeReturnedText: false,
      ttsStarted: false,
      playbackStarted: false,
      playbackCompleted: false,
      interrupted: false,
      failureReason: null,
      stageDurationsMs: {
        listeningMs: null,
        transcribingMs: null,
        thinkingMs: null,
        firstTokenMs: null,
        ttsStartMs: null,
        speakingMs: null,
        totalMs: null,
      },
      startedAt: at,
      speechEndedAt: null,
      chatStartedAt: null,
      firstTokenAt: null,
      ttsStartedAt: null,
      playbackStartedAt: null,
      finishedAt: null,
    };
    this.active = rec;
    this.records.push(rec);
    if (this.records.length > MAX_RECORDS) this.records.shift();
    this.emit('turn_started', rec);
    return this.snapshotOf(rec);
  }

  private current(): InternalTurn | null {
    return this.active;
  }

  setState(state: ConversationStateName): void {
    const rec = this.current();
    if (!rec) return;
    rec.state = state;
  }

  setTransport(sttTransport: SttTransport): void {
    const rec = this.current();
    if (!rec) return;
    rec.sttTransport = sttTransport;
  }

  markSpeechDetected(): void {
    const rec = this.current();
    if (!rec) return;
    rec.speechDetected = true;
  }

  markSpeechEnded(at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.speechEndedAt = at;
    rec.state = 'transcribing';
    rec.stageDurationsMs.listeningMs = diff(rec.startedAt, at);
  }

  markUtteranceFinalized(sttTransport: SttTransport, at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.utteranceFinalized = true;
    rec.sttTransport = sttTransport;
    if (rec.speechEndedAt !== null) {
      rec.stageDurationsMs.transcribingMs = diff(rec.speechEndedAt, at);
    }
  }

  markChatStarted(generationId: number, at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.generationId = generationId;
    rec.chatStarted = true;
    rec.chatStartedAt = at;
    rec.state = 'thinking';
  }

  markClaudeText(at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.claudeReturnedText = true;
    if (rec.firstTokenAt === null) {
      rec.firstTokenAt = at;
      rec.stageDurationsMs.firstTokenMs = diff(rec.chatStartedAt, at);
    }
  }

  markTtsStarted(at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.ttsStarted = true;
    if (rec.ttsStartedAt === null) {
      rec.ttsStartedAt = at;
      rec.stageDurationsMs.ttsStartMs = diff(rec.chatStartedAt, at);
      rec.stageDurationsMs.thinkingMs = diff(rec.chatStartedAt, at);
    }
  }

  markPlaybackStarted(at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.playbackStarted = true;
    rec.state = 'speaking';
    if (rec.playbackStartedAt === null) {
      rec.playbackStartedAt = at;
      if (rec.stageDurationsMs.thinkingMs === null) {
        rec.stageDurationsMs.thinkingMs = diff(rec.chatStartedAt, at);
      }
    }
  }

  markPlaybackCompleted(at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.playbackCompleted = true;
    rec.finishedAt = at;
    rec.stageDurationsMs.speakingMs = diff(rec.playbackStartedAt ?? rec.ttsStartedAt, at);
    rec.stageDurationsMs.totalMs = diff(rec.startedAt, at);
    this.emit('turn_completed', rec);
  }

  markInterrupted(reason: string, at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.interrupted = true;
    rec.failureReason = reason;
    rec.finishedAt = at;
    rec.stageDurationsMs.totalMs = diff(rec.startedAt, at);
    this.emit('turn_interrupted', rec);
  }

  markFailure(reason: string, at = nowMs()): void {
    const rec = this.current();
    if (!rec) return;
    rec.failureReason = reason;
    rec.state = 'error';
    rec.finishedAt = at;
    rec.stageDurationsMs.totalMs = diff(rec.startedAt, at);
    this.emit('turn_failed', rec);
  }

  latest(): TurnDiagnosticRecord | null {
    const rec = this.records[this.records.length - 1];
    return rec ? this.snapshotOf(rec) : null;
  }

  history(): TurnDiagnosticRecord[] {
    return this.records.map((rec) => this.snapshotOf(rec));
  }

  reset(): void {
    this.records.length = 0;
    this.active = null;
  }

  private snapshotOf(rec: InternalTurn): TurnDiagnosticRecord {
    return {
      turnId: rec.turnId,
      generationId: rec.generationId,
      state: rec.state,
      sttTransport: rec.sttTransport,
      speechDetected: rec.speechDetected,
      utteranceFinalized: rec.utteranceFinalized,
      chatStarted: rec.chatStarted,
      claudeReturnedText: rec.claudeReturnedText,
      ttsStarted: rec.ttsStarted,
      playbackStarted: rec.playbackStarted,
      playbackCompleted: rec.playbackCompleted,
      interrupted: rec.interrupted,
      failureReason: rec.failureReason,
      stageDurationsMs: { ...rec.stageDurationsMs },
    };
  }

  private emit(event: string, rec: InternalTurn): void {
    console.info(JSON.stringify({ event: 'voice_turn_diagnostic', phase: event, ...this.snapshotOf(rec) }));
  }
}

export const turnDiagnostics = new TurnDiagnosticsTracker();
