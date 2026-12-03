// Mobile-safe AudioContext + HTMLAudio fallback engine for iOS Safari & Android Chrome

let sharedAudioCtx: AudioContext | null = null;
let activeSourceNode: AudioBufferSourceNode | null = null;
let activeDryGain: GainNode | null = null;
let activeNodeCleanup: (() => void) | null = null;
let activeHtmlAudio: HTMLAudioElement | null = null;
let activeTimerId: number | null = null;
let activeFadeTimerId: number | null = null;
let activeAnimFrameId: number | null = null;
let ringtoneTimer: number | null = null;
let activePlaybackGeneration = 0;
let activeQueueAbortGeneration = 0;
let latestDispatchSeq = 0;
let activeEndPromise: Promise<void> | null = null;
let activeEndResolver: (() => void) | null = null;

// Timers das trocas de boca (talking/listening) agendadas pelo som real do AudioBuffer.
let activeMouthTimers: number[] = [];

const TRUE_PEAK_MINUS_1DBFS = Math.pow(10, -1 / 20); // ~0.89125 (-1 dBFS)
let cachedSoftClipCurve: Float32Array<ArrayBuffer> | null = null;

function getSoftClipTanhCurve(): Float32Array<ArrayBuffer> {
  if (cachedSoftClipCurve) return cachedSoftClipCurve;
  const samples = 4096;
  const buffer = new ArrayBuffer(samples * 4);
  const curve = new Float32Array(buffer);
  const limit = TRUE_PEAK_MINUS_1DBFS;
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = limit * Math.tanh(x / limit);
  }
  cachedSoftClipCurve = curve;
  return curve;
}

function resolveActiveEndPromise(): void {
  if (activeEndResolver) {
    const resolve = activeEndResolver;
    activeEndResolver = null;
    activeEndPromise = null;
    resolve();
  }
}

function createActiveEndPromise(): () => void {
  resolveActiveEndPromise();
  let settled = false;
  activeEndPromise = new Promise<void>((resolve) => {
    activeEndResolver = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
  });
  return () => {
    resolveActiveEndPromise();
  };
}

export function isSantaAudioPlaying(): boolean {
  return Boolean(activeSourceNode || activeHtmlAudio || activeTimerId !== null);
}

export async function waitForCurrentSantaAudioEnd(): Promise<void> {
  if (!activeEndPromise) return;
  await activeEndPromise;
}

export interface PlaySantaAudioResult {
  playedSource: 'audiocontext' | 'htmlaudio' | 'none';
  durationMs?: number;
  error?: string;
}

function getAudioContextClass(): typeof AudioContext | undefined {
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext || win.webkitAudioContext;
}

export function getOrCreateAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!sharedAudioCtx) {
    const Ctx = getAudioContextClass();
    if (!Ctx) return null;
    sharedAudioCtx = new Ctx();
  }
  return sharedAudioCtx;
}

/**
 * Calculates normalized speech energy strictly inside the human vocal band (300 Hz - 3400 Hz).
 */
function computeSpeechBandVolume(
  analyser: AnalyserNode,
  freqData: Uint8Array<ArrayBuffer>,
  sampleRate: number
): number {
  analyser.getByteFrequencyData(freqData);
  const binHz = sampleRate / analyser.fftSize;
  if (!Number.isFinite(binHz) || binHz <= 0) return 0;

  const minBin = Math.max(0, Math.floor(300 / binHz));
  const maxBin = Math.min(freqData.length - 1, Math.ceil(3400 / binHz));
  if (maxBin < minBin) return 0;

  let sum = 0;
  let count = 0;
  for (let i = minBin; i <= maxBin; i++) {
    sum += freqData[i];
    count += 1;
  }
  return count > 0 ? sum / count / 255 : 0;
}

// ---------------------------------------------------------------------------
// Boca guiada pelo SOM REAL (análise do AudioBuffer, não por polling de volume).
// Antes de tocar, analisamos o RMS em janelas de 20ms e agendamos as trocas
// talking/listening pelos tempos do próprio audioCtx (precisão de milissegundos):
//   - abre a boca após 60ms acima do limiar;
//   - fecha após 180ms de silêncio;
//   - segura 150ms extras no final (a boca nunca fecha colada no último frame).
// ---------------------------------------------------------------------------
const MOUTH_WINDOW_MS = 20;
const MOUTH_OPEN_MS = 60;
const MOUTH_CLOSE_MS = 180;
const MOUTH_TAIL_HOLD_MS = 150;
const MOUTH_MIN_THRESHOLD = 0.008;
const MOUTH_THRESHOLD_RATIO = 0.18;

