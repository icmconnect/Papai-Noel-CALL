import React, {useEffect, useRef, useState} from 'react';
import {ArrowLeft, Download, Share2} from 'lucide-react';

const SITE_URL = 'https://noelchama.com.br';
const CARD_SIZE = 1080;
const FOOTER_TEXT = 'Crie grátis em noelchama.com.br';
const DEFAULT_MESSAGE = 'Feliz Natal! Que o Papai Noel traga muita paz e alegria para você.';
const SEAL_TEXT = 'Portal Mágico do Polo Norte';

// Medidas do convite editorial (canvas de 1080 px).
const FRAME_OUTER = 40;
const FRAME_INNER = 60;
const HEADLINE_TOP = 230;
const HEADLINE_BOTTOM = 720;
const HEADLINE_MAX_WIDTH = 820;
const DIVIDER_Y = 770;
const SIGNATURE_Y = 850;
const FOOTER_Y = 990;

type CardStyleId = 'veludo' | 'esmeralda' | 'noite' | 'polo' | 'neve' | 'classico';

interface CardTheme {
  id: CardStyleId;
  label: string;
  emoji: string;
  bgFrom: string;
  bgTo: string;
  glow: string;
  vignette: number;
  frame: string;
  headline: string;
  accent: string;
  particleRgb: string;
  headlineShadow: string | null;
  footer: string;
}

const CARD_THEMES: CardTheme[] = [
  {
    id: 'veludo',
    label: 'Vermelho Veludo',
    emoji: '❤️',
    bgFrom: '#7A0C18',
    bgTo: '#2A0306',
    glow: 'rgba(214, 48, 64, 0.42)',
    vignette: 0.45,
    frame: '#D4AF37',
    headline: '#FBF3E4',
    accent: '#F5D97E',
    particleRgb: '255, 226, 160',
    headlineShadow: 'rgba(0, 0, 0, 0.55)',
    footer: 'rgba(251, 243, 228, 0.7)',
  },
  {
    id: 'esmeralda',
    label: 'Verde Esmeralda',
    emoji: '💚',
    bgFrom: '#11644B',
    bgTo: '#04221A',
    glow: 'rgba(70, 190, 140, 0.34)',
    vignette: 0.45,
    frame: '#D4AF37',
    headline: '#F4FBF6',
    accent: '#F5D97E',
    particleRgb: '220, 255, 235',
    headlineShadow: 'rgba(0, 0, 0, 0.5)',
    footer: 'rgba(244, 251, 246, 0.7)',
  },
  {
    id: 'noite',
    label: 'Noite Dourada',
    emoji: '🌙',
    bgFrom: '#2B2212',
    bgTo: '#030303',
    glow: 'rgba(212, 175, 55, 0.3)',
    vignette: 0.55,
    frame: '#D4AF37',
    headline: '#F5D97E',
    accent: '#E9C964',
    particleRgb: '255, 220, 130',
    headlineShadow: 'rgba(212, 175, 55, 0.35)',
    footer: 'rgba(245, 217, 126, 0.7)',
  },
  {
    id: 'polo',
    label: 'Azul Polo Norte',
    emoji: '❄️',
    bgFrom: '#1B4A85',
    bgTo: '#06142B',
    glow: 'rgba(120, 180, 255, 0.35)',
    vignette: 0.45,
    frame: '#E1C064',
    headline: '#F3F8FF',
    accent: '#F5D97E',
    particleRgb: '200, 225, 255',
    headlineShadow: 'rgba(0, 0, 0, 0.5)',
    footer: 'rgba(243, 248, 255, 0.7)',
  },
  {
    id: 'neve',
    label: 'Neve Dourada',
    emoji: '✨',
    bgFrom: '#FBF6EA',
    bgTo: '#E6D6A8',
    glow: 'rgba(255, 255, 255, 0.7)',
    vignette: 0,
    frame: '#B8860B',
    headline: '#2B1D08',
    accent: '#8A6410',
    particleRgb: '184, 134, 11',
    headlineShadow: null,
    footer: 'rgba(43, 29, 8, 0.7)',
  },
  {
    id: 'classico',
    label: 'Clássico Natal',
    emoji: '🎄',
    bgFrom: '#7F1D1D',
    bgTo: '#14532D',
    glow: 'rgba(245, 217, 126, 0.22)',
    vignette: 0.4,
    frame: '#D4AF37',
    headline: '#FFF8EC',
    accent: '#F5D97E',
    particleRgb: '255, 240, 200',
    headlineShadow: 'rgba(0, 0, 0, 0.5)',
    footer: 'rgba(255, 248, 236, 0.7)',
  },
];

