import React, {useCallback, useEffect, useState} from 'react';
import {CalendarPlus, Loader2, Smartphone} from 'lucide-react';
import {
  buildChristmasIcs,
  buildIcsFilename,
  describeDeliveryMoment,
  downloadIcsFile,
  formatReleaseAt,
  isScheduledRelease,
} from '../utils/scheduling';

interface DeliveryActionsProps {
  childName: string;
  /** Momento agendado da entrega (epoch ms). `null`/passado = imediato. */
  releaseAtMs?: number | null;
  /** Link completo já pronto (quando a tela já possui). */
  shareUrl?: string | null;
  /** Resolve o link sob demanda (ex.: chamando /api/parent/magic-link). */
  onResolveLink?: () => Promise<string | null>;
  /** Rótulo do produto usado na mensagem ("chamada", "recado"...). */
  kindLabel?: string;
  /** Texto exibido quando ainda não há link disponível. */
  emptyHint?: string | null;
  /** Esconde o input com o link completo. */
  compact?: boolean;
}

function sanitizeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, '-');
}

export const DeliveryActions: React.FC<DeliveryActionsProps> = ({
  childName,
  releaseAtMs = null,
  shareUrl = null,
  onResolveLink,
  kindLabel = 'chamada',
  emptyHint = null,
  compact = false,
}) => {
  const [link, setLink] = useState<string>(shareUrl || '');
  const [isResolving, setIsResolving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (shareUrl) setLink(shareUrl);
  }, [shareUrl]);

  const scheduled = isScheduledRelease(releaseAtMs);
  const whenLabel = scheduled ? formatReleaseAt(releaseAtMs) : 'Agora · pode abrir na hora';
  const nameLabel = childName.trim() || 'sua criança';

  const resolveLink = useCallback(async (): Promise<string | null> => {
    if (link) return link;
    if (!onResolveLink) {
      setError('O link ainda não está pronto. Gere o Link Mágico para poder compartilhar.');
      return null;
    }
    setError(null);
    setIsResolving(true);
    try {
      const resolved = await onResolveLink();
      const clean = (resolved || '').trim();
      if (!clean) {
        setError('Não foi possível gerar o link agora. Tente novamente.');
        return null;
      }
      setLink(clean);
      return clean;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível gerar o link agora.');
      return null;
    } finally {
      setIsResolving(false);
    }
  }, [link, onResolveLink]);

  const handleWhatsApp = async () => {
    const target = await resolveLink();
    if (!target) return;
    const message = scheduled
      ? `🎅 Papai Noel já gravou a ${kindLabel} de ${nameLabel}!\n📅 Agendado para ${whenLabel}.\nAbra no horário combinado: ${target}`
      : `🎅 Papai Noel gravou a ${kindLabel} de ${nameLabel}!\nAbra agora: ${target}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank', 'noopener');
  };

  const handleCalendar = async () => {
    const target = await resolveLink();
    if (!target) return;
    const startMs =
      typeof releaseAtMs === 'number' && Number.isFinite(releaseAtMs) && releaseAtMs > Date.now()
        ? releaseAtMs
        : Date.now() + 5 * 60 * 1000;
    const ics = buildChristmasIcs({
      title: `🎅 Papai Noel para ${nameLabel}`,
      description: `A ${kindLabel} do Papai Noel${scheduled ? ` foi agendada para ${whenLabel}` : ''}.\nAbra o link para a criança receber a mensagem.`,
      startMs,
      url: target,
      reminderMinutes: 5,
    });
    downloadIcsFile(sanitizeFileName(buildIcsFilename(childName)), ics);
  };

  return (
    <div className="rounded-2xl border border-[#D4AF37]/35 bg-[#0B0C10] p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-[#F5D97E]">
            Entrega do presente
          </p>
          <p className="text-sm text-[#F7F4EC] font-semibold leading-snug">{whenLabel}</p>
        </div>
        <span className="text-[11px] px-2 py-0.5 rounded-md bg-[#D4AF37]/15 border border-[#D4AF37]/40 text-[#F5D97E] shrink-0">
          {scheduled ? 'Agendado' : 'Imediato'}
        </span>
      </div>

      {!compact && link && (
        <input
          type="text"
          readOnly
          value={link}
          aria-label="Link completo do presente"
          onFocus={(e) => e.currentTarget.select()}
          className="w-full min-h-[38px] px-3 rounded-lg bg-[#13151C] border border-white/10 text-[11px] font-mono text-[#E5E7EB]"
        />
      )}

      {!link && emptyHint && <p className="text-[11px] text-[#A8A396] leading-relaxed">{emptyHint}</p>}
      {error && <p className="text-[11px] text-red-400">{error}</p>}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void handleWhatsApp()}
          disabled={isResolving}
          className="min-h-[46px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 active:scale-[0.99] transition-all"
        >
          {isResolving ? (
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          ) : (
            <Smartphone className="w-4 h-4" aria-hidden="true" />
          )}
          <span>📲 Salvar Link no Meu WhatsApp</span>
        </button>

        <button
          type="button"
          onClick={() => void handleCalendar()}
          disabled={isResolving}
          className="min-h-[46px] px-3 rounded-xl border border-[#D4AF37]/50 bg-[#1B1E28] text-[#F5D97E] text-xs font-bold flex items-center justify-center gap-2 hover:bg-[#242836] cursor-pointer disabled:opacity-60 active:scale-[0.99] transition-all"
        >
          <CalendarPlus className="w-4 h-4" aria-hidden="true" />
          <span>📅 Criar Alarme na Agenda do Celular</span>
        </button>
      </div>

      <p className="text-[10px] text-[#8D887C] text-center leading-relaxed">
        O alarme toca 5 minutos antes{' '}
        {scheduled ? `de ${describeDeliveryMoment(releaseAtMs)}` : 'do horário escolhido'} e leva o
        link completo dentro do evento.
      </p>
    </div>
  );
};