export interface MouthScheduleEntry {
  atMs: number;
  talking: boolean;
}

let santaMouthListener: ((talking: boolean) => void) | null = null;

/**
 * Registra o consumidor das trocas de boca (talking/listening) guiadas pelo som real.
 * O VideoCallScreen chama isto uma vez; todo áudio tocado via AudioContext passa a
 * dirigir a boca por este canal (em vez do polling de volume por AnalyserNode).
 */
export function setSantaMouthListener(listener: ((talking: boolean) => void) | null): void {
  santaMouthListener = listener;
}

/**
 * Analisa o AudioBuffer em janelas de 20ms (RMS por janela) e devolve a lista de
 * transições talking/listening com tempos relativos ao início do áudio (ms).
 */
export function computeMouthSchedule(buffer: AudioBuffer): MouthScheduleEntry[] {
  const sampleRate = buffer.sampleRate || 24000;
  const windowSamples = Math.max(1, Math.round((MOUTH_WINDOW_MS / 1000) * sampleRate));
  const totalWindows = Math.floor(buffer.length / windowSamples);
  if (totalWindows < 1) return [];

  const channelCount = Math.max(1, buffer.numberOfChannels);
  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c++) {
    channels.push(buffer.getChannelData(c));
  }

  const rms = new Float32Array(totalWindows);
  let peak = 0;
  for (let w = 0; w < totalWindows; w++) {
    const start = w * windowSamples;
    let sumSq = 0;
    for (let i = 0; i < windowSamples; i++) {
      let sample = 0;
      for (let c = 0; c < channelCount; c++) {
        sample += channels[c][start + i] || 0;
      }
      sample /= channelCount;
      sumSq += sample * sample;
    }
    const value = Math.sqrt(sumSq / windowSamples);
    rms[w] = value;
    if (value > peak) peak = value;
  }
  if (peak <= 0) return [];

  const threshold = Math.max(MOUTH_MIN_THRESHOLD, peak * MOUTH_THRESHOLD_RATIO);
  const openWindows = Math.max(1, Math.round(MOUTH_OPEN_MS / MOUTH_WINDOW_MS));
  const closeWindows = Math.max(1, Math.round(MOUTH_CLOSE_MS / MOUTH_WINDOW_MS));

  const schedule: MouthScheduleEntry[] = [];
  let talking = false;
  let aboveRun = 0;
  let belowRun = 0;
  for (let w = 0; w < totalWindows; w++) {
    const isSpeech = rms[w] >= threshold;
    if (isSpeech) {
      aboveRun += 1;
      belowRun = 0;
      if (!talking && aboveRun >= openWindows) {
        talking = true;
        // Abre a boca 60ms depois do início da fala (3ª janela consecutiva acima do limiar).
        schedule.push({atMs: (w + 1) * MOUTH_WINDOW_MS, talking: true});
      }
    } else {
      belowRun += 1;
      aboveRun = 0;
      if (talking && belowRun >= closeWindows) {
        talking = false;
        // Fecha 180ms depois do início do silêncio (9ª janela consecutiva abaixo do limiar).
        schedule.push({atMs: (w + 1) * MOUTH_WINDOW_MS, talking: false});
      }
    }
  }

  // Hold de 150ms no final para a boca não fechar colada no último frame.
  if (schedule.length > 0) {
    const last = schedule[schedule.length - 1];
    if (!last.talking) {
      last.atMs += MOUTH_TAIL_HOLD_MS;
    } else {
      schedule.push({atMs: totalWindows * MOUTH_WINDOW_MS + MOUTH_TAIL_HOLD_MS, talking: false});
    }
  }

  return schedule;
}

function clearMouthTimers(): void {
  if (activeMouthTimers.length === 0) return;
  for (const id of activeMouthTimers) {
    window.clearTimeout(id);
  }
  activeMouthTimers = [];
}