function getTheme(id: CardStyleId): CardTheme {
  return CARD_THEMES.find((theme) => theme.id === id) ?? CARD_THEMES[0];
}

// Gerador pseudoaleatório determinístico: partículas e brilhos ficam iguais a cada redesenho.
function createRandom(seed: number): () => number {
  let t = seed;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function headlineFont(size: number): string {
  return `italic ${size}px Georgia, "Times New Roman", serif`;
}

function drawBackground(ctx: CanvasRenderingContext2D, theme: CardTheme): void {
  const base = ctx.createLinearGradient(0, 0, CARD_SIZE, CARD_SIZE);
  base.addColorStop(0, theme.bgFrom);
  base.addColorStop(1, theme.bgTo);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);

  const glow = ctx.createRadialGradient(CARD_SIZE / 2, 420, 40, CARD_SIZE / 2, 420, 720);
  glow.addColorStop(0, theme.glow);
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);

  if (theme.vignette > 0) {
    const vignette = ctx.createRadialGradient(
      CARD_SIZE / 2,
      CARD_SIZE / 2,
      CARD_SIZE * 0.35,
      CARD_SIZE / 2,
      CARD_SIZE / 2,
      CARD_SIZE * 0.75
    );
    vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
    vignette.addColorStop(1, `rgba(0, 0, 0, ${theme.vignette})`);
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);
  }
}

// Partículas suaves de brilho/neve: pontos com halo difuso.
function drawParticles(
  ctx: CanvasRenderingContext2D,
  theme: CardTheme,
  seed: number,
  count: number
): void {
  const random = createRandom(seed);
  for (let i = 0; i < count; i++) {
    const x = random() * CARD_SIZE;
    const y = random() * CARD_SIZE;
    const radius = 1 + random() * 3;
    const alpha = 0.3 + random() * 0.6;
    const halo = ctx.createRadialGradient(x, y, 0, x, y, radius * 5);
    halo.addColorStop(0, `rgba(${theme.particleRgb}, ${alpha})`);
    halo.addColorStop(1, `rgba(${theme.particleRgb}, 0)`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(x, y, radius * 5, 0, Math.PI * 2);
    ctx.fill();
  }
}

// Brilhos em estrela de 4 pontas, posicionados fora da área do texto.
function drawSparkles(
  ctx: CanvasRenderingContext2D,
  theme: CardTheme,
  seed: number,
  count: number
): void {
  const random = createRandom(seed);
  let placed = 0;
  ctx.fillStyle = theme.accent;
  for (let attempt = 0; attempt < 400 && placed < count; attempt++) {
    const x = 90 + random() * (CARD_SIZE - 180);
    const y = 90 + random() * (CARD_SIZE - 180);
    const size = 6 + random() * 9;
    const insideText = x > 160 && x < CARD_SIZE - 160 && y > 180 && y < 920;
    if (insideText) continue;
    ctx.globalAlpha = 0.55 + random() * 0.45;
    ctx.beginPath();
    ctx.moveTo(x, y - size);
    ctx.quadraticCurveTo(x, y, x + size, y);
    ctx.quadraticCurveTo(x, y, x, y + size);
    ctx.quadraticCurveTo(x, y, x - size, y);
    ctx.quadraticCurveTo(x, y, x, y - size);
    ctx.closePath();
    ctx.fill();
    placed++;
  }
  ctx.globalAlpha = 1;
}

function drawDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  ctx.beginPath();
  ctx.moveTo(x, y - size);
  ctx.lineTo(x + size, y);
  ctx.lineTo(x, y + size);
  ctx.lineTo(x - size, y);
  ctx.closePath();
  ctx.fill();
}

