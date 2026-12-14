'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BARGE_IN_DEFAULTS, nextVadState, startVad } from '@/lib/speech';
import {
  CAPTURE_OFF,
  PcmRingBuffer,
  PRE_ROLL_MS,
  UtteranceBuffer,
  beginInterruptUtterance,
  canSubmitUtterance,
  nextCaptureState,
  pcmToSttBlob,
  processCaptureFrame,
  type CaptureState,
} from '@/lib/voice-capture';
import { assembledText, isDuplicateTurn } from '@/lib/transcript-assembly';
import {
  fetchSttToken,
  StreamingSttClient,
  STT_RECONNECT_MAX,
} from '@/lib/streaming-stt-client';
import { clientStreamingSttEnabled, endpointingFromEnv } from '@/lib/voice-config';
import { recordVoiceTurn, setVoiceLiveStatus } from '@/lib/voice-diagnostics';
import { summarizeVoiceTurn } from '@/lib/voice-turn-metrics';
import { logVoiceMetric, nowMs, type VoiceTrace } from '@/lib/voice-telemetry';
import type { DictationEnd, ListenOptions, Listener } from './use-speech';

const WORKLET_SOURCE = `
class GitaMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunks = [];
    this._samples = 0;
    this._target = 2048;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      this._chunks.push(new Float32Array(channel));
      this._samples += channel.length;
      if (this._samples >= this._target) {
        const out = new Float32Array(this._samples);
        let offset = 0;
        for (const chunk of this._chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        this.port.postMessage(out, [out.buffer]);
        this._chunks = [];
        this._samples = 0;
      }
    }
    return true;
  }
}
registerProcessor('gita-mic-capture', GitaMicCaptureProcessor);
`;

const MIC_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

export type VoiceCaptureApi = Listener & {
  acquire: () => Promise<'ok' | 'not-allowed' | 'failed'>;
  release: () => void;
  setPlaybackActive: (active: boolean) => void;
  setBargeInEnabled: (enabled: boolean) => void;
  setTraceContext: (sessionId: string, turnId: number) => void;
  markPlaybackStopped: () => void;
  markFirstAssistantAudio: () => void;
  micOpen: boolean;
  sttMode: 'realtime' | 'batch' | 'fallback' | 'off';
};

type CaptureEngine = {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  silent: GainNode;
  processor: ScriptProcessorNode | AudioWorkletNode;
  ring: PcmRingBuffer;
};