/**
 * MUST be invoked synchronously inside the "Atender" button click handler.
 * Resumes the AudioContext and plays a 1-sample silent buffer to unlock
 * future asynchronous audio playback on iOS Safari & Android Chrome.
 */
export function unlockAudioContext(): AudioContext | null {
  const ctx = getOrCreateAudioContext();
  if (!ctx) return null;

  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => undefined);
  }

  try {
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    // Ignore if already unlocked
  }

  return ctx;
}

/**
 * Plays sparkling Christmas sleigh-bell chimes when checking the Nice List.
 * Must be triggered from a user gesture so iOS/Android allows AudioContext playback.
 */
export function playMagicBellsSound(): void {
  const ctx = unlockAudioContext();
  if (!ctx) return;

  const scheduleNotes = () => {
    const now = ctx.currentTime;
    const notes = [
      {freq: 659.25, delay: 0, duration: 0.5},
      {freq: 783.99, delay: 0.11, duration: 0.5},
      {freq: 1046.5, delay: 0.22, duration: 0.65},
      {freq: 1318.51, delay: 0.34, duration: 0.75},
      {freq: 1567.98, delay: 0.48, duration: 1.0},
    ];

    notes.forEach(({freq, delay, duration}) => {
      try {
        const osc = ctx.createOscillator();
        const harmonic = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + delay);

        harmonic.type = 'triangle';
        harmonic.frequency.setValueAtTime(freq * 2, now + delay);

        gain.gain.setValueAtTime(0.0001, now + delay);
        gain.gain.exponentialRampToValueAtTime(0.11, now + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + duration);

        osc.connect(gain);
        harmonic.connect(gain);
        gain.connect(ctx.destination);

        osc.start(now + delay);
        harmonic.start(now + delay);
        osc.stop(now + delay + duration + 0.05);
        harmonic.stop(now + delay + duration + 0.05);
      } catch {
        // Ignore scheduling error
      }
    });
  };

  if (ctx.state === 'suspended') {
    ctx.resume().then(scheduleNotes).catch(() => undefined);
  } else {
    scheduleNotes();
  }
}

export function stopCurrentSantaVoice(): void {
  activePlaybackGeneration += 1;
  activeQueueAbortGeneration += 1;

  clearMouthTimers();

  if (activeFadeTimerId !== null) {
    window.clearInterval(activeFadeTimerId);
    activeFadeTimerId = null;
  }

  if (activeAnimFrameId !== null) {
    window.cancelAnimationFrame(activeAnimFrameId);
    activeAnimFrameId = null;
  }

  if (activeTimerId !== null) {
    window.clearTimeout(activeTimerId);
    activeTimerId = null;
  }

  if (activeSourceNode) {
    try {
      activeSourceNode.onended = null;
      activeSourceNode.stop();
    } catch {
      // Ignore already stopped source
    }
    activeSourceNode = null;
  }

  activeDryGain = null;

  if (activeNodeCleanup) {
    try {
      activeNodeCleanup();
    } catch {
      // Ignore node disconnect errors
    }
    activeNodeCleanup = null;
  }

  if (activeHtmlAudio) {
    try {
      activeHtmlAudio.onended = null;
      activeHtmlAudio.onerror = null;
      activeHtmlAudio.pause();
      activeHtmlAudio.src = '';
    } catch {
      // Ignore already stopped HTMLAudio
    }
    activeHtmlAudio = null;
  }

  resolveActiveEndPromise();
}

