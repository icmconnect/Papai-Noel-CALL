import React, {useEffect, useState} from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  CreditCard,
  FolderHeart,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  PhoneCall,
  QrCode,
  Send,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import {
  MercadoPagoPlanLinks,
  CallConfig,
  FAREWELL_OPTIONS,
  PLANS,
  PayStatusResponse,
  PixCreateResponse,
  PlanId,
  SavedMagicItem,
} from '../types';
import {playSantaAudio, stopSantaAudioWithFade, unlockAudioContext} from '../utils/audioEngine';
import {DateTimeSelector} from './DateTimeSelector';
import {DeliveryActions} from './DeliveryActions';
import {VipCouponField, type VipCouponRedeemedPayload} from './VipCouponField';
import {readReferralId, resolveRefForCheckout} from '../utils/referral';

interface ParentPanelProps {
  config: CallConfig;
  onChange: (next: CallConfig) => void;
  onBack: () => void;
  onStartCountdown: () => void;
  onGenerateAudioMagic?: () => void;
  isGeneratingAudio?: boolean;
  error: string | null;
  mercadoPagoLinks: MercadoPagoPlanLinks;
  entitlementToken: string | null;
  paidPlanId: PlanId | null;
  parentId?: string | null;
  referrerId?: string | null;
  onOpenMyMagics?: () => void;
  onMagicLinkCreated?: (item: SavedMagicItem) => void;
  onPaymentConfirmed?: (payload: {token: string; planId: PlanId}) => void;
  canUseDebugMode?: boolean;
  requiresAdminToken?: boolean;
  debugModeActive?: boolean;
  isTogglingDebug?: boolean;
  debugError?: string | null;
  onToggleDebugMode?: (
    enable: boolean,
    adminTokenOverride?: string
  ) => Promise<{ok: boolean; needsToken?: boolean}> | void;
}

const ADMIN_TOKEN_SESSION_KEY = 'santa_admin_token';
const PENDING_CHECKOUT_STORAGE_KEY = 'santa_pending_checkout';
const LAST_PAYMENT_ID_STORAGE_KEY = 'santa_last_payment_id';

function isPlanAuthorized(
  paidPlan: PlanId | null,
  token: string | null,
  targetPlan: PlanId,
  debugModeActive?: boolean
): boolean {
  if (!token) return false;
  if (debugModeActive) return true;
  if (!paidPlan) return false;
  if (paidPlan === targetPlan) return true;
  if (targetPlan === 'audio') return paidPlan === 'audio';
  if (paidPlan === 'familia') return true;
  if (paidPlan === '60s') return targetPlan === '15s' || targetPlan === '30s' || targetPlan === '60s';
  if (paidPlan === '30s') return targetPlan === '15s' || targetPlan === '30s';
  return false;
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

function normalizeAudioBankSlug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function arrayBufferToBase64Local(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function buildSoftPreviewBellWavBase64(): string {
  const sampleRate = 24000;
  const durationSec = 1.8;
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
      const start = idx * 0.25;
      if (t >= start) {
        const dt = t - start;
        const env = Math.exp(-dt * 4) * Math.min(1, dt / 0.015);
        sample += Math.sin(2 * Math.PI * freq * dt) * env * 0.14;
      }
    });
    view.setInt16(44 + i * 2, Math.round(Math.max(-0.9, Math.min(0.9, sample)) * 32767), true);
  }
  return arrayBufferToBase64Local(buffer);
}

