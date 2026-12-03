import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  Loader2,
  Mic,
  PhoneOff,
  RotateCcw,
  SwitchCamera,
} from 'lucide-react';
import {CallConfig, ChatTurn, PLANS, PreparedCallMedia, SantaVideoState} from '../types';
import {
  isSantaAudioPlaying,
  playSantaAudio,
  setSantaMouthListener,
  stopCurrentSantaVoice,
  stopSantaAudioWithFade,
} from '../utils/audioEngine';

type CallPhase = 'waiting-greeting' | 'hello' | 'conversation' | 'farewell' | 'ending';

type PreparedCallMediaWithActs = PreparedCallMedia & {
  bridgeText?: string;
  bridgeAudioBase64?: string | null;
  bridgeAudioMimeType?: string | null;
  bridgeUseBrowserFallback?: boolean;
  bridgeVoiceSource?: string;
  farewellAudioBase64?: string | null;
  farewellAudioMimeType?: string | null;
  farewellUseBrowserFallback?: boolean;
  farewellVoiceSource?: string;
};

// Limiares calibráveis para o gate com memória (EMA + histerese + hold de 400ms)
const SPEECH_EMA_PREV_WEIGHT = 0.7;
const SPEECH_EMA_CURR_WEIGHT = 0.3;
const SPEECH_ENTER_TALKING_THRESHOLD = 0.08;
const SPEECH_EXIT_LISTENING_THRESHOLD = 0.03;
const SPEECH_HOLD_MS = 400;
const MIC_HOLD_MAX_MS = 10000;

// Sincronia dos atos pela duração real do áudio
const HELLO_TO_TALKING_MS = 5800; // hello -> talking em 5,8s contados do início do clipe hello
const GREETING_START_DELAY_MS = 400; // áudio greeting inicia 0,4s após o clipe hello começar
const HELLO_CLIP_FALLBACK_MS = 5040; // duração do santa-hello.mp4 (usada se o metadata ainda não carregou)
const ACT_GAP_MS = 300; // respiro entre o fim de um ato e o início do próximo
const FAREWELL_FADE_MS = 250; // fade-out de qualquer áudio ativo antes da despedida
const FAREWELL_HARD_GRACE_MS = 6000; // teto de segurança após o fim do relógio (se um onEnd nunca chegar)
const POST_FAREWELL_LISTENING_MS = 800; // listening em movimento por 0,8s após o farewell, antes do call-end
const VIDEO_CANPLAY_TIMEOUT_MS = 3500; // teto de espera pelo 1º frame decodificado (readyState >= 3)

const SANTA_VIDEO_SOURCES: Record<SantaVideoState, string> = {
  hello: '/videos/santa-hello.mp4',
  talking: '/videos/santa-talking.mp4',
  listening: '/videos/santa-listening.mp4',
  goodbye: '/videos/santa-goodbye.mp4',
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function normalizeAudioBankSlug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function isQuotaOrRateLimitError(message?: string | null): boolean {
  if (!message) return false;
  return /429|resource_exhausted|quota|rate\s*limit|too many requests|limite/i.test(message);
}

// Última linha anti-silêncio quando nem TTS nem banco em disco estão disponíveis
function buildSoftChimeWavBase64(durationSec = 1.6): string {
  const sampleRate = 24000;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  const notes = [523.25, 659.25, 783.99, 1046.5];
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;
    notes.forEach((freq, idx) => {
      const start = idx * 0.24;
      if (t >= start) {
        const dt = t - start;
        const env = Math.exp(-dt * 4.2) * Math.min(1, dt / 0.015);
        sample += Math.sin(2 * Math.PI * freq * dt) * env * 0.14;
      }
    });
    const clamped = Math.max(-0.9, Math.min(0.9, sample));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return arrayBufferToBase64(buffer);
}

async function fetchStaticBankClip(
  candidates: Array<{url: string; mimeType: string}>,
  signal?: AbortSignal
): Promise<{audioBase64: string; audioMimeType: string; url: string} | null> {
  for (const candidate of candidates) {
    if (signal?.aborted) return null;
    try {
      const res = await fetch(candidate.url, signal ? {signal} : undefined);
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || contentType.includes('text/html')) continue;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 500) continue;
      return {
        audioBase64: arrayBufferToBase64(buf),
        audioMimeType: candidate.mimeType,
        url: candidate.url,
      };
    } catch {
      if (signal?.aborted) return null;
    }
  }
  return null;
}

interface VideoCallScreenProps {
  config: CallConfig;
  preparedMedia: PreparedCallMedia | null;
  entitlementToken?: string | null;
  isCallActive: boolean;
  isPreparingCall?: boolean;
  prepareError?: string | null;
  onRetryGreeting?: () => void;
  onRequestCameraStream?: () => Promise<void> | void;
  cameraUnavailable?: boolean;
  cameraFacingMode?: 'user' | 'environment';
  onToggleCameraFacing?: () => void;
  helloVideoRef: React.RefObject<HTMLVideoElement | null>;
  listeningVideoRef: React.RefObject<HTMLVideoElement | null>;
  talkingVideoRef: React.RefObject<HTMLVideoElement | null>;
  goodbyeVideoRef: React.RefObject<HTMLVideoElement | null>;
  frontCameraStream: MediaStream | null;
  onCallEnded: () => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
  isFinal: boolean;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: {error?: string}) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function pickSupportedRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

