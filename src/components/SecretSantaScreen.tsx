import React, {useEffect, useState} from 'react';
import {ArrowLeft, Check, Gift, Laugh, Plus, Send, Trash2} from 'lucide-react';

const SITE_URL = 'https://noelchama.com.br';
const STORAGE_KEY = 'noelchama_amigo_secreto_nomes';
const MIN_PARTICIPANTS = 3;
const MAX_PARTICIPANTS = 50;
const MAX_NAME_LENGTH = 30;

interface Pair {
  giver: string;
  receiver: string;
}

function randomInt(max: number): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / max) * max;
    let value = 0;
    do {
      crypto.getRandomValues(buffer);
      value = buffer[0];
    } while (value >= limit);
    return value % max;
  }
  return Math.floor(Math.random() * max);
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Sorteio em roda: a ordem embaralhada vira um ciclo (A→B→C→A).
// Cada pessoa tira exatamente uma outra, ninguém tira a si mesmo,
// ninguém é sorteado duas vezes e não surgem pares que se tiram mutuamente.
function drawSecretSanta(names: string[]): Pair[] {
  const order = shuffle(names.map((_, index) => index));
  const receiverOf = new Array<number>(names.length);
  order.forEach((giverIndex, position) => {
    receiverOf[giverIndex] = order[(position + 1) % order.length];
  });
  return names.map((giver, index) => ({giver, receiver: names[receiverOf[index]]}));
}

function encodeRevealToken(pair: Pair): string {
  const json = JSON.stringify({g: pair.giver, r: pair.receiver});
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeRevealToken(raw: string): Pair | null {
  try {
    const base64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 ? '='.repeat(4 - (base64.length % 4)) : '';
    const binary = atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {g?: unknown; r?: unknown};
    if (typeof parsed.g !== 'string' || typeof parsed.r !== 'string') return null;
    const giver = parsed.g.trim().slice(0, MAX_NAME_LENGTH);
    const receiver = parsed.r.trim().slice(0, MAX_NAME_LENGTH);
    if (!giver || !receiver) return null;
    return {giver, receiver};
  } catch {
    return null;
  }
}

function buildRevealUrl(pair: Pair): string {
  return `${SITE_URL}/amigo-secreto?revelar=${encodeRevealToken(pair)}`;
}

function buildWhatsAppHref(pair: Pair): string {
  const text =
    `Oi ${pair.giver}! 🎁 O sorteio do Amigo Secreto foi feito.\n\n` +
    `Toque no link para descobrir quem você tirou (é segredo, não conte para ninguém!):\n` +
    buildRevealUrl(pair);
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

function readStoredNames(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .slice(0, MAX_PARTICIPANTS);
  } catch {
    return [];
  }
}

function readRevealParam(): Pair | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('revelar');
  return raw ? decodeRevealToken(raw) : null;
}

