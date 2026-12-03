# Arquitetura e Documentação Técnica — Chamada Mágica do Papai Noel

> **Documento sincronizado com o código atual do repositório em 30/11/2026.**
> Descreve fielmente toda a árvore de pastas e subpastas, variáveis de ambiente, rotas backend/frontend, integrações Mercado Pago + Firestore, Modo Debug Global, máquina de estados da chamada, sincronia por duração decodificada real (`durationMs`), crossfades A/B e preload progressivo de vídeo, pipeline de voz/DSP (Gemini TTS + WaveShaper `-1 dBFS` + normalização `0.89`), banco de vozes em disco (129 WAVs), resiliência operacional e painel administrativo (`/admin`).

---

## 1. Visão Geral da Arquitetura

O projeto é uma aplicação full-stack **React 19 + TypeScript + Tailwind CSS v4** servida por um backend **Node.js + Express** (`server.ts`) com suporte a **PWA** (`vite-plugin-pwa`, Service Worker customizado em `src/sw.js` compatível com `Range` requests de vídeo MP4 no iOS Safari) e persistência em **Cloud Firestore** (`firebase-admin` / coleção `mercadopago_buyers`) com fallback em memória.

### Principais Capacidades e Melhorias Implementadas
1. **Chamadas de Vídeo Personalizadas (4 planos de vídeo: `15s`, `30s`, `60s`, `familia`)**:
   - **Duração comunicada com precisão**: rótulos ajustados para `"cerca de 15s"`, `"cerca de 30s"`, `"cerca de 60s"` e `"Cerca de 60s por chamada"`, alinhados à duração real dos áudios gerados.
   - **Vídeo em tela cheia `9:16` com Dual-Buffer A/B (`videoA` / `videoB`)**:
     - Trocas de estado (`hello -> talking <-> listening -> goodbye`) usam **crossfade suave de `700ms ease-in-out`** com escala (`scale(1.03)` -> `scale(1)`) e `brightness(1.02)`, totalmente independente da fila de áudio.
     - **Self-crossfade de loop (`300ms`)**: quando o mesmo clipe está chegando ao fim do loop (`duration - 0.34s`), alterna `videoA <-> videoB` no mesmo src começando do instante `0`, eliminando cortes secos.
   - **Pré-carregamento progressivo seletivo**: faz fetch com `ReadableStream` e barra de progresso `0–100%` **apenas** para `santa-hello.mp4` e `santa-goodbye.mp4` no mount; `santa-talking.mp4` e `santa-listening.mp4` carregam sob demanda para economizar rede móvel e acelerar o início da chamada.
   - **PiP local resiliente (`cameraUnavailable`)**: exibe placeholder/skeleton animado (`pipReady`) até `onLoadedData` (com timeout de segurança de `3000ms`); caso a permissão de câmera seja negada ou o dispositivo não possua câmera, oculta o PiP silenciosamente sem interromper a chamada.
   - **Detecção de WebView in-app**: na abertura (`App.tsx`), detecta navegadores internos de apps (`FBAN|FBAV|Instagram|WhatsApp|Line/|MicroMessenger|wv`) e exibe banner orientando *"Abra no Safari ou Chrome para melhor câmera e áudio"* com botão de copiar link.
   - **Sincronia real por `durationMs` + Fila única de áudio**:
     - `audioEngine.ts` expõe `durationMs` do `AudioBuffer` decodificado (tanto no retorno quanto em `onStart`). Nunca utiliza `window.speechSynthesis` (100% removido).
     - `unlockAudioContext()` é chamado sincronamente no clique de **Atender**.
     - Clipe `santa-hello.mp4` faz loop enquanto o greeting toca, limitado a **`6000ms`**, e depois transiciona para `talking`.
     - **Ato 2 (`bridge`)**: inicia em `max(tempoAgendadoDoPlano, fimDoAudioAto1 + 300ms)`.
     - **Ato 3 (`farewell`)**: preserva o piso **`T-3s` (`15s`) / `T-6s` (demais planos)** e dispara em `max(piso, fimDoAudioAto2 + 300ms)`, aplicando fade-out de `250ms` em qualquer áudio ativo, travando o vídeo em `santa-goodbye.mp4`, ocultando microfone/`"Ouvindo..."`, exibindo `"Feliz Natal!"` apenas no `onEnd` do áudio de despedida e **congelando o último frame** (`freezeFarewellLastFrame` / `video.pause()`) ao concluir.
   - **Variação automática entre chamadas (`callCount`)**: rastreia chamadas por `(parentId + childName)`, injeta seed no Gemini, rotaciona roteiros do `bridge` e motivos de despedida (`duendes`, `mamae`, `renas`, `carta`).
   - **Conversa ao vivo (`60s` e `familia`)**: escuta automática (`SpeechRecognition`) com pill `"Ouvindo..."` + medidor de 4 barras; dica `"Fale pertinho do celular"` após `6s` sem retorno (com 1 reinício automático); **botão circular compacto (`40×40px`)** no canto inferior direito (sem barra amarela larga); teto de `2600ms` no `/api/santa/reply` alternando **`/audio/bank/reply_fallback_1.wav`** e **`reply_fallback_2.wav`** vindos do disco (e mesmo fallback em `429`, sem cartão de erro).