export async function stopSantaAudioWithFade(fadeMs = 250): Promise<void> {
  // Always cancel any pending queued items waiting behind the current audio
  activeQueueAbortGeneration += 1;

  const hasActive = Boolean(activeSourceNode || activeHtmlAudio || activeTimerId !== null);
  if (!hasActive || fadeMs <= 0) {
    stopCurrentSantaVoice();
    return;
  }

  if (activeFadeTimerId !== null) {
    window.clearInterval(activeFadeTimerId);
    activeFadeTimerId = null;
  }

  const targetGen = activePlaybackGeneration;

  if (activeDryGain && sharedAudioCtx && sharedAudioCtx.state === 'running') {
    try {
      const now = sharedAudioCtx.currentTime;
      activeDryGain.gain.cancelScheduledValues(now);
      activeDryGain.gain.setValueAtTime(Math.max(0.0001, activeDryGain.gain.value), now);
      activeDryGain.gain.linearRampToValueAtTime(0.0001, now + fadeMs / 1000);
    } catch {
      // Fallback to immediate stop below
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, fadeMs));
    if (activePlaybackGeneration === targetGen) {
      stopCurrentSantaVoice();
    }
    return;
  }

  if (activeHtmlAudio) {
    const htmlEl = activeHtmlAudio;
    const startVol = htmlEl.volume || 1;
    const steps = Math.max(4, Math.round(fadeMs / 25));
    const stepMs = fadeMs / steps;
    let currentStep = 0;

    await new Promise<void>((resolve) => {
      activeFadeTimerId = window.setInterval(() => {
        currentStep += 1;
        if (
          activePlaybackGeneration !== targetGen ||
          activeHtmlAudio !== htmlEl ||
          currentStep >= steps
        ) {
          if (activeFadeTimerId !== null) {
            window.clearInterval(activeFadeTimerId);
            activeFadeTimerId = null;
          }
          resolve();
          return;
        }
        try {
          htmlEl.volume = Math.max(0, startVol * (1 - currentStep / steps));
        } catch {
          // Ignore volume lock (e.g., iOS read-only volume)
        }
      }, stepMs);
    });
    if (activePlaybackGeneration === targetGen) {
      stopCurrentSantaVoice();
    }
    return;
  }

  stopCurrentSantaVoice();
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const sanitized = base64.replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = sanitized.length % 4 ? '='.repeat(4 - (sanitized.length % 4)) : '';
  const binary = window.atob(sanitized + pad);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