export const SecretSantaScreen: React.FC = () => {
  const [revealed] = useState<Pair | null>(() => readRevealParam());
  const [names, setNames] = useState<string[]>(() => readStoredNames());
  const [nameInput, setNameInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [pairs, setPairs] = useState<Pair[] | null>(null);
  const [sentTo, setSentTo] = useState<string[]>([]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(names));
    } catch {
      // Armazenamento indisponível (modo privado): o sorteio continua funcionando na sessão.
    }
  }, [names]);

  const handleAddName = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = nameInput.trim().replace(/\s+/g, ' ');
    if (!clean) {
      setInputError('Digite um nome.');
      return;
    }
    if (names.some((n) => n.toLowerCase() === clean.toLowerCase())) {
      setInputError('Esse nome já está na lista.');
      return;
    }
    if (names.length >= MAX_PARTICIPANTS) {
      setInputError(`Limite de ${MAX_PARTICIPANTS} participantes.`);
      return;
    }
    setNames((prev) => [...prev, clean.slice(0, MAX_NAME_LENGTH)]);
    setNameInput('');
    setInputError(null);
    setPairs(null);
    setSentTo([]);
  };

  const handleRemoveName = (index: number) => {
    setNames((prev) => prev.filter((_, i) => i !== index));
    setPairs(null);
    setSentTo([]);
  };

  const handleClearAll = () => {
    if (!window.confirm('Apagar todos os nomes da lista?')) return;
    setNames([]);
    setPairs(null);
    setSentTo([]);
  };

  const handleDraw = () => {
    if (names.length < MIN_PARTICIPANTS) return;
    setPairs(drawSecretSanta(names));
    setSentTo([]);
  };

  const markSent = (giver: string) => {
    setSentTo((prev) => (prev.includes(giver) ? prev : [...prev, giver]));
  };

  const zueiraCta = (
    <div className="rounded-2xl border border-fuchsia-400/50 bg-gradient-to-br from-[#2B1230] via-[#1B1324] to-[#13151C] p-4 space-y-2">
      <p className="flex items-center gap-2 text-sm font-bold text-[#F7F4EC]">
        <Laugh className="w-4 h-4 text-fuchsia-200" aria-hidden="true" />
        Quer zoar o seu amigo sorteado?
      </p>
      <p className="text-xs text-[#C7C2B6] leading-relaxed">
        Crie um <strong className="text-fuchsia-200">Noel Zueira</strong>: uma mensagem de voz
        do Papai Noel, com a zoação que você quiser, para mandar no WhatsApp.
      </p>
      <a
        href="/?criar=zueira"
        className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-fuchsia-400 px-4 text-xs sm:text-sm font-bold text-[#0B0C10] hover:bg-fuchsia-300 transition-colors"
      >
        <Send className="w-4 h-4" aria-hidden="true" />
        Mandar um Noel Zueira
      </a>
    </div>
  );

  const backLink = (
    <header className="flex items-center justify-between gap-3">
      <a
        href="/"
        className="inline-flex items-center gap-2 text-sm font-semibold text-[#F5D97E] hover:text-[#F7F4EC] transition-colors"
      >
        <ArrowLeft className="w-4 h-4" aria-hidden="true" />
        Voltar ao início
      </a>
    </header>
  );

  if (revealed) {
    return (
      <main className="relative z-10 min-h-[100dvh] px-4 sm:px-8 py-6">
        <div className="max-w-xl mx-auto space-y-6">
          {backLink}
          <section className="rounded-3xl border border-[#D4AF37]/40 bg-[#13151C]/90 p-6 sm:p-8 space-y-5 text-center shadow-2xl">
            <Gift className="w-10 h-10 mx-auto text-[#F5D97E]" aria-hidden="true" />
            <h1
              className="text-2xl sm:text-3xl font-bold text-[#F7F4EC]"
              style={{fontFamily: 'var(--font-display)'}}
            >
              Olá, {revealed.giver}!
            </h1>
            <p className="text-sm text-[#C7C2B6] leading-relaxed">Você tirou no Amigo Secreto:</p>
            <p className="text-3xl font-bold text-[#F5D97E] break-words">{revealed.receiver}</p>
            <p className="text-xs text-[#8E897C]">
              Guarde segredo! Não conte para ninguém quem você tirou.
            </p>
          </section>
          {zueiraCta}
        </div>
      </main>
    );
  }

  return (
    <main className="relative z-10 min-h-[100dvh] px-4 sm:px-8 py-6">
      <div className="max-w-4xl mx-auto space-y-6">
        {backLink}

        <div className="space-y-2">
          <h1
            className="text-3xl sm:text-4xl font-bold text-[#F7F4EC]"
            style={{fontFamily: 'var(--font-display)'}}
          >
            Sorteio de Amigo Secreto
          </h1>
          <p className="text-sm sm:text-base text-[#C7C2B6] leading-relaxed max-w-2xl">
            Cadastre os nomes, sorteie sem repetição e envie para cada pessoa no WhatsApp. Cada um
            vê quem tirou pelo próprio link. Tudo roda no seu navegador: não pedimos e-mail nem
            guardamos os nomes em nossos servidores.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <section className="rounded-3xl border border-white/10 bg-[#13151C]/90 p-5 space-y-4">
            <h2 className="text-lg font-semibold text-[#F7F4EC]">
              1. Participantes ({names.length}/{MAX_PARTICIPANTS})
            </h2>

            <form onSubmit={handleAddName} className="flex gap-2">
              <label htmlFor="secret-santa-name" className="sr-only">
                Nome do participante
              </label>
              <input
                id="secret-santa-name"
                type="text"
                value={nameInput}
                onChange={(e) => {
                  setNameInput(e.target.value);
                  setInputError(null);
                }}
                maxLength={MAX_NAME_LENGTH}
                placeholder="Ex: Maria"
                className="flex-1 min-h-[46px] px-4 rounded-xl bg-[#0B0C10] border border-white/15 text-sm text-white focus:outline-none focus:border-[#D4AF37]"
              />
              <button
                type="submit"
                className="min-h-[46px] px-4 rounded-xl bg-[#D4AF37] text-[#0B0C10] font-semibold text-sm flex items-center gap-1.5 hover:bg-[#E5C454] transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                Adicionar
              </button>
            </form>
            {inputError && <p className="text-xs text-red-400">{inputError}</p>}

            {names.length === 0 ? (
              <p className="text-sm text-[#8E897C] py-4 text-center">
                Adicione pelo menos {MIN_PARTICIPANTS} pessoas para sortear.
              </p>
            ) : (
              <ul className="divide-y divide-white/10 rounded-xl border border-white/10 bg-[#0B0C10]">
                {names.map((name, index) => (
                  <li
                    key={`${name}-${index}`}
                    className="flex items-center justify-between gap-3 px-4 py-2.5"
                  >
                    <span className="text-sm text-[#F7F4EC] truncate">{name}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveName(index)}
                      aria-label={`Remover ${name}`}
                      className="min-w-[36px] min-h-[36px] rounded-lg text-[#C7C2B6] hover:text-red-400 hover:bg-red-950/40 flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={handleDraw}
                disabled={names.length < MIN_PARTICIPANTS}
                className="flex-1 min-h-[52px] rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#F3E5AB] text-[#0B0C10] font-bold text-sm flex items-center justify-center gap-2 hover:brightness-105 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Gift className="w-5 h-5" aria-hidden="true" />
                {pairs ? 'Sortear de novo' : 'Sortear amigo secreto'}
              </button>
              {names.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="min-h-[52px] px-4 rounded-xl border border-white/15 text-[#C7C2B6] text-sm font-semibold hover:text-red-400 hover:border-red-400/50 transition-colors cursor-pointer"
                >
                  Limpar lista
                </button>
              )}
            </div>
            {names.length > 0 && names.length < MIN_PARTICIPANTS && (
              <p className="text-xs text-[#8E897C]">
                Faltam {MIN_PARTICIPANTS - names.length} pessoa(s) para liberar o sorteio.
              </p>
            )}
          </section>

          <section className="rounded-3xl border border-white/10 bg-[#13151C]/90 p-5 space-y-4">
            <h2 className="text-lg font-semibold text-[#F7F4EC]">2. Envie pelo WhatsApp</h2>
            {!pairs ? (
              <p className="text-sm text-[#8E897C] py-6 text-center">
                Depois do sorteio, aparece um botão para cada pessoa. Cada um recebe um link
                privado com o nome do amigo sorteado.
              </p>
            ) : (
              <>
                <ul className="space-y-2">
                  {pairs.map((pair) => {
                    const sent = sentTo.includes(pair.giver);
                    return (
                      <li
                        key={pair.giver}
                        className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0B0C10] px-4 py-2.5"
                      >
                        <span className="text-sm text-[#F7F4EC] truncate">{pair.giver}</span>
                        <a
                          href={buildWhatsAppHref(pair)}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={() => markSent(pair.giver)}
                          className="shrink-0 min-h-[40px] px-3.5 rounded-lg bg-emerald-500 text-[#0B0C10] text-xs font-bold flex items-center gap-1.5 hover:bg-emerald-400 transition-colors"
                        >
                          {sent ? (
                            <Check className="w-4 h-4" aria-hidden="true" />
                          ) : (
                            <Send className="w-4 h-4" aria-hidden="true" />
                          )}
                          {sent ? 'Enviado' : 'Enviar no WhatsApp'}
                        </a>
                      </li>
                    );
                  })}
                </ul>
                <p className="text-xs text-[#8E897C] leading-relaxed">
                  Cada botão abre o WhatsApp com a mensagem pronta. Escolha o contato da pessoa e
                  envie. Quem clica no link vê apenas o próprio amigo sorteado.
                </p>
              </>
            )}
            {zueiraCta}
          </section>
        </div>
      </div>
    </main>
  );
};
