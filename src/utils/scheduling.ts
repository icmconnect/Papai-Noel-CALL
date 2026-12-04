// Agendamento de entrega ("Quando entregar?") compartilhado entre checkout,
// token assinado, contagem regressiva e arquivo .ics da agenda do celular.

/** Padrão sugerido no seletor: véspera de Natal de 2026, 20:00 (horário local). */
export const DEFAULT_RELEASE_AT_LOCAL = '2026-12-24T20:00';

/** Janela oficial de validade dos links agendados: até 06/01/2027 23:59:59 (BRT). */
export const RELEASE_WINDOW_END_MS = Date.parse('2027-01-07T02:59:59.000Z');

/** Margem mínima para considerar um agendamento como "agendado" (e não imediato). */
export const RELEASE_MIN_LEAD_MS = 60 * 1000;

/**
 * Converte o valor de um input `datetime-local` ("AAAA-MM-DDTHH:mm") em epoch ms.
 * O navegador interpreta o valor como horário local, que é o que os pais esperam.
 */
export function localInputToEpochMs(value?: string | null): number | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Caminho inverso: epoch ms -> valor aceito por `datetime-local` (hora local). */
export function epochMsToLocalInput(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export function isScheduledRelease(ms: number | null | undefined, nowMs = Date.now()): boolean {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > nowMs + RELEASE_MIN_LEAD_MS;
}

/** Texto humano do agendamento, ex.: "24/12/2026 às 20:00". */
export function formatReleaseAt(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const datePart = date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const timePart = date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${datePart} às ${timePart}`;
}

/** Rótulo curto usado em mensagens de WhatsApp/agenda. */
export function describeDeliveryMoment(ms?: number | null): string {
  if (!isScheduledRelease(ms)) return 'assim que você abrir o link';
  return formatReleaseAt(ms);
}

/** Divide a diferença em dias + HH:MM:SS para a contagem regressiva natalina. */
export function splitCountdown(remainingMs: number): {
  days: number;
  hours: string;
  minutes: string;
  seconds: string;
  expired: boolean;
} {
  const safe = Math.max(0, remainingMs);
  const totalSeconds = Math.floor(safe / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    days,
    hours: pad(Math.floor((totalSeconds % 86400) / 3600)),
    minutes: pad(Math.floor((totalSeconds % 3600) / 60)),
    seconds: pad(totalSeconds % 60),
    expired: safe <= 0,
  };
}

// ---------------------------------------------------------------------------
// Geração do arquivo .ics (RFC 5545) com alarme 5 minutos antes e link dentro.
// ---------------------------------------------------------------------------

function formatIcsUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

/** Dobra linhas longas em 75 octetos, como exige o RFC 5545. */
function foldIcsLine(line: string): string {
  if (line.length <= 75) return line;
  const parts: string[] = [];
  let rest = line;
  parts.push(rest.slice(0, 75));
  rest = rest.slice(75);
  while (rest.length > 0) {
    parts.push(` ${rest.slice(0, 74)}`);
    rest = rest.slice(74);
  }
  return parts.join('\r\n');
}

export interface IcsEventParams {
  title: string;
  description: string;
  /** Momento do evento (epoch ms). */
  startMs: number;
  /** Link completo que deve ir dentro do evento e da descrição. */
  url: string;
  /** Minutos de antecedência do lembrete. Padrão: 5. */
  reminderMinutes?: number;
  uid?: string;
}

export function buildChristmasIcs(params: IcsEventParams): string {
  const reminder = Math.max(0, Math.round(params.reminderMinutes ?? 5));
  const startMs = params.startMs;
  const endMs = startMs + 30 * 60 * 1000;
  const description = `${params.description}\n\nLink para abrir no horário:\n${params.url}`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Noel Chama//Entrega Magica//PT-BR',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${params.uid || `noelchama-${startMs}@noelchama.com.br`}`,
    `DTSTAMP:${formatIcsUtc(Date.now())}`,
    `DTSTART:${formatIcsUtc(startMs)}`,
    `DTEND:${formatIcsUtc(endMs)}`,
    `SUMMARY:${escapeIcsText(params.title)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    `URL:${escapeIcsText(params.url)}`,
    'LOCATION:Noel Chama',
    'BEGIN:VALARM',
    `TRIGGER:-PT${reminder}M`,
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeIcsText(`Faltam ${reminder} minutos para a entrega do Papai Noel`)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(foldIcsLine).join('\r\n');
}

/** Baixa o .ics no dispositivo (iOS/Android abrem direto na agenda). */
export function downloadIcsFile(filename: string, content: string): void {
  if (typeof window === 'undefined') return;
  const blob = new Blob([content], {type: 'text/calendar;charset=utf-8'});
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename.endsWith('.ics') ? filename : `${filename}.ics`;
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(href), 4000);
}

export function buildIcsFilename(childName?: string | null): string {
  const slug = (childName || 'noel')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `papai-noel-${slug || 'noel'}.ics`;
}