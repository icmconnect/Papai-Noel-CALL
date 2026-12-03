import React, {useEffect, useRef, useState} from 'react';
import {ArrowLeft, Download, Share2} from 'lucide-react';

const SITE_URL = 'https://noelchama.com.br';
const CARD_SIZE = 1080;
const FOOTER_TEXT = 'Crie grátis em noelchama.com.br';
const DEFAULT_MESSAGE = 'Feliz Natal! Que o Papai Noel traga muita paz e alegria para você.';

type CardStyleId = 'arvore' | 'estrela' | 'neve' | 'sino' | 'presente' | 'noel';

interface CardStyleOption {
  id: CardStyleId;
  label: string;
  emoji: string;
}

const CARD_STYLES: CardStyleOption[] = [
  {id: 'arvore', label: 'Árvore', emoji: '🎄'},
  {id: 'estrela', label: 'Estrela de Belém', emoji: '⭐'},
  {id: 'neve', label: 'Boneco de Neve', emoji: '⛄'},
  {id: 'sino', label: 'Sino Dourado', emoji: '🔔'},
  {id: 'presente', label: 'Presente', emoji: '🎁'},
  {id: 'noel', label: 'Papai Noel', emoji: '🎅'},
];

// Gerador pseudoaleatório determinístico: a neve/enfeites ficam iguais a cada redesenho.
function createRandom(seed: number): () => number {
  let t = seed;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function drawVerticalGradient(ctx: CanvasRenderingContext2D, from: string, to: string): void {
  const gradient = ctx.createLinearGradient(0, 0, 0, CARD_SIZE);
  gradient.addColorStop(0, from);
  gradient.addColorStop(1, to);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, CARD_SIZE, CARD_SIZE);
}

