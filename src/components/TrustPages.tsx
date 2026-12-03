import React, {useState} from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Lock,
  Mail,
  MessageCircle,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import {PublicTrustConfig} from '../types';

export type TrustPageId = 'reembolso' | 'privacidade' | 'suporte';

interface TrustFooterProps {
  trust: PublicTrustConfig;
  onNavigateTrust: (page: TrustPageId) => void;
  onOpenParentGate?: () => void;
  showParentButton?: boolean;
  activeTrustPage?: TrustPageId;
}

export function buildSupportWhatsappHref(
  supportWhatsapp: string | null | undefined,
  prefillMessage?: string
): string | null {
  if (!supportWhatsapp) return null;
  const cleanDigits = supportWhatsapp.replace(/\D/g, '');
  if (cleanDigits.length < 10) return null;
  const text = encodeURIComponent(
    prefillMessage ||
      'Olá! Preciso de ajuda com a Chamada Mágica do Papai Noel.'
  );
  return `https://wa.me/${cleanDigits}?text=${text}`;
}

export const TrustFooter: React.FC<TrustFooterProps> = ({
  trust,
  onNavigateTrust,
  onOpenParentGate,
  showParentButton = true,
  activeTrustPage,
}) => {
  const whatsappHref = buildSupportWhatsappHref(trust.supportWhatsapp);

  const handleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, page: TrustPageId) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onNavigateTrust(page);
  };

  return (
    <footer className="relative z-10 w-full max-w-6xl mx-auto px-5 sm:px-8 pb-safe pt-6 pb-8 border-t border-white/10 space-y-5">
      <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
        {/* Selo Pix / Mercado Pago + Compatibilidade */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[#D5D0C3]">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-emerald-500/35 bg-emerald-950/30 text-emerald-200">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
            <span className="font-semibold text-[#F7F4EC] whitespace-nowrap">Pix &amp; Mercado Pago</span>
            <span aria-hidden="true" className="text-emerald-400/70">·</span>
            <span className="text-emerald-200/90 whitespace-nowrap">Pagamento criptografado</span>
          </div>
          <span className="text-[#A8A396]">
            Compatível com iPhone Safari e Android Chrome · Sem baixar aplicativo
          </span>
        </div>

        {/* Links das páginas de confiança + Área dos Pais */}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 text-xs sm:text-sm">
          <a
            href="/reembolso"
            onClick={(e) => handleLinkClick(e, 'reembolso')}
            className={`whitespace-nowrap transition-colors hover:underline underline-offset-4 ${
              activeTrustPage === 'reembolso'
                ? 'text-[#F5D97E] font-semibold'
                : 'text-[#D5D0C3] hover:text-[#F5D97E]'
            }`}
          >
            Garantia e Reembolso
          </a>
          <a
            href="/privacidade"
            onClick={(e) => handleLinkClick(e, 'privacidade')}
            className={`whitespace-nowrap transition-colors hover:underline underline-offset-4 ${
              activeTrustPage === 'privacidade'
                ? 'text-[#F5D97E] font-semibold'
                : 'text-[#D5D0C3] hover:text-[#F5D97E]'
            }`}
          >
            Privacidade (LGPD)
          </a>
          <a
            href="/suporte"
            onClick={(e) => handleLinkClick(e, 'suporte')}
            className={`whitespace-nowrap transition-colors hover:underline underline-offset-4 ${
              activeTrustPage === 'suporte'
                ? 'text-[#F5D97E] font-semibold'
                : 'text-[#D5D0C3] hover:text-[#F5D97E]'
            }`}
          >
            Suporte WhatsApp
          </a>
          {showParentButton && onOpenParentGate && (
            <button
              type="button"
              onClick={onOpenParentGate}
              className="min-h-[42px] px-4 py-2 rounded-xl border border-[#D4AF37]/40 bg-[#13151C]/90 text-xs sm:text-sm font-medium text-[#E8DFC8] hover:border-[#D4AF37] hover:bg-[#1B1E28] transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Lock className="w-3.5 h-3.5 text-[#D4AF37]" aria-hidden="true" />
              <span>Área dos Pais</span>
            </button>
          )}
        </div>
      </div>

      {/* E-E-A-T: Identificação legal, CNPJ e contato direto */}
      <div className="pt-4 border-t border-white/10 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-xs text-[#9CA3AF]">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="font-medium text-[#D5D0C3]">{trust.companyName}</span>
          <span aria-hidden="true">·</span>
          {trust.cnpj ? (
            <span className="tabular-nums">CNPJ: {trust.cnpj}</span>
          ) : (
            <span>Cobrança e recibo fiscal emitidos via Mercado Pago</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <a
            href={`mailto:${trust.supportEmail}`}
            className="hover:text-[#F5D97E] transition-colors"
          >
            {trust.supportEmail}
          </a>
          {whatsappHref && (
            <>
              <span aria-hidden="true">·</span>
              <a
                href={whatsappHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-emerald-300 hover:text-emerald-200 transition-colors"
              >
                Atendimento via WhatsApp
              </a>
            </>
          )}
        </div>
      </div>
    </footer>
  );
};

interface TrustPageScreenProps {
  page: TrustPageId;
  trust: PublicTrustConfig;
  onBackHome: () => void;
  onNavigateTrust: (page: TrustPageId) => void;
}

export const TrustPageScreen: React.FC<TrustPageScreenProps> = ({
  page,
  trust,
  onBackHome,
  onNavigateTrust,
}) => {
  const [copiedEmail, setCopiedEmail] = useState(false);
  const whatsappHref = buildSupportWhatsappHref(
    trust.supportWhatsapp,
    'Olá! Preciso de atendimento para a Chamada Mágica do Papai Noel.'
  );

  const handleCopyEmail = async () => {
    try {
      await navigator.clipboard.writeText(trust.supportEmail);
      setCopiedEmail(true);
      window.setTimeout(() => setCopiedEmail(false), 2200);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleTabClick = (e: React.MouseEvent<HTMLAnchorElement>, target: TrustPageId) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onNavigateTrust(target);
  };

  const handleHomeClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onBackHome();
  };

  return (
    <div className="relative z-10 min-h-[100dvh] flex flex-col justify-between">
      {/* Top Bar */}
      <header className="w-full max-w-5xl mx-auto px-4 sm:px-8 pt-safe py-4 flex items-center justify-between gap-4 border-b border-white/10">
        <a
          href="/"
          onClick={handleHomeClick}
          className="min-h-[44px] px-3 -ml-2 rounded-xl inline-flex items-center gap-2 text-sm font-medium text-[#D5D0C3] hover:text-white hover:bg-white/5 transition-colors whitespace-nowrap shrink-0"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          <span>Voltar ao início</span>
        </a>

        <nav
          aria-label="Páginas de confiança"
          className="hidden sm:flex items-center gap-2 text-xs font-medium"
        >
          <a
            href="/reembolso"
            onClick={(e) => handleTabClick(e, 'reembolso')}
            className={`px-3 py-2 rounded-lg whitespace-nowrap transition-colors ${
              page === 'reembolso'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] hover:text-white hover:bg-white/5'
            }`}
          >
            Garantia e Reembolso
          </a>
          <a
            href="/privacidade"
            onClick={(e) => handleTabClick(e, 'privacidade')}
            className={`px-3 py-2 rounded-lg whitespace-nowrap transition-colors ${
              page === 'privacidade'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] hover:text-white hover:bg-white/5'
            }`}
          >
            Privacidade (LGPD)
          </a>
          <a
            href="/suporte"
            onClick={(e) => handleTabClick(e, 'suporte')}
            className={`px-3 py-2 rounded-lg whitespace-nowrap transition-colors ${
              page === 'suporte'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] hover:text-white hover:bg-white/5'
            }`}
          >
            Suporte WhatsApp
          </a>
        </nav>
      </header>

      {/* Main Content */}
      <main className="w-full max-w-4xl mx-auto px-4 sm:px-8 py-8 sm:py-12 flex-1">
        {/* Mobile switcher */}
        <div className="flex sm:hidden items-center gap-1.5 overflow-x-auto pb-4 mb-6 border-b border-white/10">
          <a
            href="/reembolso"
            onClick={(e) => handleTabClick(e, 'reembolso')}
            className={`px-3 py-2 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 ${
              page === 'reembolso'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] bg-white/5'
            }`}
          >
            Garantia e Reembolso
          </a>
          <a
            href="/privacidade"
            onClick={(e) => handleTabClick(e, 'privacidade')}
            className={`px-3 py-2 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 ${
              page === 'privacidade'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] bg-white/5'
            }`}
          >
            Privacidade LGPD
          </a>
          <a
            href="/suporte"
            onClick={(e) => handleTabClick(e, 'suporte')}
            className={`px-3 py-2 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 ${
              page === 'suporte'
                ? 'bg-[#D4AF37]/15 text-[#F5D97E] border border-[#D4AF37]/40'
                : 'text-[#C7C2B6] bg-white/5'
            }`}
          >
            Suporte WhatsApp
          </a>
        </div>

        {page === 'reembolso' && (
          <article className="space-y-8">
            <header className="space-y-3 pb-6 border-b border-white/10">
              <p className="text-xs font-semibold tracking-wide text-[#D4AF37]">
                Política transparente para famílias
              </p>
              <h1
                className="text-2xl sm:text-4xl font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)', textWrap: 'balance'}}
              >
                Garantia e Política de Reembolso
              </h1>
              <p className="text-sm sm:text-base text-[#D5D0C3] leading-relaxed max-w-2xl">
                Queremos que a surpresa de Natal funcione perfeitamente no celular da sua família.
                Veja abaixo quando garantimos o reenvio gratuito ou o estorno integral via Mercado Pago.
              </p>
            </header>

            <section className="space-y-6 text-sm sm:text-base text-[#D5D0C3] leading-relaxed">
              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  01. Garantia técnica e reenvio imediato
                </h2>
                <p>
                  Se ocorrer qualquer erro técnico no carregamento da chamada de vídeo (planos de
                  cerca de 15s, 30s ou 60s) ou do Áudio Mágico antes de a criança assistir ou ouvir
                  a mensagem, você recebe um novo Link Mágico sem custo adicional ou o reembolso de
                  100% do valor pago.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  02. Direito de arrependimento em até 7 dias (Art. 49 do CDC)
                </h2>
                <p>
                  Em conformidade com o Código de Defesa do Consumidor, você pode solicitar o
                  cancelamento e estorno integral em até 7 dias corridos após a confirmação do
                  pagamento, desde que a chamada de vídeo ou o áudio personalizado ainda não tenha
                  sido reproduzido.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  03. Prazo e forma de estorno (Pix e Cartão via Mercado Pago)
                </h2>
                <p>
                  Todos os pagamentos são processados pelo Mercado Pago. Pedidos aprovados têm estorno
                  realizado para a mesma chave Pix de origem em até 2 dias úteis, ou lançamento de
                  estorno na fatura do cartão conforme o fechamento da operadora.
                </p>
              </div>

              <div className="rounded-2xl border border-[#D4AF37]/30 bg-[#13151C]/90 p-5 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-[#F5D97E]">
                    Precisa solicitar reembolso ou reenvio?
                  </h2>
                  <p className="text-xs sm:text-sm text-[#C7C2B6]">
                    Tenha em mãos o e-mail usado na compra ou o número do pagamento Mercado Pago.
                  </p>
                </div>
                <a
                  href="/suporte"
                  onClick={(e) => handleTabClick(e, 'suporte')}
                  className="min-h-[44px] px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#F3E5AB] text-[#0B0C10] font-semibold text-sm inline-flex items-center gap-2 whitespace-nowrap shrink-0 hover:brightness-105 transition-all"
                >
                  <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  <span>Solicitar no Suporte</span>
                </a>
              </div>
            </section>
          </article>
        )}

        {page === 'privacidade' && (
          <article className="space-y-8">
            <header className="space-y-3 pb-6 border-b border-white/10">
              <p className="text-xs font-semibold tracking-wide text-[#D4AF37]">
                Lei Geral de Proteção de Dados (Lei nº 13.709/2018)
              </p>
              <h1
                className="text-2xl sm:text-4xl font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)', textWrap: 'balance'}}
              >
                Política de Privacidade e LGPD
              </h1>
              <p className="text-sm sm:text-base text-[#D5D0C3] leading-relaxed max-w-2xl">
                A privacidade da sua família e a segurança das crianças vêm em primeiro lugar.
                Explicamos de forma direta quais dados coletamos e como eles são protegidos.
              </p>
            </header>

            <section className="space-y-6 text-sm sm:text-base text-[#D5D0C3] leading-relaxed">
              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  01. Acesso exclusivo para pais e responsáveis
                </h2>
                <p>
                  A área de personalização e pagamento é protegida por verificação matemática
                  para adultos. Apenas pais ou responsáveis legais devem inserir informações para
                  configurar a ligação ou o áudio.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  02. Dados usados apenas para personalizar a fala
                </h2>
                <p>
                  Nome da criança, idade opcional, elogio da semana e conselho carinhoso são
                  utilizados exclusivamente para gerar a fala personalizada do Papai Noel e o
                  Link Mágico da sua sessão. Esses dados não são vendidos, alugados nem usados
                  para publicidade direcionada a crianças.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  03. Câmera frontal e microfone sem gravação em servidor
                </h2>
                <p>
                  Durante a ligação de vídeo, a miniatura da câmera frontal (Picture-in-Picture)
                  funciona 100% localmente na tela do seu aparelho e nunca é gravada nem enviada aos
                  nossos servidores. O microfone (nos planos interativos de cerca de 60s) só é
                  ativado com permissão do navegador para responder à fala na hora.
                </p>
              </div>

              <div className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-2.5">
                <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                  04. Pagamentos seguros via Mercado Pago e direitos LGPD
                </h2>
                <p>
                  Dados financeiros de Pix, cartão ou boleto são processados em ambiente
                  criptografado pelo Mercado Pago. Você pode solicitar confirmação, correção ou exclusão
                  dos seus registros de contato e pedidos a qualquer momento escrevendo para{' '}
                  <a
                    href={`mailto:${trust.supportEmail}`}
                    className="text-[#F5D97E] underline underline-offset-4"
                  >
                    {trust.supportEmail}
                  </a>
                  .
                </p>
              </div>
            </section>
          </article>
        )}

        {page === 'suporte' && (
          <article className="space-y-8">
            <header className="space-y-3 pb-6 border-b border-white/10">
              <p className="text-xs font-semibold tracking-wide text-[#D4AF37]">
                Atendimento direto aos pais
              </p>
              <h1
                className="text-2xl sm:text-4xl font-semibold text-[#F7F4EC]"
                style={{fontFamily: 'var(--font-display)', textWrap: 'balance'}}
              >
                Suporte Oficial e WhatsApp
              </h1>
              <p className="text-sm sm:text-base text-[#D5D0C3] leading-relaxed max-w-2xl">
                Ficou com dúvida após o pagamento Pix no Mercado Pago, perdeu o Link Mágico ou precisa de
                ajuda para liberar o som no iPhone ou Android? Fale direto com nossa equipe.
              </p>
            </header>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="rounded-2xl border border-emerald-500/35 bg-[#13151C]/90 p-6 flex flex-col justify-between gap-4">
                <div className="space-y-2">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-300">
                    <MessageCircle className="w-4 h-4" aria-hidden="true" />
                    <span>Atendimento via WhatsApp</span>
                  </div>
                  <h2 className="text-lg font-semibold text-[#F7F4EC]">
                    Suporte rápido pelo WhatsApp
                  </h2>
                  <p className="text-sm text-[#C7C2B6] leading-relaxed">
                    {whatsappHref
                      ? 'Envie seu e-mail de compra ou comprovante Pix/Mercado Pago para reenvio imediato do Link Mágico ou solicitação de garantia.'
                      : 'Quando o número oficial de WhatsApp estiver ativo no ambiente de produção, o botão abaixo abre a conversa diretamente. Enquanto isso, nosso atendimento responde prioritariamente pelo e-mail oficial ao lado.'}
                  </p>
                </div>

                {whatsappHref ? (
                  <a
                    href={whatsappHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[46px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                  >
                    <MessageCircle className="w-4 h-4" aria-hidden="true" />
                    <span>Chamar no WhatsApp</span>
                  </a>
                ) : (
                  <a
                    href={`mailto:${trust.supportEmail}?subject=${encodeURIComponent('Suporte - Chamada Mágica do Papai Noel')}`}
                    className="min-h-[46px] px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                  >
                    <Mail className="w-4 h-4" aria-hidden="true" />
                    <span>Atendimento Prioritário por E-mail</span>
                  </a>
                )}
              </div>

              <div className="rounded-2xl border border-white/15 bg-[#13151C]/90 p-6 flex flex-col justify-between gap-4">
                <div className="space-y-2">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#F5D97E]">
                    <Mail className="w-4 h-4" aria-hidden="true" />
                    <span>E-mail Oficial &amp; Reembolsos</span>
                  </div>
                  <h2 className="text-lg font-semibold text-[#F7F4EC]">
                    {trust.supportEmail}
                  </h2>
                  <p className="text-sm text-[#C7C2B6] leading-relaxed">
                    Canal indicado para recuperação de Passe Família, solicitações LGPD e
                    reembolsos dentro da garantia.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <a
                    href={`mailto:${trust.supportEmail}?subject=${encodeURIComponent('Ajuda - Chamada Mágica do Papai Noel')}`}
                    className="flex-1 min-h-[46px] px-4 py-2.5 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#F3E5AB] text-[#0B0C10] font-semibold text-sm inline-flex items-center justify-center gap-2 hover:brightness-105 transition-all whitespace-nowrap"
                  >
                    <Mail className="w-4 h-4" aria-hidden="true" />
                    <span>Enviar E-mail</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => void handleCopyEmail()}
                    className="min-h-[46px] px-4 py-2.5 rounded-xl border border-white/15 bg-[#0B0C10] text-xs font-medium text-[#E5E0D4] hover:border-[#D4AF37] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    {copiedEmail ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copiado</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Copiar</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>

            <section className="rounded-2xl border border-white/10 bg-[#13151C]/90 p-5 sm:p-6 space-y-4">
              <h2 className="text-base sm:text-lg font-semibold text-[#F7F4EC]">
                Soluções rápidas antes de chamar o suporte
              </h2>
              <ul className="space-y-3 text-sm text-[#D5D0C3]">
                <li>
                  <strong className="text-[#F7F4EC]">1. Paguei no Pix e não abriu automaticamente:</strong>{' '}
                  clique em &ldquo;Já paguei&rdquo; no modal de pagamento ou reabra o link recebido no
                  seu e-mail. A confirmação do Mercado Pago ocorre em poucos segundos.
                </li>
                <li>
                  <strong className="text-[#F7F4EC]">2. Sem som no iPhone (Safari):</strong>{' '}
                  verifique se a chave silenciosa lateral do iPhone está desativada e toque no
                  botão verde &ldquo;Atender&rdquo; na tela de chamada para liberar o áudio do iOS.
                </li>
                <li>
                  <strong className="text-[#F7F4EC]">3. Quero recuperar um link já gerado:</strong>{' '}
                  abra a seção &ldquo;Minhas magias&rdquo; na página inicial usando o mesmo navegador
                  ou peça o reenvio informando seu e-mail ao suporte.
                </li>
              </ul>
            </section>
          </article>
        )}
      </main>

      <TrustFooter
        trust={trust}
        onNavigateTrust={onNavigateTrust}
        showParentButton={false}
        activeTrustPage={page}
      />
    </div>
  );
};
