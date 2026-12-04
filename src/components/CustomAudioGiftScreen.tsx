import React, {useEffect, useMemo, useState} from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  FolderHeart,
  Gift,
  Home,
  Laugh,
  Loader2,
  Play,
  RotateCcw,
  Share2,
  Sparkles,
  Square,
} from 'lucide-react';
import {
  CustomAudioDraft,
  CustomAudioMode,
  PreparedCustomAudio,
  RECADO_THEME_OPTIONS,
  RecadoTheme,
  ZUEIRA_THEME_OPTIONS,
  ZueiraTheme,
} from '../types';
import {
  playSantaAudio,
  stopCurrentSantaVoice,
  unlockAudioContext,
} from '../utils/audioEngine';

interface CustomAudioGiftScreenProps {
  mode: CustomAudioMode;
  media: PreparedCustomAudio | null;
  draft: CustomAudioDraft | null;
  isLoading: boolean;
  error: string | null;
  publicAppUrl?: string;
  canRetry?: boolean;
  onRetry?: () => void;
  onBackHome: () => void;
  onCreateNew: (mode: CustomAudioMode) => void;
  onOpenMyMagics?: () => void;
}

const RECADO_CARD_STYLES: Record<
  RecadoTheme,
  {card: string; accent: string; border: string; emoji: string}
> = {
  classico: {
    card: 'from-[#0B0C10] via-[#182033] to-[#0B0C10]',
    accent: 'text-[#F5D97E]',
    border: 'border-[#D4AF37]/60',
    emoji: '🎄',
  },
  neve: {
    card: 'from-[#0E1A2B] via-[#1E3347] to-[#0B1220]',
    accent: 'text-sky-100',
    border: 'border-sky-300/60',
    emoji: '❄️',
  },
  dourado: {
    card: 'from-[#3A2B0D] via-[#6B4F12] to-[#241B08]',
    accent: 'text-amber-100',
    border: 'border-amber-300/70',
    emoji: '✨',
  },
  presente: {
    card: 'from-[#1F2B16] via-[#5A1A1F] to-[#1A120F]',
    accent: 'text-red-100',
    border: 'border-red-300/60',
    emoji: '🎁',
  },
};

function resolveDomainLabel(publicAppUrl?: string, shareUrl?: string): string {
  const candidates = [publicAppUrl || '', shareUrl || ''].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const normalized = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
      const host = new URL(normalized).hostname;
      if (host && !/^ais-(?:dev|pre)-/i.test(host)) return host;
    } catch {
      // Try next candidate
    }
  }
  if (typeof window !== 'undefined' && window.location.hostname) {
    return window.location.hostname;
  }
  return 'noelchama.com.br';
}