function formatTimer(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Zero tela preta: resolve quando o vídeo já tem o 1º frame decodificado
// (readyState >= 3 = HAVE_FUTURE_DATA / canplay). Se o elemento já estiver pronto,
// resolve na hora; caso contrário aguarda canplay/loadeddata com um teto de segurança
// para nunca travar o fluxo caso o evento não chegue (ex.: WebView exótico).
function waitForVideoCanPlay(
  el: HTMLVideoElement | null,
  timeoutMs = VIDEO_CANPLAY_TIMEOUT_MS
): Promise<void> {
  return new Promise((resolve) => {
    if (!el || el.readyState >= 3) {
      resolve();
      return;
    }
    let settled = false;
    let timer: number | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      el.removeEventListener('canplay', finish);
      el.removeEventListener('canplaythrough', finish);
      el.removeEventListener('loadeddata', finish);
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    el.addEventListener('canplay', finish, {once: true});
    el.addEventListener('canplaythrough', finish, {once: true});
    el.addEventListener('loadeddata', finish, {once: true});
    timer = window.setTimeout(finish, timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// Instrumentação de sincronia (usada pelo teste automatizado com Playwright).
// Registra, com timestamp em ms, cada troca de clipe (hello/talking/listening/
// goodbye), início/fim de cada áudio e o início/fim da chamada. Os eventos ficam
// em window.__SANTA_SYNC_LOG__ E em console.log no formato:
//   [SYNC] <tipo>|<detalhe>|rel=<ms desde o início>|t=<epoch ms>
// ---------------------------------------------------------------------------
type SantaSyncEventType =
  | 'call-start'
  | 'call-end'
  | 'clip'
  | 'phase'
  | 'audio-start'
  | 'audio-end';

interface SantaSyncLogEntry {
  t: number;
  rel: number;
  type: SantaSyncEventType;
  detail: string;
}

function pushSyncLog(type: SantaSyncEventType, detail = ''): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as {
    __SANTA_SYNC_LOG__?: SantaSyncLogEntry[];
    __SANTA_SYNC_ORIGIN__?: number;
  };
  const now = Date.now();
  if (type === 'call-start' || !w.__SANTA_SYNC_ORIGIN__) {
    w.__SANTA_SYNC_ORIGIN__ = now;
  }
  const rel = now - (w.__SANTA_SYNC_ORIGIN__ || now);
  const entry: SantaSyncLogEntry = {t: now, rel, type, detail};
  if (!Array.isArray(w.__SANTA_SYNC_LOG__)) {
    w.__SANTA_SYNC_LOG__ = [];
  }
  w.__SANTA_SYNC_LOG__.push(entry);
  // eslint-disable-next-line no-console
  console.log(`[SYNC] ${type}|${detail}|rel=${rel}|t=${now}`);
}

function getFallbackFarewell(farewellType: CallConfig['farewellType'], childName: string): string {
  const name = childName.trim() || 'meu bem';
  switch (farewellType) {
    case 'mamae':
      return `${name}, a Mamãe Noel chamou para o leite quentinho... Feliz Natal!`;
    case 'renas':
      return `${name}, o Rodolfo chamou e o trenó vai decolar... Feliz Natal!`;
    case 'carta':
      return `${name}, chegou uma carta urgente no Polo Norte... Feliz Natal!`;
    case 'duendes':
    default:
      return `${name}, os duendes estão aprontando na fábrica... Feliz Natal!`;
  }
}

function pickLocalReplyFallback(childName: string, turnCount: number): string {
  const safeName = childName.trim() || 'pequeno amigo';
  const pool = [
    `Ho ho ho! Que alegria ouvir isso, ${safeName}! Continue assim que o Polo Norte está bem orgulhoso!`,
    `Nossa, ${safeName}! Os duendes estão anotando tudo aqui na oficina! Me conte mais um segredo de Natal!`,
    `Que maravilha, ${safeName}! O Rodolfo até balançou os guizos ouvindo você! E qual seu maior desejo?`,
    `Ho ho ho! Gostei demais de saber disso, ${safeName}! O Papai Noel está sempre torcendo por você!`,
  ];
  return pool[turnCount % pool.length];
}

export const VideoCallScreen: React.FC<VideoCallScreenProps> = ({
  config,
  preparedMedia,
  entitlementToken,
  isCallActive,
  isPreparingCall = false,
  prepareError = null,
  onRetryGreeting,
  onRequestCameraStream,
  cameraUnavailable = false,
  cameraFacingMode = 'user',
  onToggleCameraFacing,
  helloVideoRef,
  listeningVideoRef,
  talkingVideoRef,
  goodbyeVideoRef,
  frontCameraStream,
  onCallEnded,
}) => {
  const plan = PLANS.find((p) => p.id === config.planId) || PLANS[2];
  const farewellThresholdSeconds = config.planId === '15s' ? 3 : 6;
  // Espera de escuta curta: no máximo ~4,5s (interativo) antes de o Papai Noel continuar falando.
  const listeningIdleCapMs = plan.interactive ? 4500 : 3000;

  const [callPhase, setCallPhase] = useState<CallPhase>('waiting-greeting');
  const [timeLeft, setTimeLeft] = useState<number>(plan.durationSeconds);
  const [videoState, setVideoStateRaw] = useState<SantaVideoState>('hello');
  const [helloVideoFailed, setHelloVideoFailed] = useState<boolean>(false);
  const helloVideoFailedRef = useRef<boolean>(false);
  const [isAudioPlaying, setIsAudioPlaying] = useState<boolean>(false);
  const [hasFirstAudioPlayed, setHasFirstAudioPlayed] = useState<boolean>(false);
  const [pipReady, setPipReady] = useState(false);
  const [pipVideoState, setPipVideoState] = useState<'waiting' | 'playing' | 'ended'>('waiting');
  const [isPipTrackUnavailable, setIsPipTrackUnavailable] = useState<boolean>(true);
  const [showMotionlessHint, setShowMotionlessHint] = useState<boolean>(false);
  const [greetingError, setGreetingError] = useState<string | null>(null);
  const [isBgRetryingGreeting, setIsBgRetryingGreeting] = useState<boolean>(false);
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const [isSpeechListening, setIsSpeechListening] = useState(false);
  const [isHoldingMic, setIsHoldingMic] = useState(false);
  const [isSendingReply, setIsSendingReply] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [farewellAudioEnded, setFarewellAudioEnded] = useState(false);
  const [isFarewellFrozen, setIsFarewellFrozen] = useState(false);
  // Fim sem congelamento: após o farewell, mostra 'listening' em movimento por ~0,8s antes do call-end
  const [postFarewellListening, setPostFarewellListening] = useState(false);
  const [showSpeakCloserHint, setShowSpeakCloserHint] = useState(false);
  const [micLevel, setMicLevel] = useState(0);

  const [activeBuffer, setActiveBuffer] = useState<'A' | 'B'>('A');
  const [slotASrc, setSlotASrc] = useState<string>(SANTA_VIDEO_SOURCES.hello);
  const [slotBSrc, setSlotBSrc] = useState<string>(SANTA_VIDEO_SOURCES.goodbye);
  const [transitionDurationMs, setTransitionDurationMs] = useState<number>(400);
  const [eagerVideoProgress, setEagerVideoProgress] = useState<number>(0);
  const [eagerVideosReady, setEagerVideosReady] = useState<boolean>(false);

  const videoARef = useRef<HTMLVideoElement | null>(null);
  const videoBRef = useRef<HTMLVideoElement | null>(null);
  const activeBufferRef = useRef<'A' | 'B'>('A');
  const slotASrcRef = useRef<string>(SANTA_VIDEO_SOURCES.hello);
  const slotBSrcRef = useRef<string>(SANTA_VIDEO_SOURCES.goodbye);
  const transitionTokenRef = useRef<number>(0);
  const lastLoopSwapAtRef = useRef<number>(0);
  const videoBlobUrlsRef = useRef<Partial<Record<SantaVideoState, string>>>({});
  const onDemandLoadedStatesRef = useRef<Set<SantaVideoState>>(new Set());

  const childCamRef = useRef<HTMLVideoElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const recognitionModeRef = useRef<'auto' | 'hold' | null>(null);
  const speechApiFailedRef = useRef<boolean>(false);
  const holdTranscriptRef = useRef<string>('');
  const holdFlushedRef = useRef<boolean>(false);
  const holdStopTimeoutRef = useRef<number | null>(null);
  const holdMaxDurationTimeoutRef = useRef<number | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);

  const callPhaseRef = useRef<CallPhase>('waiting-greeting');
  const helloStartedRef = useRef(false);
  const helloStartedAtMsRef = useRef<number>(0);
  const lastSantaAudioEndedAtMsRef = useRef<number>(0);
  const greetingStartedRef = useRef(false);
  const hasFirstAudioPlayedRef = useRef(false);
  const act1AudioEndedRef = useRef(false);
  const act1AudioEndedAtMsRef = useRef<number>(0);
  const act1AudioStartedAtMsRef = useRef<number>(0);
  const act1DurationMsRef = useRef<number>(0);
  const act2AudioEndedRef = useRef(false);
  const act2AudioEndedAtMsRef = useRef<number>(0);
  const act2AudioStartedAtMsRef = useRef<number>(0);
  const act2DurationMsRef = useRef<number>(0);
  const bridgeTriggeredRef = useRef(false);
  const hasInteractiveTurnRef = useRef(false);
  const farewellTriggeredRef = useRef(false);
  const farewellAudioFinishedRef = useRef(false);
  const timerReachedZeroRef = useRef(false);
  const timeLeftRef = useRef<number>(plan.durationSeconds);

  const countdownIntervalRef = useRef<number | null>(null);
  const safetyEndTimeoutRef = useRef<number | null>(null);
  const farewellPostEndTimeoutRef = useRef<number | null>(null);
  const helloTimeoutRef = useRef<number | null>(null);
  const listeningIdleCapTimeoutRef = useRef<number | null>(null);
  const greetingFallbackTimeoutRef = useRef<number | null>(null);
  const bgGreetingRetryTimeoutRef = useRef<number | null>(null);
  const bgRetryCountRef = useRef<number>(0);
  const genericGreetingAbortRef = useRef<AbortController | null>(null);
  const statusNoticeTimeoutRef = useRef<number | null>(null);
  const silentFarewellTimeoutRef = useRef<number | null>(null);
  const speechRestartTimeoutRef = useRef<number | null>(null);
  const speechNoResultTimeoutRef = useRef<number | null>(null);
  const speakCloserHintTimeoutRef = useRef<number | null>(null);
  const speechSixSecRetryCountRef = useRef<number>(0);
  const suppressSpeechAutoEndRef = useRef<boolean>(false);
  const genericReplyIdxRef = useRef<number>(0);
  const micLevelAnimRef = useRef<number | null>(null);
  const micLevelBoostRef = useRef<number>(0);
  const micAnalyserCleanupRef = useRef<(() => void) | null>(null);
  const replyAbortTimeoutRef = useRef<number | null>(null);
  const replyThinkingCapTimeoutRef = useRef<number | null>(null);
  const replyAbortControllerRef = useRef<AbortController | null>(null);
  const silentRetryAbortRef = useRef<AbortController | null>(null);
  const farewellAbortTimeoutRef = useRef<number | null>(null);
  const farewellAbortControllerRef = useRef<AbortController | null>(null);
  const stopHoldRecordingRef = useRef<() => void>(() => undefined);

  const isAudioPlayingRef = useRef(false);
  const speechEmaRef = useRef(0);
  const lastAboveThresholdAtRef = useRef(0);
  const isGateTalkingRef = useRef(false);

  const isHoldingMicRef = useRef(false);
  const isSendingReplyRef = useRef(false);
  const pendingMicReleaseRef = useRef(false);
  const callEndedCalledRef = useRef(false);
  const historyRef = useRef<ChatTurn[]>([]);
  const replyTurnSeqRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const preparedMediaRef = useRef<PreparedCallMediaWithActs | null>(
    preparedMedia as PreparedCallMediaWithActs | null
  );
  const prepareErrorRef = useRef<string | null>(prepareError ?? null);
  const callStartMsRef = useRef<number>(Date.now());
  const callStartCommittedRef = useRef<boolean>(false);
  const postFarewellListeningRef = useRef<boolean>(false);
  const pausedElapsedMsRef = useRef<number>(0);
  const lastCameraRequestAtRef = useRef<number>(0);
  const startWebSpeechListeningRef = useRef<() => void>(() => undefined);
  // Refs para o gate de boca: o Papai Noel continua falando naturalmente após a espera de escuta.
  const triggerBridgePhaseRef = useRef<() => void>(() => undefined);
  const playConversationIdleNudgeRef = useRef<() => void>(() => undefined);
  const conversationNudgeCountRef = useRef<number>(0);
  const conversationNudgeIdxRef = useRef<number>(0);
  const prevPiPSampleRef = useRef<Uint8ClampedArray | null>(null);
  const motionlessSecondsRef = useRef<number>(0);

  // Trava definitiva do farewell: depois que a despedida dispara (ou a chamada termina),
  // NENHUM caminho de código consegue sair de santa-goodbye.mp4 (talking/listening/hello).
  // Os resets de nova chamada zeram farewellTriggeredRef/callPhaseRef ANTES de pedir 'hello'.
  const setVideoState = useCallback((next: SantaVideoState) => {
    if (
      (farewellTriggeredRef.current ||
        callPhaseRef.current === 'farewell' ||
        callPhaseRef.current === 'ending') &&
      next !== 'goodbye'
    ) {
      return;
    }
    setVideoStateRaw(next);
  }, []);

  useEffect(() => {
    preparedMediaRef.current = preparedMedia as PreparedCallMediaWithActs | null;
  }, [preparedMedia]);

  useEffect(() => {
    prepareErrorRef.current = prepareError ?? null;
  }, [prepareError]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // TASK T5: Pré-carregamento progressivo APENAS de hello + goodbye com barra de progresso (talking/listening sob demanda)
  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    const eagerTargets: Array<{state: SantaVideoState; url: string}> = [
      {state: 'hello', url: SANTA_VIDEO_SOURCES.hello},
      {state: 'goodbye', url: SANTA_VIDEO_SOURCES.goodbye},
    ];

    const perClipLoaded: Record<string, number> = {hello: 0, goodbye: 0};
    const perClipTotal: Record<string, number> = {hello: 0, goodbye: 0};

    const updateProgress = () => {
      if (cancelled || !mountedRef.current) return;
      const totalLoaded = perClipLoaded.hello + perClipLoaded.goodbye;
      const totalExpected =
        (perClipTotal.hello || 2_000_000) + (perClipTotal.goodbye || 2_000_000);
      const pct = Math.max(
        5,
        Math.min(99, Math.round((totalLoaded / Math.max(1, totalExpected)) * 100))
      );
      setEagerVideoProgress(pct);
    };

    const fetchWithProgress = async (state: SantaVideoState, url: string) => {
      try {
        const res = await fetch(url, {signal: abortController.signal});
        if (!res.ok) return;
        const contentLen = Number(res.headers.get('content-length') || 0);
        if (contentLen > 0) {
          perClipTotal[state] = contentLen;
        }
        if (!res.body) {
          const blob = await res.blob();
          if (cancelled) return;
          const objectUrl = URL.createObjectURL(blob);
          videoBlobUrlsRef.current[state] = objectUrl;
          perClipLoaded[state] = blob.size || perClipTotal[state] || 1;
          perClipTotal[state] = blob.size || perClipTotal[state] || 1;
          updateProgress();
          return;
        }
        const reader = res.body.getReader();
        const chunks: BlobPart[] = [];
        let received = 0;
        while (true) {
          const {done, value} = await reader.read();
          if (done) break;
          if (cancelled) return;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            perClipLoaded[state] = received;
            if (!perClipTotal[state] || received > perClipTotal[state]) {
              perClipTotal[state] = Math.max(perClipTotal[state], received);
            }
            updateProgress();
          }
        }
        if (cancelled) return;
        const blob = new Blob(chunks, {type: res.headers.get('content-type') || 'video/mp4'});
        const objectUrl = URL.createObjectURL(blob);
        videoBlobUrlsRef.current[state] = objectUrl;
        perClipLoaded[state] = blob.size;
        perClipTotal[state] = blob.size;
      } catch {
        // Fallback transparentemente para URL direta caso stream falhe
      }
    };

    void Promise.all(eagerTargets.map((item) => fetchWithProgress(item.state, item.url))).then(() => {
      if (cancelled || !mountedRef.current) return;
      setEagerVideoProgress(100);
      setEagerVideosReady(true);
      const resolvedHello = videoBlobUrlsRef.current.hello || SANTA_VIDEO_SOURCES.hello;
      const resolvedGoodbye = videoBlobUrlsRef.current.goodbye || SANTA_VIDEO_SOURCES.goodbye;
      if (slotASrcRef.current === SANTA_VIDEO_SOURCES.hello) {
        slotASrcRef.current = resolvedHello;
        setSlotASrc(resolvedHello);
      }
      if (slotBSrcRef.current === SANTA_VIDEO_SOURCES.goodbye) {
        slotBSrcRef.current = resolvedGoodbye;
        setSlotBSrc(resolvedGoodbye);
      }
    });

    return () => {
      cancelled = true;
      abortController.abort();
      Object.values(videoBlobUrlsRef.current).forEach((blobUrl) => {
        if (blobUrl) {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch {
            // Ignore revoke errors
          }
        }
      });
      videoBlobUrlsRef.current = {};
      onDemandLoadedStatesRef.current.clear();
    };
  }, []);

  const attachVideoARef = useCallback(
    (el: HTMLVideoElement | null) => {
      videoARef.current = el;
      helloVideoRef.current = el;
      listeningVideoRef.current = el;
    },
    [helloVideoRef, listeningVideoRef]
  );

  const attachVideoBRef = useCallback(
    (el: HTMLVideoElement | null) => {
      videoBRef.current = el;
      talkingVideoRef.current = el;
      goodbyeVideoRef.current = el;
    },
    [goodbyeVideoRef, talkingVideoRef]
  );

  const requestNewCameraStreamIfNeeded = useCallback(() => {
    if (
      !isCallActive ||
      callEndedCalledRef.current ||
      farewellTriggeredRef.current ||
      !onRequestCameraStream
    ) {
      return;
    }
    const now = Date.now();
    if (now - lastCameraRequestAtRef.current < 2500) {
      return;
    }
    lastCameraRequestAtRef.current = now;
    void onRequestCameraStream();
  }, [isCallActive, onRequestCameraStream]);

  // TASK 2.4: Timeout de segurança de 3000ms para pipReady (evita travamento permanente no skeleton)
  useEffect(() => {
    if (!isCallActive || !frontCameraStream) {
      setPipReady(false);
      return;
    }
    setPipReady(false);
    const safetyTimer = window.setTimeout(() => {
      if (mountedRef.current) {
        setPipReady(true);
      }
    }, 3000);
    return () => {
      window.clearTimeout(safetyTimer);
    };
  }, [frontCameraStream, isCallActive]);

  // PIP local: monitora track ended/muted, re-attach + play ao reativar chamada e recuperação de stream morto
  useEffect(() => {
    const camEl = childCamRef.current;

    if (!isCallActive) {
      if (camEl) {
        camEl.srcObject = null;
      }
      setPipReady(false);
      setPipVideoState('waiting');
      setIsPipTrackUnavailable(true);
      return;
    }

    if (!frontCameraStream) {
      if (camEl) {
        camEl.srcObject = null;
      }
      setPipReady(false);
      setPipVideoState('ended');
      setIsPipTrackUnavailable(true);
      return;
    }

    const videoTrack = frontCameraStream.getVideoTracks()[0] || null;
    if (!videoTrack || videoTrack.readyState === 'ended') {
      setPipReady(false);
      setIsPipTrackUnavailable(true);
      setPipVideoState('ended');
      requestNewCameraStreamIfNeeded();
      return;
    }

    setIsPipTrackUnavailable(videoTrack.muted || !videoTrack.enabled);
    setPipVideoState('waiting');

    if (camEl) {
      camEl.srcObject = frontCameraStream;
      if (camEl.readyState >= 2) {
        setPipReady(true);
      }
      camEl.play().catch(() => undefined);
    }

    const handleTrackEnded = () => {
      if (!mountedRef.current) return;
      setPipReady(false);
      setIsPipTrackUnavailable(true);
      setPipVideoState('ended');
      requestNewCameraStreamIfNeeded();
    };

    const handleTrackMute = () => {
      if (!mountedRef.current) return;
      setIsPipTrackUnavailable(true);
    };

    const handleTrackUnmute = () => {
      if (!mountedRef.current) return;
      if (videoTrack.readyState === 'live' && videoTrack.enabled) {
        setIsPipTrackUnavailable(false);
        if (childCamRef.current) {
          childCamRef.current.play().catch(() => undefined);
        }
      }
    };

    videoTrack.addEventListener('ended', handleTrackEnded);
    videoTrack.addEventListener('mute', handleTrackMute);
    videoTrack.addEventListener('unmute', handleTrackUnmute);

    return () => {
      videoTrack.removeEventListener('ended', handleTrackEnded);
      videoTrack.removeEventListener('mute', handleTrackMute);
      videoTrack.removeEventListener('unmute', handleTrackUnmute);
    };
  }, [frontCameraStream, isCallActive, requestNewCameraStreamIfNeeded]);

  // TASK 4.8: Detector de câmera parada (> 5s sem movimento no PiP) -> exibe dica discreta
  useEffect(() => {
    const canSample =
      isCallActive &&
      pipReady &&
      Boolean(frontCameraStream) &&
      !isPipTrackUnavailable &&
      pipVideoState !== 'ended';

    if (!canSample) {
      prevPiPSampleRef.current = null;
      motionlessSecondsRef.current = 0;
      setShowMotionlessHint(false);
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 24;
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    if (!ctx) return;

    const timer = window.setInterval(() => {
      const videoEl = childCamRef.current;
      if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth === 0) {
        return;
      }
      try {
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const prev = prevPiPSampleRef.current;
        if (prev && prev.length === frame.length) {
          let totalDiff = 0;
          const samples = frame.length / 4;
          for (let i = 0; i < frame.length; i += 4) {
            totalDiff +=
              (Math.abs(frame[i] - prev[i]) +
                Math.abs(frame[i + 1] - prev[i + 1]) +
                Math.abs(frame[i + 2] - prev[i + 2])) /
              3;
          }
          const avgDiff = totalDiff / Math.max(1, samples);
          if (avgDiff < 2.2) {
            motionlessSecondsRef.current += 1;
            if (motionlessSecondsRef.current >= 5 && mountedRef.current) {
              setShowMotionlessHint(true);
            }
          } else {
            motionlessSecondsRef.current = 0;
            if (mountedRef.current) {
              setShowMotionlessHint(false);
            }
          }
        }
        prevPiPSampleRef.current = new Uint8ClampedArray(frame);
      } catch {
        // Ignore cross-origin/frame read error
      }
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [frontCameraStream, isCallActive, isPipTrackUnavailable, pipReady, pipVideoState]);

  const showTemporaryNotice = useCallback((message: string, durationMs = 2400) => {
    if (!mountedRef.current) return;
    if (statusNoticeTimeoutRef.current !== null) {
      window.clearTimeout(statusNoticeTimeoutRef.current);
      statusNoticeTimeoutRef.current = null;
    }
    setStatusNotice(message);
    if (durationMs > 0) {
      statusNoticeTimeoutRef.current = window.setTimeout(() => {
        statusNoticeTimeoutRef.current = null;
        if (mountedRef.current) {
          setStatusNotice(null);
        }
      }, durationMs);
    }
  }, []);

  const clearStatusNotice = useCallback(() => {
    if (statusNoticeTimeoutRef.current !== null) {
      window.clearTimeout(statusNoticeTimeoutRef.current);
      statusNoticeTimeoutRef.current = null;
    }
    if (mountedRef.current) {
      setStatusNotice(null);
    }
  }, []);

  const setAudioPlayingState = useCallback((playing: boolean) => {
    if (!playing && isAudioPlayingRef.current) {
      lastSantaAudioEndedAtMsRef.current = Date.now();
    }
    isAudioPlayingRef.current = playing;
    if (mountedRef.current) {
      setIsAudioPlaying(playing);
    }
  }, []);

  const resetSpeechGate = useCallback(() => {
    speechEmaRef.current = 0;
    lastAboveThresholdAtRef.current = 0;
    isGateTalkingRef.current = false;
  }, []);

  const clearSpeechNoResultTimers = useCallback(() => {
    if (speechNoResultTimeoutRef.current !== null) {
      window.clearTimeout(speechNoResultTimeoutRef.current);
      speechNoResultTimeoutRef.current = null;
    }
    if (speakCloserHintTimeoutRef.current !== null) {
      window.clearTimeout(speakCloserHintTimeoutRef.current);
      speakCloserHintTimeoutRef.current = null;
    }
    if (mountedRef.current) {
      setShowSpeakCloserHint(false);
    }
  }, []);

  const stopSpeechRecognition = useCallback(() => {
    if (speechRestartTimeoutRef.current !== null) {
      window.clearTimeout(speechRestartTimeoutRef.current);
      speechRestartTimeoutRef.current = null;
    }
    if (speechNoResultTimeoutRef.current !== null) {
      window.clearTimeout(speechNoResultTimeoutRef.current);
      speechNoResultTimeoutRef.current = null;
    }
    if (holdStopTimeoutRef.current !== null) {
      window.clearTimeout(holdStopTimeoutRef.current);
      holdStopTimeoutRef.current = null;
    }
    if (holdMaxDurationTimeoutRef.current !== null) {
      window.clearTimeout(holdMaxDurationTimeoutRef.current);
      holdMaxDurationTimeoutRef.current = null;
    }
    recognitionModeRef.current = null;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onresult = null;
        recognitionRef.current.onerror = null;
        recognitionRef.current.onend = null;
        recognitionRef.current.abort();
      } catch {
        // Ignore
      }
      recognitionRef.current = null;
    }
    if (mountedRef.current) {
      setIsSpeechListening(false);
    }
  }, []);

  const stopMediaRecorderIfActive = useCallback((discard: boolean) => {
    if (holdMaxDurationTimeoutRef.current !== null) {
      window.clearTimeout(holdMaxDurationTimeoutRef.current);
      holdMaxDurationTimeoutRef.current = null;
    }
    discardRecordingRef.current = discard;
    isHoldingMicRef.current = false;
    pendingMicReleaseRef.current = false;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
    if (mountedRef.current) {
      setIsHoldingMic(false);
    }
  }, []);

  const clearListeningIdleCapTimeout = useCallback(() => {
    if (listeningIdleCapTimeoutRef.current !== null) {
      window.clearTimeout(listeningIdleCapTimeoutRef.current);
      listeningIdleCapTimeoutRef.current = null;
    }
  }, []);

  const schedulePostAudioListeningToIdle = useCallback(() => {
    clearListeningIdleCapTimeout();
    listeningIdleCapTimeoutRef.current = window.setTimeout(() => {
      listeningIdleCapTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        farewellTriggeredRef.current ||
        callEndedCalledRef.current ||
        callPhaseRef.current !== 'conversation' ||
        isAudioPlayingRef.current ||
        isHoldingMicRef.current ||
        isSendingReplyRef.current
      ) {
        return;
      }
      // Gate de boca: o clipe 'talking' (boca mexendo) só aparece com áudio saindo.
      // Nas pausas mantemos 'listening' e, para o Papai Noel não ficar em silêncio,
      // ele continua falando naturalmente: Ato 2 (elogio+conselho) se ainda não falou,
      // ou uma retomada curta do banco (reply_fallback) nos planos interativos.
      setVideoState('listening');
      if (!bridgeTriggeredRef.current && config.planId !== '15s') {
        triggerBridgePhaseRef.current();
      } else if (plan.interactive) {
        playConversationIdleNudgeRef.current();
      }
    }, listeningIdleCapMs);
  }, [clearListeningIdleCapTimeout, config.planId, listeningIdleCapMs, plan.interactive]);

  const awaitHelloVideoPlay = useCallback(async () => {
    if (helloVideoFailedRef.current) return;
    const activeEl = activeBufferRef.current === 'A' ? videoARef.current : videoBRef.current;
    if (!activeEl) return;
    // Zero tela preta: só libera o greeting depois do 1º frame decodificado (readyState >= 3)
    await waitForVideoCanPlay(activeEl);
    try {
      activeEl.currentTime = 0;
    } catch {
      // Ignore seek errors before ready
    }
    try {
      await Promise.race([
        activeEl.play().catch(() => undefined),
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, 450);
        }),
      ]);
    } catch {
      // Ignore play race failures
    }
    // Âncora t=0 do clipe hello: base para o greeting (0,4s) e a troca para talking (5,8s)
    if (helloStartedAtMsRef.current === 0) {
      helloStartedAtMsRef.current = Date.now();
    }
  }, []);

  const cleanupAllDevices = useCallback(() => {
    if (countdownIntervalRef.current !== null) {
      window.clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    if (safetyEndTimeoutRef.current !== null) {
      window.clearTimeout(safetyEndTimeoutRef.current);
      safetyEndTimeoutRef.current = null;
    }
    if (farewellPostEndTimeoutRef.current !== null) {
      window.clearTimeout(farewellPostEndTimeoutRef.current);
      farewellPostEndTimeoutRef.current = null;
    }
    if (helloTimeoutRef.current !== null) {
      window.clearTimeout(helloTimeoutRef.current);
      helloTimeoutRef.current = null;
    }
    clearListeningIdleCapTimeout();
    if (greetingFallbackTimeoutRef.current !== null) {
      window.clearTimeout(greetingFallbackTimeoutRef.current);
      greetingFallbackTimeoutRef.current = null;
    }
    if (bgGreetingRetryTimeoutRef.current !== null) {
      window.clearTimeout(bgGreetingRetryTimeoutRef.current);
      bgGreetingRetryTimeoutRef.current = null;
    }
    if (statusNoticeTimeoutRef.current !== null) {
      window.clearTimeout(statusNoticeTimeoutRef.current);
      statusNoticeTimeoutRef.current = null;
    }
    if (silentFarewellTimeoutRef.current !== null) {
      window.clearTimeout(silentFarewellTimeoutRef.current);
      silentFarewellTimeoutRef.current = null;
    }
    if (genericGreetingAbortRef.current) {
      try {
        genericGreetingAbortRef.current.abort();
      } catch {
        // Ignore
      }
      genericGreetingAbortRef.current = null;
    }
    if (speechRestartTimeoutRef.current !== null) {
      window.clearTimeout(speechRestartTimeoutRef.current);
      speechRestartTimeoutRef.current = null;
    }
    clearSpeechNoResultTimers();
    speechSixSecRetryCountRef.current = 0;
    suppressSpeechAutoEndRef.current = false;
    if (micLevelAnimRef.current !== null) {
      window.cancelAnimationFrame(micLevelAnimRef.current);
      micLevelAnimRef.current = null;
    }
    if (micAnalyserCleanupRef.current) {
      micAnalyserCleanupRef.current();
      micAnalyserCleanupRef.current = null;
    }
    if (holdStopTimeoutRef.current !== null) {
      window.clearTimeout(holdStopTimeoutRef.current);
      holdStopTimeoutRef.current = null;
    }
    if (holdMaxDurationTimeoutRef.current !== null) {
      window.clearTimeout(holdMaxDurationTimeoutRef.current);
      holdMaxDurationTimeoutRef.current = null;
    }
    if (replyAbortTimeoutRef.current !== null) {
      window.clearTimeout(replyAbortTimeoutRef.current);
      replyAbortTimeoutRef.current = null;
    }
    if (replyThinkingCapTimeoutRef.current !== null) {
      window.clearTimeout(replyThinkingCapTimeoutRef.current);
      replyThinkingCapTimeoutRef.current = null;
    }
    if (replyAbortControllerRef.current) {
      try {
        replyAbortControllerRef.current.abort();
      } catch {
        // Ignore
      }
      replyAbortControllerRef.current = null;
    }
    if (silentRetryAbortRef.current) {
      try {
        silentRetryAbortRef.current.abort();
      } catch {
        // Ignore
      }
      silentRetryAbortRef.current = null;
    }
    if (farewellAbortTimeoutRef.current !== null) {
      window.clearTimeout(farewellAbortTimeoutRef.current);
      farewellAbortTimeoutRef.current = null;
    }
    if (farewellAbortControllerRef.current) {
      try {
        farewellAbortControllerRef.current.abort();
      } catch {
        // Ignore
      }
      farewellAbortControllerRef.current = null;
    }

    hasFirstAudioPlayedRef.current = false;
    act1AudioEndedRef.current = false;
    act1AudioEndedAtMsRef.current = 0;
    act1AudioStartedAtMsRef.current = 0;
    act1DurationMsRef.current = 0;
    act2AudioEndedRef.current = false;
    act2AudioEndedAtMsRef.current = 0;
    act2AudioStartedAtMsRef.current = 0;
    act2DurationMsRef.current = 0;
    conversationNudgeCountRef.current = 0;
    conversationNudgeIdxRef.current = 0;
    if (mountedRef.current) {
      setHasFirstAudioPlayed(false);
      setFarewellAudioEnded(false);
      setIsFarewellFrozen(false);
      setPostFarewellListening(false);
      setMicLevel(0);
    }
    setAudioPlayingState(false);
    helloStartedAtMsRef.current = 0;
    callStartCommittedRef.current = false;
    postFarewellListeningRef.current = false;
    lastSantaAudioEndedAtMsRef.current = 0;
    resetSpeechGate();
    isSendingReplyRef.current = false;
    stopSpeechRecognition();
    stopMediaRecorderIfActive(true);
    stopCurrentSantaVoice();

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
  }, [
    clearListeningIdleCapTimeout,
    clearSpeechNoResultTimers,
    resetSpeechGate,
    setAudioPlayingState,
    stopMediaRecorderIfActive,
    stopSpeechRecognition,
  ]);

  const finishCallSafely = useCallback(() => {
    if (callEndedCalledRef.current || !mountedRef.current) return;
    callEndedCalledRef.current = true;
    callPhaseRef.current = 'ending';
    setCallPhase('ending');
    pushSyncLog('call-end', plan.id);
    cleanupAllDevices();
    onCallEnded();
  }, [cleanupAllDevices, onCallEnded, plan.id]);

  const scheduleAutoSpeechListening = useCallback(() => {
    if (
      !plan.interactive ||
      farewellTriggeredRef.current ||
      callPhaseRef.current === 'farewell' ||
      callPhaseRef.current === 'ending' ||
      timeLeftRef.current <= farewellThresholdSeconds
    ) {
      return;
    }
    if (speechRestartTimeoutRef.current !== null) {
      window.clearTimeout(speechRestartTimeoutRef.current);
    }
    speechRestartTimeoutRef.current = window.setTimeout(() => {
      speechRestartTimeoutRef.current = null;
      if (
        mountedRef.current &&
        !farewellTriggeredRef.current &&
        callPhaseRef.current !== 'farewell' &&
        callPhaseRef.current !== 'ending' &&
        !isHoldingMicRef.current &&
        !isSendingReplyRef.current &&
        !isAudioPlayingRef.current &&
        timeLeftRef.current > farewellThresholdSeconds
      ) {
        startWebSpeechListeningRef.current();
      }
    }, 180);
  }, [farewellThresholdSeconds, plan.interactive]);

  // TASK 5.3: Guarded state setter — once in farewell/ending, NEVER leave santa-goodbye.mp4
  const updateVideoStateSafe = useCallback((next: SantaVideoState) => {
    if (
      (farewellTriggeredRef.current ||
        callPhaseRef.current === 'farewell' ||
        callPhaseRef.current === 'ending') &&
      next !== 'goodbye'
    ) {
      return;
    }
    setVideoState(next);
  }, []);

  const freezeFarewellLastFrame = useCallback(() => {
    farewellAudioFinishedRef.current = true;
    if (mountedRef.current) {
      setFarewellAudioEnded(true);
      setIsFarewellFrozen(true);
    }
    [videoARef.current, videoBRef.current].forEach((el) => {
      if (!el) return;
      el.loop = false;
      try {
        el.pause();
        if (Number.isFinite(el.duration) && el.duration > 0.1) {
          el.currentTime = Math.max(0, el.duration - 0.04);
        }
      } catch {
        // Ignore seek/pause failures before metadata
      }
    });
  }, []);

  // Fim sem congelamento: depois do farewell (postFarewellListening) o clipe vira
  // 'listening' em movimento por ~0,8s, sobrepondo o travamento em 'goodbye'.
  const effectiveVideoState: SantaVideoState =
    postFarewellListening && callPhase !== 'ending'
      ? 'listening'
      : farewellTriggeredRef.current || callPhase === 'farewell' || callPhase === 'ending'
        ? 'goodbye'
        : videoState === 'hello' && helloVideoFailed
          ? 'talking'
          : videoState;
  const resolvedHelloSrc = videoBlobUrlsRef.current.hello || SANTA_VIDEO_SOURCES.hello;
  const resolvedGoodbyeSrc = videoBlobUrlsRef.current.goodbye || SANTA_VIDEO_SOURCES.goodbye;
  const desiredVideoSrc =
    effectiveVideoState === 'hello'
      ? resolvedHelloSrc
      : effectiveVideoState === 'goodbye'
        ? resolvedGoodbyeSrc
        : videoBlobUrlsRef.current[effectiveVideoState] || SANTA_VIDEO_SOURCES[effectiveVideoState];

  // Carrega talking/listening apenas sob demanda quando entram em cena pela primeira vez
  useEffect(() => {
    if (!isCallActive) return;
    if (effectiveVideoState === 'talking' || effectiveVideoState === 'listening') {
      onDemandLoadedStatesRef.current.add(effectiveVideoState);
    }
  }, [effectiveVideoState, isCallActive]);

  // Log de sincronia: registra cada troca de clipe (hello/talking/listening/goodbye).
  useEffect(() => {
    if (!isCallActive) return;
    pushSyncLog('clip', effectiveVideoState);
  }, [effectiveVideoState, isCallActive]);

  // TASK T5: Self-crossfade suave de 300ms no loop do próprio clipe (evita salto seco no fim do loop)
  const triggerLoopSelfCrossfade = useCallback(
    (sourceUrl: string) => {
      if (!isCallActive || isFarewellFrozen || !mountedRef.current) return;
      // Farewell = 1 único clipe: nunca reinicia (loop) o aceno de despedida; ao acabar o clipe
      // o vídeo segura o último frame até o onEnd do áudio.
      if (
        farewellTriggeredRef.current ||
        callPhaseRef.current === 'farewell' ||
        callPhaseRef.current === 'ending'
      ) {
        return;
      }
      const now = Date.now();
      if (now - lastLoopSwapAtRef.current < 800) return;
      lastLoopSwapAtRef.current = now;

      const currentBuf = activeBufferRef.current;
      const nextBuf: 'A' | 'B' = currentBuf === 'A' ? 'B' : 'A';
      const token = ++transitionTokenRef.current;
      setTransitionDurationMs(300);

      if (nextBuf === 'A') {
        slotASrcRef.current = sourceUrl;
        setSlotASrc(sourceUrl);
      } else {
        slotBSrcRef.current = sourceUrl;
        setSlotBSrc(sourceUrl);
      }

      const targetRate = effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;
      window.requestAnimationFrame(() => {
        if (!mountedRef.current || transitionTokenRef.current !== token || isFarewellFrozen) return;
        const nextEl = nextBuf === 'A' ? videoARef.current : videoBRef.current;
        if (!nextEl) return;
        try {
          nextEl.currentTime = 0;
        } catch {
          // Ignore seek error before ready
        }
        nextEl.playbackRate = targetRate;
        nextEl.play().catch(() => undefined);
        activeBufferRef.current = nextBuf;
        setActiveBuffer(nextBuf);
      });
    },
    [effectiveVideoState, isCallActive, isFarewellFrozen]
  );

  // TASK 2.5, 5.6 & T5: Controlador de crossfade A/B de 400ms com scale 1.03->1.0 sem afetar o áudio
  useEffect(() => {
    if (!isCallActive) {
      transitionTokenRef.current += 1;
      activeBufferRef.current = 'A';
      setActiveBuffer('A');
      setTransitionDurationMs(400);
      slotASrcRef.current = resolvedHelloSrc;
      slotBSrcRef.current = resolvedGoodbyeSrc;
      setSlotASrc(resolvedHelloSrc);
      setSlotBSrc(resolvedGoodbyeSrc);
      return;
    }

    if (isFarewellFrozen && effectiveVideoState === 'goodbye') {
      return;
    }

    const currentBuf = activeBufferRef.current;
    const currentSrc = currentBuf === 'A' ? slotASrcRef.current : slotBSrcRef.current;
    const currentEl = currentBuf === 'A' ? videoARef.current : videoBRef.current;
    const targetRate = effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;

    if (currentSrc === desiredVideoSrc) {
      if (currentEl && !isFarewellFrozen) {
        currentEl.playbackRate = targetRate;
        currentEl.play().catch(() => undefined);
      }
      return;
    }

    const nextBuf: 'A' | 'B' = currentBuf === 'A' ? 'B' : 'A';
    const token = ++transitionTokenRef.current;
    // Entrada no goodbye usa o fade de 250ms; demais trocas mantêm o crossfade de 400ms
    setTransitionDurationMs(effectiveVideoState === 'goodbye' ? FAREWELL_FADE_MS : 400);

    if (nextBuf === 'A') {
      slotASrcRef.current = desiredVideoSrc;
      setSlotASrc(desiredVideoSrc);
    } else {
      slotBSrcRef.current = desiredVideoSrc;
      setSlotBSrc(desiredVideoSrc);
    }

    let safetyTimer: number | null = null;
    let rafId: number | null = null;
    let cleanedUp = false;
    let boundEl: HTMLVideoElement | null = null;

    const commitSwap = () => {
      if (cleanedUp || !mountedRef.current || transitionTokenRef.current !== token) {
        return;
      }
      cleanedUp = true;
      if (safetyTimer !== null) {
        window.clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      const nextEl = nextBuf === 'A' ? videoARef.current : videoBRef.current;
      if (nextEl && !isFarewellFrozen) {
        nextEl.playbackRate = targetRate;
        nextEl.play().catch(() => undefined);
      }
      activeBufferRef.current = nextBuf;
      setActiveBuffer(nextBuf);
    };

    const handleReady = () => {
      commitSwap();
    };

    rafId = window.requestAnimationFrame(() => {
      if (cleanedUp || transitionTokenRef.current !== token) return;
      const nextEl = nextBuf === 'A' ? videoARef.current : videoBRef.current;
      if (!nextEl) {
        commitSwap();
        return;
      }
      boundEl = nextEl;
      nextEl.playbackRate = targetRate;
      if (
        effectiveVideoState === 'hello' ||
        effectiveVideoState === 'goodbye' ||
        postFarewellListeningRef.current
      ) {
        try {
          nextEl.currentTime = 0;
        } catch {
          // Ignore seek errors before metadata
        }
      }
      if (!isFarewellFrozen) {
        nextEl.play().catch(() => undefined);
      }

      if (nextEl.readyState >= 2) {
        commitSwap();
        return;
      }

      nextEl.addEventListener('loadeddata', handleReady, {once: true});
      nextEl.addEventListener('canplay', handleReady, {once: true});
      safetyTimer = window.setTimeout(commitSwap, 160);
    });

    return () => {
      cleanedUp = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (safetyTimer !== null) window.clearTimeout(safetyTimer);
      if (boundEl) {
        boundEl.removeEventListener('loadeddata', handleReady);
        boundEl.removeEventListener('canplay', handleReady);
      }
    };
  }, [desiredVideoSrc, effectiveVideoState, isCallActive, isFarewellFrozen, resolvedGoodbyeSrc, resolvedHelloSrc]);

  useEffect(() => {
    const activeEl = activeBuffer === 'A' ? videoARef.current : videoBRef.current;
    if (!activeEl) return;
    activeEl.playbackRate = effectiveVideoState === 'talking' && isAudioPlaying ? 1.05 : 1.0;
  }, [activeBuffer, effectiveVideoState, isAudioPlaying]);

  /**
   * Gate com memória (EMA + histerese + hold de 400ms):
   * - EMA = EMA * 0.7 + vol * 0.3
   * - Entra em 'talking' se EMA > 0.08
   * - Só volta para 'listening' se EMA < 0.03 E o último valor > 0.08 foi há > 400ms
   */
  const syncConversationVideoByVolume = useCallback(
    (vol: number) => {
      const now = performance.now();
      const ema =
        speechEmaRef.current * SPEECH_EMA_PREV_WEIGHT + vol * SPEECH_EMA_CURR_WEIGHT;
      speechEmaRef.current = ema;

      if (ema > SPEECH_ENTER_TALKING_THRESHOLD) {
        lastAboveThresholdAtRef.current = now;
        isGateTalkingRef.current = true;
      } else if (
        ema < SPEECH_EXIT_LISTENING_THRESHOLD &&
        now - lastAboveThresholdAtRef.current > SPEECH_HOLD_MS
      ) {
        isGateTalkingRef.current = false;
      }

      if (
        !mountedRef.current ||
        farewellTriggeredRef.current ||
        callPhaseRef.current !== 'conversation'
      ) {
        return;
      }

      updateVideoStateSafe(isGateTalkingRef.current ? 'talking' : 'listening');
    },
    [updateVideoStateSafe]
  );

  // Boca guiada pelo SOM REAL: o audioEngine analisa o AudioBuffer (RMS em janelas de
  // 20ms) e avisa quando abrir/fechar a boca, agendado pelos tempos do audioCtx.
  const handleSantaMouthChange = useCallback(
    (talking: boolean) => {
      isGateTalkingRef.current = talking;
      if (
        !mountedRef.current ||
        farewellTriggeredRef.current ||
        callPhaseRef.current !== 'conversation'
      ) {
        return;
      }
      updateVideoStateSafe(talking ? 'talking' : 'listening');
    },
    [updateVideoStateSafe]
  );

  useEffect(() => {
    setSantaMouthListener(handleSantaMouthChange);
    return () => {
      setSantaMouthListener(null);
    };
  }, [handleSantaMouthChange]);

  const beginHelloPhase = useCallback(() => {
    if (
      helloStartedRef.current ||
      !mountedRef.current ||
      callEndedCalledRef.current ||
      farewellTriggeredRef.current
    ) {
      return;
    }
    helloStartedRef.current = true;

    if (helloTimeoutRef.current !== null) {
      window.clearTimeout(helloTimeoutRef.current);
      helloTimeoutRef.current = null;
    }

    callPhaseRef.current = 'hello';
    setCallPhase('hello');
    setVideoState('hello');
    if (helloStartedAtMsRef.current === 0) {
      helloStartedAtMsRef.current = Date.now();
    }

    // TASK 4.3: clip hello (aceno de 5,04 s) fica em loop (self-crossfade) durante TODO o greeting.
    // Sai do hello no onEnd do áudio do Ato 1 ou, no máximo, aos 5,8s (HELLO_TO_TALKING_MS)
    // contados do início do clipe hello - nunca em um tempo fixo menor que corte o aceno no meio.
    const elapsedSinceHelloMs = Date.now() - helloStartedAtMsRef.current;
    const helloToTalkingDelayMs = Math.max(0, HELLO_TO_TALKING_MS - elapsedSinceHelloMs);
    helloTimeoutRef.current = window.setTimeout(() => {
      helloTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        farewellTriggeredRef.current ||
        callEndedCalledRef.current ||
        callPhaseRef.current === 'farewell' ||
        callPhaseRef.current === 'ending'
      ) {
        return;
      }
      callPhaseRef.current = 'conversation';
      setCallPhase('conversation');
      if (isAudioPlayingRef.current) {
        updateVideoStateSafe('talking');
      } else {
        updateVideoStateSafe('listening');
        schedulePostAudioListeningToIdle();
      }
    }, helloToTalkingDelayMs);
  }, [schedulePostAudioListeningToIdle, setVideoState, updateVideoStateSafe]);

  const triggerBridgePhase = useCallback(async () => {
    if (
      bridgeTriggeredRef.current ||
      farewellTriggeredRef.current ||
      !mountedRef.current ||
      callEndedCalledRef.current ||
      config.planId === '15s'
    ) {
      return;
    }
    bridgeTriggeredRef.current = true;
    act2AudioEndedRef.current = false;
    act2AudioEndedAtMsRef.current = 0;
    act2AudioStartedAtMsRef.current = Date.now();
    act2DurationMsRef.current = 0;

    if (helloTimeoutRef.current !== null) {
      window.clearTimeout(helloTimeoutRef.current);
      helloTimeoutRef.current = null;
    }
    if (callPhaseRef.current === 'hello' || callPhaseRef.current === 'waiting-greeting') {
      callPhaseRef.current = 'conversation';
      setCallPhase('conversation');
    }

    const currentPrepared = preparedMediaRef.current;
    const bridgeText = (currentPrepared?.bridgeText || '').trim();
    let bridgeAudioBase64 = currentPrepared?.bridgeAudioBase64 ?? null;
    let bridgeAudioMimeType = currentPrepared?.bridgeAudioMimeType ?? null;

    if (!bridgeAudioBase64) {
      const bankFallback = await fetchStaticBankClip([
        {url: '/audio/bank/ponte_generica.wav', mimeType: 'audio/wav'},
        {url: '/audio/bank/ponte_generica.mp3', mimeType: 'audio/mpeg'},
      ]);
      if (bankFallback) {
        bridgeAudioBase64 = bankFallback.audioBase64;
        bridgeAudioMimeType = bankFallback.audioMimeType;
      } else {
        bridgeAudioBase64 = buildSoftChimeWavBase64(1.4);
        bridgeAudioMimeType = 'audio/wav';
      }
    }

    if (farewellTriggeredRef.current || !mountedRef.current || callEndedCalledRef.current) {
      return;
    }

    if (bridgeText) {
      historyRef.current.push({role: 'santa', text: bridgeText});
    }

    clearStatusNotice();
    await playSantaAudio({
      audioBase64: bridgeAudioBase64,
      audioMimeType: bridgeAudioMimeType,
      fallbackText: '',
      useBrowserFallback: false,
      disableBrowserFallback: true,
      queueIfPlaying: true,
      onStart: (meta) => {
        if (farewellTriggeredRef.current || !mountedRef.current) return;
        pushSyncLog('audio-start', `bridge:${meta?.durationMs ?? 0}`);
        act2AudioStartedAtMsRef.current = Date.now();
        act2DurationMsRef.current = meta?.durationMs ?? 0;
        clearListeningIdleCapTimeout();
        clearSpeechNoResultTimers();
        speechSixSecRetryCountRef.current = 0;
        setAudioPlayingState(true);
        lastAboveThresholdAtRef.current = performance.now();
        isGateTalkingRef.current = true;
        if (callPhaseRef.current === 'conversation') {
          updateVideoStateSafe('talking');
        }
      },
      onAudioVolume: syncConversationVideoByVolume,
      onEnd: () => {
        act2AudioEndedRef.current = true;
        act2AudioEndedAtMsRef.current = Date.now();
        pushSyncLog('audio-end', 'bridge');
        setAudioPlayingState(false);
        resetSpeechGate();
        if (
          !farewellTriggeredRef.current &&
          callPhaseRef.current !== 'farewell' &&
          callPhaseRef.current !== 'ending' &&
          mountedRef.current
        ) {
          if (callPhaseRef.current === 'conversation') {
            updateVideoStateSafe('listening');
            schedulePostAudioListeningToIdle();
          }
          scheduleAutoSpeechListening();
        }
      },
    });
  }, [
    clearListeningIdleCapTimeout,
    clearSpeechNoResultTimers,
    clearStatusNotice,
    config.planId,
    resetSpeechGate,
    scheduleAutoSpeechListening,
    schedulePostAudioListeningToIdle,
    setAudioPlayingState,
    syncConversationVideoByVolume,
    updateVideoStateSafe,
  ]);

  // Mantém o ref sempre atualizado para o gate de escuta poder disparar o Ato 2 (bridge).
  useEffect(() => {
    triggerBridgePhaseRef.current = () => {
      void triggerBridgePhase();
    };
  }, [triggerBridgePhase]);

  const triggerFarewellPhase = useCallback(async () => {
    clearListeningIdleCapTimeout();
    clearSpeechNoResultTimers();
    // TASK 5.3: Ao entrar em 'farewell', travar vídeo em santa-goodbye.mp4 até fim da chamada
    setVideoState('goodbye');

    // TASK 5.1 & T2: o gate do relógio já espera a fala terminar; este fade-out de 250ms só age
    // no caso raro do teto de segurança (nunca corta palavra no fluxo normal)
    await stopSantaAudioWithFade(FAREWELL_FADE_MS);
    setAudioPlayingState(false);
    resetSpeechGate();

    if (!mountedRef.current || callEndedCalledRef.current) return;

    const currentPrepared = preparedMediaRef.current;
    const farewellText =
      currentPrepared?.farewellText || getFallbackFarewell(config.farewellType, config.childName);

    let farewellAudioBase64: string | null = currentPrepared?.farewellAudioBase64 ?? null;
    let farewellAudioMimeType: string | null = currentPrepared?.farewellAudioMimeType ?? null;
    let farewellVoiceSource =
      currentPrepared?.farewellVoiceSource ||
      (farewellAudioBase64 ? 'gemini-tts-preloaded' : 'none');

    // Fallback para /api/santa/farewell apenas se não veio pré-carregado
    if (!farewellAudioBase64) {
      const controller = new AbortController();
      farewellAbortControllerRef.current = controller;
      farewellAbortTimeoutRef.current = window.setTimeout(() => {
        controller.abort();
      }, 4500);

      try {
        const res = await fetch('/api/santa/farewell', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(entitlementToken ? {Authorization: `Bearer ${entitlementToken}`} : {}),
          },
          signal: controller.signal,
          body: JSON.stringify({
            planId: config.planId,
            childName: config.childName,
            farewellType: config.farewellType,
            farewellText,
            ...(entitlementToken ? {token: entitlementToken} : {}),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            farewellAudioBase64?: string | null;
            farewellAudioMimeType?: string | null;
            voiceSource?: string;
          };
          farewellAudioBase64 = data.farewellAudioBase64 || null;
          farewellAudioMimeType = data.farewellAudioMimeType || null;
          farewellVoiceSource =
            data.voiceSource || (farewellAudioBase64 ? 'gemini-tts' : 'none');
        }
      } catch {
        // Segue para banco estático
      } finally {
        if (farewellAbortTimeoutRef.current !== null) {
          window.clearTimeout(farewellAbortTimeoutRef.current);
          farewellAbortTimeoutRef.current = null;
        }
        if (farewellAbortControllerRef.current === controller) {
          farewellAbortControllerRef.current = null;
        }
      }
    }

    // TASK T3: Fallback de despedida aceita despedida_generica OU mamae/duendes/renas/carta
    if (!farewellAudioBase64) {
      const bankFallback = await fetchStaticBankClip([
        {url: `/audio/bank/despedida_${config.farewellType}.wav`, mimeType: 'audio/wav'},
        {url: `/audio/bank/despedida_${config.farewellType}.mp3`, mimeType: 'audio/mpeg'},
        {url: '/audio/bank/despedida_generica.wav', mimeType: 'audio/wav'},
        {url: '/audio/bank/despedida_generica.mp3', mimeType: 'audio/mpeg'},
      ]);
      if (bankFallback) {
        farewellAudioBase64 = bankFallback.audioBase64;
        farewellAudioMimeType = bankFallback.audioMimeType;
        farewellVoiceSource = 'audio-bank';
      } else {
        farewellAudioBase64 = buildSoftChimeWavBase64(1.6);
        farewellAudioMimeType = 'audio/wav';
        farewellVoiceSource = 'chime-fallback';
      }
    }

    console.info(
      `[VideoCallScreen] Farewell voiceSource: ${farewellVoiceSource} (mime=${farewellAudioMimeType || 'none'}, preloaded=${Boolean(currentPrepared?.farewellAudioBase64)})`
    );

    if (!mountedRef.current || callEndedCalledRef.current) return;

    const completeFarewellOnEnd = () => {
      if (!mountedRef.current || callEndedCalledRef.current) return;
      setAudioPlayingState(false);
      if (safetyEndTimeoutRef.current !== null) {
        window.clearTimeout(safetyEndTimeoutRef.current);
        safetyEndTimeoutRef.current = null;
      }
      // Fim sem congelamento: NÃO pausa o último frame. Após o farewell, volta para
      // 'listening' em movimento por POST_FAREWELL_LISTENING_MS (0,8s) e só então
      // encerra (call-end). O badge "Feliz Natal!" continua aparecendo.
      farewellAudioFinishedRef.current = true;
      postFarewellListeningRef.current = true;
      if (mountedRef.current) {
        setFarewellAudioEnded(true);
        setPostFarewellListening(true);
        setIsFarewellFrozen(false);
      }
      if (farewellPostEndTimeoutRef.current !== null) {
        window.clearTimeout(farewellPostEndTimeoutRef.current);
      }
      // Encerra após o curto trecho de 'listening' em movimento (sem frame congelado)
      farewellPostEndTimeoutRef.current = window.setTimeout(() => {
        farewellPostEndTimeoutRef.current = null;
        finishCallSafely();
      }, POST_FAREWELL_LISTENING_MS);
    };

    // Segurança máxima se algum navegador mobile não disparar onEnd da despedida
    // (reajustada para duração real + folga assim que o áudio inicia)
    const armFarewellSafetyTimeout = (ms: number) => {
      if (safetyEndTimeoutRef.current !== null) {
        window.clearTimeout(safetyEndTimeoutRef.current);
      }
      safetyEndTimeoutRef.current = window.setTimeout(() => {
        safetyEndTimeoutRef.current = null;
        completeFarewellOnEnd();
      }, ms);
    };
    armFarewellSafetyTimeout(10500);

    clearStatusNotice();
    await playSantaAudio({
      audioBase64: farewellAudioBase64,
      audioMimeType: farewellAudioMimeType,
      fallbackText: '',
      useBrowserFallback: false,
      disableBrowserFallback: true,
      queueIfPlaying: true,
      onStart: (meta) => {
        setVideoState('goodbye');
        setAudioPlayingState(true);
        pushSyncLog('audio-start', `farewell:${meta?.durationMs ?? 0}`);
        if (meta?.durationMs && meta.durationMs > 0) {
          armFarewellSafetyTimeout(Math.max(10500, meta.durationMs + 2500));
        }
      },
      onEnd: () => {
        pushSyncLog('audio-end', 'farewell');
        completeFarewellOnEnd();
      },
    });
  }, [
    clearListeningIdleCapTimeout,
    clearSpeechNoResultTimers,
    clearStatusNotice,
    config.childName,
    config.farewellType,
    config.planId,
    entitlementToken,
    finishCallSafely,
    freezeFarewellLastFrame,
    resetSpeechGate,
    setAudioPlayingState,
  ]);

  const sendChildTurnToGemini = useCallback(
    async (payload: {childText?: string; audioBase64?: string; audioMimeType?: string}) => {
      const isCallInterrupted = () =>
        farewellTriggeredRef.current ||
        callPhaseRef.current === 'farewell' ||
        callPhaseRef.current === 'ending' ||
        !mountedRef.current ||
        callEndedCalledRef.current;

      if (isCallInterrupted() || isSendingReplyRef.current) {
        return;
      }
      hasInteractiveTurnRef.current = true;
      isSendingReplyRef.current = true;
      setIsSendingReply(true);
      conversationNudgeCountRef.current = 0;
      clearListeningIdleCapTimeout();
      clearSpeechNoResultTimers();

      const turnSeq = ++replyTurnSeqRef.current;
      let turnHandledByFallback = false;

      const triggerLocalReplyFallback = async (allowSilentRetry: boolean) => {
        if (turnHandledByFallback || isCallInterrupted()) return;
        turnHandledByFallback = true;

        if (replyThinkingCapTimeoutRef.current !== null) {
          window.clearTimeout(replyThinkingCapTimeoutRef.current);
          replyThinkingCapTimeoutRef.current = null;
        }
        isSendingReplyRef.current = false;
        if (mountedRef.current) {
          setIsSendingReply(false);
        }

        // TASK T3: Replies de fallback vêm SEMPRE do BANCO em disco (reply_fallback_1 / reply_fallback_2 alternados)
        const primarySlot = (genericReplyIdxRef.current % 2) + 1;
        const secondarySlot = primarySlot === 1 ? 2 : 1;
        genericReplyIdxRef.current += 1;

        const fallbackPhrase = pickLocalReplyFallback(config.childName, turnSeq);
        historyRef.current.push({role: 'santa', text: fallbackPhrase});

        let selectedClip: {audioBase64: string; audioMimeType: string} | null = null;
        const bankClip = await fetchStaticBankClip([
          {url: `/audio/bank/reply_fallback_${primarySlot}.wav`, mimeType: 'audio/wav'},
          {url: `/audio/bank/reply_fallback_${secondarySlot}.wav`, mimeType: 'audio/wav'},
          {url: '/audio/bank/resposta_generica.wav', mimeType: 'audio/wav'},
          {url: '/audio/bank/resposta_generica.mp3', mimeType: 'audio/mpeg'},
          {url: '/audio/bank/ponte_generica.wav', mimeType: 'audio/wav'},
          {url: '/audio/bank/ponte_generica.mp3', mimeType: 'audio/mpeg'},
        ]);
        if (bankClip) {
          selectedClip = {
            audioBase64: bankClip.audioBase64,
            audioMimeType: bankClip.audioMimeType,
          };
        } else {
          selectedClip = {
            audioBase64: buildSoftChimeWavBase64(1.4),
            audioMimeType: 'audio/wav',
          };
        }

        if (isCallInterrupted()) return;

        clearStatusNotice();
        await playSantaAudio({
          audioBase64: selectedClip.audioBase64,
          audioMimeType: selectedClip.audioMimeType,
          fallbackText: '',
          useBrowserFallback: false,
          disableBrowserFallback: true,
          queueIfPlaying: true,
          onStart: () => {
            if (isCallInterrupted()) return;
            pushSyncLog('audio-start', 'reply');
            clearListeningIdleCapTimeout();
            clearSpeechNoResultTimers();
            speechSixSecRetryCountRef.current = 0;
            setAudioPlayingState(true);
            lastAboveThresholdAtRef.current = performance.now();
            isGateTalkingRef.current = true;
            if (callPhaseRef.current === 'conversation') {
              updateVideoStateSafe('talking');
            }
          },
          onAudioVolume: syncConversationVideoByVolume,
          onEnd: () => {
            setAudioPlayingState(false);
            resetSpeechGate();
            pushSyncLog('audio-end', 'reply');
            if (!isCallInterrupted()) {
              if (callPhaseRef.current === 'conversation') {
                updateVideoStateSafe('listening');
                schedulePostAudioListeningToIdle();
              }
              scheduleAutoSpeechListening();
            }
          },
        });

        // Silent background retry (keeps server session warm without interrupting call or duplicating audio)
        if (allowSilentRetry && !isCallInterrupted()) {
          if (silentRetryAbortRef.current) {
            try {
              silentRetryAbortRef.current.abort();
            } catch {
              // Ignore
            }
          }
          const bgController = new AbortController();
          silentRetryAbortRef.current = bgController;
          void fetch('/api/santa/reply', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(entitlementToken ? {Authorization: `Bearer ${entitlementToken}`} : {}),
            },
            signal: bgController.signal,
            body: JSON.stringify({
              ...payload,
              childName: config.childName,
              childAge: config.childAge,
              praise: config.praise,
              advice: config.advice,
              history: historyRef.current,
              ...(entitlementToken ? {token: entitlementToken} : {}),
            }),
          })
            .then(() => undefined)
            .catch(() => undefined);
        }
      };

      // TASK 5.4: Teto de 2600ms -> dispara imediatamente um WAV pré-gerado (sempre < 3s sem áudio)
      if (replyThinkingCapTimeoutRef.current !== null) {
        window.clearTimeout(replyThinkingCapTimeoutRef.current);
      }
      replyThinkingCapTimeoutRef.current = window.setTimeout(() => {
        replyThinkingCapTimeoutRef.current = null;
        if (!turnHandledByFallback && !isCallInterrupted()) {
          try {
            replyAbortControllerRef.current?.abort();
          } catch {
            // Ignore
          }
          void triggerLocalReplyFallback(true);
        }
      }, 2600);

      const controller = new AbortController();
      replyAbortControllerRef.current = controller;
      replyAbortTimeoutRef.current = window.setTimeout(() => controller.abort(), 7000);

      try {
        const res = await fetch('/api/santa/reply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(entitlementToken ? {Authorization: `Bearer ${entitlementToken}`} : {}),
          },
          signal: controller.signal,
          body: JSON.stringify({
            ...payload,
            childName: config.childName,
            childAge: config.childAge,
            praise: config.praise,
            advice: config.advice,
            history: historyRef.current,
            ...(entitlementToken ? {token: entitlementToken} : {}),
          }),
        });
        if (!res.ok) {
          throw new Error('Falha ao obter resposta.');
        }

        interface ReplyStreamChunk {
          transcript?: string;
          replyText?: string;
          audioBase64?: string | null;
          audioMimeType?: string | null;
          useBrowserFallback?: boolean;
          voiceSource?: string;
          done?: boolean;
          error?: string;
        }

        let finalData: ReplyStreamChunk = {};
        if (res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            if (isCallInterrupted() || turnHandledByFallback) {
              try {
                await reader.cancel();
              } catch {
                // Ignore
              }
              return;
            }
            buffer += decoder.decode(value, {stream: true});
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed) as ReplyStreamChunk;
                finalData = {...finalData, ...parsed};
              } catch {
                // Ignore partial JSON line
              }
            }
          }
          if (buffer.trim()) {
            try {
              const parsed = JSON.parse(buffer.trim()) as ReplyStreamChunk;
              finalData = {...finalData, ...parsed};
            } catch {
              // Ignore trailing incomplete line
            }
          }
        } else {
          const rawText = await res.text();
          for (const line of rawText.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              finalData = {...finalData, ...(JSON.parse(trimmed) as ReplyStreamChunk)};
            } catch {
              // Ignore malformed line
            }
          }
        }

        if (isCallInterrupted() || turnHandledByFallback) {
          return;
        }

        const replyText =
          finalData.replyText || pickLocalReplyFallback(config.childName, turnSeq);

        if (finalData.transcript) {
          historyRef.current.push({role: 'child', text: finalData.transcript});
        }
        historyRef.current.push({role: 'santa', text: replyText});

        let replyAudioBase64 = finalData.audioBase64 || null;
        let replyAudioMimeType = finalData.audioMimeType || null;
        let replyVoiceSource =
          finalData.voiceSource || (replyAudioBase64 ? 'gemini-tts' : 'none');

        if (!replyAudioBase64) {
          const bankFallback = await fetchStaticBankClip([
            {url: '/audio/bank/resposta_generica.wav', mimeType: 'audio/wav'},
            {url: '/audio/bank/resposta_generica.mp3', mimeType: 'audio/mpeg'},
          ]);
          if (bankFallback) {
            replyAudioBase64 = bankFallback.audioBase64;
            replyAudioMimeType = bankFallback.audioMimeType;
            replyVoiceSource = 'audio-bank';
          }
        }

        if (isCallInterrupted() || turnHandledByFallback) return;

        if (replyThinkingCapTimeoutRef.current !== null) {
          window.clearTimeout(replyThinkingCapTimeoutRef.current);
          replyThinkingCapTimeoutRef.current = null;
        }
        isSendingReplyRef.current = false;
        if (mountedRef.current) {
          setIsSendingReply(false);
        }

        console.info(
          `[VideoCallScreen] Reply voiceSource: ${replyVoiceSource} (mime=${replyAudioMimeType || 'none'})`
        );

        if (!replyAudioBase64) {
          if (callPhaseRef.current === 'conversation') {
            updateVideoStateSafe('listening');
            schedulePostAudioListeningToIdle();
          }
          scheduleAutoSpeechListening();
          return;
        }

        clearStatusNotice();
        await playSantaAudio({
          audioBase64: replyAudioBase64,
          audioMimeType: replyAudioMimeType,
          fallbackText: '',
          useBrowserFallback: false,
          disableBrowserFallback: true,
          queueIfPlaying: true,
          onStart: () => {
            if (isCallInterrupted()) {
              return;
            }
            pushSyncLog('audio-start', 'reply');
            clearListeningIdleCapTimeout();
            clearSpeechNoResultTimers();
            speechSixSecRetryCountRef.current = 0;
            setAudioPlayingState(true);
            lastAboveThresholdAtRef.current = performance.now();
            isGateTalkingRef.current = true;
            if (mountedRef.current && callPhaseRef.current === 'conversation') {
              updateVideoStateSafe('talking');
            }
          },
          onAudioVolume: syncConversationVideoByVolume,
          onEnd: () => {
            setAudioPlayingState(false);
            resetSpeechGate();
            pushSyncLog('audio-end', 'reply');
            if (!isCallInterrupted()) {
              if (callPhaseRef.current === 'conversation') {
                updateVideoStateSafe('listening');
                schedulePostAudioListeningToIdle();
              }
              scheduleAutoSpeechListening();
            }
          },
        });
      } catch {
        if (!isCallInterrupted() && !turnHandledByFallback) {
          await triggerLocalReplyFallback(true);
        }
      } finally {
        if (replyAbortTimeoutRef.current !== null) {
          window.clearTimeout(replyAbortTimeoutRef.current);
          replyAbortTimeoutRef.current = null;
        }
        if (replyThinkingCapTimeoutRef.current !== null) {
          window.clearTimeout(replyThinkingCapTimeoutRef.current);
          replyThinkingCapTimeoutRef.current = null;
        }
        if (replyAbortControllerRef.current === controller) {
          replyAbortControllerRef.current = null;
        }
        isSendingReplyRef.current = false;
        if (mountedRef.current) {
          setIsSendingReply(false);
        }
      }
    },
    [
      clearListeningIdleCapTimeout,
      clearSpeechNoResultTimers,
      clearStatusNotice,
      config.advice,
      config.childAge,
      config.childName,
      config.praise,
      entitlementToken,
      resetSpeechGate,
      scheduleAutoSpeechListening,
      schedulePostAudioListeningToIdle,
      setAudioPlayingState,
      syncConversationVideoByVolume,
      updateVideoStateSafe,
    ]
  );

  // Retomada curta quando a criança fica em silêncio: o Papai Noel continua falando
  // naturalmente (clip do banco reply_fallback_1/2) em vez de ficar 18s mudo.
  const playConversationIdleNudge = useCallback(async () => {
    if (
      !plan.interactive ||
      farewellTriggeredRef.current ||
      callEndedCalledRef.current ||
      callPhaseRef.current !== 'conversation' ||
      isAudioPlayingRef.current ||
      isHoldingMicRef.current ||
      isSendingReplyRef.current ||
      timeLeftRef.current <= farewellThresholdSeconds
    ) {
      return;
    }
    if (conversationNudgeCountRef.current >= 2) return;
    conversationNudgeCountRef.current += 1;

    const slot = (conversationNudgeIdxRef.current % 2) + 1;
    conversationNudgeIdxRef.current += 1;
    let clip = await fetchStaticBankClip([
      {url: `/audio/bank/reply_fallback_${slot}.wav`, mimeType: 'audio/wav'},
      {url: `/audio/bank/reply_fallback_${slot}.mp3`, mimeType: 'audio/mpeg'},
    ]);
    if (!clip) {
      clip = await fetchStaticBankClip([
        {url: '/audio/bank/ponte_generica.wav', mimeType: 'audio/wav'},
        {url: '/audio/bank/ponte_generica.mp3', mimeType: 'audio/mpeg'},
      ]);
    }
    if (!clip) return;
    if (
      farewellTriggeredRef.current ||
      callEndedCalledRef.current ||
      !mountedRef.current ||
      isAudioPlayingRef.current ||
      callPhaseRef.current !== 'conversation'
    ) {
      return;
    }

    clearStatusNotice();
    await playSantaAudio({
      audioBase64: clip.audioBase64,
      audioMimeType: clip.audioMimeType,
      fallbackText: '',
      useBrowserFallback: false,
      disableBrowserFallback: true,
      queueIfPlaying: true,
      onStart: () => {
        if (farewellTriggeredRef.current || !mountedRef.current) return;
        pushSyncLog('audio-start', 'nudge');
        setAudioPlayingState(true);
        lastAboveThresholdAtRef.current = performance.now();
        isGateTalkingRef.current = true;
        if (callPhaseRef.current === 'conversation') {
          updateVideoStateSafe('talking');
        }
      },
      onAudioVolume: syncConversationVideoByVolume,
      onEnd: () => {
        setAudioPlayingState(false);
        resetSpeechGate();
        pushSyncLog('audio-end', 'nudge');
        if (!farewellTriggeredRef.current && callPhaseRef.current === 'conversation') {
          updateVideoStateSafe('listening');
          schedulePostAudioListeningToIdle();
        }
      },
    });
  }, [
    clearStatusNotice,
    farewellThresholdSeconds,
    plan.interactive,
    resetSpeechGate,
    schedulePostAudioListeningToIdle,
    setAudioPlayingState,
    syncConversationVideoByVolume,
    updateVideoStateSafe,
  ]);

  useEffect(() => {
    playConversationIdleNudgeRef.current = () => {
      void playConversationIdleNudge();
    };
  }, [playConversationIdleNudge]);

  const startWebSpeechListening = useCallback(() => {
    if (
      !plan.interactive ||
      speechApiFailedRef.current ||
      farewellTriggeredRef.current ||
      callPhaseRef.current === 'farewell' ||
      callPhaseRef.current === 'ending' ||
      isHoldingMicRef.current ||
      isSendingReplyRef.current ||
      isAudioPlayingRef.current ||
      timeLeftRef.current <= farewellThresholdSeconds
    ) {
      return;
    }

    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) return;

    stopSpeechRecognition();
    suppressSpeechAutoEndRef.current = false;

    try {
      const recognition = new SpeechCtor();
      recognition.lang = 'pt-BR';
      recognition.continuous = false;
      recognition.interimResults = true;

      let finalTranscript = '';
      let latestTranscript = '';
      let blockedByPermission = false;

      recognition.onresult = (event) => {
        let combined = '';
        let hasFinal = false;
        for (let i = 0; i < event.results.length; i++) {
          const item = event.results[i];
          combined += item[0].transcript + ' ';
          if (item.isFinal) hasFinal = true;
        }
        latestTranscript = combined.trim();
        if (latestTranscript) {
          // Speech detected -> clear 6s timeout/hint and animate mic meter
          if (speechNoResultTimeoutRef.current !== null) {
            window.clearTimeout(speechNoResultTimeoutRef.current);
            speechNoResultTimeoutRef.current = null;
          }
          if (mountedRef.current) {
            setShowSpeakCloserHint(false);
          }
          speechSixSecRetryCountRef.current = 0;
          micLevelBoostRef.current = hasFinal ? 0.95 : 0.78;
        }
        if (hasFinal) {
          finalTranscript = latestTranscript;
        }
      };

      recognition.onerror = (ev) => {
        setIsSpeechListening(false);
        const errCode = ev?.error || '';
        if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
          blockedByPermission = true;
          speechApiFailedRef.current = true;
        }
      };

      recognition.onend = () => {
        if (speechNoResultTimeoutRef.current !== null) {
          window.clearTimeout(speechNoResultTimeoutRef.current);
          speechNoResultTimeoutRef.current = null;
        }
        if (suppressSpeechAutoEndRef.current) {
          suppressSpeechAutoEndRef.current = false;
          return;
        }
        if (recognitionModeRef.current !== 'auto') return;
        recognitionModeRef.current = null;
        recognitionRef.current = null;
        setIsSpeechListening(false);

        const spokenText = (finalTranscript || latestTranscript).trim();
        if (
          spokenText &&
          !farewellTriggeredRef.current &&
          callPhaseRef.current !== 'farewell' &&
          callPhaseRef.current !== 'ending' &&
          !isHoldingMicRef.current &&
          !isSendingReplyRef.current
        ) {
          void sendChildTurnToGemini({childText: spokenText});
        } else if (!blockedByPermission && !speechApiFailedRef.current) {
          scheduleAutoSpeechListening();
        }
      };

      recognitionModeRef.current = 'auto';
      recognitionRef.current = recognition;
      recognition.start();
      setIsSpeechListening(true);

      // TASK 5.4: Se SpeechRecognition não retornar em 4,5s, mostrar dica "Fale pertinho do celular" e reiniciar 1x
      speechNoResultTimeoutRef.current = window.setTimeout(() => {
        speechNoResultTimeoutRef.current = null;
        if (
          !mountedRef.current ||
          farewellTriggeredRef.current ||
          callPhaseRef.current === 'farewell' ||
          callPhaseRef.current === 'ending' ||
          isHoldingMicRef.current ||
          isSendingReplyRef.current ||
          isAudioPlayingRef.current ||
          timeLeftRef.current <= farewellThresholdSeconds
        ) {
          return;
        }

        setShowSpeakCloserHint(true);
        if (speakCloserHintTimeoutRef.current !== null) {
          window.clearTimeout(speakCloserHintTimeoutRef.current);
        }
        speakCloserHintTimeoutRef.current = window.setTimeout(() => {
          speakCloserHintTimeoutRef.current = null;
          if (mountedRef.current) {
            setShowSpeakCloserHint(false);
          }
        }, 4500);

        if (speechSixSecRetryCountRef.current < 1) {
          speechSixSecRetryCountRef.current += 1;
          suppressSpeechAutoEndRef.current = true;
          stopSpeechRecognition();
          window.setTimeout(() => {
            if (
              mountedRef.current &&
              !farewellTriggeredRef.current &&
              callPhaseRef.current === 'conversation' &&
              !isHoldingMicRef.current &&
              !isSendingReplyRef.current &&
              !isAudioPlayingRef.current &&
              timeLeftRef.current > farewellThresholdSeconds
            ) {
              startWebSpeechListeningRef.current();
            }
          }, 80);
        }
      }, 4500);
    } catch {
      recognitionModeRef.current = null;
      recognitionRef.current = null;
      setIsSpeechListening(false);
    }
  }, [
    farewellThresholdSeconds,
    plan.interactive,
    scheduleAutoSpeechListening,
    sendChildTurnToGemini,
    stopSpeechRecognition,
  ]);

  useEffect(() => {
    startWebSpeechListeningRef.current = startWebSpeechListening;
  }, [startWebSpeechListening]);

  const pauseWallClockTimer = useCallback(() => {
    if (countdownIntervalRef.current !== null) {
      pausedElapsedMsRef.current = Math.max(0, Date.now() - callStartMsRef.current);
      window.clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
  }, []);

  const startWallClockTimer = useCallback(() => {
    pauseWallClockTimer();

    const durationMs = plan.durationSeconds * 1000;
    const callStartMs = callStartMsRef.current;
    const callEndMs = callStartMs + durationMs;

    countdownIntervalRef.current = window.setInterval(() => {
      if (!mountedRef.current || callEndedCalledRef.current) return;

      const now = Date.now();
      const remainingSeconds = Math.max(0, Math.ceil((callEndMs - now) / 1000));

      if (remainingSeconds !== timeLeftRef.current) {
        timeLeftRef.current = remainingSeconds;
        setTimeLeft(remainingSeconds);
      }

      // ATO 2 (Bridge):
      // TASK T2: max(tempoDoPlano, fimAto1 + 300ms) usando duração decodificada real + onEnd
      const act1ExpectedEndMs =
        act1AudioStartedAtMsRef.current > 0 && act1DurationMsRef.current > 0
          ? act1AudioStartedAtMsRef.current + Math.min(act1DurationMsRef.current, 15000)
          : 0;
      const isAct1FinishedWithGap =
        act1AudioEndedRef.current &&
        now - act1AudioEndedAtMsRef.current >= 300 &&
        (act1ExpectedEndMs === 0 || now >= act1ExpectedEndMs + 300);

      if (
        config.planId !== '15s' &&
        !bridgeTriggeredRef.current &&
        !farewellTriggeredRef.current &&
        remainingSeconds > farewellThresholdSeconds &&
        preparedMediaRef.current &&
        isAct1FinishedWithGap &&
        !isAudioPlayingRef.current
      ) {
        // 30s: dispara o Ato 2 (elogio + conselho) assim que o Ato 1 termina, sem buraco mudo inicial.
        const shouldTrigger30s = config.planId === '30s';

        const shouldTriggerInteractive =
          (config.planId === '60s' || config.planId === 'familia') &&
          remainingSeconds <= 20 &&
          !hasInteractiveTurnRef.current &&
          !isSendingReplyRef.current &&
          !isHoldingMicRef.current;

        if (shouldTrigger30s || shouldTriggerInteractive) {
          void triggerBridgePhase();
        }
      }

      // ATO 3 (Farewell):
      // piso T-3s (15s) / T-6s (demais); dispara em max(piso, fim da última fala + 300ms).
      // "Última fala" = Ato 1, Ato 2 (bridge) OU qualquer resposta interativa: o farewell NUNCA
      // corta uma fala em andamento. Só o teto de segurança (FAREWELL_HARD_GRACE_MS após o fim
      // do relógio) força a despedida caso algum onEnd nunca chegue.
      const isActStale = (startedAtMs: number, durationMs: number) =>
        startedAtMs > 0 && now - startedAtMs >= Math.max(4500, durationMs + 1500);
      const isAct1Pending =
        act1AudioStartedAtMsRef.current > 0 &&
        !act1AudioEndedRef.current &&
        !isActStale(act1AudioStartedAtMsRef.current, act1DurationMsRef.current);
      const isAct2Pending =
        bridgeTriggeredRef.current &&
        !act2AudioEndedRef.current &&
        !isActStale(act2AudioStartedAtMsRef.current, act2DurationMsRef.current);
      const isSantaBusy = isAudioPlayingRef.current || isSantaAudioPlaying();
      const msSinceLastSantaAudioEnd =
        lastSantaAudioEndedAtMsRef.current > 0
          ? now - lastSantaAudioEndedAtMsRef.current
          : Number.POSITIVE_INFINITY;
      const isSpeechSettled =
        !isSantaBusy && !isAct1Pending && !isAct2Pending && msSinceLastSantaAudioEnd >= ACT_GAP_MS;
      const isFarewellHardDeadlineReached = now >= callEndMs + FAREWELL_HARD_GRACE_MS;

      if (
        remainingSeconds <= farewellThresholdSeconds &&
        !farewellTriggeredRef.current &&
        (isSpeechSettled || isFarewellHardDeadlineReached)
      ) {
        farewellTriggeredRef.current = true;
        callPhaseRef.current = 'farewell';
        setCallPhase('farewell');
        setVideoState('goodbye');

        if (helloTimeoutRef.current !== null) {
          window.clearTimeout(helloTimeoutRef.current);
          helloTimeoutRef.current = null;
        }
        clearListeningIdleCapTimeout();
        if (greetingFallbackTimeoutRef.current !== null) {
          window.clearTimeout(greetingFallbackTimeoutRef.current);
          greetingFallbackTimeoutRef.current = null;
        }
        if (genericGreetingAbortRef.current) {
          try {
            genericGreetingAbortRef.current.abort();
          } catch {
            // Ignore
          }
          genericGreetingAbortRef.current = null;
        }
        if (replyAbortControllerRef.current) {
          try {
            replyAbortControllerRef.current.abort();
          } catch {
            // Ignore
          }
          replyAbortControllerRef.current = null;
        }
        if (silentRetryAbortRef.current) {
          try {
            silentRetryAbortRef.current.abort();
          } catch {
            // Ignore
          }
          silentRetryAbortRef.current = null;
        }

        stopSpeechRecognition();
        stopMediaRecorderIfActive(true);
        pauseWallClockTimer();

        // triggerFarewellPhase aplica fade-out 250ms do áudio atual, toca despedida e encerra no onEnd
        void triggerFarewellPhase();
      }

      // Se o relógio chegar a zero antes de o Ato 2 terminar, pausa apenas o relógio e aguarda farewell
      if (remainingSeconds === 0 && farewellTriggeredRef.current) {
        pauseWallClockTimer();
        timerReachedZeroRef.current = true;
      }
    }, 200);
  }, [
    clearListeningIdleCapTimeout,
    config.planId,
    farewellThresholdSeconds,
    pauseWallClockTimer,
    plan.durationSeconds,
    stopMediaRecorderIfActive,
    stopSpeechRecognition,
    triggerBridgePhase,
    triggerFarewellPhase,
  ]);

  // Zero tela preta: só inicia o cronômetro e emite o 'call-start' DEPOIS que o
  // primeiro clipe do Papai Noel tiver o 1º frame decodificado (readyState >= 3),
  // evitando contar o tempo de tela preta no relógio da chamada.
  const beginCallClockAfterVideoReady = useCallback(async () => {
    if (callStartCommittedRef.current) return;
    callStartCommittedRef.current = true;
    const el = activeBufferRef.current === 'A' ? videoARef.current : videoBRef.current;
    await waitForVideoCanPlay(el);
    if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
      return;
    }
    pushSyncLog('call-start', `${plan.id}:${plan.durationSeconds}s`);
    callStartMsRef.current = Date.now() - pausedElapsedMsRef.current;
    startWallClockTimer();
  }, [plan.durationSeconds, plan.id, startWallClockTimer]);

  const playGenericBankGreetingClip = useCallback(
    async (
      genericClip: {audioBase64: string; audioMimeType: string; url: string},
      fallbackText = 'Olá! Que alegria falar com você!'
    ) => {
      if (!mountedRef.current || greetingStartedRef.current || farewellTriggeredRef.current) {
        return;
      }
      greetingStartedRef.current = true;
      setGreetingError(null);
      clearStatusNotice();
      historyRef.current = [{role: 'santa', text: fallbackText}];
      await beginCallClockAfterVideoReady();

      await awaitHelloVideoPlay();
      if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
        return;
      }
      // Sincronia: greeting inicia 0,4s após o clipe hello começar
      const elapsedSinceHelloMs = Date.now() - helloStartedAtMsRef.current;
      const greetingDelayMs = Math.max(0, GREETING_START_DELAY_MS - elapsedSinceHelloMs);
      if (greetingDelayMs > 0) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, greetingDelayMs);
        });
      }
      if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
        return;
      }

      await playSantaAudio({
        audioBase64: genericClip.audioBase64,
        audioMimeType: genericClip.audioMimeType,
        fallbackText: '',
        useBrowserFallback: false,
        disableBrowserFallback: true,
        queueIfPlaying: true,
        onStart: (meta) => {
          pushSyncLog('audio-start', `greeting:${meta?.durationMs ?? 0}`);
          act1AudioStartedAtMsRef.current = Date.now();
          act1DurationMsRef.current = meta?.durationMs ?? 0;
          hasFirstAudioPlayedRef.current = true;
          if (mountedRef.current) {
            setHasFirstAudioPlayed(true);
          }
          setAudioPlayingState(true);
          lastAboveThresholdAtRef.current = performance.now();
          isGateTalkingRef.current = true;
          beginHelloPhase();
        },
        onAudioVolume: syncConversationVideoByVolume,
        onEnd: () => {
          pushSyncLog('audio-end', 'greeting');
          act1AudioEndedRef.current = true;
          act1AudioEndedAtMsRef.current = Date.now();
          setAudioPlayingState(false);
          resetSpeechGate();
          if (
            !farewellTriggeredRef.current &&
            callPhaseRef.current !== 'farewell' &&
            callPhaseRef.current !== 'ending' &&
            mountedRef.current
          ) {
            if (helloTimeoutRef.current !== null) {
              window.clearTimeout(helloTimeoutRef.current);
              helloTimeoutRef.current = null;
            }
            if (callPhaseRef.current === 'hello' || callPhaseRef.current === 'waiting-greeting') {
              callPhaseRef.current = 'conversation';
              setCallPhase('conversation');
            }
            if (callPhaseRef.current === 'conversation') {
              setVideoState('listening');
              schedulePostAudioListeningToIdle();
            }
            scheduleAutoSpeechListening();
          }
        },
      });
    },
    [
      awaitHelloVideoPlay,
      beginCallClockAfterVideoReady,
      beginHelloPhase,
      clearStatusNotice,
      resetSpeechGate,
      scheduleAutoSpeechListening,
      schedulePostAudioListeningToIdle,
      setAudioPlayingState,
      syncConversationVideoByVolume,
    ]
  );

  // Cronômetro wall-clock inicia imediatamente ao ATENDER (isCallActive=true)
  useEffect(() => {
    if (!isCallActive) {
      cleanupAllDevices();
      helloStartedRef.current = false;
      greetingStartedRef.current = false;
      bridgeTriggeredRef.current = false;
      hasInteractiveTurnRef.current = false;
      conversationNudgeCountRef.current = 0;
      conversationNudgeIdxRef.current = 0;
      farewellTriggeredRef.current = false;
      farewellAudioFinishedRef.current = false;
      timerReachedZeroRef.current = false;
      callEndedCalledRef.current = false;
      act1AudioStartedAtMsRef.current = 0;
      act1DurationMsRef.current = 0;
      act2AudioEndedRef.current = false;
      act2AudioEndedAtMsRef.current = 0;
      act2AudioStartedAtMsRef.current = 0;
      act2DurationMsRef.current = 0;
      timeLeftRef.current = plan.durationSeconds;
      callPhaseRef.current = 'waiting-greeting';
      setCallPhase('waiting-greeting');
      setGreetingError(null);
      setStatusNotice(null);
      setFarewellAudioEnded(false);
      setIsFarewellFrozen(false);
      setPostFarewellListening(false);
      setShowSpeakCloserHint(false);
      setTimeLeft(plan.durationSeconds);
      setVideoState('hello');
      callStartCommittedRef.current = false;
      postFarewellListeningRef.current = false;
      return;
    }

    helloStartedRef.current = false;
    greetingStartedRef.current = false;
    bridgeTriggeredRef.current = false;
    hasInteractiveTurnRef.current = false;
    conversationNudgeCountRef.current = 0;
    conversationNudgeIdxRef.current = 0;
    farewellTriggeredRef.current = false;
    farewellAudioFinishedRef.current = false;
    timerReachedZeroRef.current = false;
    callEndedCalledRef.current = false;
    callStartCommittedRef.current = false;
    postFarewellListeningRef.current = false;
    timeLeftRef.current = plan.durationSeconds;
    callPhaseRef.current = 'waiting-greeting';
    setCallPhase('waiting-greeting');
    setGreetingError(null);
    setStatusNotice(null);
    setFarewellAudioEnded(false);
    setIsFarewellFrozen(false);
    setPostFarewellListening(false);
    setShowSpeakCloserHint(false);
    speechSixSecRetryCountRef.current = 0;
    setTimeLeft(plan.durationSeconds);
    setVideoState('hello');

    if (videoARef.current && !helloVideoFailedRef.current) {
      try {
        videoARef.current.currentTime = 0;
        videoARef.current.play().catch(() => undefined);
      } catch {
        // Ignore
      }
    }

    if (videoBRef.current) {
      try {
        videoBRef.current.playbackRate = 1.05;
        videoBRef.current.play().catch(() => undefined);
      } catch {
        // Ignore
      }
    }

    // Zero tela preta: o relógio wall-clock e o 'call-start' só começam quando o
    // 1º clipe do Papai Noel tiver o 1º frame decodificado (readyState >= 3).
    pausedElapsedMsRef.current = 0;
    bgRetryCountRef.current = 0;
    setIsBgRetryingGreeting(false);
    void beginCallClockAfterVideoReady();

    // Proteção após 4000ms se preparedMedia ainda estiver carregando:
    // tenta /audio/bank/ola_generico.mp3 E .wav; se ambos faltarem, exibe card de erro com "Tentar novamente"
    greetingFallbackTimeoutRef.current = window.setTimeout(() => {
      greetingFallbackTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        greetingStartedRef.current ||
        farewellTriggeredRef.current ||
        preparedMediaRef.current
      ) {
        return;
      }

      const abortController = new AbortController();
      genericGreetingAbortRef.current = abortController;

      void (async () => {
        const genericClip = await fetchStaticBankClip(
          [
            {url: '/audio/bank/ola_generico.mp3', mimeType: 'audio/mpeg'},
            {url: '/audio/bank/ola_generico.wav', mimeType: 'audio/wav'},
          ],
          abortController.signal
        );

        if (genericGreetingAbortRef.current === abortController) {
          genericGreetingAbortRef.current = null;
        }

        if (
          !mountedRef.current ||
          greetingStartedRef.current ||
          farewellTriggeredRef.current ||
          preparedMediaRef.current
        ) {
          return;
        }

        if (!genericClip) {
          pauseWallClockTimer();
          clearStatusNotice();
          setGreetingError(
            prepareErrorRef.current ||
              'Não foi possível carregar o áudio do Papai Noel no momento.'
          );
          return;
        }

        await playGenericBankGreetingClip(genericClip);
      })();
    }, 4000);

    return () => {
      cleanupAllDevices();
    };
  }, [
    beginCallClockAfterVideoReady,
    cleanupAllDevices,
    clearStatusNotice,
    isCallActive,
    pauseWallClockTimer,
    plan.durationSeconds,
    playGenericBankGreetingClip,
    retryNonce,
    startWallClockTimer,
  ]);

  // Se prepareError ocorrer antes dos 4s, tenta banco (.mp3 e .wav); se faltar, exibe card de erro imediatamente
  useEffect(() => {
    if (
      !isCallActive ||
      !prepareError ||
      preparedMedia ||
      greetingStartedRef.current ||
      farewellTriggeredRef.current
    ) {
      return;
    }

    if (greetingFallbackTimeoutRef.current !== null) {
      window.clearTimeout(greetingFallbackTimeoutRef.current);
      greetingFallbackTimeoutRef.current = null;
    }

    const abortController = new AbortController();
    genericGreetingAbortRef.current = abortController;

    void (async () => {
      const slug = normalizeAudioBankSlug(config.childName);
      const candidates: Array<{url: string; mimeType: string}> = [];
      if (slug) {
        candidates.push(
          {url: `/audio/bank/ola_${slug}.wav`, mimeType: 'audio/wav'},
          {url: `/audio/bank/${slug}.wav`, mimeType: 'audio/wav'},
          {url: `/audio/bank/ola_${slug}.mp3`, mimeType: 'audio/mpeg'},
          {url: `/audio/bank/${slug}.mp3`, mimeType: 'audio/mpeg'}
        );
      }
      candidates.push(
        {url: '/audio/bank/ola_generico.mp3', mimeType: 'audio/mpeg'},
        {url: '/audio/bank/ola_generico.wav', mimeType: 'audio/wav'}
      );

      const bankClip = await fetchStaticBankClip(candidates, abortController.signal);
      if (genericGreetingAbortRef.current === abortController) {
        genericGreetingAbortRef.current = null;
      }

      if (
        !mountedRef.current ||
        greetingStartedRef.current ||
        farewellTriggeredRef.current ||
        preparedMediaRef.current
      ) {
        return;
      }

      if (bankClip) {
        await playGenericBankGreetingClip(bankClip);
        return;
      }

      if (isQuotaOrRateLimitError(prepareError)) {
        await playGenericBankGreetingClip({
          audioBase64: buildSoftChimeWavBase64(1.6),
          audioMimeType: 'audio/wav',
          url: 'local-chime-fallback',
        });
        return;
      }

      pauseWallClockTimer();
      clearStatusNotice();
      setGreetingError(prepareError);
    })();
  }, [
    clearStatusNotice,
    config.childName,
    isCallActive,
    pauseWallClockTimer,
    playGenericBankGreetingClip,
    prepareError,
    preparedMedia,
  ]);

  // Inicia áudio da saudação (ATO 1) quando preparedMedia estiver pronto (sempre sem speechSynthesis)
  useEffect(() => {
    if (!isCallActive || !preparedMedia || greetingStartedRef.current || farewellTriggeredRef.current) {
      return;
    }

    if (greetingFallbackTimeoutRef.current !== null) {
      window.clearTimeout(greetingFallbackTimeoutRef.current);
      greetingFallbackTimeoutRef.current = null;
    }
    if (genericGreetingAbortRef.current) {
      try {
        genericGreetingAbortRef.current.abort();
      } catch {
        // Ignore
      }
      genericGreetingAbortRef.current = null;
    }

    greetingStartedRef.current = true;
    setGreetingError(null);
    historyRef.current = [{role: 'santa', text: preparedMedia.greetingText}];

    void (async () => {
      let greetingAudioBase64 = preparedMedia.greetingAudioBase64 || null;
      let greetingAudioMimeType = preparedMedia.greetingAudioMimeType || null;
      let greetingVoiceSource =
        preparedMedia.voiceSource || (greetingAudioBase64 ? 'gemini-tts' : 'none');

      if (!greetingAudioBase64) {
        const slug = normalizeAudioBankSlug(config.childName);
        const candidates: Array<{url: string; mimeType: string}> = [];
        if (slug) {
          candidates.push(
            {url: `/audio/bank/ola_${slug}.wav`, mimeType: 'audio/wav'},
            {url: `/audio/bank/${slug}.wav`, mimeType: 'audio/wav'},
            {url: `/audio/bank/ola_${slug}.mp3`, mimeType: 'audio/mpeg'},
            {url: `/audio/bank/${slug}.mp3`, mimeType: 'audio/mpeg'}
          );
        }
        candidates.push(
          {url: '/audio/bank/ola_generico.mp3', mimeType: 'audio/mpeg'},
          {url: '/audio/bank/ola_generico.wav', mimeType: 'audio/wav'}
        );

        const bankFallback = await fetchStaticBankClip(candidates);
        if (bankFallback) {
          greetingAudioBase64 = bankFallback.audioBase64;
          greetingAudioMimeType = bankFallback.audioMimeType;
          greetingVoiceSource = 'audio-bank';
        } else if (isQuotaOrRateLimitError(preparedMedia.ttsError)) {
          greetingAudioBase64 = buildSoftChimeWavBase64(1.6);
          greetingAudioMimeType = 'audio/wav';
          greetingVoiceSource = 'chime-fallback';
        }
      }

      if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
        return;
      }

      console.info(
        `[VideoCallScreen] Greeting voiceSource: ${greetingVoiceSource} (mime=${greetingAudioMimeType || 'none'})`
      );

      // Se greeting falhou (não-429) E nenhum clipe estático (.mp3/.wav) existir, mostra card de erro com "Tentar novamente"
      if (!greetingAudioBase64) {
        greetingStartedRef.current = false;
        pauseWallClockTimer();
        clearStatusNotice();
        setGreetingError(
          preparedMedia.ttsError ||
            'Não foi possível carregar o áudio do Papai Noel. Tente novamente.'
        );
        return;
      }

      await beginCallClockAfterVideoReady();

      if (bgGreetingRetryTimeoutRef.current !== null) {
        window.clearTimeout(bgGreetingRetryTimeoutRef.current);
        bgGreetingRetryTimeoutRef.current = null;
      }
      bgRetryCountRef.current = 0;
      setIsBgRetryingGreeting(false);
      setGreetingError(null);
      clearStatusNotice();

      // TASK 4.1: Áudio do Ato 1 só inicia após o await do play() do vídeo hello
      await awaitHelloVideoPlay();
      if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
        return;
      }
      // Sincronia: greeting inicia 0,4s após o clipe hello começar
      const elapsedSinceHelloMs = Date.now() - helloStartedAtMsRef.current;
      const greetingDelayMs = Math.max(0, GREETING_START_DELAY_MS - elapsedSinceHelloMs);
      if (greetingDelayMs > 0) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, greetingDelayMs);
        });
      }
      if (!mountedRef.current || farewellTriggeredRef.current || callEndedCalledRef.current) {
        return;
      }

      await playSantaAudio({
        audioBase64: greetingAudioBase64,
        audioMimeType: greetingAudioMimeType,
        fallbackText: '',
        useBrowserFallback: false,
        disableBrowserFallback: true,
        queueIfPlaying: true,
        onStart: (meta) => {
          pushSyncLog('audio-start', `greeting:${meta?.durationMs ?? 0}`);
          act1AudioStartedAtMsRef.current = Date.now();
          act1DurationMsRef.current = meta?.durationMs ?? 0;
          hasFirstAudioPlayedRef.current = true;
          if (mountedRef.current) {
            setHasFirstAudioPlayed(true);
          }
          setAudioPlayingState(true);
          lastAboveThresholdAtRef.current = performance.now();
          isGateTalkingRef.current = true;
          beginHelloPhase();
        },
        onAudioVolume: syncConversationVideoByVolume,
        onEnd: () => {
          pushSyncLog('audio-end', 'greeting');
          act1AudioEndedRef.current = true;
          act1AudioEndedAtMsRef.current = Date.now();
          setAudioPlayingState(false);
          resetSpeechGate();
          if (
            !farewellTriggeredRef.current &&
            callPhaseRef.current !== 'farewell' &&
            callPhaseRef.current !== 'ending' &&
            mountedRef.current
          ) {
            if (helloTimeoutRef.current !== null) {
              window.clearTimeout(helloTimeoutRef.current);
              helloTimeoutRef.current = null;
            }
            if (callPhaseRef.current === 'hello' || callPhaseRef.current === 'waiting-greeting') {
              callPhaseRef.current = 'conversation';
              setCallPhase('conversation');
            }
            if (callPhaseRef.current === 'conversation') {
              setVideoState('listening');
              schedulePostAudioListeningToIdle();
            }
            scheduleAutoSpeechListening();
          }
        },
      });
    })();
  }, [
    awaitHelloVideoPlay,
    beginCallClockAfterVideoReady,
    beginHelloPhase,
    clearStatusNotice,
    config.childName,
    isCallActive,
    pauseWallClockTimer,
    preparedMedia,
    resetSpeechGate,
    scheduleAutoSpeechListening,
    schedulePostAudioListeningToIdle,
    setAudioPlayingState,
    syncConversationVideoByVolume,
  ]);

  // Auto-retry em background após 15s enquanto o card de retry estiver visível (sem reiniciar a chamada)
  useEffect(() => {
    if (
      !isCallActive ||
      !greetingError ||
      greetingStartedRef.current ||
      farewellTriggeredRef.current ||
      callEndedCalledRef.current ||
      isPreparingCall ||
      !onRetryGreeting
    ) {
      return;
    }

    if (bgRetryCountRef.current >= 4) {
      return;
    }

    if (bgGreetingRetryTimeoutRef.current !== null) {
      window.clearTimeout(bgGreetingRetryTimeoutRef.current);
    }

    bgGreetingRetryTimeoutRef.current = window.setTimeout(() => {
      bgGreetingRetryTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        !isCallActive ||
        greetingStartedRef.current ||
        farewellTriggeredRef.current ||
        callEndedCalledRef.current
      ) {
        return;
      }
      bgRetryCountRef.current += 1;
      setIsBgRetryingGreeting(true);
      onRetryGreeting();
    }, 15000);

    return () => {
      if (bgGreetingRetryTimeoutRef.current !== null) {
        window.clearTimeout(bgGreetingRetryTimeoutRef.current);
        bgGreetingRetryTimeoutRef.current = null;
      }
    };
  }, [greetingError, isCallActive, isPreparingCall, onRetryGreeting]);

  const handleRetryGreeting = useCallback(() => {
    cleanupAllDevices();
    helloStartedRef.current = false;
    greetingStartedRef.current = false;
    bridgeTriggeredRef.current = false;
    hasInteractiveTurnRef.current = false;
    farewellTriggeredRef.current = false;
    farewellAudioFinishedRef.current = false;
    timerReachedZeroRef.current = false;
    callEndedCalledRef.current = false;
    pausedElapsedMsRef.current = 0;
    bgRetryCountRef.current = 0;
    setIsBgRetryingGreeting(false);
    timeLeftRef.current = plan.durationSeconds;
    callPhaseRef.current = 'waiting-greeting';
    setCallPhase('waiting-greeting');
    setGreetingError(null);
    setStatusNotice(null);
    setFarewellAudioEnded(false);
    setIsFarewellFrozen(false);
    setShowSpeakCloserHint(false);
    speechSixSecRetryCountRef.current = 0;
    setTimeLeft(plan.durationSeconds);
    setVideoState('hello');
    setRetryNonce((n) => n + 1);
    onRetryGreeting?.();
  }, [cleanupAllDevices, onRetryGreeting, plan.durationSeconds]);

  // Cleanup final no unmount do componente
  useEffect(() => {
    return () => {
      cleanupAllDevices();
    };
  }, [cleanupAllDevices]);

  const flushHoldSpeechTranscript = useCallback(() => {
    if (holdFlushedRef.current) return;
    holdFlushedRef.current = true;

    if (holdStopTimeoutRef.current !== null) {
      window.clearTimeout(holdStopTimeoutRef.current);
      holdStopTimeoutRef.current = null;
    }

    const transcript = holdTranscriptRef.current.trim();
    holdTranscriptRef.current = '';
    recognitionModeRef.current = null;
    recognitionRef.current = null;

    if (
      farewellTriggeredRef.current ||
      callPhaseRef.current === 'farewell' ||
      callPhaseRef.current === 'ending' ||
      !mountedRef.current
    ) {
      return;
    }

    if (transcript) {
      void sendChildTurnToGemini({childText: transcript});
    } else {
      scheduleAutoSpeechListening();
    }
  }, [scheduleAutoSpeechListening, sendChildTurnToGemini]);

  const startMediaRecorderHoldFallback = async () => {
    try {
      if (!micStreamRef.current) {
        micStreamRef.current = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
          },
          video: false,
        });
      }

      if (pendingMicReleaseRef.current || farewellTriggeredRef.current || !mountedRef.current) {
        isHoldingMicRef.current = false;
        setIsHoldingMic(false);
        return;
      }

      const mimeType = pickSupportedRecorderMime();
      const recorder = mimeType
        ? new MediaRecorder(micStreamRef.current, {mimeType})
        : new MediaRecorder(micStreamRef.current);

      recordedChunksRef.current = [];
      discardRecordingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        isHoldingMicRef.current = false;
        if (mountedRef.current) {
          setIsHoldingMic(false);
        }
        if (discardRecordingRef.current || farewellTriggeredRef.current) return;

        const blob = new Blob(recordedChunksRef.current, {
          type: recorder.mimeType || mimeType || 'audio/mp4',
        });
        if (blob.size < 400) {
          scheduleAutoSpeechListening();
          return;
        }

        const reader = new FileReader();
        reader.onloadend = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const base64 = result.split(',')[1] || '';
          if (base64) {
            void sendChildTurnToGemini({
              audioBase64: base64,
              audioMimeType: blob.type || 'audio/mp4',
            });
          } else {
            scheduleAutoSpeechListening();
          }
        };
        reader.onerror = () => {
          scheduleAutoSpeechListening();
        };
        reader.readAsDataURL(blob);
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
    } catch {
      isHoldingMicRef.current = false;
      if (mountedRef.current) {
        setIsHoldingMic(false);
      }
      scheduleAutoSpeechListening();
    }
  };

  const stopHoldRecording = useCallback(() => {
    if (holdMaxDurationTimeoutRef.current !== null) {
      window.clearTimeout(holdMaxDurationTimeoutRef.current);
      holdMaxDurationTimeoutRef.current = null;
    }

    if (!isHoldingMicRef.current) {
      pendingMicReleaseRef.current = true;
      return;
    }

    pendingMicReleaseRef.current = true;
    isHoldingMicRef.current = false;
    setIsHoldingMic(false);

    if (recognitionModeRef.current === 'hold' && recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        flushHoldSpeechTranscript();
        return;
      }
      if (holdStopTimeoutRef.current !== null) {
        window.clearTimeout(holdStopTimeoutRef.current);
      }
      holdStopTimeoutRef.current = window.setTimeout(() => {
        flushHoldSpeechTranscript();
      }, 220);
      return;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
  }, [flushHoldSpeechTranscript]);

  stopHoldRecordingRef.current = stopHoldRecording;

  const startHoldRecording = async () => {
    if (
      farewellTriggeredRef.current ||
      callPhaseRef.current === 'waiting-greeting' ||
      callPhaseRef.current === 'farewell' ||
      callPhaseRef.current === 'ending' ||
      !hasFirstAudioPlayedRef.current ||
      isSendingReplyRef.current ||
      isHoldingMicRef.current ||
      timeLeftRef.current <= farewellThresholdSeconds
    ) {
      return;
    }

    isHoldingMicRef.current = true;
    pendingMicReleaseRef.current = false;
    setIsHoldingMic(true);
    clearListeningIdleCapTimeout();

    // Teto de 10s no hold do mic com auto-envio (stopHoldRecording automático)
    if (holdMaxDurationTimeoutRef.current !== null) {
      window.clearTimeout(holdMaxDurationTimeoutRef.current);
    }
    holdMaxDurationTimeoutRef.current = window.setTimeout(() => {
      holdMaxDurationTimeoutRef.current = null;
      if (isHoldingMicRef.current && mountedRef.current) {
        stopHoldRecordingRef.current();
      }
    }, MIC_HOLD_MAX_MS);

    if (helloTimeoutRef.current !== null) {
      window.clearTimeout(helloTimeoutRef.current);
      helloTimeoutRef.current = null;
    }
    if (callPhaseRef.current === 'hello') {
      callPhaseRef.current = 'conversation';
      setCallPhase('conversation');
    }

    stopSpeechRecognition();
    if (isAudioPlayingRef.current || isSantaAudioPlaying()) {
      await stopSantaAudioWithFade(250);
      const latestPhase = callPhaseRef.current as CallPhase;
      if (
        pendingMicReleaseRef.current ||
        farewellTriggeredRef.current ||
        latestPhase === 'farewell' ||
        latestPhase === 'ending' ||
        !mountedRef.current ||
        callEndedCalledRef.current
      ) {
        isHoldingMicRef.current = false;
        if (mountedRef.current) {
          setIsHoldingMic(false);
        }
        setAudioPlayingState(false);
        resetSpeechGate();
        if (!farewellTriggeredRef.current && latestPhase === 'conversation') {
          setVideoState('listening');
          schedulePostAudioListeningToIdle();
          scheduleAutoSpeechListening();
        }
        return;
      }
    } else {
      stopCurrentSantaVoice();
    }
    setAudioPlayingState(false);
    resetSpeechGate();
    setVideoState('listening');

    const SpeechCtor = getSpeechRecognitionCtor();
    if (SpeechCtor && !speechApiFailedRef.current) {
      try {
        holdTranscriptRef.current = '';
        holdFlushedRef.current = false;

        const recognition = new SpeechCtor();
        recognition.lang = 'pt-BR';
        recognition.continuous = true;
        recognition.interimResults = true;

        recognition.onresult = (event) => {
          if (farewellTriggeredRef.current) return;
          let combined = '';
          for (let i = 0; i < event.results.length; i++) {
            combined += event.results[i][0].transcript + ' ';
          }
          const cleaned = combined.trim();
          if (cleaned) {
            holdTranscriptRef.current = cleaned;
          }
        };

        recognition.onerror = (ev) => {
          const errCode = ev?.error || '';
          if (errCode === 'service-not-allowed' || errCode === 'not-allowed') {
            speechApiFailedRef.current = true;
          }
        };

        recognition.onend = () => {
          if (!isHoldingMicRef.current && recognitionModeRef.current === 'hold') {
            flushHoldSpeechTranscript();
          }
        };

        recognitionModeRef.current = 'hold';
        recognitionRef.current = recognition;
        recognition.start();

        if (pendingMicReleaseRef.current) {
          stopHoldRecording();
        }
        return;
      } catch {
        recognitionModeRef.current = null;
        recognitionRef.current = null;
        speechApiFailedRef.current = true;
      }
    }

    await startMediaRecorderHoldFallback();
  };

  const handlePointerMicDown = (e: React.PointerEvent) => {
    e.preventDefault();
    void startHoldRecording();
  };

  const handlePointerMicUp = (e: React.PointerEvent) => {
    e.preventDefault();
    stopHoldRecording();
  };

  const handleTouchMicStart = (e: React.TouchEvent) => {
    e.preventDefault();
    void startHoldRecording();
  };

  const handleTouchMicEnd = (e: React.TouchEvent) => {
    e.preventDefault();
    stopHoldRecording();
  };

  const handleHangUp = () => {
    finishCallSafely();
  };

  const isFarewellVisualPhase = callPhase === 'farewell' || callPhase === 'ending';

  const isListeningBadge =
    !isFarewellVisualPhase &&
    videoState === 'listening' &&
    !isAudioPlaying &&
    !isSendingReply &&
    !statusNotice &&
    !greetingError &&
    (isHoldingMic || isSpeechListening || (plan.interactive && timeLeft > farewellThresholdSeconds));

  // TASK 5.5: Live mic level meter effect (uses micStreamRef analyser when active, or speech boost/subtle breathing pulse)
  useEffect(() => {
    if (!isCallActive || !isListeningBadge || isFarewellVisualPhase) {
      setMicLevel(0);
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let audioCtx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let micSource: MediaStreamAudioSourceNode | null = null;
    let freqData: Uint8Array<ArrayBuffer> | null = null;

    const stream = micStreamRef.current;
    if (stream && stream.getAudioTracks().length > 0 && typeof window !== 'undefined') {
      try {
        const AudioCtxCtor =
          window.AudioContext ||
          (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
        if (AudioCtxCtor) {
          audioCtx = new AudioCtxCtor();
          micSource = audioCtx.createMediaStreamSource(stream);
          analyser = audioCtx.createAnalyser();
          analyser.fftSize = 64;
          micSource.connect(analyser);
          freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        }
      } catch {
        // Fallback to speech-boost meter below
      }
    }

    const tick = (ts: number) => {
      if (cancelled) return;
      let level = 0;
      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < freqData.length; i++) {
          sum += freqData[i];
        }
        level = Math.min(1, sum / Math.max(1, freqData.length * 140));
      } else {
        micLevelBoostRef.current = Math.max(0, micLevelBoostRef.current * 0.92);
        const pulse = 0.22 + 0.16 * Math.sin(ts / 220);
        level = Math.min(1, Math.max(pulse, micLevelBoostRef.current));
      }
      setMicLevel(level);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      try {
        micSource?.disconnect();
        analyser?.disconnect();
        if (audioCtx && audioCtx.state !== 'closed') {
          void audioCtx.close();
        }
      } catch {
        // Ignore cleanup errors
      }
    };
  }, [isCallActive, isFarewellVisualPhase, isHoldingMic, isListeningBadge]);

  const showPipOffPlaceholder =
    !frontCameraStream || isPipTrackUnavailable || pipVideoState === 'ended';
  const hidePipGracefully = cameraUnavailable && !frontCameraStream;
  const isMicWaitingGreeting = callPhase === 'waiting-greeting' || !hasFirstAudioPlayed;
  const isMicDisabled = isSendingReply || isMicWaitingGreeting;

  return (
    <div
      data-testid="call-screen"
      data-call-active={isCallActive ? 'true' : 'false'}
      data-clip={effectiveVideoState}
      className={`fixed inset-0 h-[100dvh] z-20 flex items-center justify-center bg-[#0B0C10] ${
        isCallActive ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
      }`}
    >
      {/* 9:16 Video Call Stage with h-[100dvh] */}
      <div className="relative w-full h-[100dvh] md:h-[92dvh] md:max-h-[880px] md:w-auto md:aspect-[9/16] bg-[#13151C] md:rounded-3xl overflow-hidden md:border md:border-[#D4AF37]/30 md:shadow-2xl">
        {/* Realistic Santa Photo Poster/Fallback Backdrop */}
        <div className="absolute inset-0 z-0">
          <img
            src="/santa-avatar.png"
            alt="Papai Noel"
            className="w-full h-full object-cover scale-105"
          />
        </div>

        {/* TASK T5: Barra de progresso de download dos vídeos essenciais (hello + goodbye) */}
        {isCallActive && !eagerVideosReady && eagerVideoProgress < 100 && (
          <div className="absolute inset-x-6 top-1/2 -translate-y-1/2 z-[15] flex flex-col items-center gap-2 pointer-events-none">
            <div className="w-full max-w-xs rounded-2xl bg-black/75 backdrop-blur-md border border-[#D4AF37]/40 px-4 py-3 space-y-2 text-center shadow-2xl">
              <p className="text-xs font-medium text-[#F5D97E]">
                Carregando vídeo do Polo Norte... {eagerVideoProgress}%
              </p>
              <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-[#D4AF37] to-[#F5D97E] transition-all duration-150"
                  style={{width: `${eagerVideoProgress}%`}}
                />
              </div>
            </div>
          </div>
        )}

        {/* TASK 2.5, 5.6 & T5: Dois elementos <video> com crossfade 400ms (troca) / 300ms (loop) + scale 1.03->1.0 */}
        {/* Container de vídeo do Papai Noel: zoom/recorte (scale 1.11 + translate -2%) dentro de
            overflow-hidden para tirar a marca d'água (KlingAI/Dreamina) do canto inferior
            direito, mantendo o rosto centralizado. */}
        <div className="absolute inset-0 overflow-hidden scale-[1.11] -translate-x-[2%] -translate-y-[2%]">
        <video
          ref={attachVideoARef}
          src={slotASrc}
          poster="/santa-avatar.png"
          loop={false}
          muted
          playsInline
          autoPlay={!isFarewellFrozen}
          preload="auto"
          onTimeUpdate={(e) => {
            if (activeBufferRef.current !== 'A' || isFarewellFrozen) return;
            const el = e.currentTarget;
            if (Number.isFinite(el.duration) && el.duration > 0.7 && el.duration - el.currentTime <= 0.34) {
              triggerLoopSelfCrossfade(slotASrcRef.current);
            }
          }}
          onEnded={() => {
            if (activeBufferRef.current === 'A' && !isFarewellFrozen) {
              triggerLoopSelfCrossfade(slotASrcRef.current);
            }
          }}
          onLoadedMetadata={(e) => {
            e.currentTarget.playbackRate =
              effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;
          }}
          onPlay={(e) => {
            e.currentTarget.playbackRate =
              effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;
          }}
          onError={() => {
            if (slotASrcRef.current === resolvedHelloSrc || slotASrcRef.current === SANTA_VIDEO_SOURCES.hello) {
              helloVideoFailedRef.current = true;
              setHelloVideoFailed(true);
            }
          }}
          style={{
            transition: `opacity ${transitionDurationMs}ms ease-in-out, transform ${transitionDurationMs}ms ease-in-out`,
            transform: activeBuffer === 'A' ? 'scale(1)' : 'scale(1.03)',
            filter: 'brightness(1.02)',
          }}
          className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${
            activeBuffer === 'A' ? 'z-[12] opacity-100' : 'z-10 opacity-0'
          }`}
        />

        <video
          ref={attachVideoBRef}
          src={slotBSrc}
          poster="/santa-avatar.png"
          loop={false}
          muted
          playsInline
          autoPlay={!isFarewellFrozen}
          preload="auto"
          onTimeUpdate={(e) => {
            if (activeBufferRef.current !== 'B' || isFarewellFrozen) return;
            const el = e.currentTarget;
            if (Number.isFinite(el.duration) && el.duration > 0.7 && el.duration - el.currentTime <= 0.34) {
              triggerLoopSelfCrossfade(slotBSrcRef.current);
            }
          }}
          onEnded={() => {
            if (activeBufferRef.current === 'B' && !isFarewellFrozen) {
              triggerLoopSelfCrossfade(slotBSrcRef.current);
            }
          }}
          onLoadedMetadata={(e) => {
            e.currentTarget.playbackRate =
              effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;
          }}
          onPlay={(e) => {
            e.currentTarget.playbackRate =
              effectiveVideoState === 'talking' && isAudioPlayingRef.current ? 1.05 : 1.0;
          }}
          onError={() => {
            if (slotBSrcRef.current === resolvedHelloSrc || slotBSrcRef.current === SANTA_VIDEO_SOURCES.hello) {
              helloVideoFailedRef.current = true;
              setHelloVideoFailed(true);
            }
          }}
          style={{
            transition: `opacity ${transitionDurationMs}ms ease-in-out, transform ${transitionDurationMs}ms ease-in-out`,
            transform: activeBuffer === 'B' ? 'scale(1)' : 'scale(1.03)',
            filter: 'brightness(1.02)',
          }}
          className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${
            activeBuffer === 'B' ? 'z-[12] opacity-100' : 'z-10 opacity-0'
          }`}
        />
        </div>

        {/* Top Scrim + Timer ("Feliz Natal!" only on farewell audio onEnd) + Golden-Framed Child Front Camera PiP */}
        <div className="absolute inset-x-0 top-0 z-20 pt-safe px-4 pt-4 pb-12 bg-gradient-to-b from-black/75 via-black/30 to-transparent flex items-start justify-between gap-3 pointer-events-none">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span
                className={`text-sm sm:text-base font-semibold tabular-nums px-2.5 py-1 rounded-lg bg-black/55 backdrop-blur-md border ${
                  farewellAudioEnded || isFarewellVisualPhase || timeLeft <= farewellThresholdSeconds
                    ? 'border-[#D4AF37]/70 text-[#F5D97E]'
                    : 'border-white/15 text-white'
                }`}
                style={{fontFamily: farewellAudioEnded ? 'var(--font-display)' : 'var(--font-mono)'}}
              >
                {farewellAudioEnded ? 'Feliz Natal!' : formatTimer(timeLeft)}
              </span>
            </div>
            <p className="text-xs font-medium text-white/90 drop-shadow">
              Papai Noel · Polo Norte
            </p>
          </div>

          {/* TASK 2.4, 4.8 & T6: Child Camera PiP (oculta graciosamente se permissão for negada) */}
          {!hidePipGracefully && (
            <div className="w-24 h-32 sm:w-28 sm:h-36 rounded-2xl p-[2px] bg-gradient-to-br from-[#FCE8A6] via-[#D4AF37] to-[#8C6812] shadow-[0_0_26px_rgba(212,175,55,0.45)] ring-1 ring-[#F5D97E]/40 shrink-0 relative">
              <div className="w-full h-full rounded-[14px] overflow-hidden bg-[#13151C]/95 relative">
                {frontCameraStream && (
                  <video
                    ref={childCamRef}
                    autoPlay
                    muted
                    playsInline
                    onLoadedData={() => setPipReady(true)}
                    onPlaying={() => {
                      setPipVideoState('playing');
                      setPipReady(true);
                      const track = frontCameraStream.getVideoTracks()[0];
                      if (track && track.readyState === 'live' && !track.muted && track.enabled) {
                        setIsPipTrackUnavailable(false);
                      }
                    }}
                    onWaiting={() => setPipVideoState('waiting')}
                    onEnded={() => {
                      setPipReady(false);
                      setPipVideoState('ended');
                      setIsPipTrackUnavailable(true);
                      requestNewCameraStreamIfNeeded();
                    }}
                    className={`w-full h-full object-cover transition-opacity duration-200 ${
                      cameraFacingMode !== 'environment' ? 'scale-x-[-1]' : ''
                    } ${showPipOffPlaceholder || !pipReady ? 'opacity-0' : 'opacity-100'}`}
                  />
                )}

                {showPipOffPlaceholder && (
                  <div className="absolute inset-0 w-full h-full flex flex-col items-center justify-center gap-1.5 text-[#C7C2B6] p-2 text-center bg-[#13151C]/95">
                    <CameraOff className="w-5 h-5 text-[#D4AF37]/80" aria-hidden="true" />
                    <span className="text-[11px] font-medium leading-tight text-[#E5E0D4]">
                      Câmera desligada
                    </span>
                  </div>
                )}

                {!showPipOffPlaceholder && !pipReady && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 bg-white/10 rounded-xl animate-pulse pointer-events-none">
                    <Camera className="w-5 h-5 text-[#F5D97E]/80" aria-hidden="true" />
                  </div>
                )}

                {onToggleCameraFacing && !showPipOffPlaceholder && (
                  <button
                    type="button"
                    onClick={onToggleCameraFacing}
                    aria-label="Alternar câmera frontal ou traseira"
                    title="Virar câmera"
                    className="pointer-events-auto absolute top-1.5 right-1.5 z-20 w-7 h-7 rounded-full bg-black/65 hover:bg-black/85 border border-white/25 text-white flex items-center justify-center transition-colors cursor-pointer"
                  >
                    <SwitchCamera className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}

                {showMotionlessHint && !showPipOffPlaceholder && pipReady && (
                  <div className="absolute inset-x-1 bottom-1.5 z-20 px-1.5 py-0.5 rounded-md bg-black/75 border border-[#D4AF37]/40 text-center pointer-events-none">
                    <span className="block text-[9px] font-medium leading-tight text-[#F5D97E]">
                      Aponte a câmera para o rosto
                    </span>
                  </div>
                )}

                <div
                  aria-hidden="true"
                  className="absolute inset-0 pointer-events-none rounded-[14px] shadow-[inset_0_0_14px_rgba(212,175,55,0.28)]"
                />
              </div>
            </div>
          )}
        </div>

        {/* Greeting Error Card with Retry Action */}
        {greetingError && callPhase !== 'ending' && (
          <div className="absolute inset-0 z-30 flex items-center justify-center px-5 bg-[#0B0C10]/80 backdrop-blur-md">
            <div
              role="alert"
              className="w-full max-w-xs rounded-2xl border border-[#D4AF37]/45 bg-[#13151C]/95 p-5 text-center space-y-4 shadow-2xl"
            >
              <div className="w-11 h-11 mx-auto rounded-full bg-amber-500/15 border border-amber-400/40 flex items-center justify-center text-[#F5D97E]">
                <AlertTriangle className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="space-y-1.5">
                <h3
                  className="text-base font-semibold text-[#F7F4EC]"
                  style={{fontFamily: 'var(--font-display)'}}
                >
                  Sinal instável no Polo Norte
                </h3>
                <p className="text-xs text-[#C7C2B6] leading-relaxed">{greetingError}</p>
                <p className="text-[11px] text-[#F5D97E]">
                  {isBgRetryingGreeting && isPreparingCall
                    ? 'Reconectando automaticamente em segundo plano...'
                    : 'Tentativa automática em segundo plano a cada 15s.'}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={handleRetryGreeting}
                  disabled={isPreparingCall && !isBgRetryingGreeting}
                  className="w-full min-h-[46px] px-4 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] active:scale-[0.98] transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  {isPreparingCall ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>Reconectando...</span>
                    </>
                  ) : (
                    <>
                      <RotateCcw className="w-4 h-4" aria-hidden="true" />
                      <span>Tentar novamente</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleHangUp}
                  className="w-full min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 cursor-pointer"
                >
                  Encerrar chamada
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Clean Bottom Scrim + pb-[env(safe-area-inset-bottom)] so Mic & Hang Up never hide behind mobile bars */}
        <div className="absolute inset-x-0 bottom-0 z-20 px-5 pt-12 pb-[calc(1rem+env(safe-area-inset-bottom))] bg-gradient-to-t from-black/90 via-black/55 to-transparent flex flex-col items-center gap-3">
          {/* Discreet Live State Indicator Only */}
          <div className="min-h-[28px] flex flex-col items-center justify-center gap-1.5">
            {statusNotice && !isFarewellVisualPhase && (
              <span className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-[#D4AF37]/40 text-xs font-medium text-[#F5D97E]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#D4AF37]" aria-hidden="true" />
                <span>{statusNotice}</span>
              </span>
            )}

            {!statusNotice && !greetingError && callPhase === 'waiting-greeting' && (
              <span className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-[#D4AF37]/40 text-xs font-medium text-[#F5D97E]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#D4AF37]" aria-hidden="true" />
                <span>Conectando ao Polo Norte...</span>
              </span>
            )}

            {!statusNotice && !greetingError && !isFarewellVisualPhase && isAudioPlaying && (
              <span className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-[#D4AF37]/40 text-xs font-medium text-[#F5D97E]">
                Papai Noel falando...
              </span>
            )}

            {!statusNotice && !greetingError && !isFarewellVisualPhase && isSendingReply && (
              <span className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-white/15 text-xs font-medium text-[#E5E7EB]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#D4AF37]" aria-hidden="true" />
                <span>Papai Noel está pensando...</span>
              </span>
            )}

            {!isFarewellVisualPhase && isListeningBadge && (
              <span className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-emerald-400/40 text-xs font-medium text-emerald-200">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>Ouvindo...</span>
                <span className="inline-flex items-end gap-[2px] h-3" aria-hidden="true">
                  {[0.45, 0.75, 1, 0.6].map((weight, barIdx) => {
                    const hPct = Math.round(Math.max(25, Math.min(100, micLevel * weight * 110)));
                    return (
                      <span
                        key={barIdx}
                        style={{height: `${hPct}%`}}
                        className="w-[2.5px] rounded-full bg-emerald-400 transition-all duration-75"
                      />
                    );
                  })}
                </span>
              </span>
            )}

            {!isFarewellVisualPhase && showSpeakCloserHint && plan.interactive && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/70 border border-[#D4AF37]/40 text-[11px] font-medium text-[#F5D97E]">
                <span>Fale pertinho do celular</span>
              </span>
            )}
          </div>

          {/* Hang Up Button + 40px Circular Bottom-Right Mic Fallback (60s/familia only, hidden in farewell & 15s/30s) */}
          <div className="relative w-full flex items-center justify-center">
            <button
              type="button"
              onClick={handleHangUp}
              aria-label="Encerrar chamada"
              className="w-14 h-14 rounded-full bg-red-600 hover:bg-red-500 active:scale-95 text-white flex items-center justify-center shadow-[0_8px_24px_rgba(220,38,38,0.45)] transition-transform cursor-pointer"
            >
              <PhoneOff className="w-6 h-6" aria-hidden="true" />
            </button>

            {plan.interactive && timeLeft > farewellThresholdSeconds && !isFarewellVisualPhase && (
              <button
                type="button"
                onPointerDown={handlePointerMicDown}
                onPointerUp={handlePointerMicUp}
                onPointerCancel={handlePointerMicUp}
                onTouchStart={handleTouchMicStart}
                onTouchEnd={handleTouchMicEnd}
                onTouchCancel={handleTouchMicEnd}
                onContextMenu={(e) => e.preventDefault()}
                disabled={isMicDisabled}
                aria-label="Segurar para falar"
                title="Segurar para falar"
                className={`absolute right-0 bottom-2 w-10 h-10 rounded-full select-none touch-none flex items-center justify-center transition-all border shadow-md ${
                  isMicWaitingGreeting
                    ? 'bg-[#1D202A]/80 text-[#7E7A70] border-white/10 opacity-50 cursor-not-allowed'
                    : isHoldingMic
                      ? 'bg-emerald-500 text-[#0B0C10] border-emerald-300 scale-110 shadow-[0_0_20px_rgba(16,185,129,0.6)] cursor-pointer'
                      : isSendingReply
                        ? 'bg-[#1D202A] text-[#D4AF37] border-[#D4AF37]/40 cursor-wait'
                        : 'bg-black/65 hover:bg-black/85 text-[#F5D97E] border-[#D4AF37]/45 cursor-pointer'
                }`}
              >
                {isSendingReply ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mic className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