2. **Plano "Áudio Mágico" (`audio` — R$ 4,90)**:
   - Exibe título `"Áudio Mágico"` com `"SÓ ÁUDIO · SEM CHAMADA"` (sem tag `"ISCA"`).
   - Gera mensagem de voz personalizada (`POST /api/santa/audio`) com 1 TTS + 1 retry em `429` + fallback automático para clipe genérico do banco (`ola_generico.wav`), entregue por link único (`/?audio=...&token=...`), card PNG (`1080×1350`) usando o domínio oficial (`APP_URL` / origem limpa), download, WhatsApp e auto-retry.
3. **Prévia de Voz de 5s + Checkout Mercado Pago Completo + Firestore**:
   - No `ParentPanel.tsx`, o botão **"🔊 Ouvir prévia da voz (5s)"** reproduz `/audio/bank/ola_<slug>.wav` (ou `ola_generico.wav`) direto do disco, com cap e fade-out em `5000ms` e custo **zero** de TTS antes do pagamento.
   - Criação de link de pagamento (`POST /api/pay/create-link`), QR Code Pix transparente (`POST /api/pay/create-pix`), polling (`GET /api/pay/status/:paymentId`), webhook assinado (`POST /api/webhooks/mercadopago`), confirmação direta (`POST /api/pay/confirm`) e persistência na coleção Firestore **`mercadopago_buyers`**.
4. **Modo Debug Global Multi-Domínio**:
   - `GET /api/debug/status` e `POST /api/debug/unlock-all-plans` funcionam em `localhost`, `ais-pre-*.run.app` e domínios customizados, protegidos por `ADMIN_TOKEN` (`x-admin-token` via `sessionStorage` ou `?debug=true&adminToken=...`).
   - Switch **"🔓 Modo Teste (Sem Pagamento)"** e badge **"MODO DEBUG ATIVO"** no `ParentPanel.tsx` para pular checkout em testes autorizados.
5. **Banco de Vozes em Disco + Modo Bank-First (Tier 1 100 RPD) + Painel Admin (`/admin`)**:
   - Lista `TOP_NAMES` (**120 nomes brasileiros**) + **9 clipes genéricos** (`ola_generico`, `ponte_generica`, 4 despedidas por motivo, `despedida_generica`, `reply_fallback_1`, `reply_fallback_2`) = **129 arquivos WAV** normalizados para pico **`0.89`**, além de suporte a `extraNames` via `DebugPanel.tsx` e grade clicável (`GET /api/bank/names`).
   - **Modo Bank-First (T9)**: Ato 1 (`greeting`) usa `ola_<slug>.wav/.mp3` do banco em todos os planos quando o nome existir (TTS ao vivo apenas se não estiver no banco); Ato 3 (`farewell`) usa sempre o banco (`0 TTS`); plano `15s` opera com `0 TTS` quando o nome está no banco; planos `30s`/`60s`/`familia` concentram elogio + conselho + pergunta do presente apenas no `bridge` (`1 TTS`).
   - **Geração em Lote Batch-Safe (T10)**: `POST /api/admin/bank/generate` aceita `maxPerDay` (padrão `90`), pula arquivos já existentes (`> 500 bytes`) e retorna `{ gerados, restantes, retomarAmanha }` sem erro ao atingir o teto diário; `DebugPanel.tsx` exibe barra de progresso do lote e botão **"Continuar lote"**.
   - Painel `/admin` protegido por `ADMIN_TOKEN` com compradores (`mercadopago_buyers`), pagamentos Mercado Pago, pais, indicações (5 -> 1), banco de áudios e exportação CSV segura.
6. **Hardening Operacional & Resiliência**:
   - Rate limiters por IP em criação de PIX (`10 req/min`) e link de pagamento (`12 req/min`), além de `/api/santa/reply` e `/api/santa/audio`.
   - Self keep-alive ping a cada `4 minutos` (`keepAliveTimer.unref()`) para evitar cold start.
   - `GET /api/health` expõe `firestoreConnected`, `ttsCallsToday` (contador diário de chamadas TTS ao vivo), **`bankCount`**, **`bankMissing`**, chaves ativas e modelo/voz configurados.
   - Alertas operacionais automáticos via Resend (`sendOperationalAlertViaResend`) para `tts-429`, **`tts-daily-80` (> 80 chamadas TTS/dia)**, `mercadopago-webhook` e `pix-create`.

---

## 2. Estrutura Completa de Pastas, Subpastas e Arquivos

