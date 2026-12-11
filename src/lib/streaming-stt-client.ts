import { bytesToBase64, frameToSttPcm } from './pcm-utils';
import {
  STT_COMMIT_WAIT_MS,
  STT_MAX_PENDING_BYTES,
  STT_MIN_SESSION_SAMPLES,
  STT_PCM_RATE,
  STT_REALTIME_MODEL,
  STT_RECONNECT_MAX,
} from './voice-config';
import {
  applyCommitted,
  applyPartial,
  assembledText,
  emptyAssembly,
  type TranscriptAssembly,
} from './transcript-assembly';

export type StreamingSttEvent =
  | { type: 'connection_started' }
  | { type: 'socket_open' }
  | { type: 'connection_ready' }
  | { type: 'first_partial'; at: number }
  | { type: 'segment_committed'; at: number }
  | { type: 'error'; kind: string }
  | { type: 'closed'; code?: number; reason?: string }
  | { type: 'late_commit' };

export type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
};

export type WebSocketFactory = (url: string) => WebSocketLike;

const WS_OPEN = 1;

export type CommitResult = {
  text: string;
  source: 'committed' | 'partial' | 'timeout';
  framesSent: number;
  hadPartial: boolean;
};

export function buildRealtimeSttUrl(token: string, languageCode?: string): string {
  const params = new URLSearchParams({
    model_id: STT_REALTIME_MODEL,
    audio_format: 'pcm_16000',
    commit_strategy: 'manual',
    token,
  });
  if (languageCode) params.set('language_code', languageCode);
  return `wss://api.elevenlabs.io/v1/speech-to-text/realtime?${params.toString()}`;
}

export class StreamingSttClient {
  private ws: WebSocketLike | null = null;
  private sessionGen = 0;
  private ready = false;
  private pendingBytes = 0;
  private pendingChunks: Uint8Array[] = [];
  private assembly: TranscriptAssembly = emptyAssembly();
  private commitWaiters: Array<{ resolve: (text: string) => void }> = [];
  private firstPartialLogged = false;
  private commitGeneration = 0;
  private commitBaseline = 0;
  private pendingCommit = false;
  private sessionSamplesSent = 0;
  private assemblyEpoch = 0;
  private commitEpoch = 0;
  framesSent = 0;

  constructor(
    private readonly onEvent: (event: StreamingSttEvent) => void,
    private readonly now: () => number = () => Date.now(),
    private readonly wsFactory: WebSocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike,
  ) {}

  get transcript(): TranscriptAssembly {
    return this.assembly;
  }

  get isReady(): boolean {
    return this.ready;
  }