// Moldura dupla dourada: linha externa grossa e interna fina, com losangos nos meios das bordas.
function drawFrame(ctx: CanvasRenderingContext2D, theme: CardTheme): void {
  ctx.strokeStyle = theme.frame;
  ctx.lineWidth = 5;
  ctx.strokeRect(FRAME_OUTER, FRAME_OUTER, CARD_SIZE - FRAME_OUTER * 2, CARD_SIZE - FRAME_OUTER * 2);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(FRAME_INNER, FRAME_INNER, CARD_SIZE - FRAME_INNER * 2, CARD_SIZE - FRAME_INNER * 2);

  ctx.fillStyle = theme.frame;
  const mid = CARD_SIZE / 2;
  const far = CARD_SIZE - FRAME_OUTER;
  drawDiamond(ctx, mid, FRAME_OUTER, 10);
  drawDiamond(ctx, mid, far, 10);
  drawDiamond(ctx, FRAME_OUTER, mid, 10);
  drawDiamond(ctx, far, mid, 10);
  for (const [x, y] of [
    [FRAME_OUTER, FRAME_OUTER],
    [far, FRAME_OUTER],
    [FRAME_OUTER, far],
    [far, far],
  ]) {
    ctx.beginPath();
    ctx.arc(x, y, 6, 0, Math.PI * 2);
    ctx.fill();
  }
}

// Selo em fita dourada com o nome do portal.
function drawSeal(ctx: CanvasRenderingContext2D, theme: CardTheme): void {
  const width = 620;
  const height = 70;
  const x = (CARD_SIZE - width) / 2;
  const y = 96;
  const gold = ctx.createLinearGradient(x, 0, x + width, 0);
  gold.addColorStop(0, '#B8860B');
  gold.addColorStop(0.5, '#F5D97E');
  gold.addColorStop(1, '#B8860B');

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = gold;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, height / 2);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(42, 26, 5, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x + 6, y + 6, width - 12, height - 12, (height - 12) / 2);
  ctx.stroke();

  ctx.fillStyle = '#2A1A05';
  ctx.font = 'bold 30px Georgia, "Times New Roman", serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(SEAL_TEXT, CARD_SIZE / 2, y + height / 2 + 1);

  ctx.fillStyle = theme.frame;
  drawDiamond(ctx, x - 30, y + height / 2, 7);
  drawDiamond(ctx, x + width + 30, y + height / 2, 7);
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