```text
/
├── .aistudio/                         # Metadados e artefatos internos do ambiente AI Studio
│   └── artifacts/
│       └── brain/
│           └── d32a98c0-7642-4ea9-93fc-b7209c48cdcd/
├── .env.example                       # Modelo de variáveis de ambiente (Gemini, Mercado Pago, Firebase, Admin, Resend, App URL)
├── .gitignore                         # Regras de exclusão Git
├── ARQUITETURA_E_DOCUMENTACAO.md      # Documentação técnica principal na raiz
├── bun.lock                           # Lockfile presente no ambiente
├── firestore.rules                    # Regras do Firestore (acesso direto bloqueado; leitura/escrita apenas via Admin SDK no server.ts)
├── index.html                         # HTML raiz (pt-BR, SEO, Open Graph, Twitter Card, JSON-LD Product+5 Offers e FAQPage)
├── metadata.json                      # Metadados do app, permissões (câmera/microfone) e MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API
├── package.json                       # Scripts (dev, start, build, preview, clean, lint) e dependências
├── server.ts                          # Backend Express + Vite dev middleware + Gemini Text/TTS + Mercado Pago + Firestore + Bank + Alerts + Keep-Alive
├── tsconfig.json                      # Configuração TypeScript (ES2022, ESNext, bundler, noEmit)
├── vite.config.ts                     # Vite 8 + React + Tailwind v4 + VitePWA (injectManifest)
│
├── public/                            # Assets públicos estáticos e documentação publicada
│   ├── _redirects                     # Regra de fallback SPA (/* -> /index.html 200)
│   ├── apple-touch-icon.png           # Ícone 180x180 para iOS
│   ├── documentacao-projeto.md        # Cópia sincronizada deste documento servida em /documentacao-projeto.md
│   ├── icon.svg                       # Ícone vetorial SVG
│   ├── llms.txt                       # Resumo GEO/LLM (sobrescrito dinamicamente com APP_URL em /llms.txt)
│   ├── manifest.json                  # Manifesto PWA (standalone, portrait, pt-BR)
│   ├── pwa-192x192.png                # Ícone PWA 192x192
│   ├── pwa-512x512.png                # Ícone PWA 512x512
│   ├── pwa-maskable-512x512.png       # Ícone PWA maskable 512x512
│   ├── robots.txt                     # Fallback estático (sobrescrito dinamicamente em /robots.txt)
│   ├── santa-avatar.png               # Avatar do Papai Noel (Home, Chamada Recebida, OG/Twitter e card PNG)
│   ├── sitemap.xml                    # Sitemap XML (sobrescrito dinamicamente em /sitemap.xml)
│   │
│   ├── audio/                         # Diretório de ativos de áudio
│   │   └── bank/                      # Banco de áudios pré-gravados (120 nomes + 9 clipes genéricos = 129 WAVs)
│   │       └── README.md              # Documentação de convenção de nomes, normalização 0.89 e regras de lookup
│   │
│   └── videos/                        # Os 4 vídeos MP4 da chamada e tela inicial
│       ├── santa-hello.mp4            # Saudação inicial (pré-carregado com progresso no mount; loop até 6000ms)
│       ├── santa-listening.mp4        # Vídeo de escuta (carregado sob demanda na chamada; fundo da HomeScreen)
│       ├── santa-talking.mp4          # Vídeo de fala (carregado sob demanda; loop com self-crossfade de 300ms)
│       └── santa-goodbye.mp4          # Vídeo de despedida (pré-carregado no mount; travado no farewell e congelado no último frame)
│
└── src/                               # Frontend React 19 + TypeScript + Tailwind CSS v4
    ├── App.tsx                        # Orquestrador de telas, rotas (/admin, /debug-call, /debug-tts), banner WebView, cameraUnavailable e sessão
    ├── index.css                      # Tailwind CSS v4 (@import "tailwindcss";), animações e safe-area iOS
    ├── main.tsx                       # Entrypoint React + registro PWA
    ├── sw.js                          # Service Worker customizado (cache estático + pass-through de Range MP4 no iOS)
    ├── types.ts                       # Tipos e constantes: PlanId, PLANS ("cerca de 15s/30s/60s"), PreparedCallMedia, PixCreateResponse, Mercado PagoBuyer*
    │
    ├── components/                    # Componentes de UI e telas da aplicação
    │   ├── AdminScreen.tsx            # Painel /admin (login ADMIN_TOKEN, compradores Firestore, Mercado Pago, pais, indicações, banco e CSV)
    │   ├── AudioMagicScreen.tsx       # Tela Áudio Mágico (player, card PNG 1080x1350 com URL limpa/pílula ajustada, WhatsApp, auto-retry)
    │   ├── DebugPanel.tsx             # Estúdio de Voz (4 prebuilt + Voice Design), grade de 120 nomes (GET /api/bank/names), extraNames e status
    │   ├── HomeScreen.tsx             # Página inicial, Lista dos Bonzinhos, portão matemático dos pais e FAQ acessível
    │   ├── IncomingCallScreen.tsx     # Tela de chamada recebida com toque Web Audio, vibração e Atender/Recusar
    │   ├── OfflineIndicator.tsx       # Banner de aviso offline
    │   ├── PWAInstallButton.tsx       # Botão e guia de instalação PWA (Android/iOS)
    │   ├── ParentPanel.tsx            # Painel dos pais (5 planos, prévia de voz 5s do banco, Pix/Checkout Mercado Pago, Modo Teste, Link Mágico)
    │   ├── SnowfallBackground.tsx     # Efeito de neve decorativa em CSS
    │   └── VideoCallScreen.tsx        # Chamada 9:16 (preload progressivo hello/goodbye, crossfade 700ms/300ms, sync durationMs, PiP gracioso, mic 40px)
    │
    ├── hooks/                         # Hooks React customizados
    │   ├── useOnlineStatus.ts         # Monitora estado online/offline do navegador
    │   └── usePWAInstall.ts           # Gerencia evento beforeinstallprompt e guia iOS
    │
    └── utils/                         # Utilitários de áudio e processamento no cliente
        └── audioEngine.ts             # Fila única AudioContext + durationMs real + DSP (HP/EQ/Compressor/WaveShaper -1 dBFS) + zero speechSynthesis
```