function wrapL16PcmToWav(
  pcmBuffer: ArrayBuffer,
  audioMimeType?: string | null
): {buffer: ArrayBuffer; mimeType: string; wrapped: boolean} {
  const lower = (audioMimeType || '').toLowerCase();
  if (
    !lower.startsWith('audio/l16') &&
    !lower.startsWith('audio/pcm') &&
    !lower.startsWith('audio/raw')
  ) {
    return {buffer: pcmBuffer, mimeType: audioMimeType || 'audio/wav', wrapped: false};
  }

  const rateMatch = lower.match(/rate=(\d+)/);
  const sampleRate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
  const pcmLen = pcmBuffer.byteLength;
  const wavBuffer = new ArrayBuffer(44 + pcmLen);
  const view = new DataView(wavBuffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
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
  view.setUint32(40, pcmLen, true);
  new Uint8Array(wavBuffer, 44).set(new Uint8Array(pcmBuffer));

  return {buffer: wavBuffer, mimeType: 'audio/wav', wrapped: true};
}

async function playWithHtmlAudioElement({
  generationId,
  audioBase64,
  audioMimeType,
  onStart,
  onEnd,
  onAudioVolume,
}: {
  generationId: number;
  audioBase64: string;
  audioMimeType?: string | null;
  onStart?: (meta?: {durationMs?: number}) => void;
  onEnd?: () => void;
  onAudioVolume?: (volume: number) => void;
}): Promise<{started: boolean; durationMs?: number}> {
  let mediaSource: MediaElementAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;

  const disconnectHtmlNodes = () => {
    try {
      mediaSource?.disconnect();
      analyser?.disconnect();
    } catch {
      // Ignore disconnect errors on cleanup
    }
    mediaSource = null;
    analyser = null;
  };

  try {
    if (generationId !== activePlaybackGeneration) return {started: false};

    const safeMime = (audioMimeType || 'audio/wav').split(';')[0].trim() || 'audio/wav';
    const audio = new Audio(`data:${safeMime};base64,${audioBase64}`);
    audio.preload = 'auto';
    activeHtmlAudio = audio;

    let started = false;
    let ended = false;
    let analyserConnected = false;

    const cleanupAnim = () => {
      if (activeAnimFrameId !== null) {
        window.cancelAnimationFrame(activeAnimFrameId);
        activeAnimFrameId = null;
      }
      onAudioVolume?.(0);
    };

    const finishOnce = () => {
      if (ended) return;
      ended = true;
      cleanupAnim();
      disconnectHtmlNodes();
      if (activeNodeCleanup === disconnectHtmlNodes) {
        activeNodeCleanup = null;
      }
      audio.onended = null;
      audio.onerror = null;
      if (activeHtmlAudio === audio) {
        activeHtmlAudio = null;
      }
      if (generationId === activePlaybackGeneration) {
        onEnd?.();
      }
    };

    audio.onended = finishOnce;
    audio.onerror = finishOnce;

    await new Promise<void>((resolve, reject) => {
      const onCanPlay = () => {
        audio.removeEventListener('canplay', onCanPlay);
        audio.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        audio.removeEventListener('canplay', onCanPlay);
        audio.removeEventListener('error', onErr);
        reject(new Error(`HTMLAudio canplay error for ${safeMime}`));
      };
      if (audio.readyState >= 3) {
        resolve();
      } else {
        audio.addEventListener('canplay', onCanPlay, {once: true});
        audio.addEventListener('error', onErr, {once: true});
      }
    });

    if (generationId !== activePlaybackGeneration) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = '';
      if (activeHtmlAudio === audio) {
        activeHtmlAudio = null;
      }
      return {started: false};
    }

    if (onAudioVolume) {
      const ctx = getOrCreateAudioContext();
      if (ctx) {
        try {
          if (ctx.state === 'suspended') {
            await ctx.resume();
          }
          if (generationId !== activePlaybackGeneration) {
            audio.onended = null;
            audio.onerror = null;
            audio.pause();
            audio.src = '';
            if (activeHtmlAudio === audio) {
              activeHtmlAudio = null;
            }
            return {started: false};
          }
          mediaSource = ctx.createMediaElementSource(audio);
          analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          mediaSource.connect(analyser);
          analyser.connect(ctx.destination);
          activeNodeCleanup = disconnectHtmlNodes;
          analyserConnected = true;

          const activeAnalyser = analyser;
          const data = new Uint8Array(activeAnalyser.frequencyBinCount);
          const checkVolume = () => {
            if (
              ended ||
              activeHtmlAudio !== audio ||
              generationId !== activePlaybackGeneration
            ) {
              return;
            }
            onAudioVolume(computeSpeechBandVolume(activeAnalyser, data, ctx.sampleRate));
            activeAnimFrameId = window.requestAnimationFrame(checkVolume);
          };
          activeAnimFrameId = window.requestAnimationFrame(checkVolume);
        } catch {
          disconnectHtmlNodes();
          analyserConnected = false;
        }
      }
    }

    await audio.play();
    if (generationId !== activePlaybackGeneration) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = '';
      cleanupAnim();
      disconnectHtmlNodes();
      if (activeHtmlAudio === audio) {
        activeHtmlAudio = null;
      }
      return {started: false};
    }

    started = true;
    const durationMs =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? Math.round(audio.duration * 1000)
        : undefined;
    onStart?.(durationMs ? {durationMs} : undefined);
    console.info(
      `[AudioEngine] Reproduzindo áudio real via HTMLAudioElement (${safeMime}, durationMs=${durationMs ?? 'desconhecido'}).`
    );

    if (onAudioVolume && !analyserConnected) {
      const pulseFallback = () => {
        if (
          ended ||
          activeHtmlAudio !== audio ||
          audio.paused ||
          generationId !== activePlaybackGeneration
        ) {
          return;
        }
        onAudioVolume(0.12);
        activeAnimFrameId = window.requestAnimationFrame(pulseFallback);
      };
      activeAnimFrameId = window.requestAnimationFrame(pulseFallback);
    }

    return {started, durationMs};
  } catch (err) {
    disconnectHtmlNodes();
    if (activeNodeCleanup === disconnectHtmlNodes) {
      activeNodeCleanup = null;
    }
    if (activeHtmlAudio) {
      activeHtmlAudio.onended = null;
      activeHtmlAudio.onerror = null;
      activeHtmlAudio = null;
    }
    console.warn('[AudioEngine] Falha ao tocar via HTMLAudioElement:', err);
    return {started: false};
  }
}

