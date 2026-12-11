import { formatVoiceSummary, type VoiceTurnSummary } from './voice-turn-metrics';

const MAX_TURNS = 8;

export type VoiceLiveStatus = {
  mic: 'closed' | 'open';
  socket: 'idle' | 'connecting' | 'ready' | 'closed' | 'error';
  sttMode: VoiceTurnSummary['sttMode'];
  listening: boolean;
};

const turns: VoiceTurnSummary[] = [];
let live: VoiceLiveStatus = { mic: 'closed', socket: 'idle', sttMode: 'off', listening: false };

export function recordVoiceTurn(summary: VoiceTurnSummary): void {
  turns.push(summary);
  if (turns.length > MAX_TURNS) turns.shift();
}

export function setVoiceLiveStatus(next: Partial<VoiceLiveStatus>): void {
  live = { ...live, ...next };
}

export function voiceDiagnosticsSnapshot(): { turns: VoiceTurnSummary[]; live: VoiceLiveStatus } {
  return { turns: [...turns], live: { ...live } };
}

export function copyVoiceDiagnostics(): string {
  const header = `mic=${live.mic} socket=${live.socket} stt=${live.sttMode}`;
  const body = turns.length > 0 ? turns.map(formatVoiceSummary).join('\n---\n') : 'no completed turns';
  return `${header}\n${body}`;
}

export function resetVoiceDiagnosticsForTests(): void {
  turns.length = 0;
  live = { mic: 'closed', socket: 'idle', sttMode: 'off', listening: false };
}