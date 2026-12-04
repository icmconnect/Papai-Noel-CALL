import React, {useState} from 'react';
import {Check, Loader2, Ticket} from 'lucide-react';
import {PlanId} from '../types';

export interface VipCouponRedeemedPayload {
  token: string;
  planId: PlanId;
  paymentId: string;
}

interface VipCouponFieldProps {
  planId: PlanId;
  releaseAt?: number | null;
  adultTermsAccepted?: boolean;
  onRedeemed: (payload: VipCouponRedeemedPayload) => void;
}

const COUPON_INPUT_ID_PREFIX = 'vip-coupon';

/**
 * Campo discreto de cupom VIP / parceria (100% OFF com limite de usos).
 * Ao validar com sucesso, entrega o mesmo token HMAC de pagamento aprovado
 * através de `onRedeemed`, que deve executar o mesmo fluxo pós-pagamento.
 */
export const VipCouponField: React.FC<VipCouponFieldProps> = ({
  planId,
  releaseAt = null,
  adultTermsAccepted = false,
  onRedeemed,
}) => {
  const [code, setCode] = useState('');
  const [isRedeeming, setIsRedeeming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleRedeem = async () => {
    if (isRedeeming || success) return;
    const cleanCode = code.trim().toUpperCase();
    if (cleanCode.length < 3) {
      setError('Informe o código do cupom.');
      return;
    }

    setError(null);
    setIsRedeeming(true);
    try {
      const res = await fetch('/api/pay/redeem-coupon', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          code: cleanCode,
          planId,
          ...(adultTermsAccepted ? {adultTermsAccepted: true} : {}),
          ...(releaseAt ? {releaseAt} : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        paid?: boolean;
        token?: string;
        planId?: PlanId;
        paymentId?: string;
        error?: string;
      };
      if (!res.ok || !data.paid || !data.token || !data.planId || !data.paymentId) {
        setError(data.error || 'Não foi possível validar o cupom agora.');
        return;
      }
      setSuccess(true);
      onRedeemed({token: data.token, planId: data.planId, paymentId: data.paymentId});
    } catch {
      setError('Falha de conexão ao validar o cupom. Tente novamente.');
    } finally {
      setIsRedeeming(false);
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-[#0B0C10]/60 px-3.5 py-3 space-y-2">
      <label
        htmlFor={`${COUPON_INPUT_ID_PREFIX}-${planId}`}
        className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#A8A396]"
      >
        <Ticket className="w-3.5 h-3.5" aria-hidden="true" />
        Cupom VIP / Parceria
      </label>
      <div className="flex gap-2">
        <input
          id={`${COUPON_INPUT_ID_PREFIX}-${planId}`}
          type="text"
          autoComplete="off"
          value={code}
          disabled={success || isRedeeming}
          onChange={(e) => {
            setCode(e.target.value.toUpperCase());
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleRedeem();
            }
          }}
          placeholder="Ex: NOELVIP2026"
          className="flex-1 min-h-[40px] px-3 rounded-lg bg-[#13151C] border border-white/15 text-xs font-mono tracking-wider text-white placeholder:text-[#6B7280] focus:outline-none focus:border-[#D4AF37] disabled:opacity-60"
        />
        <button
          type="button"
          onClick={() => void handleRedeem()}
          disabled={isRedeeming || success || code.trim().length < 3}
          className="min-h-[40px] px-3.5 rounded-lg border border-[#D4AF37]/45 bg-[#1B1E28] text-xs font-bold text-[#F5D97E] flex items-center gap-1.5 hover:bg-[#242836] transition-colors cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isRedeeming ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : success ? (
            <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
          ) : null}
          <span>{success ? 'Cupom aplicado' : isRedeeming ? 'Validando…' : 'Liberar Grátis'}</span>
        </button>
      </div>
      {error && (
        <p role="alert" className="text-[11px] text-red-300">
          {error}
        </p>
      )}
    </div>
  );
};
