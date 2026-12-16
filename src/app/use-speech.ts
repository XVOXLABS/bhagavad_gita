'use client';

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { updateVoiceMediaSession } from '@/lib/ambient-sound';
import {
  CONVERSATION_IDLE,
  nextConversationState,
  VOICE_WATCHDOGS_MS,
  type ConversationState,
} from '@/lib/conversation-machine';
import { decideThinkingStitch } from '@/lib/thought-stitching';
import { thoughtStitchingEnabled } from '@/lib/voice-config';
import { avatarEngine } from './avatar/liveavatar-engine';
import {
  chunkSentences,
  nextVadState,
  pickVoice,
  startVad,
  voiceForLanguage,
  VOICE_PITCH,
  VOICE_RATE,
  type VadState,
} from '@/lib/speech';

export function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked (private mode); preferences then last for this visit only.
  }
}

const VOICE_KEY = 'gita.voice';

/** A tenth of a second of 8-bit silence, played on a tap so Safari lets the shared element play later on its own. */
function silentWav(): string {
  const samples = 800;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, 'data');
  view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:audio/wav;base64,${btoa(binary)}`;
}

export type VoiceEngine = 'natural' | 'device' | 'avatar';

export type PipelinedChunk = {
  id: string;
  text: string;
  chunkIndex: number;
  remoteUrl?: string;
  language?: string;
  /** Client generation that owns this audio; stale chunks are ignored. */
  playbackGeneration?: number;
};

/**
 * Krishna's voice. With `natural` on and a server reply URL, audio streams from ElevenLabs
 * through one shared <audio>; any failure falls back to the device voice with the same words.
 */
/** `avatar`: when Krishna's live face is connected, replies are spoken through it (same voice, lips in sync). */
export function useKrishnaVoice(
  natural = false,
  avatar = false,
  hooks?: {
    onChunkStarted?: (chunkIndex: number) => void;
    onPlaybackStarted?: (engine: VoiceEngine) => void;
  },
) {
  const [supported, setSupported] = useState(false);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceName, setVoiceName] = useState<string | null>(null);
  const [speakingId, setSpeakingIdState] = useState<string | null>(null);
  const speakingIdRef = useRef<string | null>(null);
  const [lastEngine, setLastEngine] = useState<VoiceEngine | null>(null);
  const token = useRef(0);
  // Chrome can garbage-collect utterances before they finish unless something holds them.
  const queue = useRef<SpeechSynthesisUtterance[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const avatarRef = useRef(avatar);
  avatarRef.current = avatar;

  // Pipelined Audio Player state
  const pipelinedQueueRef = useRef<PipelinedChunk[]>([]);
  const pipelinedActiveRef = useRef<PipelinedChunk | null>(null);
  const pipelinedFinalizedRef = useRef<boolean>(false);
  const pipelinedOnDoneRef = useRef<(() => void) | undefined>(undefined);
  const pipelinedNextAudioRef = useRef<{ url: string; element: HTMLAudioElement } | null>(null);
  const activePlayingAudioRef = useRef<HTMLAudioElement | null>(null);
  const pipelineRunRef = useRef(0);
  const chunkWatchdogRef = useRef<number | null>(null);
  const playbackGenerationRef = useRef(0);
  const onChunkStartedRef = useRef(hooks?.onChunkStarted);
  onChunkStartedRef.current = hooks?.onChunkStarted;
  const onPlaybackStartedRef = useRef(hooks?.onPlaybackStarted);
  onPlaybackStartedRef.current = hooks?.onPlaybackStarted;

  const setSpeakingId = useCallback((id: string | null) => {
    speakingIdRef.current = id;
    setSpeakingIdState(id);
    updateVoiceMediaSession(Boolean(id), 'Lord Krishna Speaking');
  }, []);

  const audio = useCallback(() => {
    audioRef.current ??= new Audio();
    return audioRef.current;
  }, []);

  useEffect(() => {
    if (!('speechSynthesis' in window)) return;
    setSupported(true);
    setVoiceName(readPref(VOICE_KEY));
    const load = () => setVoices(window.speechSynthesis.getVoices());
    load();
    window.speechSynthesis.addEventListener('voiceschanged', load);
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', load);
      window.speechSynthesis.cancel();
      audioRef.current?.pause();
    };
  }, []);

  const voice = pickVoice(voices, voiceName);

  const setVoice = useCallback((name: string) => {
    setVoiceName(name);
    writePref(VOICE_KEY, name);
  }, []);

  const releaseAudioElement = useCallback((element: HTMLAudioElement) => {
    element.onended = null;
    element.onerror = null;
    element.onplaying = null;
    element.pause();
    element.removeAttribute('src');
    element.load();
  }, []);

  const clearChunkWatchdog = useCallback(() => {
    if (chunkWatchdogRef.current !== null) {
      window.clearTimeout(chunkWatchdogRef.current);
      chunkWatchdogRef.current = null;
    }
  }, []);

  const stopPlayback = useCallback(() => {
    token.current += 1;
    pipelineRunRef.current += 1;
    playbackGenerationRef.current += 1;
    clearChunkWatchdog();
    queue.current = [];
    pipelinedQueueRef.current = [];
    pipelinedActiveRef.current = null;
    pipelinedFinalizedRef.current = false;
    pipelinedOnDoneRef.current = undefined;
    if (pipelinedNextAudioRef.current) {
      releaseAudioElement(pipelinedNextAudioRef.current.element);
      pipelinedNextAudioRef.current = null;
    }
    if (activePlayingAudioRef.current && activePlayingAudioRef.current !== audioRef.current) {
      releaseAudioElement(activePlayingAudioRef.current);
    }
    activePlayingAudioRef.current = null;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    if (audioRef.current) releaseAudioElement(audioRef.current);
    avatarEngine().stop();
    setSpeakingId(null);
  }, [clearChunkWatchdog, releaseAudioElement, setSpeakingId]);

  const stop = stopPlayback;

  const beginPlaybackGeneration = useCallback((generationId: number) => {
    playbackGenerationRef.current = generationId;
  }, []);

  /** Call inside a tap handler before speech that will start later (Talk mode, auto-play). */
  const unlock = useCallback(() => {
    if (!naturalRef.current) return;
    const element = audio();
    if (element.src && !element.paused) return;
    element.src = silentWav();
    void element.play().catch(() => undefined);
  }, [audio]);

  const speakDevice = useCallback(
    (id: string, text: string, onDone?: () => void, language = 'en') => {
      if (!('speechSynthesis' in window)) {
        setSpeakingId(null);
        onDone?.();
        return;
      }
      const synth = window.speechSynthesis;
      synth.cancel();
      const mine = ++token.current;
      setLastEngine('device');
      const chunks = chunkSentences(text);
      if (chunks.length === 0) {
        onDone?.();
        return;
      }
      let finished = false;
      let watchdog: number | null = null;
      const finish = () => {
        if (finished || token.current !== mine) return;
        finished = true;
        if (watchdog !== null) window.clearTimeout(watchdog);
        queue.current = [];
        setSpeakingId(null);
        onDone?.();
      };
      const local = voiceForLanguage(voices, language);
      queue.current = chunks.map((chunk, index) => {
        const utterance = new SpeechSynthesisUtterance(chunk);
        if (language === 'en' && voice) {
          utterance.voice = voice;
          utterance.lang = voice.lang;
        } else if (local) {
          utterance.voice = local;
          utterance.lang = local.lang;
        } else {
          utterance.lang = `${language}-IN`;
        }
        utterance.rate = VOICE_RATE;
        utterance.pitch = VOICE_PITCH;
        if (index === 0) {
          utterance.onstart = () => {
            if (token.current === mine) onPlaybackStartedRef.current?.('device');
          };
        }
        if (index === chunks.length - 1) utterance.onend = finish;
        utterance.onerror = (event) => {
          if (event.error !== 'interrupted' && event.error !== 'canceled') finish();
        };
        return utterance;
      });
      // Guard against Chrome speechSynthesis stalls where onend never fires.
      watchdog = window.setTimeout(finish, Math.min(45_000, Math.max(8_000, text.length * 140)));
      setSpeakingId(id);
      for (const utterance of queue.current) synth.speak(utterance);
    },
    [voice, voices],
  );

  /** The natural voice through the browser's audio player, falling back to the device voice. */
  const speakAudio = useCallback(
    (id: string, text: string, onDone: (() => void) | undefined, language: string, remoteUrl: string) => {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      const element = audio();
      element.pause();
      const mine = ++token.current;
      const settle = () => {
        element.onended = null;
        element.onerror = null;
        element.onplaying = null;
        clearChunkWatchdog();
      };
      let settled = false;
      const fallBack = () => {
        if (settled || token.current !== mine) return;
        settled = true;
        settle();
        speakDevice(id, text, onDone, language);
      };
      element.onended = () => {
        if (settled || token.current !== mine) return;
        settled = true;
        settle();
        setSpeakingId(null);
        onDone?.();
      };
      element.onerror = fallBack;
      const playStarted = typeof performance !== 'undefined' ? performance.now() : Date.now();
      element.onplaying = () => {
        if (token.current !== mine) return;
        clearChunkWatchdog();
        onPlaybackStartedRef.current?.('natural');
        console.info(
          JSON.stringify({
            event: 'tts_playback_started',
            ms: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - playStarted),
          }),
        );
      };
      clearChunkWatchdog();
      chunkWatchdogRef.current = window.setTimeout(fallBack, VOICE_WATCHDOGS_MS.speakingStart);
      activePlayingAudioRef.current = element;
      element.muted = false;
      element.volume = 1;
      element.src = remoteUrl;
      setSpeakingId(id);
      element
        .play()
        .then(() => {
          if (token.current === mine) setLastEngine('natural');
        })
        .catch((error: unknown) => {
          const name = error instanceof Error ? error.name : 'Error';
          const message = error instanceof Error ? error.message : String(error);
          console.info(JSON.stringify({ event: 'tts_play_rejected', name, message }));
          fallBack();
        });
    },
    [audio, clearChunkWatchdog, speakDevice],
  );

  const speak = useCallback(
    (id: string, text: string, onDone?: () => void, language = 'en', remoteUrl?: string) => {
      if (!remoteUrl || !naturalRef.current) {
        speakDevice(id, text, onDone, language);
        return;
      }
      const face = avatarEngine();
      if (!avatarRef.current || face.state !== 'ready') {
        speakAudio(id, text, onDone, language, remoteUrl);
        return;
      }
      // Live face: the same ElevenLabs voice, as raw audio, with Krishna's lips moving to it.
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      audioRef.current?.pause();
      const mine = ++token.current;
      setSpeakingId(id);
      const pcmUrl = `${remoteUrl}${remoteUrl.includes('?') ? '&' : '?'}format=pcm`;
      void face
        .speak(pcmUrl, {
          onDone: () => {
            if (token.current !== mine) return;
            setSpeakingId(null);
            onDone?.();
          },
          onLost: () => {
            if (token.current === mine) speakAudio(id, text, onDone, language, remoteUrl);
          },
        })
        .then((started) => {
          if (token.current !== mine) return;
          if (started) setLastEngine('avatar');
          else speakAudio(id, text, onDone, language, remoteUrl);
        });
    },
    [speakAudio, speakDevice, setSpeakingId],
  );

  const playNextChunk = useCallback(() => {
    const myRun = pipelineRunRef.current;

    if (pipelinedQueueRef.current.length === 0) {
      if (pipelinedFinalizedRef.current) {
        pipelinedActiveRef.current = null;
        activePlayingAudioRef.current = null;
        clearChunkWatchdog();
        setSpeakingId(null);
        const onDone = pipelinedOnDoneRef.current;
        pipelinedOnDoneRef.current = undefined;
        onDone?.();
      } else {
        pipelinedActiveRef.current = null;
      }
      return;
    }

    const chunk = pipelinedQueueRef.current.shift()!;
    pipelinedActiveRef.current = chunk;
    setSpeakingId(chunk.id);

    if (chunk.remoteUrl && naturalRef.current) {
      const preloaded = pipelinedNextAudioRef.current;
      pipelinedNextAudioRef.current = null;
      let target: HTMLAudioElement;
      if (preloaded && preloaded.url === chunk.remoteUrl) {
        target = preloaded.element;
      } else {
        if (preloaded) releaseAudioElement(preloaded.element);
        target = audio();
        target.pause();
        target.src = chunk.remoteUrl;
      }
      if (activePlayingAudioRef.current && activePlayingAudioRef.current !== target) {
        activePlayingAudioRef.current.pause();
      }
      activePlayingAudioRef.current = target;
      setLastEngine('natural');

      let settled = false;
      const cleanup = () => {
        target.onended = null;
        target.onerror = null;
        target.onplaying = null;
        clearChunkWatchdog();
      };

      const onChunkDone = () => {
        if (settled || pipelineRunRef.current !== myRun) return;
        settled = true;
        cleanup();
        playNextChunk();
      };

      const onChunkError = () => {
        if (settled || pipelineRunRef.current !== myRun) return;
        settled = true;
        cleanup();
        // Speak fallback on device voice without invalidating pipelineRunRef.
        speakDevice(
          chunk.id,
          chunk.text,
          () => {
            if (pipelineRunRef.current !== myRun) return;
            playNextChunk();
          },
          chunk.language || 'en',
        );
      };

      target.onended = onChunkDone;
      target.onerror = onChunkError;
      const playStarted = typeof performance !== 'undefined' ? performance.now() : Date.now();
      target.onplaying = () => {
        if (pipelineRunRef.current !== myRun) return;
        clearChunkWatchdog();
        onPlaybackStartedRef.current?.('natural');
        console.info(
          JSON.stringify({
            event: 'tts_playback_started',
            chunkIndex: chunk.chunkIndex,
            ms: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - playStarted),
          }),
        );
      };
      clearChunkWatchdog();
      chunkWatchdogRef.current = window.setTimeout(onChunkError, VOICE_WATCHDOGS_MS.speakingStart);
      onChunkStartedRef.current?.(chunk.chunkIndex);
      target.play().catch(onChunkError);

      if (pipelinedQueueRef.current.length > 0 && pipelinedQueueRef.current[0].remoteUrl) {
        const nextUrl = pipelinedQueueRef.current[0].remoteUrl;
        const preloader = new Audio();
        preloader.preload = 'auto';
        preloader.src = nextUrl;
        pipelinedNextAudioRef.current = { url: nextUrl, element: preloader };
      }
    } else {
      setLastEngine('device');
      onChunkStartedRef.current?.(chunk.chunkIndex);
      speakDevice(
        chunk.id,
        chunk.text,
        () => {
          if (pipelineRunRef.current !== myRun) return;
          playNextChunk();
        },
        chunk.language || 'en',
      );
    }
  }, [audio, clearChunkWatchdog, releaseAudioElement, setSpeakingId, speakDevice]);

  const pipelineChunk = useCallback(
    (chunk: PipelinedChunk) => {
      if (
        chunk.playbackGeneration !== undefined &&
        chunk.playbackGeneration !== playbackGenerationRef.current
      ) {
        return;
      }
      if (speakingIdRef.current !== chunk.id) {
        token.current += 1;
        pipelineRunRef.current += 1;
        clearChunkWatchdog();
        pipelinedQueueRef.current = [];
        pipelinedActiveRef.current = null;
        pipelinedFinalizedRef.current = false;
        pipelinedOnDoneRef.current = undefined;
        if (pipelinedNextAudioRef.current) {
          releaseAudioElement(pipelinedNextAudioRef.current.element);
          pipelinedNextAudioRef.current = null;
        }
        setSpeakingId(chunk.id);
      }

      pipelinedQueueRef.current.push(chunk);

      if (!pipelinedActiveRef.current) {
        playNextChunk();
      } else if (
        pipelinedQueueRef.current.length === 1 &&
        !pipelinedNextAudioRef.current &&
        chunk.remoteUrl &&
        naturalRef.current
      ) {
        const preloader = new Audio();
        preloader.preload = 'auto';
        preloader.src = chunk.remoteUrl;
        pipelinedNextAudioRef.current = { url: chunk.remoteUrl, element: preloader };
      }
    },
    [clearChunkWatchdog, playNextChunk, releaseAudioElement, setSpeakingId],
  );

  const pipelineFinalize = useCallback(
    (id: string, onDone?: () => void) => {
      if (speakingIdRef.current === id || pipelinedActiveRef.current) {
        pipelinedFinalizedRef.current = true;
        pipelinedOnDoneRef.current = onDone;
        if (!pipelinedActiveRef.current && pipelinedQueueRef.current.length === 0) {
          setSpeakingId(null);
          onDone?.();
        }
      } else {
        onDone?.();
      }
    },
    [setSpeakingId],
  );

  return {
    supported: supported || natural,
    voices,
    voice,
    setVoice,
    speakingId,
    speak,
    pipelineChunk,
    pipelineFinalize,
    stop,
    stopPlayback,
    beginPlaybackGeneration,
    unlock,
    lastEngine,
    playbackGeneration: () => playbackGenerationRef.current,
  };
}

type RecognitionResult = { isFinal: boolean; 0: { transcript: string } };
type RecognitionEvent = { resultIndex: number; results: ArrayLike<RecognitionResult> };
type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  const scope = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export type DictationEnd = { text: string; error?: 'no-speech' | 'not-allowed' | 'failed' | 'unavailable' };

/** What the mic button and Talk mode need from either the browser recognizer or the Scribe recorder. */
export type Listener = {
  supported: boolean;
  listening: boolean;
  interim: string;
  level: number;
  transcribing: boolean;
  hasSpeech?: () => boolean;
  start(onEnd: (result: DictationEnd) => void, options?: ListenOptions): void | Promise<void>;
  stop(): void;
  cancel(): void;
};

export type ListenOptions = {
  /** Stop by itself after a pause (Talk mode). Off for the mic button, which the user stops by tapping. */
  autoStop?: boolean;
  /**
   * If the shared capture stream is already assembling an interruption utterance,
   * attach this callback instead of clearing the pre-roll and restarting.
   */
  reuseIfActive?: boolean;
  /**
   * Keep the 800ms ring buffer (speech during transcribing / thinking pause)
   * instead of clearing it. Used for thought-stitch add-on listen.
   */
  keepPreRoll?: boolean;
};

export function micErrorMessage(error: DictationEnd['error']): string {
  if (error === 'not-allowed') return 'Microphone access is blocked. Allow it in the browser address bar to speak.';
  if (error === 'failed') return 'Voice input stopped unexpectedly. Please try again.';
  if (error === 'unavailable') return 'The natural voice service is unavailable right now. Switched to the browser microphone; please try again.';
  return '';
}

export function useDictation(lang: string) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const active = useRef<Recognition | null>(null);

  useEffect(() => {
    setSupported(recognitionCtor() !== null);
    return () => active.current?.abort();
  }, []);

  const start = useCallback(
    (onEnd: (result: DictationEnd) => void, _options?: ListenOptions) => {
      const Ctor = recognitionCtor();
      if (!Ctor) return;
      active.current?.abort();
      const recognition = new Ctor();
      recognition.lang = lang;
      recognition.interimResults = true;
      recognition.continuous = false;
      let finalText = '';
      let error: DictationEnd['error'];
      recognition.onresult = (event) => {
        let partial = '';
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (result.isFinal) finalText += `${result[0].transcript} `;
          else partial += result[0].transcript;
        }
        setInterim(`${finalText}${partial}`.trim());
      };
      recognition.onerror = (event) => {
        if (event.error === 'no-speech') error = 'no-speech';
        else if (event.error === 'not-allowed' || event.error === 'service-not-allowed') error = 'not-allowed';
        else if (event.error !== 'aborted') error = 'failed';
      };
      recognition.onend = () => {
        if (active.current !== recognition) return;
        active.current = null;
        setListening(false);
        setInterim('');
        onEnd({ text: finalText.trim(), error: finalText.trim() ? undefined : error });
      };
      active.current = recognition;
      setListening(true);
      setInterim('');
      try {
        recognition.start();
      } catch {
        // If the speech engine is resetting after aborting the previous utterance, retry once after 100ms
        window.setTimeout(() => {
          if (active.current !== recognition) return;
          try {
            recognition.start();
          } catch {
            active.current = null;
            setListening(false);
            onEnd({ text: '', error: 'failed' });
          }
        }, 100);
      }
    },
    [lang],
  );

  /** Ends listening and keeps what was heard. */
  const stop = useCallback(() => active.current?.stop(), []);

  /** Ends listening and throws away what was heard. */
  const cancel = useCallback(() => {
    const current = active.current;
    active.current = null;
    current?.abort();
    setListening(false);
    setInterim('');
  }, []);

  const hasSpeech = useCallback(() => Boolean(interim.trim()), [interim]);

  return { supported, listening, interim, start, stop, cancel, level: 0, transcribing: false, hasSpeech };
}

const RECORDER_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

type Recording = {
  stream: MediaStream;
  recorder: MediaRecorder;
  context: AudioContext;
  timer: number;
  chunks: Blob[];
  vad: VadState;
  cancelled: boolean;
  onEnd: (result: DictationEnd) => void;
};

/**
 * Records the user's voice and transcribes it with ElevenLabs Scribe on the server.
 * Same shape as useDictation, so the mic button and Talk mode use either one.
 */
export function useRecorder(lang: string, enabled: boolean) {
  const [available, setAvailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [level, setLevel] = useState(0);
  const active = useRef<Recording | null>(null);

  useEffect(() => {
    setAvailable(typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia));
    return () => {
      const current = active.current;
      if (!current) return;
      current.cancelled = true;
      window.clearInterval(current.timer);
      if (current.recorder.state !== 'inactive') current.recorder.stop();
    };
  }, []);

  const hint = lang.startsWith('en') ? '' : lang.slice(0, 2);

  const upload = useCallback(
    async (blob: Blob): Promise<DictationEnd> => {
      const form = new FormData();
      form.append('audio', blob, blob.type.includes('mp4') ? 'speech.mp4' : 'speech.webm');
      if (hint) form.append('language', hint);
      try {
        const response = await fetch('/api/stt', { method: 'POST', body: form });
        if (response.status === 503 || response.status === 429) return { text: '', error: 'unavailable' };
        if (!response.ok) return { text: '', error: 'failed' };
        const data = (await response.json()) as { text?: string };
        const text = data.text?.trim() ?? '';
        return text ? { text } : { text: '', error: 'no-speech' };
      } catch {
        return { text: '', error: 'failed' };
      }
    },
    [hint],
  );

  const finish = useCallback(() => {
    const current = active.current;
    if (!current) return;
    window.clearInterval(current.timer);
    if (current.recorder.state !== 'inactive') current.recorder.stop();
  }, []);

  const start = useCallback(
    async (onEnd: (result: DictationEnd) => void, options: ListenOptions = {}) => {
      const autoStop = options.autoStop ?? true;
      if (active.current) {
        active.current.cancelled = true;
        finish();
      }
      let stream: MediaStream | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          break;
        } catch (err) {
          if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
            onEnd({ text: '', error: 'not-allowed' });
            return;
          }
          if (attempt < 2) {
            await new Promise((resolve) => window.setTimeout(resolve, 80));
          }
        }
      }
      if (!stream) {
        onEnd({ text: '', error: 'failed' });
        return;
      }
      const mimeType = RECORDER_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const frame = new Float32Array(analyser.fftSize);

      const recording: Recording = {
        stream,
        recorder,
        context,
        timer: 0,
        chunks: [],
        vad: startVad(performance.now()),
        cancelled: false,
        onEnd,
      };
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recording.chunks.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        void context.close();
        if (active.current === recording) active.current = null;
        setListening(false);
        setLevel(0);
        if (recording.cancelled) return;
        if (!recording.vad.heardSpeech) {
          onEnd({ text: '', error: 'no-speech' });
          return;
        }
        setTranscribing(true);
        void upload(new Blob(recording.chunks, { type: recorder.mimeType || 'audio/webm' })).then((result) => {
          setTranscribing(false);
          onEnd(result);
        });
      };
      // An interval rather than requestAnimationFrame, which stops in background tabs.
      recording.timer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(frame);
        let sum = 0;
        for (const sample of frame) sum += sample * sample;
        const rms = Math.sqrt(sum / frame.length);
        setLevel(Math.min(1, rms * 8));
        recording.vad = nextVadState(recording.vad, rms, performance.now(), autoStop);
        if (recording.vad.stop) finish();
      }, 100);

      active.current = recording;
      setListening(true);
      recorder.start(250);
    },
    [finish, upload],
  );

  /** Ends listening and keeps what was heard. */
  const stop = useCallback(() => finish(), [finish]);

  /** Ends listening and throws away what was heard. */
  const cancel = useCallback(() => {
    if (active.current) active.current.cancelled = true;
    finish();
    setTranscribing(false);
  }, [finish]);

  const hasSpeech = useCallback(() => {
    return Boolean(active.current?.vad.heardSpeech || transcribing);
  }, [transcribing]);

  return { supported: enabled && available, listening, interim: '', start, stop, cancel, level, transcribing, hasSpeech };
}

export type TalkTurn = {
  speak: string;
  pause: boolean;
  language?: string;
  remoteUrl?: string;
  aborted?: boolean;
  pipelined?: boolean;
};

export type TalkModeOptions = {
  /** Called when a validated continuation is queued (only when thought stitching flag is on). */
  onStitchQueued?: (mergedText: string, additionalText: string) => void;
  onStitchRejected?: (reason: string, additionalText?: string) => void;
  isChatPending?: () => boolean;
  /** Cancel in-flight work and replace with merged user text (only when thought stitching flag is on). */
  supersedeCorrection?: (mergedText: string, additionalText: string) => void;
  /** User said wait/stop while Krishna is still generating. */
  onStitchCancel?: () => void;
  onTurnStart?: (turnId: number) => void;
  onPlaybackCompleted?: (generationId: number) => void;
  onFailure?: (reason: string) => void;
  onWatchdogCancel?: (reason: string) => void;
};

function toCompatMode(
  lifecycle: ConversationState,
): 'off' | 'listening' | 'thinking' | 'speaking' | 'paused' {
  switch (lifecycle.state) {
    case 'idle':
      return lifecycle.turn > 0 && lifecycle.errorNote ? 'paused' : 'off';
    case 'listening':
    case 'transcribing':
      return 'listening';
    case 'thinking':
      return 'thinking';
    case 'speaking':
      return 'speaking';
    case 'error':
      return 'paused';
  }
}

/**
 * Hands-free conversation backed by the authoritative 6-state lifecycle:
 * Idle -> Listening -> Transcribing -> Thinking -> Speaking -> Listening (+ Error).
 * The shared microphone stays open while Krishna speaks; barge-in uses that stream.
 * Automatic thinking-phase thought stitching is disabled unless NEXT_PUBLIC_GITA_THOUGHT_STITCHING=true.
 */
export function useTalkMode(
  voice: ReturnType<typeof useKrishnaVoice>,
  dictation: Pick<Listener, 'start' | 'cancel'> & { hasSpeech?: () => boolean },
  send: (text: string, isStitch?: boolean) => Promise<TalkTurn>,
  options?: TalkModeOptions,
) {
  const [lifecycle, dispatch] = useReducer(nextConversationState, CONVERSATION_IDLE);
  const live = useRef<ConversationState>(lifecycle);
  live.current = lifecycle;
  const sendRef = useRef(send);
  sendRef.current = send;
  const speakRef = useRef(voice.speak);
  speakRef.current = voice.speak;
  const finalizeRef = useRef(voice.pipelineFinalize);
  finalizeRef.current = voice.pipelineFinalize;
  const listenRef = useRef(dictation.start);
  listenRef.current = dictation.start;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const { cancel: cancelListening } = dictation;
  const { stop: stopSpeaking } = voice;

  const lastSpeechRef = useRef<string>('');
  const lastThinkingSliceRef = useRef('');
  const inFlightTokenRef = useRef<number>(0);
  const stitchSeqRef = useRef(0);
  const stitchesUsedRef = useRef(0);
  const stitchingOn = thoughtStitchingEnabled();

  // 1. Listening Phase (authoritative turn capture)
  useEffect(() => {
    if (lifecycle.state !== 'listening') return;
    const turn = lifecycle.turn;
    optionsRef.current?.onTurnStart?.(turn);

    listenRef.current(
      ({ text, error }) => {
        if (
          (live.current.state !== 'listening' && live.current.state !== 'transcribing') ||
          live.current.turn !== turn
        ) {
          return;
        }
        if (error === 'not-allowed' || error === 'failed' || error === 'unavailable') {
          optionsRef.current?.onFailure?.(`stt_${error}`);
          dispatch({ type: 'fail', note: micErrorMessage(error) });
          return;
        }
        const spoken = text?.trim() ?? '';
        if (!spoken) {
          dispatch({ type: 'silence' });
          return;
        }

        lastSpeechRef.current = spoken;
        stitchesUsedRef.current = 0;
        const myToken = ++inFlightTokenRef.current;
        const seqAtSend = stitchSeqRef.current;
        dispatch({ type: 'transcript_ready', text: spoken, generationId: myToken });

        void sendRef.current(spoken, false).then((reply) => {
          if (reply?.aborted || inFlightTokenRef.current !== myToken || stitchSeqRef.current !== seqAtSend) return;

          const finishSpeaking = () => {
            if (inFlightTokenRef.current !== myToken || stitchSeqRef.current !== seqAtSend) return;
            optionsRef.current?.onPlaybackCompleted?.(myToken);
            dispatch({ type: 'speaking_completed', generationId: myToken });
          };

          if (reply?.pipelined) {
            dispatch({
              type: 'speaking_started',
              generationId: myToken,
              pauseAfterSpeaking: reply.pause,
            });
            finalizeRef.current('talk', finishSpeaking);
            return;
          }

          if (live.current.state !== 'thinking' && live.current.state !== 'speaking') return;

          if (!reply?.speak) {
            optionsRef.current?.onFailure?.('empty_spoken_reply');
            dispatch({
              type: 'fail',
              note: 'Krishna could not speak this reply. Tap to continue.',
              generationId: myToken,
            });
            return;
          }

          dispatch({
            type: 'speaking_started',
            generationId: myToken,
            pauseAfterSpeaking: reply.pause,
          });
          speakRef.current('talk', reply.speak, finishSpeaking, reply.language, reply.remoteUrl);
        });
      },
      { autoStop: true, reuseIfActive: true },
    );
  }, [lifecycle.state, lifecycle.turn]);

  // 2. Bounded state watchdogs — prevent indefinite Listening, Transcribing, Thinking, or Speaking
  useEffect(() => {
    const current = lifecycle.state;
    const turn = lifecycle.turn;
    const gen = lifecycle.generationId;

    if (current === 'listening') {
      const timer = window.setTimeout(() => {
        if (live.current.state !== 'listening' || live.current.turn !== turn) return;
        cancelListening();
        optionsRef.current?.onFailure?.('listening_watchdog_timeout');
        dispatch({ type: 'fail', note: 'Listening timed out. Tap mic to speak again.' });
      }, VOICE_WATCHDOGS_MS.listening);
      return () => window.clearTimeout(timer);
    }

    if (current === 'transcribing') {
      const timer = window.setTimeout(() => {
        if (live.current.state !== 'transcribing' || live.current.turn !== turn) return;
        cancelListening();
        optionsRef.current?.onFailure?.('transcribing_watchdog_timeout');
        dispatch({ type: 'fail', note: 'Transcription timed out. Tap mic to speak again.' });
      }, VOICE_WATCHDOGS_MS.transcribing);
      return () => window.clearTimeout(timer);
    }

    if (current === 'thinking') {
      const timer = window.setTimeout(() => {
        if (live.current.state !== 'thinking' || live.current.turn !== turn) return;
        inFlightTokenRef.current += 1;
        stopSpeaking();
        optionsRef.current?.onWatchdogCancel?.('thinking_watchdog_timeout');
        optionsRef.current?.onFailure?.('thinking_watchdog_timeout');
        dispatch({ type: 'fail', note: 'Reply timed out. Tap mic to speak again.', generationId: gen });
      }, VOICE_WATCHDOGS_MS.thinking);
      return () => window.clearTimeout(timer);
    }

    if (current === 'speaking') {
      const timer = window.setTimeout(() => {
        if (live.current.state !== 'speaking' || live.current.turn !== turn) return;
        stopSpeaking();
        optionsRef.current?.onFailure?.('speaking_watchdog_timeout');
        dispatch({ type: 'speaking_completed', generationId: gen });
      }, VOICE_WATCHDOGS_MS.speakingTotal);
      return () => window.clearTimeout(timer);
    }
  }, [lifecycle.state, lifecycle.turn, lifecycle.generationId, cancelListening, stopSpeaking]);

  // 3. Optional add-on listen during transcribing + thinking (flagged; default off).
  // A second STT session must not start while the first utterance is still committing.
  useEffect(() => {
    if (!stitchingOn) return;
    if (lifecycle.state !== 'thinking' && lifecycle.state !== 'transcribing') return;
    const turn = lifecycle.turn;
    let cancelled = false;
    lastThinkingSliceRef.current = '';

    if (lifecycle.state === 'transcribing') {
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(() => {
      if (cancelled || live.current.state !== 'thinking' || live.current.turn !== turn) return;

      function startListeningDuringThinking() {
        if (cancelled || live.current.state !== 'thinking' || live.current.turn !== turn) return;

        listenRef.current(
          ({ text, error }) => {
            if (cancelled || live.current.state !== 'thinking' || live.current.turn !== turn) return;

            const additional = text?.trim() ?? '';
            const decision = decideThinkingStitch({
              additional,
              prior: lastSpeechRef.current,
              lastSlice: lastThinkingSliceRef.current,
              stitchesUsed: stitchesUsedRef.current,
              chatPending: Boolean(optionsRef.current?.isChatPending?.()),
            });

            if (decision.action === 'retry_listen') {
              if (error !== 'not-allowed' && error !== 'failed') startListeningDuringThinking();
              return;
            }

            if (decision.action === 'reject') {
              optionsRef.current?.onStitchRejected?.(decision.reason, additional);
              startListeningDuringThinking();
              return;
            }

            if (decision.action === 'cancel') {
              stitchSeqRef.current += 1;
              inFlightTokenRef.current += 1;
              stopSpeaking();
              optionsRef.current?.onStitchCancel?.();
              dispatch({ type: 'interrupt' });
              return;
            }

            lastThinkingSliceRef.current = additional;
            lastSpeechRef.current = decision.merged;
            stitchesUsedRef.current += 1;
            stitchSeqRef.current += 1;
            optionsRef.current?.supersedeCorrection?.(decision.merged, additional);
            optionsRef.current?.onStitchQueued?.(decision.merged, additional);
            startListeningDuringThinking();
          },
          { autoStop: true, reuseIfActive: false, keepPreRoll: true },
        );
      }

      startListeningDuringThinking();
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cancelListening();
    };
  }, [stitchingOn, lifecycle.state, lifecycle.turn, cancelListening]);

  const markSpeechEnded = useCallback(() => {
    if (live.current.state === 'listening') {
      dispatch({ type: 'speech_ended' });
    }
  }, []);

  const notifySpeaking = useCallback(() => {
    if (live.current.state === 'thinking') {
      dispatch({
        type: 'speaking_started',
        generationId: inFlightTokenRef.current,
        pauseAfterSpeaking: false,
      });
    }
    return true;
  }, []);

  const begin = useCallback(() => {
    stopSpeaking();
    dispatch({ type: 'start' });
  }, [stopSpeaking]);

  const interrupt = useCallback(() => {
    stopSpeaking();
    inFlightTokenRef.current += 1;
    dispatch({ type: 'interrupt' });
  }, [stopSpeaking]);

  const recover = useCallback(() => {
    stopSpeaking();
    inFlightTokenRef.current += 1;
    dispatch({ type: 'recover' });
  }, [stopSpeaking]);

  const end = useCallback(() => {
    cancelListening();
    stopSpeaking();
    inFlightTokenRef.current += 1;
    dispatch({ type: 'stop' });
  }, [cancelListening, stopSpeaking]);

  const compatState = {
    mode: toCompatMode(lifecycle),
    state: lifecycle.state,
    turn: lifecycle.turn,
    generationId: lifecycle.generationId,
    misses: lifecycle.misses,
    pauseAfterSpeaking: lifecycle.pauseAfterSpeaking,
    note: lifecycle.errorNote,
  };

  return {
    state: compatState,
    lifecycle,
    begin,
    markSpeechEnded,
    interrupt,
    recover,
    end,
    notifySpeaking,
  };
}