  connect(token: string, languageCode?: string): number {
    this.teardownSocket();
    const gen = ++this.sessionGen;
    this.ready = false;
    this.firstPartialLogged = false;
    this.assembly = emptyAssembly(this.now());
    this.pendingBytes = 0;
    this.pendingChunks = [];
    this.framesSent = 0;
    this.commitGeneration = 0;
    this.commitBaseline = 0;
    this.pendingCommit = false;
    this.sessionSamplesSent = 0;
    this.assemblyEpoch += 1;
    this.commitEpoch = 0;
    this.commitWaiters = [];
    this.onEvent({ type: 'connection_started' });

    const ws = this.wsFactory(buildRealtimeSttUrl(token, languageCode));
    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.sessionGen) return;
      this.onEvent({ type: 'socket_open' });
    };

    ws.onmessage = (event) => {
      if (gen !== this.sessionGen) return;
      this.handleMessage(String(event.data ?? ''));
    };

    ws.onerror = () => {
      if (gen !== this.sessionGen) return;
      this.onEvent({ type: 'error', kind: 'socket_error' });
    };

    ws.onclose = (ev) => {
      if (gen !== this.sessionGen) return;
      this.ready = false;
      this.onEvent({ type: 'closed', code: ev?.code, reason: ev?.reason ? String(ev.reason).slice(0, 80) : undefined });
    };

    return gen;
  }

  sendFrame(frame: Float32Array, nativeSampleRate: number): void {
    if (!this.ws || this.sessionGen === 0) return;
    const pcm = frameToSttPcm(frame, nativeSampleRate);
    if (!this.ready || !this.canSend()) {
      if (this.pendingBytes + pcm.byteLength > STT_MAX_PENDING_BYTES) {
        const dropped = this.pendingChunks.shift();
        this.pendingBytes -= dropped?.byteLength ?? 0;
      }
      this.pendingChunks.push(pcm);
      this.pendingBytes += pcm.byteLength;
      return;
    }
    this.flushPending();
    this.sendPcm(pcm, false);
  }

  commitSegment(): void {
    this.commitBaseline = this.commitGeneration;
    this.commitEpoch = this.assemblyEpoch;
    if (!this.canSend()) {
      this.pendingCommit = true;
      return;
    }
    this.flushPending();
    this.padSessionWarmup();
    this.sendCommitChunk();
  }

  async waitForCommit(timeoutMs = STT_COMMIT_WAIT_MS): Promise<CommitResult> {
    const committedOnly = () => this.assembly.committed.join(' ').replace(/\s+/g, ' ').trim();
    const snapshot = (): CommitResult => {
      const committed = committedOnly();
      const assembled = assembledText(this.assembly);
      const hadPartial = Boolean(this.assembly.partial || this.assembly.committed.length);
      if (this.commitGeneration > this.commitBaseline) {
        return {
          text: committed || assembled,
          source: 'committed',
          framesSent: this.framesSent,
          hadPartial,
        };
      }
      if (assembled) {
        return { text: assembled, source: 'partial', framesSent: this.framesSent, hadPartial: true };
      }
      return {
        text: '',
        source: 'timeout',
        framesSent: this.framesSent,
        hadPartial,
      };
    };
    if (this.commitGeneration > this.commitBaseline && committedOnly()) {
      return snapshot();
    }
    const waitOnce = (ms: number) =>
      new Promise<CommitResult>((resolve) => {
        const timer = setTimeout(() => {
          this.commitWaiters = this.commitWaiters.filter((w) => w.resolve !== finish);
          resolve(snapshot());
        }, ms);
        const finish = (finalText: string) => {
          clearTimeout(timer);
          resolve({
            text: finalText || committedOnly() || assembledText(this.assembly),
            source: 'committed',
            framesSent: this.framesSent,
            hadPartial: true,
          });
        };
        this.commitWaiters.push({ resolve: finish });
      });
    const first = await waitOnce(timeoutMs);
    if (first.source === 'committed' || first.source === 'timeout') return first;
    return waitOnce(800);
  }

  resetTranscript(now = this.now()): void {
    this.assembly = emptyAssembly(now);
    this.firstPartialLogged = false;
    this.commitGeneration = 0;
    this.commitBaseline = 0;
    this.framesSent = 0;
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.pendingCommit = false;
    this.assemblyEpoch += 1;
  }

  close(): void {
    this.sessionGen += 1;
    this.teardownSocket();
    this.ready = false;
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.commitWaiters = [];
    this.framesSent = 0;
  }

  private canSend(): boolean {
    if (!this.ready || !this.ws) return false;
    return this.ws.readyState === WS_OPEN;
  }

  private teardownSocket(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  private flushPending(): void {
    if (!this.canSend()) return;
    for (const chunk of this.pendingChunks) this.sendPcm(chunk, false);
    this.pendingChunks = [];
    this.pendingBytes = 0;
  }

  private sendPcm(pcm: Uint8Array, commit: boolean): void {
    const ws = this.ws;
    if (!this.canSend() || !ws || pcm.byteLength === 0) return;
    this.framesSent += 1;
    this.sessionSamplesSent += pcm.byteLength / 2;
    ws.send(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: bytesToBase64(pcm),
        commit,
        sample_rate: STT_PCM_RATE,
      }),
    );
  }

  private padSessionWarmup(): void {
    if (this.sessionSamplesSent >= STT_MIN_SESSION_SAMPLES) return;
    if (this.sessionSamplesSent === 0 && this.pendingChunks.length === 0) return;
    const needed = STT_MIN_SESSION_SAMPLES - this.sessionSamplesSent;
    this.sendPcm(new Uint8Array(needed * 2), false);
  }

  private sendCommitChunk(): void {
    const ws = this.ws;
    if (!this.canSend() || !ws) {
      this.pendingCommit = true;
      return;
    }
    this.pendingCommit = false;
    this.commitBaseline = this.commitGeneration;
    ws.send(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: '',
        commit: true,
        sample_rate: STT_PCM_RATE,
      }),
    );
  }

  private transcriptText(parsed: { text?: string; transcript?: string }): string {
    return (parsed.text ?? parsed.transcript ?? '').trim();
  }

  private handleMessage(raw: string): void {
    let parsed: { message_type?: string; text?: string; transcript?: string; error?: string };
    try {
      parsed = JSON.parse(raw) as { message_type?: string; text?: string; transcript?: string; error?: string };
    } catch {
      return;
    }
    const type = parsed.message_type ?? '';
    if (type === 'session_started') {
      this.ready = true;
      this.onEvent({ type: 'connection_ready' });
      this.flushPending();
      if (this.pendingCommit) {
        this.padSessionWarmup();
        this.sendCommitChunk();
      }
      return;
    }
    if (type === 'partial_transcript') {
      const at = this.now();
      this.assembly = applyPartial(this.assembly, this.transcriptText(parsed), at);
      if (!this.firstPartialLogged) {
        this.firstPartialLogged = true;
        this.onEvent({ type: 'first_partial', at });
      }
      return;
    }
    if (type === 'committed_transcript' || type === 'committed_transcript_with_timestamps') {
      if (this.assemblyEpoch !== this.commitEpoch) {
        this.onEvent({ type: 'late_commit' });
        return;
      }
      const at = this.now();
      this.assembly = applyCommitted(this.assembly, this.transcriptText(parsed), at);
      this.commitGeneration += 1;
      this.onEvent({ type: 'segment_committed', at });
      const text = this.assembly.committed.join(' ').replace(/\s+/g, ' ').trim();
      for (const waiter of this.commitWaiters) waiter.resolve(text);
      this.commitWaiters = [];
      return;
    }
    if (
      type === 'auth_error' ||
      type === 'error' ||
      type === 'quota_exceeded' ||
      type === 'rate_limited' ||
      type === 'input_error'
    ) {
      this.onEvent({ type: 'error', kind: type });
    }
  }
}

export function fetchSttToken(
  sessionId: string,
  fetcher: typeof fetch = fetch,
): Promise<{ token: string } | { error: string }> {
  return fetcher('/api/stt/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
    .then(async (response) => {
      if (response.status === 429) return { error: 'rate_limited' };
      if (response.status === 503) return { error: 'unavailable' };
      if (!response.ok) return { error: 'failed' };
      const data = (await response.json()) as { token?: string };
      return data.token ? { token: data.token } : { error: 'failed' };
    })
    .catch(() => ({ error: 'failed' }));
}

export { STT_RECONNECT_MAX };