export function useVoiceCapture(
  lang: string,
  enabled: boolean,
  options?: {
    onBargeIn?: () => void;
    onSpeechDetected?: () => void;
    onTranscribingStart?: () => void;
  },
): VoiceCaptureApi {
  const [available, setAvailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [level, setLevel] = useState(0);
  const [micOpen, setMicOpen] = useState(false);

  const stateRef = useRef<CaptureState>(CAPTURE_OFF);
  const engineRef = useRef<CaptureEngine | null>(null);
  const utteranceRef = useRef<UtteranceBuffer | null>(null);
  const vadRef = useRef<ReturnType<typeof startVad> | null>(null);
  const bargeTrackerRef = useRef({ sustainedMs: 0, triggered: false });
  const playbackStartedAtRef = useRef(0);
  const autoStopRef = useRef(true);
  const onEndRef = useRef<((result: DictationEnd) => void) | null>(null);
  const cancelledUtteranceRef = useRef(false);
  const finishingRef = useRef(false);
  const submittedIdRef = useRef<number | null>(null);
  const sttGenRef = useRef(0);
  const interruptHoldRef = useRef(false);
  const pendingSubmitRef = useRef(false);
  const bargeInEnabledRef = useRef(true);
  const onBargeInRef = useRef(options?.onBargeIn);
  onBargeInRef.current = options?.onBargeIn;
  const onSpeechDetectedRef = useRef(options?.onSpeechDetected);
  onSpeechDetectedRef.current = options?.onSpeechDetected;
  const onTranscribingStartRef = useRef(options?.onTranscribingStart);
  onTranscribingStartRef.current = options?.onTranscribingStart;
  const uploadAbortRef = useRef<AbortController | null>(null);
  const lastSubmittedAtRef = useRef(0);
  const pcmHandlerRef = useRef<(frame: Float32Array) => void>(() => undefined);
  const traceRef = useRef<VoiceTrace>({ sessionId: '', turnId: 0 });
  const hint = lang.startsWith('en') ? '' : lang.slice(0, 2);
  const streamingOn = clientStreamingSttEnabled();
  const endpointCfgRef = useRef(endpointingFromEnv());
  const sttClientRef = useRef<StreamingSttClient | null>(null);
  const sttConnGenRef = useRef(0);
  const streamingFailedRef = useRef(false);
  const streamingOpenRef = useRef(false);
  const lastSubmittedTextRef = useRef<string | null>(null);
  const sttReconnectAttemptsRef = useRef(0);
  const connectingRef = useRef<Promise<boolean> | null>(null);
  const [interim, setInterim] = useState('');
  const interimRef = useRef('');
  const [sttMode, setSttMode] = useState<'realtime' | 'batch' | 'fallback' | 'off'>(
    clientStreamingSttEnabled() ? 'realtime' : 'batch',
  );

  const publishInterim = (text: string) => {
    if (interimRef.current === text) return;
    interimRef.current = text;
    setInterim(text);
  };

  const publishMode = (mode: 'realtime' | 'batch' | 'fallback' | 'off') => {
    setSttMode(mode);
    setVoiceLiveStatus({ sttMode: mode });
  };

  const logSttRef = useRef<(name: string, extra?: Record<string, unknown>) => void>(() => undefined);

  const sttClient = useCallback(() => {
    sttClientRef.current ??= new StreamingSttClient(
      (event) => {
        const trace = traceRef.current;
        if (event.type === 'connection_started') {
          const at = nowMs();
          trace.sttConnectionStartedAt = at;
          logVoiceMetric('stt_connection_started', trace, at);
        } else if (event.type === 'socket_open') {
          logSttRef.current('stt_socket_connected');
        } else if (event.type === 'connection_ready') {
          const at = nowMs();
          trace.sttConnectionReadyAt = at;
          logVoiceMetric('stt_connection_ready', trace, at);
          logSttRef.current('stt_session_ready');
          setVoiceLiveStatus({ socket: 'ready' });
          publishMode('realtime');
        } else if (event.type === 'first_partial') {
          trace.sttFirstPartialAt = event.at;
          logVoiceMetric('stt_first_partial', trace, event.at);
          logSttRef.current('stt_first_partial');
        } else if (event.type === 'segment_committed') {
          trace.sttSegmentCommittedAt = event.at;
          logVoiceMetric('stt_segment_committed', trace, event.at);
          logSttRef.current('stt_segment_committed');
        } else if (event.type === 'error') {
          streamingFailedRef.current = true;
          streamingOpenRef.current = false;
          setVoiceLiveStatus({ socket: 'error' });
          publishMode('fallback');
          logSttRef.current('stt_fallback', { reason: event.kind });
        } else if (event.type === 'late_commit') {
          logSttRef.current('stt_late_commit');
        } else if (event.type === 'closed') {
          streamingOpenRef.current = false;
          setVoiceLiveStatus({ socket: 'closed' });
          logSttRef.current('stt_socket_closed', { code: event.code, reason: event.reason });
        }
      },
      nowMs,
    );
    return sttClientRef.current;
  }, []);

  const logStt = useCallback((name: string, extra?: Record<string, unknown>) => {
    console.info(
      JSON.stringify({
        event: name,
        sessionId: traceRef.current.sessionId,
        turnId: traceRef.current.turnId,
        utteranceId: traceRef.current.utteranceId,
        ...extra,
      }),
    );
  }, []);
  logSttRef.current = logStt;

  const openStreaming = useCallback(async (): Promise<boolean> => {
    if (!streamingOn || streamingFailedRef.current) return false;
    const sessionId = traceRef.current.sessionId;
    if (!sessionId) return false;
    if (sttClient().isReady && streamingOpenRef.current) return true;
    if (connectingRef.current) return connectingRef.current;
    if (streamingOpenRef.current) return true;
    if (sttReconnectAttemptsRef.current >= STT_RECONNECT_MAX) {
      streamingFailedRef.current = true;
      return false;
    }
    const connecting = (async () => {
      sttReconnectAttemptsRef.current += 1;
      setVoiceLiveStatus({ socket: 'connecting' });
      const tokenStarted = nowMs();
      logStt('stt_token_requested');
      const tokenResult = await fetchSttToken(sessionId);
      traceRef.current.sttConnectionStartedAt = tokenStarted;
      if ('error' in tokenResult) {
        streamingFailedRef.current = true;
        logStt('stt_fallback', { reason: tokenResult.error === 'rate_limited' ? 'token_rate_limited' : 'token_failed' });
        publishMode('fallback');
        return false;
      }
      logStt('stt_token_received');
      sttConnGenRef.current = sttClient().connect(tokenResult.token, hint || undefined);
      streamingOpenRef.current = true;
      return true;
    })();
    connectingRef.current = connecting;
    try {
      return await connecting;
    } finally {
      if (connectingRef.current === connecting) connectingRef.current = null;
    }
  }, [hint, logStt, sttClient, streamingOn]);

  const upload = useCallback(
    async (blob: Blob): Promise<DictationEnd> => {
      const form = new FormData();
      form.append('audio', blob, 'speech.wav');
      if (hint) form.append('language', hint);
      uploadAbortRef.current?.abort();
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      const timer = window.setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch('/api/stt', { method: 'POST', body: form, signal: controller.signal });
        if (response.status === 503 || response.status === 429) return { text: '', error: 'unavailable' };
        if (!response.ok) return { text: '', error: 'failed' };
        const data = (await response.json()) as { text?: string };
        const text = data.text?.trim() ?? '';
        return text ? { text } : { text: '', error: 'no-speech' };
      } catch {
        return { text: '', error: 'failed' };
      } finally {
        window.clearTimeout(timer);
        if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      }
    },
    [hint],
  );

  const finishUtterance = useCallback(() => {
    if (finishingRef.current) return;
    const engine = engineRef.current;
    const utterance = utteranceRef.current;
    const vad = vadRef.current;
    const onEnd = onEndRef.current;
    if (!engine || !utterance || !onEnd) return;

    finishingRef.current = true;
    const utteranceId = stateRef.current.utteranceId;
    const gen = ++sttGenRef.current;
    const cancelled = cancelledUtteranceRef.current;
    const duplicate = submittedIdRef.current === utteranceId;
    const heard = Boolean(vad?.heardSpeech) && utterance.samples > 0;
    const submit = canSubmitUtterance({
      cancelled,
      heardSpeech: heard,
      samples: utterance.samples,
      utteranceId,
      submittedId: submittedIdRef.current,
    });
    const native = utterance.take();
    vadRef.current = null;
    onEndRef.current = null;
    interruptHoldRef.current = false;
    cancelledUtteranceRef.current = false;
    stateRef.current = nextCaptureState(stateRef.current, {
      type: cancelled || duplicate ? 'cancelUtterance' : 'utteranceComplete',
    });
    setListening(false);
    setLevel(0);
    finishingRef.current = false;

    if (cancelled || duplicate) return;
    if (!submit) {
      onEnd({ text: '', error: 'no-speech' });
      return;
    }

    submittedIdRef.current = utteranceId;
    const endedAt = nowMs();
    traceRef.current.utteranceEndAt = endedAt;
    traceRef.current.utteranceId = utteranceId;
    logVoiceMetric('utterance_end', traceRef.current, endedAt);
    logVoiceMetric('user_speech_ended', traceRef.current, endedAt);
    onTranscribingStartRef.current?.();

    const finalizeTurn = (result: DictationEnd) => {
      if (sttGenRef.current !== gen) return;
      setTranscribing(false);
      publishInterim('');
      const finalizedAt = nowMs();
      traceRef.current.turnFinalizedAt = finalizedAt;
      logVoiceMetric('turn_finalized', traceRef.current, finalizedAt);
      const activeMode = !streamingOn ? 'batch' : streamingFailedRef.current ? 'fallback' : 'realtime';
      logStt('stt_turn_finalized', {
        mode: activeMode,
        committed: Boolean(result.text?.trim()),
      });
      recordVoiceTurn(summarizeVoiceTurn(traceRef.current, activeMode));
      const text = result.text?.trim() ?? '';
      const rapidDup =
        Boolean(text) &&
        finalizedAt - lastSubmittedAtRef.current < 1_500 &&
        isDuplicateTurn(text, lastSubmittedTextRef.current);
      if (rapidDup) {
        onEnd({ text: '', error: 'no-speech' });
        return;
      }
      if (text) {
        lastSubmittedTextRef.current = text;
        lastSubmittedAtRef.current = finalizedAt;
      }
      onEnd(result);
    };

    const runBatch = (reason: string) => {
      if (streamingOn) {
        publishMode('fallback');
        logStt('stt_fallback', { reason });
      } else {
        publishMode('batch');
      }
      const blob = pcmToSttBlob(native, engine.ring.sampleRate);
      const sttStart = nowMs();
      traceRef.current.sttStartAt = sttStart;
      logVoiceMetric('stt_start', traceRef.current, sttStart);
      setTranscribing(true);
      void upload(blob).then((result) => {
        if (sttGenRef.current !== gen) return;
        const sttDone = nowMs();
        traceRef.current.sttDoneAt = sttDone;
        logVoiceMetric('stt_done', traceRef.current, sttDone);
        finalizeTurn(result);
      });
    };

    if (streamingOn && !streamingFailedRef.current) {
      setTranscribing(true);
      void (async () => {
        const opened = await openStreaming();
        if (sttGenRef.current !== gen) return;
        if (!opened || streamingFailedRef.current) {
          runBatch(!opened ? 'streaming_not_connected' : 'streaming_failed');
          return;
        }
        const client = sttClient();
        traceRef.current.sttCommitAt = nowMs();
        client.commitSegment();
        const result = await client.waitForCommit();
        if (sttGenRef.current !== gen) return;
        const trimmed = result.text.trim();
        const sttDone = nowMs();
        traceRef.current.sttDoneAt = sttDone;
        logVoiceMetric('stt_done', traceRef.current, sttDone);
        logStt('stt_commit_result', {
          source: result.source,
          framesSent: result.framesSent,
          hadPartial: result.hadPartial,
          committed: result.source === 'committed',
        });
        if (trimmed) {
          if (result.source === 'committed') sttReconnectAttemptsRef.current = 0;
          publishMode('realtime');
          finalizeTurn({ text: trimmed });
          return;
        }
        publishMode('fallback');
        const reason =
          result.framesSent === 0
            ? 'no_audio_frames'
            : result.source === 'timeout'
              ? result.hadPartial
                ? 'commit_timeout_with_partial'
                : 'commit_timeout_empty'
              : result.source === 'partial'
                ? 'empty_partial'
                : 'empty_commit';
        runBatch(reason);
      })();
      return;
    }

    runBatch(streamingOn ? 'streaming_not_connected' : 'streaming_disabled');
  }, [logStt, openStreaming, upload, sttClient, streamingOn]);

  pcmHandlerRef.current = (frame: Float32Array) => {
    const engine = engineRef.current;
    if (!engine || !stateRef.current.micOpen) return;
    if (!utteranceRef.current) utteranceRef.current = new UtteranceBuffer(engine.ring.sampleRate);

    const armedForBargeIn = stateRef.current.bargeInArmed && bargeInEnabledRef.current;
    const client = streamingOn && !streamingFailedRef.current ? sttClient() : null;
    const partialText = client ? assembledText(client.transcript) : '';
    if (client && stateRef.current.mode === 'recording') {
      if (!streamingOpenRef.current && !client.isReady && !connectingRef.current) void openStreaming();
      client.sendFrame(frame, engine.ring.sampleRate);
    }
    if (client) publishInterim(client.transcript.partial.trim());

    const useEndpointing = streamingOn && !streamingFailedRef.current;
    const { vad, barge, result } = processCaptureFrame({
      state: { ...stateRef.current, bargeInArmed: armedForBargeIn },
      ring: engine.ring,
      utterance: utteranceRef.current,
      vad: vadRef.current,
      barge: bargeTrackerRef.current,
      frame,
      now: nowMs(),
      playbackStartedAt: playbackStartedAtRef.current,
      sampleRate: engine.ring.sampleRate,
      autoStop: autoStopRef.current,
      endpointing: useEndpointing
        ? {
            partialText,
            partialUpdatedAt: client?.transcript.partialUpdatedAt ?? nowMs(),
            cfg: endpointCfgRef.current,
          }
        : undefined,
    });
    vadRef.current = vad;
    bargeTrackerRef.current = barge;
    setLevel(Math.min(1, result.rms * 8));

    if (result.speechOnset && !traceRef.current.speechOnsetAt) {
      const at = nowMs();
      traceRef.current.speechOnsetAt = at;
      logVoiceMetric('speech_onset', traceRef.current, at);
      logVoiceMetric('user_speech_started', traceRef.current, at);
      onSpeechDetectedRef.current?.();
    }

    if (result.bargeIn) {
      const before = stateRef.current;
      const next = nextCaptureState(before, { type: 'bargeIn' });
      if (next.mode === 'recording' && (before.mode !== 'recording' || next.utteranceId !== before.utteranceId)) {
        stateRef.current = next;
        if (streamingOn && !streamingFailedRef.current) {
          sttClient().resetTranscript(nowMs());
          publishInterim('');
          void openStreaming();
        }
        vadRef.current = beginInterruptUtterance(engine.ring, utteranceRef.current, nowMs());
        if (streamingOn && !streamingFailedRef.current) {
          const preRoll = engine.ring.snapshot();
          if (preRoll.length > 0) sttClient().sendFrame(preRoll, engine.ring.sampleRate);
        }
        cancelledUtteranceRef.current = false;
        interruptHoldRef.current = true;
        autoStopRef.current = true;
        setListening(true);
        const at = nowMs();
        if (!traceRef.current.speechOnsetAt) {
          traceRef.current.speechOnsetAt = at - BARGE_IN_DEFAULTS.minDurationMs;
        }
        traceRef.current.bargeInAt = at;
        logVoiceMetric('barge_in', traceRef.current, at);
        onBargeInRef.current?.();
      }
    }

    if (result.utteranceEnded) {
      if (!onEndRef.current) {
        pendingSubmitRef.current = true;
        return;
      }
      finishUtterance();
    }
  };

  const acquire = useCallback(async (): Promise<'ok' | 'not-allowed' | 'failed'> => {
    if (engineRef.current && stateRef.current.micOpen) return 'ok';
    if (typeof window === 'undefined' || !navigator.mediaDevices?.getUserMedia) return 'failed';

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
        return 'not-allowed';
      }
      return 'failed';
    }

    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const context = new AudioCtx();
    if (context.state === 'suspended') {
      try {
        await context.resume();
      } catch {
        stream.getTracks().forEach((track) => track.stop());
        return 'failed';
      }
    }

    const source = context.createMediaStreamSource(stream);
    const silent = context.createGain();
    silent.gain.value = 0;
    let processor: ScriptProcessorNode | AudioWorkletNode;
    try {
      const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      await context.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      processor = new AudioWorkletNode(context, 'gita-mic-capture');
    } catch {
      processor = context.createScriptProcessor(2048, 1, 1);
    }

    source.connect(processor);
    processor.connect(silent);
    silent.connect(context.destination);

    const ring = new PcmRingBuffer(context.sampleRate, PRE_ROLL_MS);
    const engine: CaptureEngine = { stream, context, source, silent, processor, ring };
    engineRef.current = engine;
    utteranceRef.current = new UtteranceBuffer(context.sampleRate);
    stateRef.current = nextCaptureState(CAPTURE_OFF, { type: 'acquire' });
    setMicOpen(true);

    if (processor instanceof AudioWorkletNode) {
      processor.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data?.length) pcmHandlerRef.current(event.data);
      };
    } else {
      processor.onaudioprocess = (event) => {
        pcmHandlerRef.current(event.inputBuffer.getChannelData(0));
      };
    }

    const acquiredAt = nowMs();
    traceRef.current.micAcquiredAt = acquiredAt;
    logVoiceMetric('mic_acquired', traceRef.current, acquiredAt);
    logVoiceMetric('mic_ready', traceRef.current, acquiredAt);
    setVoiceLiveStatus({ mic: 'open' });
    if (streamingOn && traceRef.current.sessionId) void openStreaming();
    return 'ok';
  }, [openStreaming, streamingOn]);

  const releaseEngine = useCallback(() => {
    sttGenRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    cancelledUtteranceRef.current = true;
    interruptHoldRef.current = false;
    pendingSubmitRef.current = false;
    vadRef.current = null;
    onEndRef.current = null;
    utteranceRef.current?.clear();
    const engine = engineRef.current;
    engineRef.current = null;
    stateRef.current = nextCaptureState(stateRef.current, { type: 'release' });
    setMicOpen(false);
    setListening(false);
    setLevel(0);
    setTranscribing(false);
    if (!engine) return;
    try {
      engine.processor.disconnect();
      engine.source.disconnect();
      engine.silent.disconnect();
    } catch {
      // Already torn down.
    }
    engine.stream.getTracks().forEach((track) => track.stop());
    if (engine.context.state !== 'closed') void engine.context.close();
    engine.ring.clear();
    sttClientRef.current?.close();
    streamingOpenRef.current = false;
    streamingFailedRef.current = false;
    sttReconnectAttemptsRef.current = 0;
    connectingRef.current = null;
    publishInterim('');
    setVoiceLiveStatus({ mic: 'closed', socket: 'closed' });
  }, []);

  useEffect(() => {
    logStt('stt_mode_selected', { mode: streamingOn ? 'configured' : 'disabled' });
  }, [logStt, streamingOn]);

  useEffect(() => {
    setAvailable(
      typeof window !== 'undefined' &&
        Boolean(navigator.mediaDevices?.getUserMedia) &&
        Boolean(window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext),
    );
    return () => releaseEngine();
  }, [releaseEngine]);

  const beginRecording = useCallback((reuseIfActive: boolean, autoStop: boolean, keepPreRoll = false) => {
    const engine = engineRef.current;
    if (!engine) return;
    autoStopRef.current = autoStop;
    const previousId = stateRef.current.utteranceId;
    stateRef.current = nextCaptureState(stateRef.current, { type: 'beginUtterance', reuseIfActive });
    if (reuseIfActive && stateRef.current.utteranceId === previousId && vadRef.current) {
      setListening(true);
      return;
    }
    if (!utteranceRef.current) utteranceRef.current = new UtteranceBuffer(engine.ring.sampleRate);
    if (keepPreRoll) {
      vadRef.current = beginInterruptUtterance(engine.ring, utteranceRef.current, nowMs());
    } else {
      engine.ring.clear();
      utteranceRef.current = new UtteranceBuffer(engine.ring.sampleRate);
      vadRef.current = startVad(nowMs());
    }
    cancelledUtteranceRef.current = false;
    interruptHoldRef.current = false;
    finishingRef.current = false;
    traceRef.current.speechOnsetAt = undefined;
    traceRef.current.bargeInAt = undefined;
    traceRef.current.utteranceEndAt = undefined;
    if (streamingOn && !streamingFailedRef.current) {
      sttClient().resetTranscript(nowMs());
      publishInterim('');
      void openStreaming();
      if (keepPreRoll) {
        const preRoll = engine.ring.snapshot();
        if (preRoll.length > 0) sttClient().sendFrame(preRoll, engine.ring.sampleRate);
      }
    }
    setListening(true);
  }, [openStreaming, sttClient, streamingOn]);

  const start = useCallback(
    async (onEnd: (result: DictationEnd) => void, listenOptions: ListenOptions = {}) => {
      const autoStop = listenOptions.autoStop ?? true;
      const reuseIfActive = listenOptions.reuseIfActive ?? true;
      onEndRef.current = onEnd;
      const acquired = await acquire();
      if (acquired !== 'ok') {
        onEnd({ text: '', error: acquired });
        return;
      }
      beginRecording(reuseIfActive, autoStop, listenOptions.keepPreRoll === true);
      if (pendingSubmitRef.current) {
        pendingSubmitRef.current = false;
        finishUtterance();
      }
    },
    [acquire, beginRecording, finishUtterance],
  );

  const cancel = useCallback(() => {
    cancelledUtteranceRef.current = true;
    sttGenRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    interruptHoldRef.current = false;
    pendingSubmitRef.current = false;
    setTranscribing(false);
    if (stateRef.current.mode === 'recording') {
      utteranceRef.current?.clear();
      vadRef.current = null;
      onEndRef.current = null;
      stateRef.current = nextCaptureState(stateRef.current, { type: 'cancelUtterance' });
      setListening(false);
      setLevel(0);
    }
  }, []);

  const stop = useCallback(() => {
    if (stateRef.current.mode !== 'recording') return;
    const vad = vadRef.current;
    if (vad) vadRef.current = nextVadState(vad, 1, nowMs() + 1, false);
    finishUtterance();
  }, [finishUtterance]);

  const setPlaybackActive = useCallback((active: boolean) => {
    if (active) {
      if (interruptHoldRef.current) return;
      if (stateRef.current.mode === 'recording') {
        cancelledUtteranceRef.current = true;
        sttGenRef.current += 1;
        utteranceRef.current?.clear();
        vadRef.current = null;
        onEndRef.current = null;
        setListening(false);
      }
      stateRef.current = nextCaptureState(stateRef.current, { type: 'assistantSpeaking' });
      bargeTrackerRef.current = { sustainedMs: 0, triggered: false };
      playbackStartedAtRef.current = nowMs();
      engineRef.current?.ring.clear();
      traceRef.current.speechOnsetAt = undefined;
      traceRef.current.bargeInAt = undefined;
      traceRef.current.playbackStopAt = undefined;
    } else if (stateRef.current.bargeInArmed) {
      stateRef.current = { ...stateRef.current, bargeInArmed: false };
    }
  }, []);

  const hasSpeech = useCallback(() => Boolean(vadRef.current?.heardSpeech || transcribing), [transcribing]);

  const setBargeInEnabled = useCallback((value: boolean) => {
    bargeInEnabledRef.current = value;
  }, []);

  const setTraceContext = useCallback(
    (sessionId: string, turnId: number) => {
      const sessionChanged = traceRef.current.sessionId !== sessionId;
      if (sessionChanged || traceRef.current.turnId !== turnId) {
        traceRef.current = { ...traceRef.current, sessionId, turnId };
      }
      if (sessionChanged && streamingOn && stateRef.current.micOpen && sessionId && !sttClient().isReady) {
        void openStreaming();
      }
    },
    [openStreaming, sttClient, streamingOn],
  );

  const markPlaybackStopped = useCallback(() => {
    const at = nowMs();
    traceRef.current.playbackStopAt = at;
    logVoiceMetric('playback_stop', traceRef.current, at);
    logVoiceMetric('audio_playback_stopped', traceRef.current, at);
  }, []);

  const markFirstAssistantAudio = useCallback(() => {
    const at = nowMs();
    traceRef.current.firstAudioAt = at;
    logVoiceMetric('first_audio', traceRef.current, at);
    logVoiceMetric('audio_playback_started', traceRef.current, at);
  }, []);

  return {
    supported: enabled && available,
    listening,
    interim,
    level,
    transcribing,
    hasSpeech,
    start,
    stop,
    cancel,
    acquire,
    release: releaseEngine,
    setPlaybackActive,
    setBargeInEnabled,
    setTraceContext,
    markPlaybackStopped,
    markFirstAssistantAudio,
    micOpen,
    sttMode,
  };
}