// Frase em destaque: usa o maior tamanho que cabe na área central.
function drawHeadline(ctx: CanvasRenderingContext2D, theme: CardTheme, message: string): void {
  const available = HEADLINE_BOTTOM - HEADLINE_TOP;
  let fontSize = 40;
  let lines: string[] = [];
  for (let size = 96; size >= 40; size -= 4) {
    ctx.font = headlineFont(size);
    lines = wrapText(ctx, message, HEADLINE_MAX_WIDTH);
    fontSize = size;
    if (lines.length * size * 1.25 <= available) break;
  }

  ctx.font = headlineFont(fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = theme.headline;
  const lineHeight = fontSize * 1.25;
  const blockHeight = lines.length * lineHeight;
  const startY = HEADLINE_TOP + (available - blockHeight) / 2 + lineHeight / 2;

  ctx.save();
  if (theme.headlineShadow) {
    ctx.shadowColor = theme.headlineShadow;
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 2;
  }
  lines.forEach((line, index) => {
    ctx.fillText(line, CARD_SIZE / 2, startY + index * lineHeight);
  });
  ctx.restore();
}

function drawDivider(ctx: CanvasRenderingContext2D, theme: CardTheme): void {
  const mid = CARD_SIZE / 2;
  ctx.strokeStyle = theme.frame;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(mid - 170, DIVIDER_Y);
  ctx.lineTo(mid - 18, DIVIDER_Y);
  ctx.moveTo(mid + 18, DIVIDER_Y);
  ctx.lineTo(mid + 170, DIVIDER_Y);
  ctx.stroke();
  ctx.fillStyle = theme.frame;
  drawDiamond(ctx, mid, DIVIDER_Y, 9);
}

function drawSignature(ctx: CanvasRenderingContext2D, theme: CardTheme, signature: string): void {
  const text = signature.trim();
  if (!text) return;
  const label = `— ${text}`;
  let size = 50;
  ctx.font = headlineFont(size);
  while (size > 28 && ctx.measureText(label).width > HEADLINE_MAX_WIDTH) {
    size -= 2;
    ctx.font = headlineFont(size);
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = theme.accent;
  ctx.fillText(label, CARD_SIZE / 2, SIGNATURE_Y);
}

function drawFooter(ctx: CanvasRenderingContext2D, theme: CardTheme): void {
  ctx.font = '24px Arial, Helvetica, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = theme.footer;
  ctx.fillText(FOOTER_TEXT, CARD_SIZE / 2, FOOTER_Y);
}

function renderCard(
  ctx: CanvasRenderingContext2D,
  styleId: CardStyleId,
  message: string,
  signature: string
): void {
  const theme = getTheme(styleId);
  ctx.clearRect(0, 0, CARD_SIZE, CARD_SIZE);
  drawBackground(ctx, theme);
  drawParticles(ctx, theme, 101, 120);
  drawSparkles(ctx, theme, 202, 14);
  drawFrame(ctx, theme);
  drawSeal(ctx, theme);
  drawHeadline(ctx, theme, message);
  drawDivider(ctx, theme);
  drawSignature(ctx, theme, signature);
  drawFooter(ctx, theme);
}


export const ChristmasCardsScreen: React.FC = () => {
  const [styleId, setStyleId] = useState<CardStyleId>('veludo');
  const [message, setMessage] = useState<string>(DEFAULT_MESSAGE);
  const [signature, setSignature] = useState<string>('');
  const [status, setStatus] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderCard(ctx, styleId, message.trim() || DEFAULT_MESSAGE, signature);
  }, [styleId, message, signature]);

  const exportPng = (): Promise<Blob> =>
    new Promise((resolve, reject) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        reject(new Error('Canvas indisponível'));
        return;
      }
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Falha ao gerar PNG'));
      }, 'image/png');
    });

  const handleDownload = async () => {
    try {
      const blob = await exportPng();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `cartao-natal-${styleId}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus('Imagem baixada! Agora é só enviar no WhatsApp.');
    } catch {
      setStatus('Não foi possível gerar a imagem. Tente novamente.');
    }
  };

  const handleShare = async () => {
    const text = message.trim() || DEFAULT_MESSAGE;
    const shareText = `${text}\n\nCartão criado grátis em ${SITE_URL}/cartoes`;
    try {
      const blob = await exportPng();
      const file = new File([blob], `cartao-natal-${styleId}.png`, {type: 'image/png'});

      if (typeof navigator !== 'undefined' && navigator.canShare?.({files: [file]})) {
        await navigator.share({files: [file], title: 'Cartão de Natal', text: shareText});
        setStatus('Cartão compartilhado!');
        return;
      }

      // Sem compartilhamento de arquivo (ex.: desktop): baixa a imagem e abre o WhatsApp com o texto.
      await handleDownload();
      window.open(
        `https://wa.me/?text=${encodeURIComponent(shareText)}`,
        '_blank',
        'noopener,noreferrer'
      );
      setStatus('Imagem baixada. Anexe-a na conversa do WhatsApp que acabou de abrir.');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setStatus('Não foi possível compartilhar. Tente baixar a imagem.');
    }
  };

  return (
    <main className="relative z-10 min-h-[100dvh] px-4 sm:px-8 py-6">
      <div className="max-w-5xl mx-auto space-y-6">
        <header className="flex items-center justify-between gap-3">
          <a
            href="/"
            className="inline-flex items-center gap-2 text-sm font-semibold text-[#F5D97E] hover:text-[#F7F4EC] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            Voltar ao início
          </a>
        </header>

        <div className="space-y-2">
          <h1
            className="text-3xl sm:text-4xl font-bold text-[#F7F4EC]"
            style={{fontFamily: 'var(--font-display)'}}
          >
            Cartões de Natal Grátis
          </h1>
          <p className="text-sm sm:text-base text-[#C7C2B6] leading-relaxed max-w-2xl">
            Escolha uma arte, escreva sua mensagem e baixe a imagem PNG ou envie direto no WhatsApp.
            Tudo roda no seu navegador, sem cadastro.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_360px] gap-6 items-start">
          <div className="rounded-3xl border border-white/10 bg-[#13151C]/90 p-3 sm:p-4 shadow-2xl">
            <canvas
              ref={canvasRef}
              width={CARD_SIZE}
              height={CARD_SIZE}
              aria-label="Pré-visualização do cartão de Natal"
              className="w-full h-auto rounded-2xl"
            />
          </div>

          <div className="rounded-3xl border border-white/10 bg-[#13151C]/90 p-5 space-y-5">
            <fieldset className="space-y-2">
              <legend className="text-xs font-semibold text-[#D4AF37] mb-2">Arte do cartão</legend>
              <div className="grid grid-cols-2 gap-2">
                {CARD_THEMES.map((option) => {
                  const active = option.id === styleId;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => setStyleId(option.id)}
                      aria-pressed={active}
                      className={`min-h-[48px] rounded-xl border px-3 py-2 text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
                        active
                          ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#F5D97E]'
                          : 'border-white/15 bg-[#0B0C10] text-[#C7C2B6] hover:border-[#D4AF37]/60'
                      }`}
                    >
                      <span aria-hidden="true">{option.emoji}</span>
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <div className="space-y-1.5">
              <label htmlFor="card-message" className="text-xs font-semibold text-[#D4AF37]">
                Frase do cartão
              </label>
              <textarea
                id="card-message"
                value={message}
                onChange={(e) => setMessage(e.target.value.slice(0, 120))}
                rows={3}
                maxLength={120}
                placeholder={DEFAULT_MESSAGE}
                className="w-full px-4 py-3 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37] resize-none"
              />
              <p className="text-[11px] text-[#8E897C] text-right">{message.length}/120</p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="card-signature" className="text-xs font-semibold text-[#D4AF37]">
                Assinatura (opcional)
              </label>
              <input
                id="card-signature"
                type="text"
                value={signature}
                onChange={(e) => setSignature(e.target.value.slice(0, 40))}
                maxLength={40}
                placeholder="Ex: Com carinho, Maria"
                className="w-full min-h-[46px] px-4 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                onClick={handleShare}
                className="w-full min-h-[52px] rounded-xl bg-emerald-500 text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:bg-emerald-400 active:scale-[0.98] transition-all cursor-pointer"
              >
                <Share2 className="w-5 h-5" aria-hidden="true" />
                <span>Enviar no WhatsApp</span>
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="w-full min-h-[48px] rounded-xl border border-[#D4AF37]/50 bg-[#1B1E28] text-[#F5D97E] font-semibold text-sm flex items-center justify-center gap-2 hover:bg-[#242836] active:scale-[0.98] transition-all cursor-pointer"
              >
                <Download className="w-5 h-5" aria-hidden="true" />
                <span>Baixar imagem PNG</span>
              </button>
              {status && (
                <p role="status" className="text-xs text-[#C7C2B6] text-center leading-relaxed">
                  {status}
                </p>
              )}
            </div>

            <p className="text-[11px] text-[#8E897C] leading-relaxed">
              No celular, o botão abre o compartilhamento nativo para você escolher o WhatsApp. No
              computador, a imagem é baixada e o WhatsApp Web é aberto para você anexá-la.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
};