---

## 3. Variáveis de Ambiente (`server.ts` & `.env.example`)

| Variável | Obrigatória | Descrição |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Sim (ou `GEMINI_API_KEYS`) | Chave da API Gemini para texto, transcrição e TTS. |
| `GEMINI_API_KEYS` | Opcional | Lista separada por vírgula para rotação round-robin entre chaves (com escalonamento nos 3 atos). |
| `GEMINI_TTS_MODEL` | Opcional | Padrão `'gemini-3.8-flash-tts'`. Aceita `'gemini-3.8-flash-tts'` ou `'gemini-3.8-flash-lite-tts'`. |
| `GEMINI_TTS_VOICE` | Opcional | Voz padrão `'Algenib'`. Aceita `'Algenib'`, `'Gacrux'`, `'Charon'`, `'Alnilam'` ou Voice Design ID (`/^voice_[A-Za-z0-9_-]+$/`). |
| `CLOUDFLARE_GATEWAY_URL` | Opcional | URL base de AI Gateway para chamadas Gemini (SDK e REST `v1beta`). |
| `APP_URL` / `VITE_APP_URL` | Recomendada | Domínio oficial (`https://noelchama.com.br`) usado em links, card PNG, `sitemap.xml`, `robots.txt` e `llms.txt`. |
| `SECRET` | Recomendada em prod | Segredo HMAC-SHA256 dos tokens de direito e cookie `santa_parent_session`. |
| `ADMIN_TOKEN` | Para `/admin`, Bank e Debug em prod | Token exigido via `x-admin-token` (ou `?debug=true&adminToken=...` no unlock) para rotas administrativas e Modo Teste fora de dev. |
| `MERCADOPAGO_ACCESS_TOKEN` | Para Pix/Links/Confirmação Mercado Pago | Chave da API Mercado Pago (`access_token`) usada em `/api/pay/create-link`, `/api/pay/create-pix`, `/api/pay/status/:id`, `/api/pay/confirm` e `/api/admin/overview`. |
| `MERCADOPAGO_ENV` / `MERCADOPAGO_API_URL` | Opcional | `'sandbox'` usa `https://api.mercadopago.com`; `'production'` usa `https://api.mercadopago.com` (ou URL customizada). |
| `MERCADOPAGO_WEBHOOK_SECRET` | Para webhook Mercado Pago | Token/segredo para validar `x-signature` ou `x-signature` HMAC-SHA256 em `POST /api/webhooks/mercadopago`. |
| `MERCADOPAGO_LINK_15S`, `MERCADOPAGO_LINK_30S`, `MERCADOPAGO_LINK_60S`, `MERCADOPAGO_LINK_FAMILIA`, `MERCADOPAGO_LINK_AUDIO` | Opcional (fallback) | URLs estáticas de checkout Mercado Pago usadas quando links dinâmicos não são criados. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Para Firestore | JSON inline ou caminho para `service-account.json` usado pelo `firebase-admin` para persistir a coleção `mercadopago_buyers`. |
| `RESEND_API_KEY`, `OWNER_EMAIL`, `RESEND_FROM_EMAIL` | Opcional | Envio de Links Mágicos, digest diário de pais e **alertas operacionais** (`tts-429`, `mercadopago-webhook`, `pix-create`, cooldown de 10 min). |
| `PORT` / `NODE_ENV` | Runtime | Porta HTTP (padrão `3000`) e modo `production` vs `development`. |

---

## 4. Pipeline de Voz, Áudio, Banco em Disco e DSP

