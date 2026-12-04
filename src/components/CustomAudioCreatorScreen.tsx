import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  CreditCard,
  FolderHeart,
  Gift,
  Laugh,
  Loader2,
  Lock,
  QrCode,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  CUSTOM_AUDIO_MAX_CHARS,
  CustomAudioDraft,
  CustomAudioMode,
  PixCreateResponse,
  PreparedCustomAudio,
  RECADO_THEME_OPTIONS,
  RecadoTheme,
  ZUEIRA_THEME_OPTIONS,
  ZueiraTheme,
} from '../types';
import {VipCouponField, type VipCouponRedeemedPayload} from './VipCouponField';

interface CustomAudioCreatorScreenProps {
  mode: CustomAudioMode;
  onChangeMode: (mode: CustomAudioMode) => void;
  parentId?: string | null;
  referrerId?: string | null;
  parentEmail?: string;
  resumeToken?: string | null;
  resumeDraft?: CustomAudioDraft | null;
  initialNotice?: string | null;
  onBack: () => void;
  onGenerated: (media: PreparedCustomAudio, token: string, draft: CustomAudioDraft) => void;
  onOpenMyMagics?: () => void;
}

const CUSTOM_AUDIO_DRAFT_KEY = 'santa_custom_audio_draft';
const CUSTOM_AUDIO_ADULT_TERMS_KEY = 'santa_custom_audio_adult_terms';
const PENDING_CHECKOUT_STORAGE_KEY = 'santa_pending_checkout';
const LAST_PAYMENT_ID_STORAGE_KEY = 'santa_last_payment_id';
const CUSTOM_AUDIO_PRICE_LABEL = 'R$ 9,90';

