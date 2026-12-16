import {
  AgentEventsEnum,
  LiveAvatarSession,
  SessionDisconnectReason,
  SessionEvent,
} from '@heygen/liveavatar-web-sdk';
import { bytesToBase64 } from '@/lib/pcm-utils';
import {
  evenChunk,
  nextAvatarState,
  PCM_FIRST_CHUNK_BYTES,
  PCM_STREAM_CHUNK_BYTES,
  speechEndsAt,
  type AvatarEvent,
  type AvatarState,
} from '@/lib/avatar-timing';

const VIDEO_ID = 'krishna-avatar-video';

type SessionSocket = WebSocket & { readyState: number };

type LiveSession = LiveAvatarSession & { _sessionEventSocket: SessionSocket | null };

export type AvatarSpeakHandlers = {
  onDone: () => void;
  onLost: () => void;
};

function utteranceId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `utt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function wsSocket(session: LiveAvatarSession | null): SessionSocket | null {
  if (!session) return null;
  const socket = (session as LiveSession)._sessionEventSocket;
  return socket && socket.readyState === WebSocket.OPEN ? socket : null;
}

function sendSpeakChunk(socket: SessionSocket, eventId: string, audioBase64: string) {
  socket.send(JSON.stringify({ type: 'agent.speak', event_id: eventId, audio: audioBase64 }));
}

function sendSpeakEnd(socket: SessionSocket, eventId: string) {
  socket.send(JSON.stringify({ type: 'agent.speak_end', event_id: eventId }));
}

/**
 * One HeyGen LiveAvatar LITE session shared everywhere the face appears. A single <video>
 * is moved between screens so switching views never starts a second billed session.
 */
class LiveAvatarEngine {
  state: AvatarState = 'idle';
  private session: LiveAvatarSession | null = null;
  private connecting: Promise<boolean> | null = null;
  private abort: AbortController | null = null;
  private timer: number | null = null;
  private limitTimer: number | null = null;
  private handlers: AvatarSpeakHandlers | null = null;
  private listeners = new Set<(state: AvatarState) => void>();
  private video: HTMLVideoElement | null = null;
  private holder: HTMLElement | null = null;
  private activeUtterance: string | null = null;
  private detachSessionListeners: (() => void) | null = null;
  /** True only after LiveAvatarSession.start() resolves, so we never stop a session that was not created. */
  private live = false;

  subscribe(listener: (state: AvatarState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private move(event: AvatarEvent) {
    const next = nextAvatarState(this.state, event);
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }

  videoElement(): HTMLVideoElement {
    if (!this.video) {
      this.holder = document.createElement('div');
      this.holder.hidden = true;
      document.body.appendChild(this.holder);
      const video = document.createElement('video');
      video.id = VIDEO_ID;
      video.autoplay = true;
      video.playsInline = true;
      video.muted = true;
      video.className = 'krishna-face-video';
      this.holder.appendChild(video);
      this.video = video;
    }
    return this.video;
  }

  adopt(container: HTMLElement) {
    const video = this.videoElement();
    video.muted = true;
    if (video.parentElement !== container) container.appendChild(video);
    void video.play().catch(() => undefined);
  }

  release(container: HTMLElement) {
    const video = this.video;
    if (video && video.parentElement === container && this.holder) this.holder.appendChild(video);
  }

  connect(): Promise<boolean> {
    if (this.state === 'ready' || this.state === 'speaking') return Promise.resolve(true);
    if (this.connecting) return this.connecting;
    this.move('connect');
    this.connecting = (async () => {
      try {
        const response = await fetch('/api/avatar/session', { method: 'POST' });
        if (!response.ok) {
          const { error } = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(
            `Avatar session refused (${response.status} ${error ?? ''}); see server log "avatar_session_failed"`,
          );
        }
        const { sessionToken, maxSeconds } = (await response.json()) as { sessionToken?: string; maxSeconds?: number };
        if (!sessionToken) throw new Error('no token');

        const session = new LiveAvatarSession(sessionToken, {
          autoKeepAlive: true,
          voiceChat: { autoStart: false },
        });
        this.session = session;
        this.wireSession(session);
        const video = this.videoElement();
        session.attach(video);

        await session.start();
        if (this.session !== session) {
          void session.stop().catch(() => undefined);
          return false;
        }
        this.live = true;

        this.move('connected');
        if (maxSeconds && maxSeconds > 0) {
          this.limitTimer = window.setTimeout(() => {
            if (this.session === session) this.handleClosed();
          }, maxSeconds * 1000);
        }
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[Krishna face] could not start:', message);
        this.teardown();
        this.move('error');
        return false;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  private wireSession(session: LiveAvatarSession) {
    this.detachSessionListeners?.();
    const onSpeakEnded = (event: { source_event_id?: string }) => {
      if (!this.activeUtterance || event.source_event_id !== this.activeUtterance) return;
      this.finish();
    };
    const onDisconnected = (reason: SessionDisconnectReason) => {
      if (this.session !== session) return;
      if (reason === SessionDisconnectReason.SESSION_START_FAILED) {
        this.teardown();
        this.move('error');
        return;
      }
      this.handleClosed();
    };
    session.on(AgentEventsEnum.AVATAR_SPEAK_ENDED, onSpeakEnded);
    session.on(SessionEvent.SESSION_DISCONNECTED, onDisconnected);
    this.detachSessionListeners = () => {
      session.off(AgentEventsEnum.AVATAR_SPEAK_ENDED, onSpeakEnded);
      session.off(SessionEvent.SESSION_DISCONNECTED, onDisconnected);
    };
  }

  unmute() {
    if (this.video) this.video.muted = false;
  }

  async speak(url: string, handlers: AvatarSpeakHandlers): Promise<boolean> {
    if (this.state !== 'ready' || !this.session) return false;
    const socket = wsSocket(this.session);
    if (!socket) return false;

    this.cancelSpeech();
    this.unmute();
    const abort = new AbortController();
    this.abort = abort;
    let response: Response;
    try {
      response = await fetch(url, { signal: abort.signal });
    } catch {
      return false;
    }
    if (!response.ok || !response.body || abort.signal.aborted || this.state !== 'ready') return false;

    const utterance = utteranceId();
    this.activeUtterance = utterance;
    this.handlers = handlers;
    this.move('speak');

    const reader = response.body.getReader();
    let pcmCarry: Uint8Array | null = null;
    let sendBuffer: Uint8Array[] = [];
    let sendBufferBytes = 0;
    let bytesSent = 0;
    let firstAt = 0;
    let nextChunkTarget = PCM_FIRST_CHUNK_BYTES;

    const flush = () => {
      if (sendBufferBytes === 0 || abort.signal.aborted) return;
      const merged = new Uint8Array(sendBufferBytes);
      let offset = 0;
      for (const part of sendBuffer) {
        merged.set(part, offset);
        offset += part.length;
      }
      sendBuffer = [];
      sendBufferBytes = 0;
      const sock = wsSocket(this.session);
      if (!sock) return;
      sendSpeakChunk(sock, utterance, bytesToBase64(merged));
      if (!firstAt) firstAt = Date.now();
      bytesSent += merged.length;
      nextChunkTarget = PCM_STREAM_CHUNK_BYTES;
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (abort.signal.aborted || this.activeUtterance !== utterance) return true;
        const piece = evenChunk(pcmCarry, value);
        pcmCarry = piece.carry;
        if (piece.send.length === 0) continue;
        sendBuffer.push(piece.send);
        sendBufferBytes += piece.send.length;
        if (sendBufferBytes >= nextChunkTarget) flush();
      }
      if (pcmCarry && pcmCarry.length > 0) {
        const padded = pcmCarry.length % 2 === 0 ? pcmCarry : new Uint8Array([pcmCarry[0]!, 0]);
        sendBuffer.push(padded);
        sendBufferBytes += padded.length;
        pcmCarry = null;
      }
      flush();
      const sock = wsSocket(this.session);
      if (sock) sendSpeakEnd(sock, utterance);
    } catch {
      if (abort.signal.aborted || this.activeUtterance !== utterance) return true;
      const sock = wsSocket(this.session);
      if (sock) sendSpeakEnd(sock, utterance);
    }

    if (!firstAt) {
      this.finish();
      return true;
    }
    this.timer = window.setTimeout(() => this.finish(), Math.max(0, speechEndsAt(firstAt, bytesSent) - Date.now()));
    return true;
  }

  private finish() {
    this.timer = null;
    this.abort = null;
    this.activeUtterance = null;
    const handlers = this.handlers;
    this.handlers = null;
    this.move('spoke');
    handlers?.onDone();
  }

  private cancelSpeech() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
    this.handlers = null;
    this.activeUtterance = null;
  }

  stop() {
    const wasSpeaking = this.state === 'speaking';
    this.cancelSpeech();
    if (wasSpeaking && this.session) {
      try {
        this.session.interrupt();
      } catch {
        // Session may already be gone.
      }
      this.move('spoke');
    }
  }

  private handleClosed() {
    const handlers = this.handlers;
    this.cancelSpeech();
    this.teardown();
    this.move('closed');
    handlers?.onLost();
  }

  private teardown() {
    if (this.limitTimer !== null) window.clearTimeout(this.limitTimer);
    this.limitTimer = null;
    this.detachSessionListeners?.();
    this.detachSessionListeners = null;
    const session = this.session;
    const live = this.live;
    this.session = null;
    this.live = false;
    if (session && live) void session.stop().catch(() => undefined);
    if (this.video) {
      this.video.srcObject = null;
    }
  }

  disconnect() {
    this.cancelSpeech();
    this.teardown();
    this.move('disconnect');
  }
}

let engine: LiveAvatarEngine | null = null;

export function avatarEngine(): LiveAvatarEngine {
  engine ??= new LiveAvatarEngine();
  return engine;
}

export type { LiveAvatarEngine };