### 4.1. Backend Gemini Text & TTS (`server.ts`)
- **Limites duros de texto por plano (`PLAN_CHAR_LIMITS`)** aplicados no prompt e por truncamento em palavra inteira (`prepareSantaSpeechScript`):
  - `15s`: `greeting <= 90` chars (inclui `praise` e `advice`), `farewell <= 60` chars, sem `bridge`.
  - `30s`: `greeting <= 110` chars, `bridge <= 80` chars (inclui `praise`/`advice`), `farewell <= 70` chars.
  - `60s` / `familia`: `greeting <= 140` chars, `bridge <= 100` chars, `farewell <= 80` chars, `reply <= 160` chars.
  - `audio`: `greeting <= 165` chars, `farewell <= 80` chars.
- **Variação por chamada (`callCount`)**:
  - `POST /api/santa/greeting` contabiliza `callCount` por `(parentId + childName)`, inclui `callCount` em todas as chaves de cache e no prompt do Gemini, rotaciona pools de fallback e o motivo de despedida (`duendes -> mamae -> renas -> carta`), desativa hit do banco estático quando `callCount > 1` e impede repetição contra os roteiros da chamada anterior.
- **Escalonamento e Contingências sem Silêncio nem Erro 429**:
  - Os 3 atos são sintetizados em paralelo com escalonamento de `400ms` entre si e rotação de chaves (`GEMINI_API_KEYS`).
  - Se o TTS do `bridge` falhar ou atingir cota (`429`/`RESOURCE_EXHAUSTED`), utiliza `ponte_generica.wav` em disco ou síntese musical de `2000ms` (`generateGenericBridgeSynthWavBase64`).
  - Se o TTS do `greeting` ou `farewell` falhar/`429`, faz fallback automático para o banco em disco (`ola_<slug>`, `ola_generico`, `despedida_<motivo>` ou `despedida_generica`) ou síntese WAV suave (`generateGenericBridgeSynthWavBase64`) — nunca interrompe a experiência da criança.
  - Respostas genéricas de latência em conversas (`/api/santa/reply`) **não** são pré-geradas por chamada no `/api/santa/greeting`; em vez disso, o cliente consome diretamente `reply_fallback_1.wav` e `reply_fallback_2.wav` do banco em disco.
- **Conversão PCM -> WAV (`ensurePlayableAudio`) & Normalização (`normalizeWavPeakBuffer`)**:
  - Áudios `audio/l16`, `audio/pcm` e `audio/raw` recebem cabeçalho RIFF WAV 44 bytes (mono, 16-bit, `24000 Hz`).
  - `normalizeWavPeakBuffer(wavBuffer, 0.89)` analisa chunks RIFF (`fmt ` + `data`) e ajusta o ganho de pico PCM 16-bit para `0.89` (`≈ -1 dBFS`).
- **Cancelamento por desconexão (`createRequestAbortController`)**: aborta sínteses em andamento se o cliente fechar a requisição.

### 4.2. Banco de Vozes em Disco (`public/audio/bank/`)
- `lookupDiskAudioBank(childName)` verifica na ordem: `ola_<slug>.wav`, `<slug>.wav`, `ola_<slug>.mp3`, `<slug>.mp3` (aplicado apenas quando `callCount === 1` e sem elogio/conselho).
- `TOP_NAMES` contém **120 nomes únicos** (60 meninos + 60 meninas) + **9 clipes genéricos** = **129 arquivos WAV**:
  - `ola_generico.wav`
  - `ponte_generica.wav`
  - `despedida_mamae.wav`, `despedida_duendes.wav`, `despedida_renas.wav`, `despedida_carta.wav`, `despedida_generica.wav`
  - `reply_fallback_1.wav` (`"Ah, que legal! Me conta mais!"`) e `reply_fallback_2.wav` (`"Ho ho ho, entendi! E o que mais?"`)
- `POST /api/admin/bank/generate` aceita também `extraNames` (nomes adicionais separados por vírgula além dos `TOP_NAMES`) e normaliza todos os WAVs gerados para pico **`0.89`** antes de salvar em disco.
- `GET /api/bank/names` expõe a lista de 120 nomes com status `exists` para alimentar a grade clicável no `DebugPanel.tsx`.