function buildDefaultDraft(mode: CustomAudioMode): CustomAudioDraft {
  return {
    mode,
    recipientName: '',
    message: '',
    theme: 'classico',
    zueiraTheme: 'livre',
  };
}

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export const CustomAudioCreatorScreen: React.FC<CustomAudioCreatorScreenProps> = ({
  mode,
  onChangeMode,
  parentId,
  referrerId,
  parentEmail = '',
  resumeToken = null,
  resumeDraft = null,
  initialNotice = null,
  onBack,
  onGenerated,
  onOpenMyMagics,
}) => {
  const initialDraft = resumeDraft && resumeDraft.mode === mode ? resumeDraft : buildDefaultDraft(mode);

  const [recipientName, setRecipientName] = useState(initialDraft.recipientName);
  const [message, setMessage] = useState(initialDraft.message);
  const [theme, setTheme] = useState<RecadoTheme>(initialDraft.theme);
  const [zueiraTheme, setZueiraTheme] = useState<ZueiraTheme>(initialDraft.zueiraTheme);

  const [paidToken, setPaidToken] = useState<string | null>(resumeToken);
  const [adultTermsAccepted, setAdultTermsAccepted] = useState<boolean>(Boolean(resumeToken));
  const [isGenerating, setIsGenerating] = useState(false);
  const [generationError, setGenerationError] = useState<string | null>(initialNotice);
  const [formError, setFormError] = useState<string | null>(null);

  const [isPaymentOpen, setIsPaymentOpen] = useState(false);
  const [payerName, setPayerName] = useState('');
  const [payerEmail, setPayerEmail] = useState(parentEmail);
  const [pixData, setPixData] = useState<PixCreateResponse | null>(null);
  const [isCreatingPix, setIsCreatingPix] = useState(false);
  const [pixError, setPixError] = useState<string | null>(null);
  const [copiedPixCode, setCopiedPixCode] = useState(false);
  const [isRedirectingCard, setIsRedirectingCard] = useState(false);

  const autoGenerateStartedRef = useRef(false);
  const isRecado = mode === 'recado';

  useEffect(() => {
    setPaidToken(resumeToken);
    if (resumeToken) setAdultTermsAccepted(true);
  }, [mode, resumeToken]);

  const buildDraft = useCallback(
    (): CustomAudioDraft => ({
      mode,
      recipientName: recipientName.trim(),
      message: message.trim(),
      theme,
      zueiraTheme,
    }),
    [mode, recipientName, message, theme, zueiraTheme]
  );

  const generateAudio = useCallback(
    async (token: string, draftOverride?: CustomAudioDraft) => {
      const draft = draftOverride ?? buildDraft();
      setIsGenerating(true);
      setGenerationError(null);
      try {
        const endpoint = draft.mode === 'recado' ? '/api/santa/recado' : '/api/santa/zueira';
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            recipientName: draft.recipientName,
            message: draft.message,
            theme: draft.theme,
            zueiraTheme: draft.zueiraTheme,
            token,
            ...(parentId ? {ref: parentId} : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as PreparedCustomAudio & {
          error?: string;
          requiresCheckout?: boolean;
          moderationBlocked?: boolean;
        };
        if (!res.ok || !data.audioBase64 || !data.shareUrl) {
          if (res.status === 402 || data.requiresCheckout) {
            setPaidToken(null);
            setGenerationError(
              'Pagamento ainda não confirmado. Gere o PIX novamente para liberar o áudio.'
            );
          } else {
            setGenerationError(
              data.error || 'Não foi possível gerar o áudio agora. Tente novamente em instantes.'
            );
          }
          return;
        }
        onGenerated(
          {...data, mode: draft.mode, recipientName: draft.recipientName, message: draft.message},
          token,
          draft
        );
      } catch (err) {
        setGenerationError(
          err instanceof Error ? err.message : 'Falha de conexão ao gerar o áudio. Tente novamente.'
        );
      } finally {
        setIsGenerating(false);
      }
    },
    [buildDraft, onGenerated, parentId]
  );

  useEffect(() => {
    if (!resumeToken || autoGenerateStartedRef.current) return;
    if (!initialDraft.recipientName.trim() || !initialDraft.message.trim()) return;
    autoGenerateStartedRef.current = true;
    void generateAudio(resumeToken, initialDraft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeToken]);

  const validateForm = (): boolean => {
    if (recipientName.trim().length < 2) {
      setFormError('Informe o nome de quem vai receber o áudio.');
      return false;
    }
    const trimmedMessage = message.trim();
    if (!trimmedMessage) {
      setFormError('Escreva a mensagem do áudio.');
      return false;
    }
    if (trimmedMessage.length > CUSTOM_AUDIO_MAX_CHARS) {
      setFormError(`A mensagem deve ter até ${CUSTOM_AUDIO_MAX_CHARS} caracteres.`);
      return false;
    }
    if (isRecado === false && !paidToken && !adultTermsAccepted) {
      setFormError(
        'Marque a declaração de maioridade e responsabilidade pelo conteúdo (+18) para continuar.'
      );
      return false;
    }
    setFormError(null);
    return true;
  };

  const handleSubmit = () => {
    if (!validateForm()) return;
    if (paidToken) {
      void generateAudio(paidToken);
      return;
    }
    setPixError(null);
    setPixData(null);
    setCopiedPixCode(false);
    setIsPaymentOpen(true);
  };

  const persistDraftForCheckout = () => {
    const draft = buildDraft();
    try {
      sessionStorage.setItem(CUSTOM_AUDIO_DRAFT_KEY, JSON.stringify(draft));
      if (!isRecado && adultTermsAccepted) {
        sessionStorage.setItem(CUSTOM_AUDIO_ADULT_TERMS_KEY, '1');
      } else {
        sessionStorage.removeItem(CUSTOM_AUDIO_ADULT_TERMS_KEY);
      }
      sessionStorage.setItem(
        PENDING_CHECKOUT_STORAGE_KEY,
        JSON.stringify({
          config: {
            planId: mode,
            childName: draft.recipientName,
            ...(payerEmail.trim() ? {parentEmail: payerEmail.trim().toLowerCase()} : {}),
          },
          ref: referrerId || undefined,
          savedAt: Date.now(),
        })
      );
    } catch {
      // Ignore storage errors
    }
  };

  const handleGeneratePix = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreatingPix) return;
    const cleanName = payerName.trim();
    const cleanEmail = payerEmail.trim().toLowerCase();
    if (cleanName.length < 2) {
      setPixError('Informe seu nome completo para gerar o PIX.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setPixError('Informe um e-mail válido para gerar o PIX.');
      return;
    }
    setPixError(null);
    setIsCreatingPix(true);
    try {
      const res = await fetch('/api/pay/create-pix', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          planId: mode,
          parentName: cleanName,
          parentEmail: cleanEmail,
          ...(isRecado ? {} : {adultTermsAccepted}),
          ...(referrerId ? {ref: referrerId} : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as PixCreateResponse & {error?: string};
      if (!res.ok || !data.paymentId || !data.encodedImage || !data.payload) {
        throw new Error(data.error || 'Não foi possível gerar o QR Code PIX agora.');
      }
      try {
        sessionStorage.setItem(LAST_PAYMENT_ID_STORAGE_KEY, data.paymentId);
      } catch {
        // Ignore storage errors
      }
      setPixData(data);
    } catch (err) {
      setPixError(err instanceof Error ? err.message : 'Erro ao gerar cobrança PIX.');
    } finally {
      setIsCreatingPix(false);
    }
  };

  const handleCopyPixPayload = async () => {
    if (!pixData?.payload) return;
    try {
      await navigator.clipboard.writeText(pixData.payload);
      setCopiedPixCode(true);
      window.setTimeout(() => setCopiedPixCode(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleCardCheckout = async () => {
    if (isRedirectingCard) return;
    setPixError(null);
    setIsRedirectingCard(true);
    persistDraftForCheckout();
    try {
      const res = await fetch('/api/pay/create-link', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          planId: mode,
          ...(payerName.trim() ? {parentName: payerName.trim()} : {}),
          ...(payerEmail.trim() ? {parentEmail: payerEmail.trim().toLowerCase()} : {}),
          ...(isRecado ? {} : {adultTermsAccepted}),
          ...(referrerId ? {ref: referrerId} : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {url?: string; error?: string};
      if (res.ok && isSafeHttpUrl(data.url)) {
        window.location.href = data.url;
        return;
      }
      setPixError(
        data.error ||
          'Checkout de cartão não configurado no servidor. Verifique MERCADOPAGO_ACCESS_TOKEN.'
      );
    } catch {
      setPixError('Falha de conexão ao abrir o checkout de cartão. Tente novamente.');
    } finally {
      setIsRedirectingCard(false);
    }
  };

  // Cupom VIP / Parceria validado: mesmo fluxo pós-pagamento do polling PIX (gera o áudio na hora).
  const handleVipCouponRedeemed = useCallback(
    (payload: VipCouponRedeemedPayload) => {
      if (autoGenerateStartedRef.current) return;
      autoGenerateStartedRef.current = true;
      setPaidToken(payload.token);
      setIsPaymentOpen(false);
      setPixData(null);
      setPixError(null);
      void generateAudio(payload.token);
    },
    [generateAudio]
  );

  // Polling do PIX: ao aprovar, gera o áudio imediatamente.
  useEffect(() => {
    const paymentId = pixData?.paymentId;
    if (!isPaymentOpen || !paymentId) return;

    let cancelled = false;
    const pollStatus = async () => {
      try {
        const res = await fetch(`/api/pay/status/${encodeURIComponent(paymentId)}`);
        if (!res.ok) return;
        const statusData = (await res.json()) as {
          paid?: boolean;
          token?: string;
          planId?: string;
        };
        if (cancelled || !statusData.paid || !statusData.token) return;
        if (autoGenerateStartedRef.current) return;
        autoGenerateStartedRef.current = true;
        setPaidToken(statusData.token);
        setIsPaymentOpen(false);
        setPixData(null);
        setPixError(null);
        void generateAudio(statusData.token);
      } catch {
        // Erro transitório: continua tentando a cada 3s
      }
    };

    void pollStatus();
    const intervalId = window.setInterval(() => void pollStatus(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [generateAudio, isPaymentOpen, pixData?.paymentId]);

  return (
    <div className="relative z-10 min-h-[100dvh] px-4 sm:px-6 py-6">
      <header className="w-full max-w-xl mx-auto flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3 -ml-2 rounded-xl flex items-center gap-2 text-sm font-medium text-[#D1D5DB] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          <span>Início</span>
        </button>
        <div className="flex items-center gap-2">
          {onOpenMyMagics && (
            <button
              type="button"
              onClick={onOpenMyMagics}
              className="min-h-[38px] px-3 rounded-xl border border-[#D4AF37]/40 bg-[#13151C] text-xs font-semibold text-[#F5D97E] hover:bg-[#1C1F2B] flex items-center gap-1.5 cursor-pointer"
            >
              <FolderHeart className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Minhas magias</span>
            </button>
          )}
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-wider uppercase text-[#0B0C10] bg-[#D4AF37] px-2.5 py-1 rounded-md">
            <Sparkles className="w-3 h-3" aria-hidden="true" />
            {CUSTOM_AUDIO_PRICE_LABEL}
          </span>
        </div>
      </header>

      <main className="w-full max-w-xl mx-auto py-6 space-y-5">
        <div className="text-center space-y-2">
          <div
            className={`w-16 h-16 mx-auto rounded-full flex items-center justify-center border-2 ${
              isRecado
                ? 'border-[#D4AF37]/70 bg-[#D4AF37]/15 text-[#F5D97E]'
                : 'border-fuchsia-400/70 bg-fuchsia-500/15 text-fuchsia-200'
            }`}
          >
            {isRecado ? (
              <Gift className="w-8 h-8" aria-hidden="true" />
            ) : (
              <Laugh className="w-8 h-8" aria-hidden="true" />
            )}
          </div>
          <h1
            className="text-2xl sm:text-3xl font-semibold text-[#F7F4EC]"
            style={{fontFamily: 'var(--font-display)'}}
          >
            {isRecado ? 'Recado Mágico + Cartão' : 'Noel Zueira / Sarrista'}
          </h1>
          <p className="text-sm text-[#C7C2B6] leading-relaxed max-w-md mx-auto">
            {isRecado
              ? 'Escreva uma mensagem especial, escolha o tema do cartão e receba o áudio do Papai Noel com link pronto para enviar.'
              : 'O Papai Noel tirou os óculos escuros e vai zoar seus amigos com classe: Amigo Secreto, trabalho, namoro ou churrasco.'}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 p-1 rounded-2xl bg-[#10121A] border border-white/10">
          {(['recado', 'zueira'] as CustomAudioMode[]).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => {
                if (option !== mode) onChangeMode(option);
              }}
              className={`min-h-[42px] rounded-xl text-sm font-bold transition-colors cursor-pointer ${
                option === mode
                  ? option === 'recado'
                    ? 'bg-[#D4AF37] text-[#0B0C10]'
                    : 'bg-fuchsia-500 text-white'
                  : 'text-[#B9B3A6] hover:bg-white/5'
              }`}
            >
              {option === 'recado' ? 'Recado + Cartão' : 'Noel Zueira'}
            </button>
          ))}
        </div>

        <div className="rounded-3xl border border-[#D4AF37]/35 bg-[#13151C]/95 backdrop-blur-xl p-5 sm:p-6 shadow-2xl space-y-5">
          <div className="space-y-1.5">
            <label htmlFor="custom-audio-name" className="text-xs font-semibold text-[#E5E0D4]">
              Nome de quem vai receber
            </label>
            <input
              id="custom-audio-name"
              type="text"
              value={recipientName}
              maxLength={60}
              onChange={(e) => setRecipientName(e.target.value)}
              placeholder={isRecado ? 'Ex: Maria Clara' : 'Ex: Lucas do churrasco'}
              className="w-full min-h-[48px] px-4 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37]"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="custom-audio-message" className="text-xs font-semibold text-[#E5E0D4]">
                {isRecado ? 'Sua mensagem' : 'Texto da zueira'}
              </label>
              <span
                className={`text-[11px] font-mono tabular-nums ${
                  message.length > CUSTOM_AUDIO_MAX_CHARS ? 'text-red-400' : 'text-[#9CA3AF]'
                }`}
              >
                {message.length}/{CUSTOM_AUDIO_MAX_CHARS}
              </span>
            </div>
            <textarea
              id="custom-audio-message"
              value={message}
              maxLength={CUSTOM_AUDIO_MAX_CHARS}
              rows={5}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={
                isRecado
                  ? 'Ex: Você foi muito corajoso(a) este ano e encheu nosso Natal de alegria. Que seu novo ano seja cheio de sonhos realizados!'
                  : 'Ex: Você falou que ia começar a academia em janeiro e até agora nada, hein? O Noel viu tudo!'
              }
              className="w-full px-4 py-3 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white leading-relaxed resize-none focus:outline-none focus:border-[#D4AF37]"
            />
            <p className="text-[11px] text-[#8D887C]">
              Até {CUSTOM_AUDIO_MAX_CHARS} caracteres (aproximadamente 30–40s de fala).
            </p>
          </div>

          {isRecado ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-[#E5E0D4]">Tema do cartão</p>
              <div className="grid grid-cols-2 gap-2">
                {RECADO_THEME_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setTheme(option.id)}
                    className={`min-h-[64px] rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                      theme === option.id
                        ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#F7F4EC]'
                        : 'border-white/10 bg-[#0B0C10] text-[#C7C2B6] hover:border-[#D4AF37]/50'
                    }`}
                  >
                    <span className="text-sm font-bold flex items-center gap-1.5">
                      <span aria-hidden="true">{option.emoji}</span>
                      {option.label}
                    </span>
                    <span className="block text-[10px] leading-snug mt-0.5">
                      {option.description}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-[#E5E0D4]">Tema da zueira</p>
              <div className="flex flex-wrap gap-2">
                {ZUEIRA_THEME_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setZueiraTheme(option.id)}
                    className={`min-h-[40px] px-3 rounded-xl border text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                      zueiraTheme === option.id
                        ? 'border-fuchsia-400 bg-fuchsia-500/20 text-fuchsia-100'
                        : 'border-white/10 bg-[#0B0C10] text-[#C7C2B6] hover:border-fuchsia-400/50'
                    }`}
                  >
                    <span aria-hidden="true">{option.emoji}</span>
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-[#8D887C] flex items-start gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                Moderação automática bloqueia ameaças, discurso de ódio e termos impróprios.
              </p>
            </div>
          )}

          {!isRecado && (
            <label className="flex items-start gap-2.5 rounded-xl border border-amber-400/45 bg-amber-950/30 p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={adultTermsAccepted || Boolean(paidToken)}
                disabled={Boolean(paidToken)}
                onChange={(e) => setAdultTermsAccepted(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#D4AF37] cursor-pointer disabled:cursor-default"
              />
              <span className="text-[11px] sm:text-xs text-amber-100 leading-relaxed">
                <strong className="text-amber-200">Conteúdo +18.</strong> Declaro ser maior de 18
                anos e assumo total responsabilidade civil e criminal pelo conteúdo desta mensagem.
              </span>
            </label>
          )}

          {formError && (
            <div
              role="alert"
              className="rounded-xl border border-red-400/40 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-100"
            >
              {formError}
            </div>
          )}

          {generationError && (
            <div
              role="alert"
              className="rounded-xl border border-amber-400/40 bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-100"
            >
              {generationError}
            </div>
          )}

          {isGenerating && (
            <div
              role="status"
              className="rounded-xl border border-[#D4AF37]/35 bg-[#0B0C10]/80 px-4 py-3 flex items-center gap-2.5 text-xs text-[#F5D97E]"
            >
              <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
              <span>O Papai Noel está gravando seu áudio no Polo Norte…</span>
            </div>
          )}

          <button
            type="button"
            onClick={handleSubmit}
            disabled={isGenerating}
            className={`w-full min-h-[54px] px-5 rounded-2xl text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 transition-all active:scale-[0.98] cursor-pointer disabled:opacity-60 disabled:cursor-wait ${
              isRecado
                ? 'bg-gradient-to-r from-[#D4AF37] to-[#F3E5AB] shadow-[0_10px_28px_rgba(212,175,55,0.35)]'
                : 'bg-gradient-to-r from-fuchsia-400 to-fuchsia-300 shadow-[0_10px_28px_rgba(217,70,239,0.35)]'
            }`}
          >
            {paidToken ? (
              <>
                <Sparkles className="w-4 h-4" aria-hidden="true" />
                <span>Gerar áudio (pagamento confirmado)</span>
              </>
            ) : (
              <>
                <Lock className="w-4 h-4" aria-hidden="true" />
                <span>Pagar {CUSTOM_AUDIO_PRICE_LABEL} e gerar áudio</span>
              </>
            )}
          </button>

          <p className="text-[11px] text-center text-[#8D887C] flex items-center justify-center gap-1.5">
            <CreditCard className="w-3.5 h-3.5" aria-hidden="true" />
            Pix ou cartão via Mercado Pago · Áudio e link liberados na hora
          </p>
        </div>
      </main>

      {isPaymentOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-md p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-audio-checkout-title"
        >
          <div className="w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-3xl border-2 border-[#D4AF37]/50 bg-[#13151C] p-5 sm:p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#F5D97E]">
                  <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                  Pagamento Seguro
                </span>
                <h2
                  id="custom-audio-checkout-title"
                  className="text-lg font-semibold text-[#F7F4EC]"
                  style={{fontFamily: 'var(--font-display)'}}
                >
                  {isRecado ? 'Liberar Recado Mágico' : 'Liberar Noel Zueira'}
                </h2>
                <p className="text-xs text-[#A8A396]">
                  {CUSTOM_AUDIO_PRICE_LABEL} via Pix ou cartão Mercado Pago.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsPaymentOpen(false);
                  setPixData(null);
                  setPixError(null);
                }}
                aria-label="Fechar pagamento"
                className="p-2 rounded-lg text-[#9CA3AF] hover:text-white hover:bg-white/5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!pixData ? (
              <form onSubmit={handleGeneratePix} className="space-y-3">
                <div className="space-y-1">
                  <label htmlFor="custom-audio-payer-name" className="block text-xs font-medium text-[#E5E0D4]">
                    Seu nome completo
                  </label>
                  <input
                    id="custom-audio-payer-name"
                    type="text"
                    value={payerName}
                    onChange={(e) => setPayerName(e.target.value)}
                    placeholder="Ex: Ana Paula Souza"
                    className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37]"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="custom-audio-payer-email" className="block text-xs font-medium text-[#E5E0D4]">
                    E-mail do pagador
                  </label>
                  <input
                    id="custom-audio-payer-email"
                    type="email"
                    value={payerEmail}
                    onChange={(e) => setPayerEmail(e.target.value)}
                    placeholder="voce@exemplo.com"
                    className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37]"
                  />
                </div>

                {pixError && (
                  <div role="alert" className="rounded-xl border border-red-400/40 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-100">
                    {pixError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={isCreatingPix}
                  className="w-full min-h-[48px] rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] cursor-pointer disabled:opacity-60"
                >
                  {isCreatingPix ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <QrCode className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{isCreatingPix ? 'Gerando PIX…' : 'Gerar QR Code Pix'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleCardCheckout()}
                  disabled={isRedirectingCard}
                  className="w-full min-h-[46px] rounded-xl border border-[#D4AF37]/45 bg-[#1B1E28] text-sm font-semibold text-[#F5D97E] flex items-center justify-center gap-2 hover:bg-[#242836] cursor-pointer disabled:opacity-60"
                >
                  {isRedirectingCard ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <CreditCard className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>Pagar com Cartão (Mercado Pago)</span>
                </button>
                <VipCouponField
                  planId={mode}
                  adultTermsAccepted={adultTermsAccepted}
                  onRedeemed={handleVipCouponRedeemed}
                />
              </form>
            ) : (
              <div className="space-y-3">
                <div className="rounded-2xl bg-white p-3 w-fit mx-auto">
                  <img
                    src={`data:image/png;base64,${pixData.encodedImage}`}
                    alt="QR Code Pix do Mercado Pago"
                    className="w-44 h-44 sm:w-52 sm:h-52 object-contain"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyPixPayload()}
                  className="w-full min-h-[44px] rounded-xl border border-[#D4AF37]/45 bg-[#191B24] text-xs font-semibold text-[#F5D97E] flex items-center justify-center gap-2 hover:bg-[#222531] cursor-pointer"
                >
                  {copiedPixCode ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                      <span>Código Pix copiado!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Copiar código Pix (copia e cola)</span>
                    </>
                  )}
                </button>
                <div className="rounded-xl border border-[#D4AF37]/35 bg-[#0B0C10]/80 px-3.5 py-2.5 flex items-center gap-2 text-xs text-[#F5D97E]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                  <span>Aguardando o Pix. O áudio é gerado automaticamente assim que aprovar…</span>
                </div>
                {pixError && (
                  <div role="alert" className="rounded-xl border border-red-400/40 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-100">
                    {pixError}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => void handleCardCheckout()}
                  disabled={isRedirectingCard}
                  className="w-full min-h-[44px] rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                >
                  <CreditCard className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Prefiro pagar com cartão</span>
                </button>
              </div>
            )}

            <p className="text-[11px] text-center text-[#8D887C]">
              Ambiente Mercado Pago · seus dados de cartão nunca passam pelo Noel Chama.
            </p>
          </div>
        </div>
      )}
    </div>
  );
  return null;
};