export const ParentPanel: React.FC<ParentPanelProps> = ({
  config,
  onChange,
  onBack,
  onStartCountdown,
  onGenerateAudioMagic,
  isGeneratingAudio = false,
  error,
  mercadoPagoLinks,
  entitlementToken,
  paidPlanId,
  parentId,
  referrerId,
  onOpenMyMagics,
  onMagicLinkCreated,
  onPaymentConfirmed,
  canUseDebugMode: _canUseDebugMode = true,
  requiresAdminToken = true,
  debugModeActive = false,
  isTogglingDebug = false,
  debugError = null,
  onToggleDebugMode,
}) => {
  const [magicLink, setMagicLink] = useState<string | null>(null);
  const [isSendingLink, setIsSendingLink] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [checkoutNotice, setCheckoutNotice] = useState<string | null>(null);
  const [ctaCountdown, setCtaCountdown] = useState<number>(10);
  const [showAdminTokenModal, setShowAdminTokenModal] = useState(false);
  const [adminTokenInput, setAdminTokenInput] = useState('');
  const [modalTokenError, setModalTokenError] = useState<string | null>(null);

  // Same-tab PIX & Card/Boleto Checkout Modal state
  const [checkoutModalPlanId, setCheckoutModalPlanId] = useState<PlanId | null>(null);
  const [pixParentName, setPixParentName] = useState<string>('');
  const [pixParentEmail, setPixParentEmail] = useState<string>(config.parentEmail || '');
  const [pixData, setPixData] = useState<PixCreateResponse | null>(null);
  // Agendamento de entrega escolhido no checkout (null = liberação imediata).
  const [checkoutReleaseAt, setCheckoutReleaseAt] = useState<number | null>(null);
  const [isCreatingPix, setIsCreatingPix] = useState<boolean>(false);
  const [pixError, setPixError] = useState<string | null>(null);
  const [copiedPixCode, setCopiedPixCode] = useState<boolean>(false);
  const [isRedirectingCard, setIsRedirectingCard] = useState<boolean>(false);
  const [isPreviewingVoice, setIsPreviewingVoice] = useState<boolean>(false);
  const voicePreviewCapTimerRef = React.useRef<number | null>(null);
  const autoDebugAttemptedRef = React.useRef(false);

  useEffect(() => {
    return () => {
      if (voicePreviewCapTimerRef.current !== null) {
        window.clearTimeout(voicePreviewCapTimerRef.current);
      }
    };
  }, []);

  // Modo Teste automático em localhost: libera todos os planos sem pedir ADMIN_TOKEN.
  useEffect(() => {
    if (!onToggleDebugMode) return;
    if (debugModeActive || isTogglingDebug) return;
    if (requiresAdminToken) return;
    if (autoDebugAttemptedRef.current) return;
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    const isLocalhost =
      !host || host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0';
    if (!isLocalhost) return;
    autoDebugAttemptedRef.current = true;
    void onToggleDebugMode(true);
  }, [onToggleDebugMode, debugModeActive, isTogglingDebug, requiresAdminToken]);

  const handlePreviewSantaVoice = async () => {
    if (isPreviewingVoice) {
      if (voicePreviewCapTimerRef.current !== null) {
        window.clearTimeout(voicePreviewCapTimerRef.current);
        voicePreviewCapTimerRef.current = null;
      }
      await stopSantaAudioWithFade(200);
      setIsPreviewingVoice(false);
      return;
    }

    unlockAudioContext();
    setIsPreviewingVoice(true);

    const slug = normalizeAudioBankSlug(config.childName);
    const candidates: Array<{url: string; mimeType: string}> = [];
    if (slug) {
      candidates.push(
        {url: `/audio/bank/ola_${slug}.wav`, mimeType: 'audio/wav'},
        {url: `/audio/bank/ola_${slug}.mp3`, mimeType: 'audio/mpeg'}
      );
    }
    candidates.push(
      {url: '/audio/bank/ola_generico.wav', mimeType: 'audio/wav'},
      {url: '/audio/bank/ola_generico.mp3', mimeType: 'audio/mpeg'}
    );

    let clipBase64: string | null = null;
    let clipMime = 'audio/wav';
    for (const c of candidates) {
      try {
        const res = await fetch(c.url);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || ct.includes('text/html')) continue;
        const buf = await res.arrayBuffer();
        if (buf.byteLength < 500) continue;
        clipBase64 = arrayBufferToBase64Local(buf);
        clipMime = c.mimeType;
        break;
      } catch {
        // Try next bank clip
      }
    }

    if (!clipBase64) {
      clipBase64 = buildSoftPreviewBellWavBase64();
      clipMime = 'audio/wav';
    }

    if (voicePreviewCapTimerRef.current !== null) {
      window.clearTimeout(voicePreviewCapTimerRef.current);
    }
    voicePreviewCapTimerRef.current = window.setTimeout(() => {
      voicePreviewCapTimerRef.current = null;
      void stopSantaAudioWithFade(250).finally(() => setIsPreviewingVoice(false));
    }, 5000);

    await playSantaAudio({
      audioBase64: clipBase64,
      audioMimeType: clipMime,
      fallbackText: '',
      useBrowserFallback: false,
      disableBrowserFallback: true,
      onEnd: () => {
        if (voicePreviewCapTimerRef.current !== null) {
          window.clearTimeout(voicePreviewCapTimerRef.current);
          voicePreviewCapTimerRef.current = null;
        }
        setIsPreviewingVoice(false);
      },
    });
  };

  useEffect(() => {
    setCtaCountdown(10);
    const deadlineMs = Date.now() + 10000;
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
      setCtaCountdown(remaining);
      if (remaining <= 0) {
        window.clearInterval(timer);
      }
    }, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (config.parentEmail && !pixParentEmail) {
      setPixParentEmail(config.parentEmail);
    }
  }, [config.parentEmail, pixParentEmail]);

  // Poll PIX payment status every 3s while QR code is displayed
  useEffect(() => {
    const paymentId = pixData?.paymentId;
    if (!checkoutModalPlanId || !paymentId) {
      return;
    }

    let cancelled = false;
    const pollStatus = async () => {
      try {
        const res = await fetch(`/api/pay/status/${encodeURIComponent(paymentId)}`);
        if (!res.ok) return;
        const statusData = (await res.json()) as PayStatusResponse;
        if (cancelled) return;
        if (statusData.paid && statusData.token && statusData.planId) {
          const confirmedPlanId = statusData.planId;
          const cleanEmail = pixParentEmail.trim().toLowerCase();
          const nextConfig: CallConfig = {
            ...config,
            planId: confirmedPlanId,
            ...(cleanEmail ? {parentEmail: cleanEmail} : {}),
          };
          onChange(nextConfig);
          try {
            sessionStorage.setItem(
              PENDING_CHECKOUT_STORAGE_KEY,
              JSON.stringify({
                config: nextConfig,
                ref: referrerId || undefined,
                savedAt: Date.now(),
              })
            );
            sessionStorage.removeItem(LAST_PAYMENT_ID_STORAGE_KEY);
          } catch {
            // Ignore storage errors
          }
          setCheckoutModalPlanId(null);
          setPixData(null);
          setPixError(null);
          onPaymentConfirmed?.({token: statusData.token, planId: confirmedPlanId});
        }
      } catch {
        // Ignore transient network polling error and keep retrying every 3s
      }
    };

    void pollStatus();
    const intervalId = window.setInterval(() => {
      void pollStatus();
    }, 3000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    checkoutModalPlanId,
    config,
    onChange,
    onPaymentConfirmed,
    pixData?.paymentId,
    pixParentEmail,
    referrerId,
  ]);

  const updateField = <K extends keyof CallConfig>(key: K, value: CallConfig[K]) => {
    onChange({...config, [key]: value});
  };

  const persistPendingCheckout = (targetPlanId: PlanId, fallbackName?: string, overrideEmail?: string) => {
    try {
      const effectiveChildName = config.childName.trim() || fallbackName || '';
      const effectiveEmail = (overrideEmail ?? config.parentEmail).trim();
      sessionStorage.setItem(
        PENDING_CHECKOUT_STORAGE_KEY,
        JSON.stringify({
          config: {
            ...config,
            planId: targetPlanId,
            ...(effectiveChildName ? {childName: effectiveChildName} : {}),
            ...(effectiveEmail ? {parentEmail: effectiveEmail} : {}),
          },
          ref: referrerId || undefined,
          savedAt: Date.now(),
        })
      );
    } catch {
      // Ignore storage failures
    }
  };

  const handleOpenPlanCheckoutModal = (planId: PlanId, e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setCheckoutNotice(null);
    setPixError(null);
    setPixData(null);
    setCopiedPixCode(false);
    setIsRedirectingCard(false);
    updateField('planId', planId);
    persistPendingCheckout(planId);
    if (!pixParentEmail && config.parentEmail) {
      setPixParentEmail(config.parentEmail);
    }
    setCheckoutModalPlanId(planId);
  };

  const handleGeneratePixQrCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkoutModalPlanId || isCreatingPix) return;

    const cleanName = pixParentName.trim();
    const cleanEmail = pixParentEmail.trim().toLowerCase();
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
    persistPendingCheckout(checkoutModalPlanId, undefined, cleanEmail);

    try {
      const res = await fetch('/api/pay/create-pix', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          planId: checkoutModalPlanId,
          parentName: cleanName,
          parentEmail: cleanEmail,
          ...(resolveRefForCheckout(referrerId) ? {ref: resolveRefForCheckout(referrerId)} : {}),
          ...(checkoutReleaseAt ? {releaseAt: checkoutReleaseAt} : {}),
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

  const handleSameTabCardOrBoletoCheckout = async () => {
    if (!checkoutModalPlanId || isRedirectingCard) return;
    setPixError(null);
    setIsRedirectingCard(true);
    persistPendingCheckout(checkoutModalPlanId, undefined, pixParentEmail);

    const staticUrl = mercadoPagoLinks[checkoutModalPlanId];
    if (isSafeHttpUrl(staticUrl)) {
      window.location.href = staticUrl;
      return;
    }

    try {
      const res = await fetch('/api/pay/create-link', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          planId: checkoutModalPlanId,
          ...(pixParentName.trim() ? {parentName: pixParentName.trim()} : {}),
          ...(pixParentEmail.trim() ? {parentEmail: pixParentEmail.trim().toLowerCase()} : {}),
          ...(resolveRefForCheckout(referrerId) ? {ref: resolveRefForCheckout(referrerId)} : {}),
          ...(checkoutReleaseAt ? {releaseAt: checkoutReleaseAt} : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {url?: string; error?: string};
      if (res.ok && isSafeHttpUrl(data.url)) {
        window.location.href = data.url;
        return;
      }
      setPixError(
        data.error ||
          `Link de checkout Mercado Pago não configurado no servidor para o plano ${checkoutModalPlanId.toUpperCase()}. Verifique MERCADOPAGO_ACCESS_TOKEN no servidor.`
      );
      setIsRedirectingCard(false);
    } catch {
      setPixError(
        `Link de checkout Mercado Pago não configurado no servidor para o plano ${checkoutModalPlanId.toUpperCase()}. Verifique MERCADOPAGO_ACCESS_TOKEN no servidor.`
      );
      setIsRedirectingCard(false);
    }
  };

  // Cupom VIP / Parceria validado: executa exatamente o mesmo fluxo pós-pagamento do polling PIX.
  const handleVipCouponRedeemed = (payload: VipCouponRedeemedPayload) => {
    const cleanEmail = pixParentEmail.trim().toLowerCase();
    const nextConfig: CallConfig = {
      ...config,
      planId: payload.planId,
      ...(cleanEmail ? {parentEmail: cleanEmail} : {}),
    };
    onChange(nextConfig);
    try {
      sessionStorage.setItem(
        PENDING_CHECKOUT_STORAGE_KEY,
        JSON.stringify({
          config: nextConfig,
          ref: referrerId || undefined,
          savedAt: Date.now(),
        })
      );
      sessionStorage.removeItem(LAST_PAYMENT_ID_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setCheckoutModalPlanId(null);
    setPixData(null);
    setPixError(null);
    onPaymentConfirmed?.({token: payload.token, planId: payload.planId});
  };

  const handleGenerateMagicLink = async () => {
    setLinkError(null);
    if (!config.childName.trim()) {
      setLinkError('Preencha o nome da criança antes de gerar o link mágico.');
      return;
    }
    if (
      !entitlementToken ||
      !isPlanAuthorized(paidPlanId, entitlementToken, config.planId, debugModeActive)
    ) {
      setLinkError('Faça o pagamento do plano selecionado para liberar a criação do Link Mágico.');
      return;
    }

    setIsSendingLink(true);
    try {
      const res = await fetch('/api/parent/magic-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${entitlementToken}`,
        },
        body: JSON.stringify({
          email: config.parentEmail,
          config,
          token: entitlementToken,
          ...(parentId ? {ref: parentId} : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao gerar link mágico.');
      }
      setMagicLink(data.magicUrl);
      onMagicLinkCreated?.({
        id: `vid_${Date.now()}`,
        type: 'video',
        childName: config.childName.trim(),
        planId: config.planId,
        shareUrl: data.magicUrl,
        token: entitlementToken,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : 'Erro ao gerar link mágico.');
    } finally {
      setIsSendingLink(false);
    }
  };

  const handleCopyLink = async () => {
    if (!magicLink) return;
    try {
      await navigator.clipboard.writeText(magicLink);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const selectedPlan = PLANS.find((p) => p.id === config.planId) || PLANS[3];
  const isAudioPlan = selectedPlan.id === 'audio';
  const isQuick15sPlan = selectedPlan.id === '15s';
  const isSelectedPlanPaid = isPlanAuthorized(
    paidPlanId,
    entitlementToken,
    selectedPlan.id,
    debugModeActive
  );
  const farewellSeconds = selectedPlan.durationSeconds <= 15 ? 3 : 6;
  const modalPlan = PLANS.find((p) => p.id === checkoutModalPlanId) || null;

  const handleStartCall = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSelectedPlanPaid) {
      setFormError('Selecione e conclua o pagamento do plano antes de iniciar.');
      return;
    }
    if (!config.childName.trim()) {
      setFormError('Por favor, informe o nome da criança para o Papai Noel chamar.');
      return;
    }
    setFormError(null);
    if (config.planId === 'audio' && onGenerateAudioMagic) {
      onGenerateAudioMagic();
      return;
    }
    onStartCountdown();
  };

  const getSavedAdminToken = (): string => {
    try {
      return (sessionStorage.getItem(ADMIN_TOKEN_SESSION_KEY) || '').trim();
    } catch {
      return '';
    }
  };

  const handleDebugSwitchClick = async () => {
    if (!onToggleDebugMode) return;
    if (debugModeActive) {
      await onToggleDebugMode(false);
      return;
    }

    // Em localhost (requiresAdminToken === false) o servidor libera o Modo Teste
    // automaticamente, sem Token Admin. Não abrir o modal de senha nesse caso.
    if (!requiresAdminToken) {
      const bypassResult = await onToggleDebugMode(true, '');
      if (bypassResult && !bypassResult.ok) {
        setModalTokenError('ADMIN_TOKEN exigido pelo servidor neste ambiente.');
        setShowAdminTokenModal(true);
      }
      return;
    }

    const savedToken = getSavedAdminToken();
    if (!savedToken) {
      setAdminTokenInput('');
      setModalTokenError(null);
      setShowAdminTokenModal(true);
      return;
    }

    const result = await onToggleDebugMode(true, savedToken);
    if (result && !result.ok && result.needsToken) {
      setAdminTokenInput(savedToken);
      setModalTokenError('Token Admin inválido ou recusado pelo servidor.');
      setShowAdminTokenModal(true);
    }
  };

  const handleSubmitAdminTokenModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onToggleDebugMode) return;
    const cleanToken = adminTokenInput.trim();
    if (!cleanToken) {
      setModalTokenError('Informe o Token Admin configurado no servidor.');
      return;
    }
    setModalTokenError(null);
    try {
      sessionStorage.setItem(ADMIN_TOKEN_SESSION_KEY, cleanToken);
    } catch {
      // Ignore storage errors
    }

    const result = await onToggleDebugMode(true, cleanToken);
    if (!result || result.ok) {
      setShowAdminTokenModal(false);
    } else {
      setModalTokenError('Token Admin inválido ou não autorizado pelo servidor.');
    }
  };

  const handleBypassWithoutTokenInDev = async () => {
    if (!onToggleDebugMode) return;
    setModalTokenError(null);
    const result = await onToggleDebugMode(true, '');
    if (!result || result.ok) {
      setShowAdminTokenModal(false);
    } else {
      setModalTokenError('ADMIN_TOKEN exigido pelo servidor neste ambiente.');
    }
  };

  return (
    <div className="relative z-10 min-h-[100dvh] pb-28">
      {/* Header */}
      <header className="sticky top-0 z-30 bg-[#0B0C10]/90 backdrop-blur-md border-b border-white/10">
        <div className="max-w-5xl mx-auto px-4 sm:px-8 h-16 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] px-3 -ml-2 rounded-xl flex items-center gap-2 text-sm font-medium text-[#D1D5DB] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            <span>Voltar</span>
          </button>
          <h1
            className="text-sm sm:text-lg font-semibold text-[#F5D97E] truncate"
            style={{fontFamily: 'var(--font-display)'}}
          >
            <span className="sm:hidden">Personalizar Chamada</span>
            <span className="hidden sm:inline">Área dos Pais · Personalizar Chamada</span>
          </h1>
          {onOpenMyMagics ? (
            <button
              type="button"
              onClick={onOpenMyMagics}
              className="min-h-[38px] px-3 rounded-xl border border-[#D4AF37]/40 bg-[#13151C] text-xs font-semibold text-[#F5D97E] hover:bg-[#1B1E28] flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <FolderHeart className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Minhas magias</span>
            </button>
          ) : (
            <div className="w-16" aria-hidden="true" />
          )}
        </div>
      </header>

      <form onSubmit={handleStartCall} className="max-w-5xl mx-auto px-4 sm:px-8 py-8 space-y-10">
        {debugModeActive && Boolean(entitlementToken) && (
          <div
            role="status"
            className="rounded-2xl border-2 border-red-500 bg-red-600/20 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-sm text-red-100 shadow-[0_0_24px_rgba(220,38,38,0.3)]"
          >
            <div className="flex items-center gap-2.5">
              <span className="inline-flex items-center px-2.5 py-1 rounded-md bg-red-600 text-white text-xs font-extrabold uppercase tracking-wider">
                MODO DEBUG ATIVO
              </span>
              <span className="text-xs sm:text-sm font-medium text-red-100">
                Checkout Mercado Pago ignorado para testes. Desative antes do deploy em produção.
              </span>
            </div>
          </div>
        )}

        {(error || formError || checkoutNotice || debugError) && (
          <div
            role="alert"
            className="rounded-2xl border border-amber-400/40 bg-amber-950/50 px-5 py-4 text-sm text-amber-100"
          >
            {formError || debugError || error || checkoutNotice}
          </div>
        )}

        {entitlementToken && paidPlanId && (
          <div className="rounded-2xl border border-emerald-400/40 bg-emerald-950/35 px-5 py-3.5 flex flex-wrap items-center justify-between gap-2 text-sm text-emerald-100">
            <span className="flex items-center gap-2 font-semibold">
              <Check className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              {debugModeActive
                ? 'Modo Debug Global liberado · Todos os planos desbloqueados para teste!'
                : 'Pagamento confirmado · Plano liberado para usar!'}
            </span>
            <span className="text-xs text-emerald-300 uppercase tracking-wider font-semibold">
              {debugModeActive
                ? 'DEBUG (TODOS OS PLANOS)'
                : PLANS.find((p) => p.id === paidPlanId)?.title || paidPlanId}
            </span>
          </div>
        )}

        {/* Section 1: 5 Planos com Checkout Mercado Pago */}
        <section aria-labelledby="planos-heading" className="space-y-4">
          {onToggleDebugMode && (!requiresAdminToken || debugModeActive) && (
            <div className="rounded-2xl border border-white/15 bg-[#13151C] px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <span className="text-sm font-semibold text-[#F7F4EC] flex items-center gap-2">
                  <span>🔓 Modo Teste (Sem Pagamento)</span>
                </span>
                <p className="text-xs text-[#A8A396]">
                  {requiresAdminToken
                    ? 'Ative usando o Token Admin para liberar todos os planos sem passar pelo Mercado Pago.'
                    : 'Localhost detectado: liberado automaticamente, sem Token Admin.'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={debugModeActive}
                aria-label="Modo Teste (Sem Pagamento)"
                disabled={isTogglingDebug}
                onClick={() => {
                  void handleDebugSwitchClick();
                }}
                className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-60 ${
                  debugModeActive
                    ? 'bg-red-600 border-red-400'
                    : 'bg-[#0B0C10] border-white/25 hover:border-white/40'
                }`}
              >
                <span
                  className={`inline-block h-6 w-6 transform rounded-full bg-white shadow transition-transform ${
                    debugModeActive ? 'translate-x-7' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2
                id="planos-heading"
                className="text-xl sm:text-2xl font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)'}}
              >
                1. Escolha o Plano da Ligação
              </h2>
              <p className="text-sm text-[#A8A396] mt-1">
                {debugModeActive
                  ? 'Modo Debug ativo: clique em "Selecionar plano" em qualquer card para abrir a chamada diretamente sem checkout.'
                  : 'Selecione a experiência ideal para sua família. Clique em "Selecionar plano" para abrir o pagamento seguro via Mercado Pago.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handlePreviewSantaVoice()}
              className="min-h-[42px] px-4 rounded-xl border border-[#D4AF37]/45 bg-[#13151C] hover:bg-[#1C1F2B] text-xs font-semibold text-[#F5D97E] inline-flex items-center gap-2 cursor-pointer shrink-0 transition-colors"
            >
              <Volume2 className={`w-4 h-4 ${isPreviewingVoice ? 'animate-pulse text-emerald-400' : 'text-[#D4AF37]'}`} aria-hidden="true" />
              <span>{isPreviewingVoice ? 'Parar prévia da voz (5s)' : 'Ouvir prévia da voz (5s)'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {PLANS.map((plan) => {
              const active = config.planId === plan.id;
              const isAnchoredBest = plan.id === 'familia';
              const isAudioCard = plan.id === 'audio';
              const unlocked = isPlanAuthorized(
                paidPlanId,
                entitlementToken,
                plan.id,
                debugModeActive
              );
              const origin = typeof window !== 'undefined' ? window.location.origin : '';
              const debugDirectUrl =
                debugModeActive && entitlementToken
                  ? `${origin}/?chamada=true&plano=${encodeURIComponent(plan.id)}&token=${encodeURIComponent(
                      entitlementToken
                    )}`
                  : null;

              return (
                <div
                  key={plan.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => updateField('planId', plan.id as PlanId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      updateField('planId', plan.id as PlanId);
                    }
                  }}
                  aria-pressed={active}
                  className={`text-left rounded-2xl p-5 border transition-all cursor-pointer flex flex-col justify-between gap-4 relative ${
                    isAnchoredBest
                      ? active
                        ? 'border-[#D4AF37] bg-gradient-to-br from-[#231D0F] via-[#191B24] to-[#13151C] shadow-[0_0_0_2px_rgba(212,175,55,0.55)]'
                        : 'border-[#D4AF37]/60 bg-gradient-to-br from-[#1C1810] to-[#13151C] hover:border-[#D4AF37]'
                      : isAudioCard
                        ? active
                          ? 'border-emerald-400 bg-gradient-to-br from-[#0F231C] via-[#191B24] to-[#13151C] shadow-[0_0_0_2px_rgba(52,211,153,0.45)] md:col-span-2'
                          : 'border-emerald-500/45 bg-gradient-to-br from-[#0E1B16] to-[#13151C] hover:border-emerald-400 md:col-span-2'
                        : active
                          ? 'border-[#D4AF37] bg-[#191B24] shadow-[0_0_0_1px_rgba(212,175,55,0.4)]'
                          : 'border-white/10 bg-[#13151C] hover:border-white/25'
                  }`}
                >
                  <div className="space-y-2.5">
                    {(plan.badge || plan.topTag) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                        {plan.badge && (
                          <span
                            className={`inline-flex items-center gap-1.5 text-[11px] font-bold tracking-wider uppercase px-2.5 py-1 rounded-md ${
                              isAudioCard
                                ? 'text-[#0B0C10] bg-emerald-400'
                                : 'text-[#0B0C10] bg-[#D4AF37]'
                            }`}
                          >
                            <Sparkles className="w-3 h-3" aria-hidden="true" />
                            {plan.badge}
                          </span>
                        )}
                        {plan.topTag && (
                          <span
                            className={`text-[11px] font-semibold tracking-wider uppercase ${
                              isAudioCard ? 'text-emerald-300' : 'text-[#F5D97E]'
                            }`}
                          >
                            {plan.topTag}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                        {plan.title}{' '}
                        <span className="text-sm font-normal text-[#B5AFA2]">
                          (
                          {plan.id === 'familia'
                            ? 'cerca de 60s por chamada'
                            : plan.id === 'audio'
                              ? 'Só Áudio'
                              : `cerca de ${plan.durationSeconds}s`}
                          )
                        </span>
                      </span>
                      <span className="text-lg font-bold text-[#F5D97E] tabular-nums shrink-0">
                        {plan.priceLabel}
                      </span>
                    </div>

                    <p className="text-sm text-[#C7C2B6] leading-relaxed">{plan.summary}</p>

                    {plan.highlightNote && (
                      <p className="text-xs sm:text-sm text-[#F5D97E] leading-relaxed bg-[#D4AF37]/10 border border-[#D4AF37]/25 rounded-xl p-3">
                        {plan.highlightNote}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-white/8 text-xs">
                    {debugDirectUrl ? (
                      <a
                        href={debugDirectUrl}
                        onClick={(e) => {
                          e.stopPropagation();
                          updateField('planId', plan.id as PlanId);
                          persistPendingCheckout(plan.id, 'Teste Debug');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-500 text-[#0B0C10] font-bold hover:bg-emerald-400 transition-colors"
                      >
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Selecionar plano</span>
                      </a>
                    ) : unlocked ? (
                      <span className="inline-flex items-center gap-1.5 text-emerald-300 font-semibold">
                        <Check className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                        Plano liberado
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => handleOpenPlanCheckoutModal(plan.id, e)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#D4AF37] text-[#0B0C10] font-bold hover:bg-[#E5C454] transition-colors cursor-pointer"
                      >
                        <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Selecionar plano</span>
                      </button>
                    )}

                    <span className={active ? 'text-[#F5D97E] font-semibold' : 'text-[#8D887C]'}>
                      {active ? 'Selecionado' : 'Editar detalhes'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Section 2: Dados da Criança */}
        <section aria-labelledby="crianca-heading" className="space-y-5">
          <div>
            <h2
              id="crianca-heading"
              className="text-xl sm:text-2xl font-semibold text-[#F7F4EC]"
              style={{fontFamily: 'var(--font-display)'}}
            >
              2. Detalhes para o Papai Noel
            </h2>
            <p className="text-sm text-[#A8A396] mt-1">
              O Papai Noel chama a criança pelo nome com a voz oficial gravada do Papai Noel,
              gerada na hora em português.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2 space-y-2">
              <label htmlFor="childName" className="block text-sm font-medium text-[#E5E0D4]">
                Nome da criança
              </label>
              <input
                id="childName"
                type="text"
                required
                value={config.childName}
                onChange={(e) => updateField('childName', e.target.value)}
                placeholder="Ex: Sofia, Lucas, Helena..."
                className="w-full min-h-[48px] px-4 rounded-xl bg-[#13151C] border border-white/15 text-base text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="childAge" className="block text-sm font-medium text-[#E5E0D4]">
                Idade
              </label>
              <input
                id="childAge"
                type="number"
                min={1}
                max={14}
                inputMode="numeric"
                value={config.childAge}
                onChange={(e) => updateField('childAge', e.target.value)}
                placeholder="Ex: 6"
                className="w-full min-h-[48px] px-4 rounded-xl bg-[#13151C] border border-white/15 text-base text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>
          </div>

          {isQuick15sPlan && (
            <div className="rounded-2xl border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Sparkles className="w-4 h-4 text-[#F5D97E] mt-0.5 shrink-0" aria-hidden="true" />
                <p className="text-xs sm:text-sm text-[#F5D97E] leading-relaxed">
                  O plano <strong>Chamada Rápida (15s)</strong> fala só o nome e a despedida. Para o
                  Papai Noel dar o <strong>elogio</strong> e o <strong>conselho carinhoso</strong>,
                  faça upgrade para o plano de 30s.
                </p>
              </div>
              <button
                type="button"
                onClick={() => updateField('planId', '30s')}
                className="min-h-[42px] px-4 rounded-xl bg-[#D4AF37] text-[#0B0C10] text-xs font-bold hover:bg-[#E5C454] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
              >
                Fazer upgrade · 30s R$ 19,90
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label htmlFor="praise" className="block text-sm font-medium text-[#E5E0D4]">
                Elogio / O que fez de bom na semana
              </label>
              <textarea
                id="praise"
                rows={3}
                disabled={isQuick15sPlan}
                value={config.praise}
                onChange={(e) => updateField('praise', e.target.value)}
                placeholder={
                  isQuick15sPlan
                    ? 'Disponível nos planos de 30s ou mais.'
                    : 'Ex: Guardou todos os brinquedos, ajudou o irmãozinho e comeu os legumes.'
                }
                className={`w-full p-4 rounded-xl bg-[#13151C] border text-sm text-white placeholder:text-[#6B7280] focus:outline-none resize-none ${
                  isQuick15sPlan
                    ? 'border-white/10 opacity-50 cursor-not-allowed'
                    : 'border-white/15 focus:border-[#D4AF37]'
                }`}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="advice" className="block text-sm font-medium text-[#E5E0D4]">
                Conselho carinhoso
              </label>
              <textarea
                id="advice"
                rows={3}
                disabled={isQuick15sPlan}
                value={config.advice}
                onChange={(e) => updateField('advice', e.target.value)}
                placeholder={
                  isQuick15sPlan
                    ? 'Disponível nos planos de 30s ou mais.'
                    : 'Ex: Escovar bem os dentes antes de dormir e obedecer na hora do banho.'
                }
                className={`w-full p-4 rounded-xl bg-[#13151C] border text-sm text-white placeholder:text-[#6B7280] focus:outline-none resize-none ${
                  isQuick15sPlan
                    ? 'border-white/10 opacity-50 cursor-not-allowed'
                    : 'border-white/15 focus:border-[#D4AF37]'
                }`}
              />
            </div>
          </div>
        </section>

        {/* Section 3: 4 Opções Criativas de Despedida (apenas planos de chamada de vídeo) */}
        {!isAudioPlan && (
          <section aria-labelledby="despedida-heading" className="space-y-4">
            <div>
              <h2
                id="despedida-heading"
                className="text-xl sm:text-2xl font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)'}}
              >
                3. Despedida Mágica Automática (Últimos {farewellSeconds} segundos)
              </h2>
              <p className="text-sm text-[#A8A396] mt-1">
                Escolha o motivo que o Papai Noel vai falar nos {farewellSeconds} segundos finais
                antes de desligar:
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {FAREWELL_OPTIONS.map((option) => {
                const active = config.farewellType === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => updateField('farewellType', option.id)}
                    aria-pressed={active}
                    className={`text-left rounded-2xl p-5 border transition-all cursor-pointer flex items-start justify-between gap-4 ${
                      active
                        ? 'border-[#D4AF37] bg-[#191B24]'
                        : 'border-white/10 bg-[#13151C] hover:border-white/25'
                    }`}
                  >
                    <div className="space-y-1">
                      <span className="block text-base font-semibold text-[#F7F4EC]">
                        {option.title}
                      </span>
                      <span className="block text-sm text-[#B5AFA2] leading-relaxed">
                        {option.desc}
                      </span>
                    </div>
                    <span
                      className={`mt-1 w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                        active ? 'border-[#D4AF37] bg-[#D4AF37] text-[#0B0C10]' : 'border-white/30'
                      }`}
                    >
                      {active && <Check className="w-3.5 h-3.5" strokeWidth={3} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Section 4: E-mail & Link Mágico (apenas planos de chamada de vídeo) */}
        {!isAudioPlan && (
          <section
            aria-labelledby="email-heading"
            className="rounded-2xl border border-white/10 bg-[#13151C] p-5 sm:p-6 space-y-4"
          >
            <div>
              <h2
                id="email-heading"
                className="text-lg font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)'}}
              >
                4. E-mail para Envio do Link Mágico
              </h2>
              <p className="text-sm text-[#A8A396] mt-1">
                Gere um link pronto (com selo de pagamento confirmado) para abrir a chamada
                personalizada em outro celular.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Mail
                  className="w-4 h-4 text-[#9CA3AF] absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="email"
                  value={config.parentEmail}
                  onChange={(e) => updateField('parentEmail', e.target.value)}
                  placeholder="seuemail@exemplo.com"
                  className="w-full min-h-[48px] pl-11 pr-4 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
                />
              </div>

              <button
                type="button"
                onClick={handleGenerateMagicLink}
                disabled={isSendingLink}
                className="min-h-[48px] px-5 rounded-xl border border-[#D4AF37]/50 bg-[#1B1E28] text-sm font-semibold text-[#F5D97E] hover:bg-[#242836] transition-colors flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-60"
              >
                <Send className="w-4 h-4" aria-hidden="true" />
                <span>{isSendingLink ? 'Gerando...' : 'Gerar Link Mágico'}</span>
              </button>
            </div>

            {linkError && <p className="text-xs text-red-400">{linkError}</p>}

            {magicLink && (
              <div className="rounded-xl bg-[#0B0C10] border border-[#D4AF37]/30 p-4 space-y-3">
                <p className="text-xs text-[#D4AF37] font-medium">
                  Link mágico criado com sucesso
                  {config.parentEmail ? ` para ${config.parentEmail}` : ''}:
                </p>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={magicLink}
                    aria-label="URL do link mágico"
                    className="flex-1 min-h-[42px] px-3 rounded-lg bg-[#13151C] border border-white/10 text-xs text-[#E5E7EB] font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="min-h-[42px] px-4 rounded-lg bg-[#D4AF37] text-[#0B0C10] text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-[#E5C454] cursor-pointer whitespace-nowrap"
                  >
                    {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'Copiado!' : 'Copiar Link'}</span>
                  </button>
                  {config.parentEmail && (
                    <a
                      href={`mailto:${encodeURIComponent(config.parentEmail)}?subject=${encodeURIComponent(
                        `Chamada Mágica do Papai Noel para ${config.childName}`
                      )}&body=${encodeURIComponent(
                        `Abra este link mágico no celular para receber a ligação do Papai Noel para ${config.childName}:\n\n${magicLink}`
                      )}`}
                      className="min-h-[42px] px-4 rounded-lg border border-white/20 text-xs font-medium text-white flex items-center justify-center gap-1.5 hover:bg-white/10 whitespace-nowrap"
                    >
                      <Mail className="w-3.5 h-3.5" />
                      <span>Abrir E-mail</span>
                    </a>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Sticky Bottom Action Bar */}
        <div className="fixed bottom-0 left-0 right-0 z-30 bg-gradient-to-t from-[#0B0C10] via-[#0B0C10]/95 to-transparent pt-6 pb-safe px-4 sm:px-8">
          <div className="max-w-5xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3 rounded-2xl border border-[#D4AF37]/30 bg-[#13151C] p-3 sm:p-4 shadow-2xl">
            <div className="hidden sm:block text-sm">
              <span className="text-[#F7F4EC] font-semibold">
                {selectedPlan.title} (
                {isAudioPlan ? 'Só Áudio' : `cerca de ${selectedPlan.durationSeconds}s`})
              </span>
              <span className="text-[#9CA3AF] mx-2">·</span>
              <span className="text-[#F5D97E] font-semibold tabular-nums">
                {selectedPlan.priceLabel}
              </span>
            </div>

            {!isSelectedPlanPaid ? (
              <button
                type="button"
                onClick={(e) => handleOpenPlanCheckoutModal(selectedPlan.id, e)}
                className="w-full sm:w-auto min-h-[52px] px-7 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-base flex items-center justify-center gap-2.5 shadow-lg hover:bg-[#E5C454] active:scale-[0.98] transition-all cursor-pointer"
              >
                <Lock className="w-5 h-5" aria-hidden="true" />
                <span>Selecionar plano · Pagar {selectedPlan.priceLabel}</span>
              </button>
            ) : isAudioPlan ? (
              <button
                type="submit"
                disabled={isGeneratingAudio}
                className="w-full sm:w-auto min-h-[52px] px-7 rounded-xl bg-emerald-500 text-[#0B0C10] font-bold text-base flex items-center justify-center gap-2.5 shadow-lg hover:bg-emerald-400 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
              >
                {isGeneratingAudio ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                    <span>Gerando Áudio Mágico...</span>
                  </>
                ) : (
                  <>
                    <Volume2 className="w-5 h-5" aria-hidden="true" />
                    <span>Gerar Áudio Mágico</span>
                  </>
                )}
              </button>
            ) : (
              <button
                type="submit"
                disabled={ctaCountdown > 0}
                className="w-full sm:w-auto min-h-[52px] px-7 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-base flex items-center justify-center gap-2.5 shadow-lg hover:bg-[#E5C454] active:scale-[0.98] transition-all cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed disabled:hover:bg-[#D4AF37] tabular-nums"
              >
                <PhoneCall className="w-5 h-5" aria-hidden="true" />
                <span>
                  {ctaCountdown > 0
                    ? `Iniciar Ligação em ${ctaCountdown}s`
                    : 'Iniciar Ligação Agora'}
                </span>
              </button>
            )}
          </div>
        </div>
      </form>

      {showAdminTokenModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="debug-admin-modal-title"
        >
          <form
            onSubmit={handleSubmitAdminTokenModal}
            className="w-full max-w-md rounded-3xl border border-[#D4AF37]/45 bg-[#13151C] p-6 sm:p-7 space-y-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#F5D97E]">
                  <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                  Autenticação Administrativa
                </span>
                <h2
                  id="debug-admin-modal-title"
                  className="text-xl font-semibold text-[#F7F4EC]"
                  style={{fontFamily: 'var(--font-display)'}}
                >
                  Informe o Token Admin
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAdminTokenModal(false)}
                aria-label="Fechar modal de token admin"
                className="p-2 rounded-lg text-[#9CA3AF] hover:text-white hover:bg-white/5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs sm:text-sm text-[#C7C2B6] leading-relaxed">
              Digite o <strong className="text-white">ADMIN_TOKEN</strong> configurado no servidor
              (o mesmo usado no Painel de Vozes / DebugPanel). Ele será mantido apenas nesta sessão
              do navegador.
            </p>

            {(modalTokenError || debugError) && (
              <div
                role="alert"
                className="rounded-xl border border-red-400/40 bg-red-950/60 px-3.5 py-2.5 text-xs text-red-100"
              >
                {modalTokenError || debugError}
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="parent-debug-admin-token" className="block text-xs font-medium text-[#E5E0D4]">
                Token Admin (`x-admin-token`)
              </label>
              <input
                id="parent-debug-admin-token"
                type="password"
                autoFocus
                value={adminTokenInput}
                onChange={(e) => setAdminTokenInput(e.target.value)}
                placeholder="Cole o ADMIN_TOKEN"
                autoComplete="off"
                className="w-full min-h-[46px] px-3.5 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div className="flex flex-col gap-2 pt-1">
              <button
                type="submit"
                disabled={isTogglingDebug}
                className="w-full min-h-[46px] px-4 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] cursor-pointer disabled:opacity-60"
              >
                {isTogglingDebug ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Validando...</span>
                  </>
                ) : (
                  <span>Ativar Modo Teste</span>
                )}
              </button>

              {!requiresAdminToken && (
                <button
                  type="button"
                  disabled={isTogglingDebug}
                  onClick={() => {
                    void handleBypassWithoutTokenInDev();
                  }}
                  className="w-full min-h-[42px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#E5E7EB] hover:bg-white/5 cursor-pointer disabled:opacity-60"
                >
                  Ativar sem token (desenvolvimento)
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {/* Same-tab Checkout Modal: PIX na mesma tela + Cartão/Boleto na mesma aba */}
      {checkoutModalPlanId && modalPlan && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-md p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
          aria-labelledby="same-tab-checkout-title"
        >
          <div className="w-full max-w-md rounded-3xl border border-[#D4AF37]/50 bg-[#13151C] p-6 sm:p-7 space-y-5 shadow-2xl my-auto">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                  <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
                  Pagamento Seguro · Mesma Aba
                </span>
                <h2
                  id="same-tab-checkout-title"
                  className="text-xl font-semibold text-[#F7F4EC]"
                  style={{fontFamily: 'var(--font-display)'}}
                >
                  {modalPlan.title} · {modalPlan.priceLabel}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  setCheckoutModalPlanId(null);
                  setPixData(null);
                  setPixError(null);
                }}
                aria-label="Fechar modal de pagamento"
                className="p-2 rounded-lg text-[#9CA3AF] hover:text-white hover:bg-white/5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {pixError && (
              <div
                role="alert"
                className="rounded-xl border border-red-400/40 bg-red-950/60 px-3.5 py-2.5 text-xs text-red-100"
              >
                {pixError}
              </div>
            )}

            {!pixData ? (
              <form onSubmit={handleGeneratePixQrCode} className="space-y-4">
                <DateTimeSelector
                  value={checkoutReleaseAt}
                  onChange={(ms) => setCheckoutReleaseAt(ms)}
                  label="Quando o presente deve chegar?"
                  hint="Opcional: agende a entrega para a véspera ou para a manhã de Natal. Sem escolher, o link libera logo após o pagamento."
                />
                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-4 space-y-3">
                  <p className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                    Opção 1 · PIX na hora (QR Code nesta tela)
                  </p>
                  <div className="space-y-2.5">
                    <div>
                      <label htmlFor="pix-parent-name" className="block text-xs text-[#E5E0D4] mb-1">
                        Nome completo do responsável
                      </label>
                      <input
                        id="pix-parent-name"
                        type="text"
                        required
                        value={pixParentName}
                        onChange={(e) => setPixParentName(e.target.value)}
                        placeholder="Ex: Maria Clara Silva"
                        className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
                      />
                    </div>
                    <div>
                      <label htmlFor="pix-parent-email" className="block text-xs text-[#E5E0D4] mb-1">
                        E-mail para confirmação
                      </label>
                      <input
                        id="pix-parent-email"
                        type="email"
                        required
                        value={pixParentEmail}
                        onChange={(e) => setPixParentEmail(e.target.value)}
                        placeholder="seuemail@exemplo.com"
                        className="w-full min-h-[44px] px-3.5 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37]"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={isCreatingPix || isRedirectingCard}
                    className="w-full min-h-[48px] px-4 rounded-xl bg-emerald-500 text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-emerald-400 transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {isCreatingPix ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Gerando QR Code PIX...</span>
                      </>
                    ) : (
                      <>
                        <QrCode className="w-4 h-4" aria-hidden="true" />
                        <span>Gerar QR Code PIX ({modalPlan.priceLabel})</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="relative flex items-center justify-center">
                  <span className="w-full border-t border-white/10" />
                  <span className="px-3 text-[11px] uppercase tracking-wider text-[#8D887C] bg-[#13151C] absolute">
                    ou
                  </span>
                </div>

                <button
                  type="button"
                  disabled={isCreatingPix || isRedirectingCard}
                  onClick={() => void handleSameTabCardOrBoletoCheckout()}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] transition-colors cursor-pointer disabled:opacity-60"
                >
                  {isRedirectingCard ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>Abrindo checkout seguro...</span>
                    </>
                  ) : (
                    <>
                      <CreditCard className="w-4 h-4" aria-hidden="true" />
                      <span>Pagar com Cartão (Mercado Pago)</span>
                    </>
                  )}
                </button>
                <VipCouponField
                  planId={checkoutModalPlanId}
                  releaseAt={checkoutReleaseAt}
                  onRedeemed={handleVipCouponRedeemed}
                />
              </form>
            ) : (
              <div className="space-y-4 text-center">
                <div className="inline-block rounded-2xl bg-white p-3 shadow-lg">
                  <img
                    src={`data:image/png;base64,${pixData.encodedImage}`}
                    alt="QR Code PIX para pagamento"
                    className="w-48 h-48 object-contain"
                  />
                </div>

                <div className="space-y-2 text-left">
                  <label htmlFor="pix-copia-cola" className="block text-xs font-medium text-[#E5E0D4]">
                    PIX Copia e Cola
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="pix-copia-cola"
                      type="text"
                      readOnly
                      value={pixData.payload}
                      className="flex-1 min-h-[42px] px-3 rounded-xl bg-[#0B0C10] border border-white/15 text-xs font-mono text-[#E5E7EB]"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyPixPayload()}
                      className="min-h-[42px] px-3.5 rounded-xl bg-[#D4AF37] text-[#0B0C10] text-xs font-bold flex items-center gap-1.5 hover:bg-[#E5C454] cursor-pointer shrink-0"
                    >
                      {copiedPixCode ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedPixCode ? 'Copiado!' : 'Copiar código Pix'}</span>
                    </button>
                  </div>
                </div>

                <div
                  role="status"
                  className="rounded-xl border border-emerald-500/35 bg-emerald-950/35 px-4 py-3 flex items-center justify-center gap-2.5 text-xs font-medium text-emerald-200"
                >
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-400 shrink-0" aria-hidden="true" />
                  <span>Aguardando pagamento PIX... Liberação automática na mesma aba.</span>
                </div>

                <button
                  type="button"
                  onClick={() => void handleSameTabCardOrBoletoCheckout()}
                  className="w-full min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 cursor-pointer"
                >
                  Prefere Cartão? Pagar no Mercado Pago
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