### 4.3. Motor de Áudio no Navegador (`src/utils/audioEngine.ts`)
- **Fila única e anti-sobreposição**: somente um áudio do Papai Noel toca por vez; transições urgentes aplicam `stopSantaAudioWithFade(250)` (`250ms`–`300ms` de fade-out) e respostas consecutivas aguardam o `ended` da fala anterior.
- **Exposição de `durationMs` decodificado**: `playSantaAudio()` retorna `{ usedFallback, durationMs }` e repassa `durationMs` no callback `onStart({ durationMs })`, permitindo à `VideoCallScreen` agendar Ato 2 e Ato 3 sobre o tempo real de reprodução.
- **Zero voz robótica do navegador**: `window.speechSynthesis` foi completamente removido do motor; em último caso offline sem banco em disco, o cliente gera um toque natalino WAV suave (`buildSoftChimeWavBase64`).
- **Desbloqueio iOS/Android**: `unlockAudioContext()` é chamado sincronamente no clique de **Atender**.
- **Grafo DSP no `AudioContext`**:
  ```text
  AudioBufferSourceNode
    -> highpass (80 Hz)
    -> lowshelf (190 Hz, +3.5 dB)
    -> peaking (3000 Hz, Q=1, +2.5 dB)
    -> lowpass (15500 Hz)
    -> AnalyserNode (fftSize=256, banda vocal 300Hz–3400Hz)
    -> DynamicsCompressorNode (threshold=-18, knee=20, ratio=4, attack=4ms, release=180ms)
    -> WaveShaperNode (curva tanh, oversample='4x', true-peak <= -1 dBFS / ~0.89125)
    -> dryGain (1.0)
    -> ctx.destination
  ```
- **Fallback HTMLAudio**: `playWithHtmlAudioElement` usando `data:` URI (e leitura de `audio.duration * 1000`) com medição de banda vocal e compatibilidade estrita iOS/Android.

---

## 5. Planos, Máquina de Estados de Chamada e Sincronia Visual

