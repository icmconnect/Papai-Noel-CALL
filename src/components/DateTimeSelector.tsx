import React, {useEffect, useMemo, useState} from 'react';
import {Calendar, Clock} from 'lucide-react';
import {
  RELEASE_MIN_LEAD_MS,
  RELEASE_WINDOW_END_MS,
  epochMsToLocalInput,
  formatReleaseAt,
  localInputToEpochMs,
} from '../utils/scheduling';

interface DateTimeSelectorProps {
  /** Valor agendado atual em epoch ms (opcional). */
  value?: number | null | undefined;
  /** Quando o usuário confirma um agendamento, devolve o epoch ms (ou null para imediato). */
  onChange?: (releaseAtMs: number | null) => void;
  /** Texto do rótulo acima do seletor. */
  label?: string;
  /** Texto de apoio exibido abaixo do campo. */
  hint?: string | null;
  /** Desativa o campo. */
  disabled?: boolean;
}

/**
 * Valor inicial do input. Sem agendamento (null/undefined) o campo começa VAZIO
 * para que o pai nunca fique agendado sem querer.
 */
function resolveInitialInput(value: number | null | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return epochMsToLocalInput(value);
  }
  return '';
}

export const DateTimeSelector: React.FC<DateTimeSelectorProps> = ({
  value,
  onChange,
  label = 'Quando entregar o presente?',
  hint,
  disabled = false,
}) => {
  const [inputValue, setInputValue] = useState<string>(() => resolveInitialInput(value));

  // Sincroniza quando o valor externo muda (ex.: o pai limpou o agendamento).
  useEffect(() => {
    setInputValue(resolveInitialInput(value));
  }, [value]);

  const parsedMs = useMemo(() => localInputToEpochMs(inputValue), [inputValue]);
  const hasValue = inputValue.trim() !== '';

  // Erro só quando há data preenchida e ela está fora da regra de entrega.
  const validationError = useMemo((): string | null => {
    if (!hasValue) return null;
    if (parsedMs == null) return 'Informe uma data e horário válidos.';
    if (parsedMs <= Date.now() + RELEASE_MIN_LEAD_MS) {
      return 'Escolha um horário com pelo menos 1 minuto de antecedência.';
    }
    if (parsedMs > RELEASE_WINDOW_END_MS) {
      return 'O horário deve ser até 06/01/2027 23:59 (horário de Brasília).';
    }
    return null;
  }, [hasValue, parsedMs]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    setInputValue(next);
    // Só emite valor válido; vazio ou inválido vira null (liberação imediata / sem agendar).
    const ms = localInputToEpochMs(next);
    const valid =
      ms !== null && ms > Date.now() + RELEASE_MIN_LEAD_MS && ms <= RELEASE_WINDOW_END_MS;
    onChange?.(valid ? ms : null);
  };

  return (
    <section className="rounded-2xl border border-[#D4AF37]/30 bg-[#10121A] p-5 space-y-3">
      <div className="flex items-center gap-2">
        <Calendar className="w-4 h-4 text-[#F5D97E]" aria-hidden="true" />
        <label className="text-xs font-bold uppercase tracking-wider text-[#C7C2B6]">
          {label}
        </label>
      </div>

      <div className="relative">
        <input
          type="datetime-local"
          disabled={disabled}
          value={inputValue}
          onChange={handleInputChange}
          className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#0B0C10] border border-white/10 text-sm text-[#E5E7EB] focus:border-[#D4AF37]/80 focus:ring-1 focus:ring-[#D4AF37] outline-none disabled:bg-[#0B0C10]/50 disabled:text-[#6E6B63] cursor-not-allowed"
          aria-invalid={validationError ? 'true' : 'false'}
        />
        <div className="absolute inset-y-0 right-3 flex items-center pointer-events-none">
          <Clock className="w-3.5 h-3.5 text-[#8D887C]" aria-hidden="true" />
        </div>
      </div>

      {validationError ? (
        <div
          role="alert"
          className="rounded-lg border border-red-400/30 bg-red-950/40 px-3 py-2 text-[11px] text-red-100"
        >
          {validationError}
        </div>
      ) : (
        <p className="text-[11px] text-[#8D887C] leading-relaxed">
          {hint ? (
            hint
          ) : hasValue && parsedMs ? (
            <>
              O presente ficará disponível{' '}
              <span className="text-[#F5D97E] font-semibold">{formatReleaseAt(parsedMs)}</span>.
            </>
          ) : (
            <>O link será liberado imediatamente após o pagamento.</>
          )}
        </p>
      )}
    </section>
  );
};