function drawSnow(ctx: CanvasRenderingContext2D, seed: number, count: number): void {
  const random = createRandom(seed);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  for (let i = 0; i < count; i++) {
    const x = random() * CARD_SIZE;
    const y = random() * CARD_SIZE;
    const radius = 2 + random() * 5;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

function starPath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outer: number,
  inner: number
): void {
  const points = 5;
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = -Math.PI / 2 + (i * Math.PI) / points;
    const x = cx + Math.cos(angle) * radius;
    const y = cy + Math.sin(angle) * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function drawArvore(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#0f3d2e', '#061a13');
  drawSnow(ctx, 11, 120);

  const tiers: Array<{top: number; bottom: number; halfWidth: number}> = [
    {top: 300, bottom: 660, halfWidth: 190},
    {top: 420, bottom: 800, halfWidth: 260},
    {top: 560, bottom: 960, halfWidth: 330},
  ];
  ctx.fillStyle = '#1f7a4d';
  for (const tier of tiers) {
    ctx.beginPath();
    ctx.moveTo(CARD_SIZE / 2, tier.top);
    ctx.lineTo(CARD_SIZE / 2 + tier.halfWidth, tier.bottom);
    ctx.lineTo(CARD_SIZE / 2 - tier.halfWidth, tier.bottom);
    ctx.closePath();
    ctx.fill();
  }

  ctx.fillStyle = '#6b4423';
  ctx.fillRect(CARD_SIZE / 2 - 35, 950, 70, 90);

  const random = createRandom(42);
  const ornamentColors = ['#D4AF37', '#E53935', '#F7F4EC', '#42A5F5'];
  for (let i = 0; i < 26; i++) {
    const y = 340 + random() * 580;
    const spread = ((y - 300) / 660) * 300;
    const x = CARD_SIZE / 2 + (random() * 2 - 1) * spread * 0.8;
    ctx.fillStyle = ornamentColors[i % ornamentColors.length];
    ctx.beginPath();
    ctx.arc(x, y, 11 + random() * 6, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#F5D97E';
  ctx.shadowColor = 'rgba(245, 217, 126, 0.9)';
  ctx.shadowBlur = 40;
  starPath(ctx, CARD_SIZE / 2, 250, 75, 32);
  ctx.fill();
  ctx.shadowBlur = 0;
}

function drawEstrela(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#0b1640', '#050a1f');
  const random = createRandom(7);
  ctx.fillStyle = '#FFFFFF';
  for (let i = 0; i < 160; i++) {
    ctx.globalAlpha = 0.3 + random() * 0.7;
    ctx.beginPath();
    ctx.arc(random() * CARD_SIZE, random() * 700, 1 + random() * 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  const glow = ctx.createRadialGradient(CARD_SIZE / 2, 440, 40, CARD_SIZE / 2, 440, 380);
  glow.addColorStop(0, 'rgba(245, 217, 126, 0.55)');
  glow.addColorStop(1, 'rgba(245, 217, 126, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_SIZE, 820);

  ctx.fillStyle = '#F5D97E';
  starPath(ctx, CARD_SIZE / 2, 440, 230, 95);
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.ellipse(CARD_SIZE / 2, 1000, 900, 180, 0, 0, Math.PI * 2);
  ctx.fill();
}

function drawNeve(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#bfe3f5', '#e8f6fc');
  drawSnow(ctx, 23, 140);

  ctx.fillStyle = '#FFFFFF';
  ctx.strokeStyle = '#cfe6f2';
  ctx.lineWidth = 4;
  const bodies: Array<[number, number, number]> = [
    [540, 760, 170],
    [540, 540, 125],
    [540, 370, 85],
  ];
  for (const [x, y, r] of bodies) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  ctx.fillStyle = '#1b1b1b';
  ctx.fillRect(480, 200, 120, 110);
  ctx.fillRect(440, 290, 200, 28);

  ctx.fillStyle = '#d32f2f';
  ctx.fillRect(430, 500, 220, 34);

  ctx.fillStyle = '#222222';
  for (const y of [470, 540, 610]) {
    ctx.beginPath();
    ctx.arc(540, y, 12, 0, Math.PI * 2);
    ctx.fill();
  }
  for (const x of [512, 568]) {
    ctx.beginPath();
    ctx.arc(x, 350, 10, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#FF8F00';
  ctx.beginPath();
  ctx.moveTo(540, 372);
  ctx.lineTo(610, 392);
  ctx.lineTo(540, 400);
  ctx.closePath();
  ctx.fill();
}

function drawSino(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#8b0000', '#c62828');
  drawSnow(ctx, 31, 90);

  const gold = ctx.createLinearGradient(0, 300, 0, 800);
  gold.addColorStop(0, '#F3E5AB');
  gold.addColorStop(1, '#B8860B');
  ctx.fillStyle = gold;

  ctx.beginPath();
  ctx.moveTo(300, 720);
  ctx.bezierCurveTo(300, 520, 380, 330, 540, 330);
  ctx.bezierCurveTo(700, 330, 780, 520, 780, 720);
  ctx.lineTo(830, 770);
  ctx.lineTo(250, 770);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.arc(540, 300, 28, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(540, 820, 40, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.globalAlpha = 0.9;
  starPath(ctx, 180, 200, 40, 16);
  ctx.fill();
  starPath(ctx, 900, 260, 30, 12);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawPresente(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#0f5132', '#0a3622');
  drawSnow(ctx, 47, 110);

  ctx.fillStyle = '#c62828';
  ctx.fillRect(270, 450, 540, 420);
  ctx.fillStyle = '#e53935';
  ctx.fillRect(240, 380, 600, 110);

  ctx.fillStyle = '#D4AF37';
  ctx.fillRect(510, 380, 60, 490);
  ctx.fillRect(240, 425, 600, 36);

  ctx.beginPath();
  ctx.ellipse(470, 350, 75, 42, -0.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(610, 350, 75, 42, 0.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(540, 365, 28, 0, Math.PI * 2);
  ctx.fill();
}

function drawNoel(ctx: CanvasRenderingContext2D): void {
  drawVerticalGradient(ctx, '#1e2a4a', '#0b1020');
  drawSnow(ctx, 59, 100);

  ctx.fillStyle = '#c62828';
  ctx.beginPath();
  ctx.moveTo(330, 470);
  ctx.lineTo(750, 470);
  ctx.lineTo(610, 170);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(610, 165, 45, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#f5d0b0';
  ctx.beginPath();
  ctx.arc(540, 600, 220, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.ellipse(540, 720, 170, 130, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillRect(300, 440, 480, 80);
  ctx.beginPath();
  ctx.arc(330, 480, 40, 0, Math.PI * 2);
  ctx.arc(750, 480, 40, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#222222';
  for (const x of [480, 600]) {
    ctx.beginPath();
    ctx.arc(x, 580, 22, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = 'rgba(240, 128, 128, 0.7)';
  for (const x of [430, 650]) {
    ctx.beginPath();
    ctx.ellipse(x, 630, 28, 18, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#e57373';
  ctx.beginPath();
  ctx.arc(540, 640, 30, 0, Math.PI * 2);
  ctx.fill();
}

const STYLE_DRAWERS: Record<CardStyleId, (ctx: CanvasRenderingContext2D) => void> = {
  arvore: drawArvore,
  estrela: drawEstrela,
  neve: drawNeve,
  sino: drawSino,
  presente: drawPresente,
  noel: drawNoel,
};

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

const TEXT_PANEL_TOP = 790;
const TEXT_PANEL_HEIGHT = 200;
const TEXT_MAX_WIDTH = 860;

function drawMessageAndFooter(
  ctx: CanvasRenderingContext2D,
  message: string,
  signature: string
): void {
  ctx.fillStyle = 'rgba(5, 8, 20, 0.6)';
  ctx.beginPath();
  ctx.roundRect(90, TEXT_PANEL_TOP, CARD_SIZE - 180, TEXT_PANEL_HEIGHT, 32);
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#FFFFFF';

  const maxTextHeight = TEXT_PANEL_HEIGHT - 60;
  let fontSize = 92;
  let lines: string[] = [];
  for (; fontSize >= 36; fontSize -= 4) {
    ctx.font = `bold ${fontSize}px Georgia, "Times New Roman", serif`;
    lines = wrapText(ctx, message, TEXT_MAX_WIDTH);
    if (lines.length * fontSize * 1.2 <= maxTextHeight) break;
  }

  const lineHeight = fontSize * 1.2;
  const blockHeight = lines.length * lineHeight;
  const startY = TEXT_PANEL_TOP + (TEXT_PANEL_HEIGHT - blockHeight) / 2 + lineHeight / 2;
  lines.forEach((line, index) => {
    ctx.fillText(line, CARD_SIZE / 2, startY + index * lineHeight);
  });

  if (signature.trim()) {
    ctx.font = 'italic 44px Georgia, "Times New Roman", serif';
    ctx.fillStyle = '#F5D97E';
    ctx.fillText(`— ${signature.trim()}`, CARD_SIZE / 2, 1020);
  }

  ctx.font = '26px Arial, Helvetica, sans-serif';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.fillText(FOOTER_TEXT, CARD_SIZE / 2, 1060);
}

function renderCard(
  ctx: CanvasRenderingContext2D,
  styleId: CardStyleId,
  message: string,
  signature: string
): void {
  ctx.clearRect(0, 0, CARD_SIZE, CARD_SIZE);
  STYLE_DRAWERS[styleId](ctx);
  drawMessageAndFooter(ctx, message, signature);
}

export const ChristmasCardsScreen: React.FC = () => {
  const [styleId, setStyleId] = useState<CardStyleId>('arvore');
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
                {CARD_STYLES.map((option) => {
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