### 5.1. Planos Ativos (`src/types.ts`)
| `planId` | Título | Preço | Rótulo de Duração | Interativo | Gatilho Ato 2 (`bridge`) | Gatilho Ato 3 (`farewell`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `'audio'` | Áudio Mágico (`SÓ ÁUDIO · SEM CHAMADA`) | R$ 4,90 | `0s` | `false` | — | — |
| `'15s'` | Chamada Rápida | R$ 9,90 | `cerca de 15s` | `false` | Não possui | `max(T-3s, fimAto1 + 300ms)` |
| `'30s'` | Chamada Especial | R$ 19,90 | `cerca de 30s` | `false` | `max(12s, fimAto1 + 300ms)` | `max(T-6s, fimAto2 + 300ms)` |
| `'60s'` | Conversa Mágica | R$ 29,90 | `cerca de 60s` | `true` | `max(T-20s, fimAto1 + 300ms)` | `max(T-6s, fimAto2 + 300ms)` |
| `'familia'` | Passe Família Ilimitado | R$ 39,90 | `Cerca de 60s por chamada` | `true` | `max(T-20s, fimAto1 + 300ms)` | `max(T-6s, fimAto2 + 300ms)` |

### 5.2. Fluxo da Chamada (`VideoCallScreen.tsx`)
1. **Pré-carregamento Progressivo & Crossfade Dual-Buffer (`700ms` / `300ms`)**:
   - No mount, executa download progressivo (`ReadableStream` + barra visual `0–100%`) para `santa-hello.mp4` e `santa-goodbye.mp4`; `santa-talking.mp4` e `santa-listening.mp4` são carregados sob demanda ao serem ativados.
   - Dois `<video>` (`videoA` e `videoB`) sobrepostos alternam estados com `transition: opacity 700ms ease-in-out, transform 700ms ease-in-out` (`scale(1.03)` -> `scale(1)` com `filter: brightness(1.02)`).
   - No loop contínuo de um mesmo clipe (`onTimeUpdate` próximo a `duration - 0.34s`), realiza **self-crossfade de `300ms`** trocando `A <-> B` a partir de `currentTime = 0`.
2. **Ato 1 (`hello` -> `conversation`)**:
   - Áudio do Ato 1 inicia apenas após o `play()` do vídeo `santa-hello.mp4`.
   - O clipe `santa-hello.mp4` permanece em loop enquanto o greeting toca, com **teto de `6000ms`** (ou encerra antes junto com o `onEnd` do greeting), passando suavemente para `talking`/`listening`.
3. **Sincronia Labial com Histerese**:
   - Banda `300Hz–3400Hz` com `EMA = EMA * 0.7 + vol * 0.3`; entra em `'talking'` com `EMA > 0.08` e volta para `'listening'` apenas com `EMA < 0.03` após `400ms` do último pico.
4. **Interatividade (`60s` / `familia`)**:
   - Escuta automática com pill `"Ouvindo..."` e medidor de 4 barras.
   - Se `SpeechRecognition` não retornar em `6s`, exibe `"Fale pertinho do celular"` e reinicia uma vez.
   - Botão circular compacto de **`40×40px`** no canto inferior direito para fallback segurar-para-falar (planos `15s`/`30s` não exibem nenhum botão de microfone).
   - Se `/api/santa/reply` ultrapassar `2600ms`, toca imediatamente `reply_fallback_1.wav` ou `reply_fallback_2.wav` do banco em disco (com contingência `resposta_generica` / `ponte_generica` / chime WAV) e executa retry silencioso em segundo plano.
5. **Despedida (`farewell`) & Congelamento**:
   - Ao entrar em `'farewell'` (`max(T-3s / T-6s, fimAto2 + 300ms)`), aplica fade-out de `250ms` em qualquer áudio ativo, trava o vídeo em `santa-goodbye.mp4`, oculta `"Ouvindo..."` e botão de microfone, busca fallback em disco (`despedida_<motivo>` ou `despedida_generica`) se necessário, e exibe `"Feliz Natal!"` apenas ao terminar o áudio de despedida.
   - No `onEnd` do áudio de despedida, pausa o vídeo no último frame (`freezeFarewellLastFrame` via `video.pause()`) antes de concluir a chamada.
6. **PiP Local Gracioso & WebView**:
   - Skeleton animado (`animate-pulse`) até `onLoadedData` (`pipReady`) com timeout de segurança de `3000ms` e monitoramento de faixa `MediaStreamTrack`.
   - Se `cameraUnavailable` for `true` (permissão negada ou ausência de câmera), o PiP é ocultado graciosamente sem bloquear a ligação.

---

## 6. Segurança, Pagamentos, Firestore, Rotas e Hardening

### 6.1. Segurança e Firestore (`server.ts` & `firestore.rules`)
- **Firestore (`mercadopago_buyers`)**: `firestore.rules` bloqueia leitura/escrita direta no cliente (`allow read, write: if false;`). Toda persistência acontece no backend via `firebase-admin` (com fallback automático para `buyersFallbackMap` em memória).
- **Validação (`validateParentFields`)**: `childName <= 60`, `praise <= 120`, `advice <= 120`, bloqueio de ofensas e prompt injection.
- **Tokens HMAC-SHA256 (`verifyEntitlementToken`)** & **Cookie `santa_parent_session`** (`HttpOnly`, `SameSite=None`, `Partitioned`).
- **Proteção Admin (`requireAdminToken`)**: comparação com `crypto.timingSafeEqual` via `x-admin-token` (armazenado apenas em `sessionStorage` no cliente).
- **Hardening Operacional**:
  - Limitadores de taxa por IP: `checkPayPixRateLimit` (`10 req/min`), `checkPayLinkRateLimit` (`12 req/min`), além de `checkReplyRateLimit` e `checkAudioRateLimit`.
  - Keep-alive automático a cada `4 minutos` (`fetch('http://127.0.0.1:${PORT}/api/health')` com `.unref()`).
  - `sendOperationalAlertViaResend`: envia alerta por e-mail para `OWNER_EMAIL` em falhas críticas de `tts-429`, `mercadopago-webhook` e `pix-create` (com cooldown de `10 minutos` por categoria).

### 6.2. Mapa Completo de Rotas Backend (`server.ts`)
| Método & Rota | Auth / Limite | Função |
| :--- | :--- | :--- |
| `GET /api/health` | Pública | Status das chaves Gemini (`keysConfigured`), `firestoreConnected`, **`ttsCallsToday`**, **`bankCount`**, **`bankMissing`** e modelo/voz padrão ativos. |
| `GET /api/pay/config` | Pública | Retorna `appUrl` resolvido e URLs Mercado Pago por plano. |
| `POST /api/pay/validate-token` | Token HMAC | Valida token de Link Mágico (`/?chamada=...`) ou Áudio (`/?audio=...`). |
| `POST /api/pay/create-link` | Pública + Rate limit (`12/min`) | Cria Payment Link dinâmico na API Mercado Pago (`/v3/paymentLinks`) ou retorna fallback. |
| `POST /api/pay/create-pix` | Pública + Rate limit (`10/min`) | Cria cobrança Pix transparente na API Mercado Pago (`/v3/payments` + QR Code), registra em `mercadopago_buyers` e alerta Resend em falha. |
| `GET /api/pay/status/:paymentId` | Pública | Consulta status de pagamento (Firestore/memória + API Mercado Pago) e emite token/magicLink quando pago. |
| `POST /api/pay/confirm` | Pública (`paymentId`) | Confirma pagamento na API Mercado Pago e/ou webhook, atualiza `mercadopago_buyers` e emite token HMAC. |
| `POST /api/webhooks/mercadopago` | Webhook Mercado Pago | Valida `x-signature` ou `x-signature`, registra pagamento, atualiza Firestore, conta `?ref=` e alerta Resend em falha. |
| `POST /api/parents/register` | Token HMAC | Cadastra responsável, define cookie `santa_parent_session` e enfileira digest. |
| `GET /api/parents/me` | Cookie `santa_parent_session` | Retorna perfil, indicações, créditos e magias salvas. |
| `POST /api/parents/save-magic` | Cookie + Token HMAC | Salva histórico de magia gerada no perfil do responsável. |
| `POST /api/parents/redeem-credit` | Cookie `santa_parent_session` | Consome 1 crédito (5 indicações pagas) e emite token `60s`. |
| `POST /api/santa/greeting` | Token HMAC | Gera 3 atos escalonados (`400ms`), com rotação por `callCount`, anti-repetição e fallback automático para disco/chime em `429`. |
| `POST /api/santa/farewell` | Token HMAC | Fallback sob demanda para áudio de despedida (inclui contingência `429`). |
| `POST /api/santa/reply` | Token HMAC + Rate limit | Stream NDJSON de transcrição + resposta curta + áudio `gemini-3.8-flash-lite-tts`. |
| `POST /api/santa/audio` | Token HMAC (`audio`) + Rate limit | Gera Áudio Mágico personalizado (`<= 165` chars) e `shareUrl`. |
| `POST /api/parent/magic-link` | Token HMAC | Gera Link Mágico `/?chamada=...&token=...` com `&ref=...`. |
| `GET /api/bank/names` | Pública | Retorna os 120 nomes de `TOP_NAMES`, disponibilidade `.wav`/`.mp3` em disco e contagem dos 9 clipes genéricos. |
| `GET /api/debug/status` | Pública / `x-admin-token` | Informa status do Modo Debug e (quando autenticado) variáveis de ambiente ausentes. |
| `POST /api/debug/unlock-all-plans` | `x-admin-token` / `?debug=true&adminToken=...` | Emite token HMAC de teste (`familia`, 1h) para pular checkout em qualquer domínio. |
| `GET /api/debug/tts`, `POST /api/debug/tts` | Dev / Debug | Testa banco em disco, cache e síntese Gemini TTS (`Algenib`, `Gacrux`, `Charon`, `Alnilam` ou `voice_*`). |
| `POST /api/admin/send-digest` | `Authorization: Bearer <SECRET>` | Dispara imediatamente o digest pendente via Resend. |
| `GET /api/admin/bank/list` | `x-admin-token` | Lista arquivos `.wav`/`.mp3` em `public/audio/bank/`. |
| `POST /api/admin/bank/generate` | `x-admin-token` | Pré-gera em lote (`maxPerDay`, padrão `90`, retomando após arquivos `> 500 bytes`) os **9 clipes genéricos + 120 nomes + `extraNames`** retornando `{ gerados, restantes, retomarAmanha }`. |
| `GET /api/admin/overview` | `x-admin-token` | Retorna pagamentos, pais, indicações/créditos e arquivos do banco. |
| `GET /api/admin/buyers` | `x-admin-token` | Lista compradores persistidos no Firestore (`mercadopago_buyers`) ou fallback em memória. |
| `GET /api/admin/buyers/:paymentId` | `x-admin-token` | Detalha comprador, submissão da criança e status do grant de chamada. |
| `GET /robots.txt`, `/sitemap.xml`, `/llms.txt` | Pública | Diretivas SEO/GEO aplicando `APP_URL` dinamicamente. |

### 6.3. Rotas Especiais de Frontend (`src/App.tsx`)
- `/`: Fluxo principal (`HomeScreen`, `ParentPanel`, `AudioMagicScreen`, `VideoCallScreen`, `IncomingCallScreen`, `MyMagics`), links `?chamada=...`, `?audio=...`, `?ref=...`, detecção de WebView com botão copiar link, e retorno `?pagamento=ok&id=...`.
- `/admin` (ou `/admin?token=...`): Renderiza `AdminScreen.tsx` com tabelas operacionais (incluindo Compradores Firestore `mercadopago_buyers`) e botão **Exportar CSV** sanitizado.
- `/debug-call`: Abre `VideoCallScreen` diretamente para diagnóstico local.
- `/debug-tts`: Diagnóstico rápido de Audio Bank vs TTS por nome.
- `DebugPanel.tsx` (engrenagem na Home): Simulador de Voz/Roteiro, grade interativa dos 120 nomes (`GET /api/bank/names`), campo `extraNames`, campo `ADMIN_TOKEN` (salvo em `sessionStorage`) e gerenciador do **Banco de Vozes (129 WAVs)**.

---

## 7. Stack e Comandos (`package.json`)

- **Frontend**: `react` (`^19.0.1`), `react-dom` (`^19.0.1`), `tailwindcss` (`^4.3.3`), `@tailwindcss/vite` (`^4.3.3`), `lucide-react` (`^0.546.0`), `motion` (`^12.23.24`), `wawa-lipsync` (`^0.0.2`).
- **Backend**: `express` (`^4.21.2`), `@google/genai` (`^3.6.1`), `firebase-admin` (`^14.5.1`), `dotenv` (`^17.2.3`).
- **Build / Tooling**: `vite` (`^8.3.0`), `@vitejs/plugin-react` (`^6.1.1`), `vite-plugin-pwa` (`^2.0.0`), `@happyalienai/vite-plugin-llm-spider` (`^0.3.0`), `tsx` (`^4.21.0`), `typescript` (`^7.0.2`).
- **Scripts**:
  - `npm run dev` (`tsx server.ts`)
  - `npm run build` (`vite build`)
  - `npm run start` (`NODE_ENV=production tsx server.ts`)
  - `npm run lint` (`tsc --noEmit`)
