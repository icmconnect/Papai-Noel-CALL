export interface FaqItem {
  question: string;
  answer: string;
}

export const FAQ_ITEMS: FaqItem[] = [
  {
    question: 'Como funciona a ligação de vídeo do Papai Noel personalizada?',
    answer:
      'Os pais entram na Área dos Pais protegida por uma conta matemática simples, escolhem o plano e informam o nome da criança, idade, elogios da semana e um conselho carinhoso. Em poucos segundos o celular toca como uma videochamada real e o Papai Noel conversa chamando a criança pelo nome.',
  },
  {
    question: 'Qual a duração e o preço de cada plano?',
    answer:
      'Temos 5 opções com pagamento via Pix, cartão ou boleto pelo Asaas: Áudio Mágico por R$ 4,90 (mensagem de voz por link, sem chamada de vídeo), Chamada Rápida por R$ 9,90 (cerca de 15s com nome e despedida), Chamada Especial por R$ 19,90 (cerca de 30s com elogio e conselho), Conversa Mágica por R$ 29,90 (cerca de 60s com diálogo ao vivo pelo microfone) e Passe Família Ilimitado por R$ 39,90 (cerca de 60s por chamada, ilimitadas até o Natal).',
  },
  {
    question: 'Funciona no iPhone (Safari) e no Android (Chrome) sem baixar aplicativo?',
    answer:
      'Sim. Tudo funciona direto no navegador — Safari no iPhone ou iPad e Chrome no Android ou computador — sem precisar instalar aplicativo pela App Store ou Google Play, com desbloqueio de áudio ao atender e microfone compatível com iOS.',
  },
  {
    question: 'Posso compartilhar o áudio ou a chamada para abrir em outro celular?',
    answer:
      'Sim. No Áudio Mágico você recebe um link pronto para compartilhar no WhatsApp ou baixar o arquivo. Nos planos de vídeo, a Área dos Pais gera um Link Mágico para abrir a chamada personalizada em qualquer outro aparelho.',
  },
  {
    question: 'Como funciona a garantia de reembolso caso aconteça algum problema?',
    answer:
      'Se houver falha técnica que impeça a reprodução do vídeo ou áudio antes do uso, ou arrependimento em até 7 dias corridos antes de utilizar a experiência (conforme o Art. 49 do Código de Defesa do Consumidor), você pode solicitar reenvio imediato ou reembolso integral pela página de Garantia e Reembolso ou pelo nosso suporte.',
  },
  {
    question: 'Os dados da criança e a câmera ficam protegidos pela LGPD?',
    answer:
      'Sim. Seguimos a Lei Geral de Proteção de Dados (LGPD). A câmera frontal em miniatura (PiP) roda apenas localmente na tela do seu aparelho e nunca é gravada nem enviada aos nossos servidores. O nome e os detalhes informados pelos pais são usados exclusivamente para personalizar a fala do Papai Noel.',
  },
];

export function buildFaqSchemaJsonLd(items: readonly FaqItem[] = FAQ_ITEMS) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  };
}