export const CustomAudioGiftScreen: React.FC<CustomAudioGiftScreenProps> = ({
  mode,
  media,
  draft,
  isLoading,
  error,
  publicAppUrl,
  canRetry = false,
  onRetry,
  onBackHome,
  onCreateNew,
  onOpenMyMagics,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  useEffect(() => {
    return () => {
      stopCurrentSantaVoice();
    };
  }, []);

  const isRecado = mode === 'recado';
  const recipientName = media?.recipientName || draft?.recipientName || 'Você';
  const message = media?.message || draft?.message || '';
  const theme: RecadoTheme = media?.theme || draft?.theme || 'classico';
  const zueiraTheme: ZueiraTheme = media?.zueiraTheme || draft?.zueiraTheme || 'livre';
  const audioBase64 = media?.audioBase64 || null;
  const audioMimeType = media?.audioMimeType || media?.mimeType || 'audio/wav';
  const shareUrl = media?.shareUrl || publicAppUrl || '';
  const domainLabel = useMemo(
    () => resolveDomainLabel(publicAppUrl, media?.shareUrl),
    [publicAppUrl, media?.shareUrl]
  );

  const themeStyle = RECADO_CARD_STYLES[theme];
  const themeLabel = RECADO_THEME_OPTIONS.find((option) => option.id === theme)?.label || 'Clássico';
  const zueiraLabel =
    ZUEIRA_THEME_OPTIONS.find((option) => option.id === zueiraTheme)?.label || 'Livre';

  const whatsappText = encodeURIComponent(
    isRecado
      ? `O Papai Noel gravou um Recado Mágico especial para ${recipientName} no ${domainLabel}! Ouça e veja o cartão: ${shareUrl}`
      : `Olha a zueira que o Papai Noel Sarrista mandou para ${recipientName}! 😎 Ouça aqui: ${shareUrl}`
  );
  const whatsappHref = `https://wa.me/?text=${whatsappText}`;

  const handleTogglePlay = async () => {
    if (!audioBase64) return;
    if (isPlaying) {
      stopCurrentSantaVoice();
      setIsPlaying(false);
      return;
    }
    unlockAudioContext();
    await playSantaAudio({
      audioBase64,
      audioMimeType,
      fallbackText: '',
      useBrowserFallback: false,
      disableBrowserFallback: true,
      onStart: () => setIsPlaying(true),
      onEnd: () => setIsPlaying(false),
    });
  };

  const handleCopyLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2400);
    } catch {
      // Ignore clipboard failure
    }
  };

  const hasError = !isLoading && Boolean(error);
  const usedFallbackAudio = Boolean(media?.usedFallbackAudio);

  return (
    <div className="relative z-10 min-h-[100dvh] flex flex-col justify-between px-4 sm:px-6 py-6">
      <header className="w-full max-w-lg mx-auto flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            stopCurrentSantaVoice();
            setIsPlaying(false);
            onBackHome();
          }}
          className="min-h-[44px] px-3 -ml-2 rounded-xl flex items-center gap-2 text-sm font-medium text-[#D1D5DB] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          <span>Início</span>
        </button>

        <div className="flex items-center gap-2">
          {onOpenMyMagics && (
            <button
              type="button"
              onClick={() => {
                stopCurrentSantaVoice();
                setIsPlaying(false);
                onOpenMyMagics();
              }}
              className="min-h-[38px] px-3 rounded-xl border border-[#D4AF37]/40 bg-[#13151C] text-xs font-semibold text-[#F5D97E] hover:bg-[#1C1F2B] flex items-center gap-1.5 cursor-pointer"
            >
              <FolderHeart className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Minhas magias</span>
            </button>
          )}
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-bold tracking-wider uppercase text-[#0B0C10] px-2.5 py-1 rounded-md ${
              isRecado ? 'bg-[#D4AF37]' : 'bg-fuchsia-400'
            }`}
          >
            {isRecado ? (
              <Gift className="w-3 h-3" aria-hidden="true" />
            ) : (
              <Laugh className="w-3 h-3" aria-hidden="true" />
            )}
            {isRecado ? 'Recado + Cartão' : 'Noel Zueira'}
          </span>
        </div>
      </header>

      <main className="w-full max-w-lg mx-auto my-auto py-6 space-y-5">
        {isLoading && (
          <div className="rounded-3xl border border-[#D4AF37]/40 bg-[#13151C]/95 backdrop-blur-xl p-8 shadow-2xl text-center space-y-4">
            <div className="w-20 h-20 mx-auto rounded-full overflow-hidden ring-2 ring-[#D4AF37] bg-[#0B0C10]">
              <img src="/santa-avatar.png" alt="Papai Noel" className="w-full h-full object-cover" />
            </div>
            <div className="flex items-center justify-center gap-2 text-sm font-semibold text-[#F5D97E]">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>
                {isRecado ? 'Montando seu cartão e gravando o áudio…' : 'O Noel Zueira está gravando…'}
              </span>
            </div>
            <p className="text-xs text-[#A8A396] leading-relaxed">
              Isso leva só alguns segundos no Polo Norte.
            </p>
          </div>
        )}

        {hasError && (
          <div
            role="alert"
            className="rounded-3xl border border-amber-400/45 bg-[#13151C]/95 backdrop-blur-xl p-6 sm:p-8 shadow-2xl text-center space-y-4"
          >
            <div className="w-12 h-12 mx-auto rounded-full bg-amber-500/15 border border-amber-400/45 flex items-center justify-center text-[#F5D97E] text-xl">
              ⚠️
            </div>
            <h1
              className="text-xl font-semibold text-[#F7F4EC]"
              style={{fontFamily: 'var(--font-display)'}}
            >
              Não foi possível abrir esta magia
            </h1>
            <p className="text-sm text-[#C7C2B6] leading-relaxed">{error}</p>
            <div className="flex flex-col gap-2">
              {canRetry && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="w-full min-h-[46px] rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  <span>Tentar novamente</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCreateNew(mode)}
                className="w-full min-h-[46px] rounded-xl border border-[#D4AF37]/45 bg-[#1B1E28] text-sm font-semibold text-[#F5D97E] hover:bg-[#242836] cursor-pointer"
              >
                Criar uma nova mensagem
              </button>
              <button
                type="button"
                onClick={onBackHome}
                className="w-full min-h-[42px] rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 cursor-pointer"
              >
                Voltar ao início
              </button>
            </div>
          </div>
        )}

        {!isLoading && !hasError && media && (
          <>
            {isRecado ? (
              <div
                className={`relative overflow-hidden rounded-3xl border-2 ${themeStyle.border} bg-gradient-to-br ${themeStyle.card} p-6 sm:p-8 shadow-[0_24px_64px_rgba(0,0,0,0.55)] text-center space-y-4`}
              >
                <span className="absolute top-4 left-5 text-2xl opacity-70" aria-hidden="true">
                  {themeStyle.emoji}
                </span>
                <span className="absolute bottom-4 right-5 text-2xl opacity-70" aria-hidden="true">
                  ❄️
                </span>
                <div className="flex items-center justify-center gap-2 text-[10px] font-bold uppercase tracking-[0.18em] text-[#D4AF37]">
                  <Gift className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Recado Mágico do Papai Noel</span>
                </div>
                <div className="w-24 h-24 mx-auto rounded-full overflow-hidden ring-2 ring-[#D4AF37] shadow-[0_0_32px_rgba(212,175,55,0.45)] bg-[#0B0C10]">
                  <img
                    src="/santa-avatar.png"
                    alt="Papai Noel"
                    className="w-full h-full object-cover"
                  />
                </div>
                <div className="space-y-1">
                  <h1
                    className="text-2xl sm:text-3xl font-semibold text-[#F7F4EC]"
                    style={{fontFamily: 'var(--font-display)'}}
                  >
                    Para {recipientName}
                  </h1>
                  <p className={`text-xs font-semibold ${themeStyle.accent}`}>
                    Cartão {themeLabel} {themeStyle.emoji}
                  </p>
                </div>
                <blockquote className="rounded-2xl border border-white/15 bg-black/30 px-4 py-3.5 text-sm text-[#EFE9D8] leading-relaxed">
                  “{message}”
                </blockquote>
                <p className="text-[11px] text-[#D4AF37] font-mono tracking-wide">
                  Feliz Natal · {domainLabel}
                </p>
              </div>
            ) : (
              <div className="relative overflow-hidden rounded-3xl border-2 border-fuchsia-400/60 bg-gradient-to-br from-[#2B0F33] via-[#1B1026] to-[#0B0C10] p-6 sm:p-8 shadow-[0_24px_64px_rgba(217,70,239,0.18)] text-center space-y-4">
                <span className="absolute top-4 left-5 text-2xl opacity-80" aria-hidden="true">
                  🔥
                </span>
                <span className="absolute bottom-4 right-5 text-2xl opacity-80" aria-hidden="true">
                  😎
                </span>
                <div className="inline-flex items-center gap-2 rounded-full border border-fuchsia-300/60 bg-fuchsia-500/20 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.16em] text-fuchsia-100">
                  <Laugh className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Noel Zueira · {zueiraLabel}</span>
                </div>
                <div className="relative w-28 h-28 mx-auto">
                  <span
                    className="absolute -inset-2 rounded-full border-2 border-fuchsia-400/60 pointer-events-none"
                    aria-hidden="true"
                  />
                  <div className="w-28 h-28 rounded-full overflow-hidden ring-2 ring-fuchsia-300 shadow-[0_0_36px_rgba(217,70,239,0.5)] bg-[#0B0C10]">
                    <img
                      src="/santa-avatar.png"
                      alt="Papai Noel descolado de óculos escuros"
                      className="w-full h-full object-cover saturate-150 contrast-110"
                    />
                  </div>
                  <span
                    className="absolute bottom-0 right-0 translate-x-1 translate-y-1 text-2xl drop-shadow-[0_2px_6px_rgba(0,0,0,0.8)]"
                    aria-hidden="true"
                  >
                    😎
                  </span>
                </div>
                <div className="space-y-1">
                  <h1
                    className="text-2xl sm:text-3xl font-bold text-white"
                    style={{fontFamily: 'var(--font-display)'}}
                  >
                    E aí, {recipientName}!
                  </h1>
                  <p className="text-xs font-semibold text-fuchsia-200">
                    O Papai Noel Sarrista mandou um recado pra você
                  </p>
                </div>
                <blockquote className="rounded-2xl border border-fuchsia-300/35 bg-black/35 px-4 py-3.5 text-sm text-[#F5EDF7] leading-relaxed">
                  “{message}”
                </blockquote>
                <p className="text-[11px] text-fuchsia-300/90 font-mono tracking-wide">
                  Feliz Natal e aguenta a zueira · {domainLabel}
                </p>
              </div>
            )}

            <div className="rounded-3xl border border-white/12 bg-[#13151C]/95 backdrop-blur-xl p-5 space-y-3.5 shadow-2xl">
              {usedFallbackAudio && (
                <div
                  role="status"
                  className="rounded-xl border border-amber-400/40 bg-amber-950/35 px-3.5 py-2.5 text-xs text-amber-100 leading-relaxed"
                >
                  O Polo Norte está com fila na gravação e este link tocou o áudio reserva.{' '}
                  {canRetry && onRetry
                    ? 'Toque em “Tentar novamente” para gerar a sua mensagem.'
                    : 'Tente novamente em instantes.'}
                </div>
              )}

              {audioBase64 ? (
                <button
                  type="button"
                  onClick={() => void handleTogglePlay()}
                  className={`w-full min-h-[54px] px-6 rounded-2xl text-[#0B0C10] font-bold text-base flex items-center justify-center gap-2.5 transition-all active:scale-[0.98] cursor-pointer ${
                    isRecado
                      ? 'bg-gradient-to-r from-[#D4AF37] to-[#F3E5AB] shadow-[0_10px_28px_rgba(212,175,55,0.35)]'
                      : 'bg-gradient-to-r from-fuchsia-400 to-fuchsia-300 shadow-[0_10px_28px_rgba(217,70,239,0.35)]'
                  }`}
                >
                  {isPlaying ? (
                    <>
                      <Square className="w-4 h-4 fill-current" aria-hidden="true" />
                      <span>Parar áudio</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-5 h-5 fill-current" aria-hidden="true" />
                      <span>{isRecado ? 'Ouvir o Recado Mágico' : 'Ouvir a zueira'}</span>
                    </>
                  )}
                </button>
              ) : (
                <div className="rounded-xl border border-amber-400/40 bg-amber-950/35 px-3.5 py-2.5 text-xs text-amber-100">
                  O áudio ainda não está pronto neste link. Gere novamente para ouvir.
                </div>
              )}

              {usedFallbackAudio && canRetry && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="w-full min-h-[44px] rounded-xl border border-[#D4AF37]/45 bg-[#1B1E28] text-xs font-semibold text-[#F5D97E] flex items-center justify-center gap-2 hover:bg-[#242836] cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Tentar novamente (gravar minha mensagem)</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onCreateNew(mode)}
                className={`w-full min-h-[52px] rounded-2xl text-sm font-bold flex items-center justify-center gap-2 transition-all active:scale-[0.98] cursor-pointer border ${
                  isRecado
                    ? 'border-[#D4AF37]/60 bg-[#1B1810] text-[#F5D97E] hover:bg-[#262114]'
                    : 'border-fuchsia-400/60 bg-fuchsia-500/15 text-fuchsia-100 hover:bg-fuchsia-500/25'
                }`}
              >
                <Gift className="w-4 h-4" aria-hidden="true" />
                <span>{isRecado ? 'Quero criar o meu Recado Mágico' : 'Quero criar a minha zueira'}</span>
              </button>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <a
                  href={whatsappHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[48px] px-4 rounded-xl text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-[0_8px_20px_rgba(16,185,129,0.28)] transition-colors bg-emerald-600 hover:bg-emerald-500"
                >
                  <Share2 className="w-4 h-4" aria-hidden="true" />
                  <span>Enviar no WhatsApp</span>
                </a>

                <button
                  type="button"
                  onClick={() => void handleCopyLink()}
                  disabled={!shareUrl}
                  className="min-h-[48px] px-4 rounded-xl border border-white/15 bg-[#191B24] text-sm font-semibold text-[#E5E7EB] flex items-center justify-center gap-2 hover:bg-[#222531] cursor-pointer disabled:opacity-50"
                >
                  {copiedLink ? (
                    <>
                      <Check className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                      <span>Link copiado!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4" aria-hidden="true" />
                      <span>Copiar Link</span>
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-col sm:flex-row gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onCreateNew(mode)}
                  className="flex-1 min-h-[44px] rounded-xl border border-[#D4AF37]/45 bg-[#1B1E28] text-xs font-semibold text-[#F5D97E] hover:bg-[#242836] flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{isRecado ? 'Criar outro recado' : 'Criar outra zueira'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopCurrentSantaVoice();
                    setIsPlaying(false);
                    onBackHome();
                  }}
                  className="flex-1 min-h-[44px] rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Home className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Voltar ao início</span>
                </button>
              </div>
            </div>
          </>
        )}
      </main>

      <footer className="w-full max-w-lg mx-auto text-center text-[11px] text-[#8D887C]">
        {isRecado ? 'Recado Mágico + Cartão' : 'Noel Zueira / Sarrista'} · {domainLabel} ·
        Compatível com iPhone Safari e Android Chrome
      </footer>
    </div>
  );
};