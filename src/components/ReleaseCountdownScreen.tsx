import React, {useEffect, useMemo, useState} from 'react';
import {ArrowLeft, Gift, Loader2, Lock, Sparkles} from 'lucide-react';
import {formatReleaseAt, splitCountdown} from '../utils/scheduling';

interface ReleaseCountdownScreenProps {
  releaseAtMs: number;
  childName?: string;
  planLabel?: string;
  isReleasing?: boolean;
  error?: string | null;
  onReleaseNow: () => void;
  onBackHome: () => void;
}

const COUNTDOWN_UNITS: Array<{key: 'days' | 'hours' | 'minutes' | 'seconds'; label: string}> = [
  {key: 'days', label: 'dias'},
  {key: 'hours', label: 'horas'},
  {key: 'minutes', label: 'min'},
  {key: 'seconds', label: 'seg'},
];

export const ReleaseCountdownScreen: React.FC<ReleaseCountdownScreenProps> = ({
  releaseAtMs,
  childName,
  planLabel,
  isReleasing = false,
  error = null,
  onReleaseNow,
  onBackHome,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showParentActions, setShowParentActions] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const remaining = useMemo(() => splitCountdown(releaseAtMs - nowMs), [releaseAtMs, nowMs]);
  const targetLabel = formatReleaseAt(releaseAtMs);

  const unitValues: Record<'days' | 'hours' | 'minutes' | 'seconds', string> = {
    days: String(remaining.days),
    hours: remaining.hours,
    minutes: remaining.minutes,
    seconds: remaining.seconds,
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-[#0B0C10]">
      <div className="relative min-h-[100dvh] px-4 sm:px-6 py-6 flex flex-col">
        <header className="w-full max-w-2xl mx-auto flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBackHome}
            className="min-h-[44px] px-3 -ml-2 rounded-xl flex items-center gap-2 text-sm font-medium text-[#D1D5DB] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            <span>Voltar</span>
          </button>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#0B0C10] bg-[#D4AF37] px-2.5 py-1 rounded-md">
            <Lock className="w-3 h-3" aria-hidden="true" />
            Presente agendado
          </span>
        </header>

        <main className="flex-1 w-full max-w-2xl mx-auto flex flex-col items-center justify-center py-8 text-center space-y-6">
          <div className="w-20 h-20 rounded-full border-2 border-[#D4AF37]/70 bg-[#D4AF37]/15 text-[#F5D97E] flex items-center justify-center">
            <Gift className="w-10 h-10" aria-hidden="true" />
          </div>

          <div className="space-y-2">
            <h1
              className="text-2xl sm:text-4xl font-semibold text-[#F7F4EC]"
              style={{fontFamily: 'var(--font-display)'}}
            >
              {remaining.expired ? 'Chegou a hora! 🎄' : 'A magia já está pronta!'}
            </h1>
            <p className="text-sm sm:text-base text-[#C7C2B6] leading-relaxed max-w-md mx-auto">
              {childName ? (
                <>
                  A {planLabel || 'mensagem'} do Papai Noel para{' '}
                  <strong className="text-[#F5D97E]">{childName}</strong> foi gravada e guardada
                  com carinho.
                </>
              ) : (
                <>A {planLabel || 'mensagem'} do Papai Noel foi gravada e guardada com carinho.</>
              )}
            </p>
          </div>

          <div className="w-full rounded-3xl border-2 border-[#D4AF37]/45 bg-[#13151C] p-5 sm:p-6 space-y-4 shadow-2xl">
            <p className="text-xs font-bold uppercase tracking-wider text-[#F5D97E]">
              {remaining.expired ? 'Liberando…' : 'Faltam'}
            </p>

            {!remaining.expired && (
              <div className="grid grid-cols-4 gap-2">
                {COUNTDOWN_UNITS.map((unit) => (
                  <div
                    key={unit.key}
                    className="rounded-2xl bg-[#0B0C10] border border-white/10 py-3"
                  >
                    <p className="text-2xl sm:text-3xl font-bold text-[#F7F4EC] tabular-nums leading-none">
                      {unitValues[unit.key]}
                    </p>
                    <p className="text-[10px] uppercase tracking-wider text-[#A8A396] mt-1">
                      {unit.label}
                    </p>
                  </div>
                ))}
              </div>
            )}

            <p className="text-sm text-[#E5E0D4]">
              Entrega marcada para <strong className="text-[#F5D97E]">{targetLabel}</strong>
            </p>

            <div className="rounded-2xl border border-[#D4AF37]/35 bg-[#D4AF37]/10 px-4 py-3 text-left">
              <p className="text-xs text-[#F5D97E] leading-relaxed flex items-start gap-2">
                <Sparkles className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  Deixe este link guardado. No horário combinado, a chamada acontece na hora — nada
                  para baixar, só abrir e entregar o celular para a criança.
                </span>
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-red-400/40 bg-red-950/60 px-3.5 py-2.5 text-xs text-red-100 text-left"
              >
                {error}
              </div>
            )}

            <button
              type="button"
              onClick={onReleaseNow}
              disabled={isReleasing}
              className="w-full min-h-[52px] px-5 rounded-2xl bg-[#D4AF37] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-[#E5C454] active:scale-[0.99] transition-all cursor-pointer disabled:opacity-60"
            >
              {isReleasing ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Gift className="w-4 h-4" aria-hidden="true" />
              )}
              <span>{isReleasing ? 'Liberando…' : 'Abrir agora (para os pais)'}</span>
            </button>
          </div>

          {/* Opção discreta: só aparece se o responsável pedir. */}
          <div className="w-full max-w-md">
            {!showParentActions ? (
              <button
                type="button"
                onClick={() => setShowParentActions(true)}
                className="mx-auto text-[11px] text-[#8D887C] hover:text-[#C7C2B6] underline underline-offset-4 cursor-pointer"
              >
                Sou o responsável · antecipar entrega
              </button>
            ) : (
              <div className="rounded-2xl border border-white/10 bg-[#10121A] p-4 space-y-3 text-left">
                <p className="text-xs font-semibold text-[#F5D97E]">
                  Antecipar e liberar a magia agora?
                </p>
                <p className="text-[11px] text-[#A8A396] leading-relaxed">
                  A criança verá a chamada e o áudio imediatamente, mesmo antes de {targetLabel}.
                  Use com carinho — depois não dá para esconder de novo.
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    type="button"
                    onClick={onReleaseNow}
                    disabled={isReleasing}
                    className="flex-1 min-h-[44px] rounded-xl bg-emerald-500 text-[#0B0C10] text-xs font-bold flex items-center justify-center gap-2 hover:bg-emerald-400 cursor-pointer disabled:opacity-60"
                  >
                    {isReleasing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    <span>Sim, liberar agora</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowParentActions(false)}
                    className="min-h-[44px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#D1D5DB] hover:bg-white/5 cursor-pointer"
                  >
                    Manter agendado
                  </button>
                </div>
              </div>
            )}
          </div>
        </main>

        <footer className="w-full max-w-2xl mx-auto text-center text-[11px] text-[#8D887C]">
          Noel Chama · Compatível com iPhone Safari e Android Chrome
        </footer>
      </div>
    </div>
  );
};