export async function playSantaAudio({
  audioBase64,
  audioMimeType,
  fallbackText,
  disableBrowserFallback,
  queueIfPlaying,
  fadeOutMs,
  onStart,
  onEnd,
  onAudioVolume,
  onMouth,
  onError,
}: {
  audioBase64: string | null;
  audioMimeType?: string | null;
  fallbackText: string;
  useBrowserFallback?: boolean;
  disableBrowserFallback?: boolean;
  queueIfPlaying?: boolean;
  fadeOutMs?: number;
  onStart?: (meta?: {durationMs?: number}) => void;
  onEnd?: () => void;
  onAudioVolume?: (volume: number) => void;
  onMouth?: (talking: boolean) => void;
  onError?: (message: string) => void;
}): Promise<PlaySantaAudioResult> {
  const myDispatchSeq = ++latestDispatchSeq;
  const queueTicket = activeQueueAbortGeneration;

  // Strict single-queue guarantee: never allow two audios simultaneously.
  // Queued calls strictly wait for the previous audio's 'ended' event (even across async decode).
  if (queueIfPlaying) {
    while (activeEndPromise || isSantaAudioPlaying()) {
      if (activeEndPromise) {
        await activeEndPromise;
      } else {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
      }
      if (queueTicket !== activeQueueAbortGeneration) {
        return {playedSource: 'none'};
      }
    }
  } else if (isSantaAudioPlaying() || activeEndPromise) {
    if (fadeOutMs === 0) {
      stopCurrentSantaVoice();
    } else {
      await stopSantaAudioWithFade(fadeOutMs ?? 250);
      if (myDispatchSeq !== latestDispatchSeq) {
        return {playedSource: 'none'};
      }
    }
  }

  const generationId = ++activePlaybackGeneration;
  const finishActiveEndPromise = createActiveEndPromise();

  let endedNotified = false;
  const notifyEndOnce = () => {
    if (endedNotified) return;
    endedNotified = true;
    finishActiveEndPromise();
    onEnd?.();
  };

  let startedNotified = false;
  const notifyStartOnce = (meta?: {durationMs?: number}) => {
    if (!startedNotified) {
      startedNotified = true;
      onStart?.(meta);
    }
  };

  let decodeFailureReason = '';

  if (audioBase64) {
    try {
      const rawBuffer = base64ToArrayBuffer(audioBase64);
      const normalized = wrapL16PcmToWav(rawBuffer, audioMimeType);
      const normalizedBase64 = normalized.wrapped
        ? arrayBufferToBase64(normalized.buffer)
        : audioBase64;
      const normalizedMime = normalized.mimeType;

      console.info(
        `[AudioEngine] Recebido audioBase64 (len=${audioBase64.length}, mimeType="${audioMimeType || 'desconhecido'}", normalizado="${normalizedMime}", bytes=${normalized.buffer.byteLength}).`
      );

      // (a) Tentar tocar via AudioContext (decodificando o ArrayBuffer)
      const ctx = getOrCreateAudioContext();
      if (ctx) {
        try {
          if (ctx.state === 'suspended') {
            await ctx.resume();
          }
          const decoded = await ctx.decodeAudioData(normalized.buffer.slice(0));
          if (generationId !== activePlaybackGeneration) {
            finishActiveEndPromise();
            return {playedSource: 'none'};
          }

          const source = ctx.createBufferSource();
          source.buffer = decoded;

          // Boca guiada pelo som real (onMouth explícito ou listener global). Quando há
          // um listener de boca, NÃO usamos o polling de volume por AnalyserNode.
          const mouthListener = onMouth ?? santaMouthListener;
          const useRealtimeVolume = Boolean(onAudioVolume) && !mouthListener;

          // (1) Corte subsônico limpo (highpass 80Hz)
          const highPassFilter = ctx.createBiquadFilter();
          highPassFilter.type = 'highpass';
          highPassFilter.frequency.value = 80;

          // (2) Corpo acolhedor nos graves sem embolar (lowshelf 190Hz, +3.5dB)
          const lowShelfFilter = ctx.createBiquadFilter();
          lowShelfFilter.type = 'lowshelf';
          lowShelfFilter.frequency.value = 190;
          lowShelfFilter.gain.value = 3.5;

          // (3) Clareza e calor humano na dicção (peaking 3000Hz, +2.5dB, Q = 1)
          const presenceFilter = ctx.createBiquadFilter();
          presenceFilter.type = 'peaking';
          presenceFilter.frequency.value = 3000;
          presenceFilter.Q.value = 1;
          presenceFilter.gain.value = 2.5;

          // (4) Suavização suave acima da voz (lowpass 15500Hz)
          const lowPassFilter = ctx.createBiquadFilter();
          lowPassFilter.type = 'lowpass';
          lowPassFilter.frequency.value = 15500;

          // (5) AnalyserNode para banda vocal (300Hz - 3400Hz)
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;

          // (6) Compressor/Limiter para evitar clipping em alto-falantes de celular
          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -18;
          compressor.knee.value = 20;
          compressor.ratio.value = 4;
          compressor.attack.value = 0.004;
          compressor.release.value = 0.18;

          // (7) WaveShaper soft-clip (tanh) após compressor limitando true-peak a -1 dBFS (~0.891)
          const softClipper = ctx.createWaveShaper();
          softClipper.curve = getSoftClipTanhCurve();
          softClipper.oversample = '4x';

          // (8) Ganho final seco (sem ConvolverNode / wetGain)
          const dryGain = ctx.createGain();
          dryGain.gain.value = 1.0;

          // Grafo final: source -> highpass -> lowshelf -> presence -> lowpass -> analyser -> compressor -> softClipper -> dryGain -> destination
          source.connect(highPassFilter);
          highPassFilter.connect(lowShelfFilter);
          lowShelfFilter.connect(presenceFilter);
          presenceFilter.connect(lowPassFilter);
          lowPassFilter.connect(analyser);
          analyser.connect(compressor);
          compressor.connect(softClipper);
          softClipper.connect(dryGain);
          dryGain.connect(ctx.destination);

          let disconnectSpeechNodes: (() => void) | null = null;
          try {
            source.onended = () => {
              if (activeAnimFrameId !== null) {
                window.cancelAnimationFrame(activeAnimFrameId);
                activeAnimFrameId = null;
              }
              if (activeSourceNode === source) {
                activeSourceNode = null;
              }
              if (activeDryGain === dryGain) {
                activeDryGain = null;
              }
              if (activeNodeCleanup === disconnectSpeechNodes) {
                activeNodeCleanup = null;
              }
              disconnectSpeechNodes?.();
              onAudioVolume?.(0);
              if (generationId === activePlaybackGeneration) {
                notifyEndOnce();
              } else {
                finishActiveEndPromise();
              }
            };

            disconnectSpeechNodes = () => {
              try {
                source.disconnect();
                highPassFilter.disconnect();
                lowShelfFilter.disconnect();
                presenceFilter.disconnect();
                lowPassFilter.disconnect();
                analyser.disconnect();
                compressor.disconnect();
                softClipper.disconnect();
                dryGain.disconnect();
              } catch {
                // Ignore disconnect errors on cleanup
              }
            };

            activeSourceNode = source;
            activeDryGain = dryGain;
            activeNodeCleanup = disconnectSpeechNodes;

            const freqData = new Uint8Array(analyser.frequencyBinCount);
            const checkVolume = () => {
              if (activeSourceNode !== source || generationId !== activePlaybackGeneration) return;
              onAudioVolume?.(computeSpeechBandVolume(analyser, freqData, ctx.sampleRate));
              activeAnimFrameId = window.requestAnimationFrame(checkVolume);
            };

            const durationMs =
              Number.isFinite(decoded.duration) && decoded.duration > 0
                ? Math.round(decoded.duration * 1000)
                : undefined;
            // ANTES de tocar: analisa o RMS do AudioBuffer (janelas de 20ms) e prepara o
            // roteiro de boca. As trocas serão agendadas pelos tempos do próprio audioCtx.
            const mouthSchedule = mouthListener ? computeMouthSchedule(decoded) : [];
            notifyStartOnce(durationMs ? {durationMs} : undefined);
            source.start(0);
            const startCtxTime = ctx.currentTime;
            // Agenda as trocas talking/listening pelo som REAL do AudioBuffer, usando os
            // tempos do próprio audioCtx (startCtxTime + offset da transição).
            if (mouthListener) {
              clearMouthTimers();
              for (const entry of mouthSchedule) {
                const delayMs = Math.max(
                  0,
                  (startCtxTime + entry.atMs / 1000 - ctx.currentTime) * 1000
                );
                const timerId = window.setTimeout(() => {
                  if (generationId !== activePlaybackGeneration) return;
                  mouthListener(entry.talking);
                }, delayMs);
                activeMouthTimers.push(timerId);
              }
            }
            console.info(
              `[AudioEngine] Reproduzindo áudio neural via AudioContext DSP (HP 80Hz -> LS 190Hz/+3.5dB -> PK 3kHz/+2.5dB -> LP 15.5kHz -> Compressor -18dB/4:1 -> dryGain, duration=${decoded.duration.toFixed(2)}s).`
            );
            if (useRealtimeVolume) {
              activeAnimFrameId = window.requestAnimationFrame(checkVolume);
            }
            return {playedSource: 'audiocontext', durationMs};
          } catch (startErr) {
            if (activeSourceNode === source) {
              activeSourceNode = null;
            }
            if (activeDryGain === dryGain) {
              activeDryGain = null;
            }
            if (activeNodeCleanup === disconnectSpeechNodes) {
              activeNodeCleanup = null;
            }
            disconnectSpeechNodes?.();
            throw startErr;
          }
        } catch (err) {
          decodeFailureReason =
            err instanceof Error ? err.message : 'AudioContext.decodeAudioData falhou';
          console.warn(
            '[AudioEngine] AudioContext.decodeAudioData falhou, tentando HTMLAudioElement:',
            err
          );
        }
      } else {
        decodeFailureReason = 'AudioContext indisponível neste navegador';
      }

      if (generationId !== activePlaybackGeneration) {
        finishActiveEndPromise();
        return {playedSource: 'none'};
      }

      // (b) Se falhar, tentar via HTMLAudioElement (data URI)
      const htmlResult = await playWithHtmlAudioElement({
        generationId,
        audioBase64: normalizedBase64,
        audioMimeType: normalizedMime,
        onStart: notifyStartOnce,
        onEnd: notifyEndOnce,
        onAudioVolume,
      });
      if (htmlResult.started) {
        return {playedSource: 'htmlaudio', durationMs: htmlResult.durationMs};
      }
      decodeFailureReason = decodeFailureReason || 'HTMLAudioElement falhou';
    } catch (err) {
      decodeFailureReason =
        err instanceof Error ? err.message : 'Falha ao converter base64 em ArrayBuffer';
      console.warn('[AudioEngine] Erro ao processar audioBase64:', err);
    }
  } else {
    decodeFailureReason = 'Backend não retornou audioBase64';
  }

  if (generationId !== activePlaybackGeneration) {
    finishActiveEndPromise();
    return {playedSource: 'none'};
  }

  if (disableBrowserFallback) {
    const errMsg = `Áudio Gemini TTS não reproduzido (${decodeFailureReason}). Fallback de navegador bloqueado pelo modo estrito.`;
    console.warn(`[AudioEngine] ${errMsg}`);
    onError?.(errMsg);
    notifyEndOnce();
    return {playedSource: 'none', error: errMsg};
  }

  const estimatedMs = Math.min(7000, Math.max(2500, fallbackText.length * 55));
  notifyStartOnce({durationMs: estimatedMs});
  activeTimerId = window.setTimeout(() => {
    activeTimerId = null;
    notifyEndOnce();
  }, estimatedMs);
  return {playedSource: 'none', durationMs: estimatedMs, error: decodeFailureReason || undefined};
}

export function startIncomingRingtone(): void {
  stopIncomingRingtone();
  const ctx = getOrCreateAudioContext();
  if (!ctx) return;

  const playChime = () => {
    if (ctx.state !== 'running') return;
    const notes = [659.25, 783.99, 1046.5];
    const now = ctx.currentTime;
    notes.forEach((freq, idx) => {
      try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.45);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.48);
      } catch {
        // Ignore audio scheduling errors
      }
    });
  };

  if (ctx.state === 'running') {
    playChime();
  }
  ringtoneTimer = window.setInterval(playChime, 2400);
}

export function stopIncomingRingtone(): void {
  if (ringtoneTimer !== null) {
    window.clearInterval(ringtoneTimer);
    ringtoneTimer = null;
  }
}
