#!/usr/bin/env node
/**
 * record-call-sync.mjs
 * ---------------------------------------------------------------------------
 * Grava automaticamente uma chamada real do(s) plano(s) informado(s) no
 * servidor local (http://localhost:3000) usando Playwright com recordVideo,
 * capturando o log cronometrado em milissegundos de:
 *   - cada troca de clipe do Papai Noel (hello / talking / listening / goodbye);
 *   - início/fim de cada áudio (greeting / bridge / reply / nudge / farewell);
 *   - início/fim da chamada.
 *
 * Saídas em ./test-recordings/:
 *   - chamada-<plano>.webm  (ex: chamada-15s.webm)
 *   - relatorio-sincronia.txt  (timeline em segundos + diagnóstico)
 *
 * Como o app emite os eventos (ver src/components/VideoCallScreen.tsx):
 *   console.log(`[SYNC] <tipo>|<detalhe>|rel=<ms>|t=<epoch ms>`)
 *
 * CUSTO ZERO DE IA (por padrão):
 *   - O teste roda APENAS o plano 15s com a criança padrão (Vinicius), cujo
 *     áudio já existe em public/audio/bank/ (ola_vinicius.wav + despedida_duendes.wav).
 *     O plano 15s NÃO usa bridge, então o servidor responde 100% do banco em disco
 *     (voiceSource="audio-bank"), sem nenhuma chamada de TTS (ElevenLabs/Gemini).
 *   - Planos 30s/60s/familia usam 1 TTS no bridge (gastam créditos). Só rode-os
 *     se você realmente quiser gravar a conversa ao vivo.
 *
 * Uso:
 *   node scripts/record-call-sync.mjs                 (só 15s — sem gastar créditos)
 *   TEST_PLANS=15s,30s node scripts/record-call-sync.mjs
 *   (ou) npm run test:calls
 *
 * Variáveis opcionais:
 *   TEST_BASE_URL        (default: http://localhost:3000)
 *   TEST_PLANS           (default: 15s)
 *   TEST_CHILD_NAME      (default: Vinicius  -> usa o áudio do banco em disco)
 *   TEST_STEP_TIMEOUT_MS (default: 30000  -> timeout de cada passo da UI)
 *   TEST_NAV_TIMEOUT_MS  (default: 45000  -> timeout de navegação/carregamento)
 * ---------------------------------------------------------------------------
 */
import {chromium} from 'playwright';
import fs from 'fs';
import path from 'path';
import {spawn, spawnSync} from 'child_process';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const BASE_URL = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const OUT_DIR = path.join(ROOT, 'test-recordings');
const RAW_DIR = path.join(OUT_DIR, '_raw');
const REPORT_PATH = path.join(OUT_DIR, 'relatorio-sincronia.txt');
const RUN_LOG = path.join(OUT_DIR, '_run.log');
fs.mkdirSync(OUT_DIR, {recursive: true});
fs.mkdirSync(RAW_DIR, {recursive: true});
const CHILD_NAME = process.env.TEST_CHILD_NAME || 'Vinicius';
const FAREWELL_TYPE = 'duendes';
const VIDEO_SIZE = {width: 720, height: 1280};
const PLAN_DURATIONS = {'15s': 15, '30s': 30, '60s': 60};

// Timeouts enxutos: evitam travar a máquina quando algo dá errado (default antes = 90s).
const STEP_TIMEOUT_MS = Math.max(5000, Number(process.env.TEST_STEP_TIMEOUT_MS) || 30000);
const NAV_TIMEOUT_MS = Math.max(5000, Number(process.env.TEST_NAV_TIMEOUT_MS) || 45000);
const SERVER_BOOT_TIMEOUT_MS = Math.max(
  10000,
  Number(process.env.TEST_SERVER_BOOT_TIMEOUT_MS) || 60000
);
// Margem extra após a duração nominal do plano para detectar o `call-end`.
const CALL_SAFETY_MS = Math.max(5000, Number(process.env.TEST_CALL_SAFETY_MS) || 15000);
// Quanto esperar pelo 1º áudio (saudação) após a chamada ficar ativa (TTS lento no bridge).
const FIRST_AUDIO_TIMEOUT_MS = Math.max(
  3000,
  Number(process.env.TEST_FIRST_AUDIO_TIMEOUT_MS) || 15000
);

const PLAN_IDS = (process.env.TEST_PLANS
  ? process.env.TEST_PLANS.split(',')
  : ['15s'])
  .map((id) => id.trim())
  .filter((id) => id in PLAN_DURATIONS);
const PLANS = PLAN_IDS.map((planId) => ({planId, durationSeconds: PLAN_DURATIONS[planId]}));

// Limiares de diagnóstico (ms)
const SILENCE_GAP_ALERT_MS = 600; // buraco de silêncio entre falas
const MOUTH_NO_SOUND_ALERT_MS = 350; // boca mexendo sem som
const CLIP_CUT_TOLERANCE_MS = 150; // tolerância para "corte durante áudio"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(RUN_LOG, line);
  } catch {
    // Ignore file log failures
  }
  try {
    process.stdout.write(line);
  } catch {
    // In some sandboxes stdout is not a TTY and writing throws; file log ainda cobre.
  }
}

async function isServerUp() {
  try {
    const res = await fetch(`${BASE_URL}/api/health`, {signal: AbortSignal.timeout(2500)});
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForServerUp(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isServerUp()) return true;
    await sleep(1000);
  }
  return false;
}

function startDevServer() {
  log('[server] Subindo `npm run dev` (tsx server.ts)...');
  const child = spawn('npm', ['run', 'dev'], {
    cwd: ROOT,
    shell: true,
    env: {...process.env, FORCE_COLOR: '0'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  return child;
}

/**
 * Encerra o servidor E toda a sua árvore de processos (npm -> tsx -> node).
 * No Windows, `child.kill()` mata apenas o shell e deixa os filhos vivos, o que
 * deixava o servidor preso na porta 3000 e travava o fim do teste (o pipe do
 * filho mantinha o event loop do Node vivo). Aqui usamos `taskkill /T /F`.
 */
function killProcessTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
    } else if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    // Ignore kill failures
  }
  // Fecha os pipes para o event loop do Node não ficar preso no filho.
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
  } catch {
    // Ignore
  }
}

async function getDebugToken() {
  const res = await fetch(`${BASE_URL}/api/debug/unlock-all-plans`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
  });
  if (!res.ok) {
    throw new Error(`/api/debug/unlock-all-plans falhou com HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error('Token de debug não retornado pelo servidor.');
  return data.token;
}

function buildDebugUrl(planId, token) {
  return `${BASE_URL}/?chamada=true&plano=${planId}&token=${encodeURIComponent(token)}`;
}

function parseSyncLine(text) {
  const m = /\[SYNC\]\s+([^|]+)\|([^|]*)\|rel=(-?\d+)\|t=(\d+)/.exec(text);
  if (!m) return null;
  return {type: m[1].trim(), detail: m[2], rel: Number(m[3]), t: Number(m[4])};
}

async function listTestIds(page) {
  try {
    return await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid]')).map((e) =>
        e.getAttribute('data-testid')
      )
    );
  } catch {
    return [];
  }
}

/**
 * Snapshot leve do estado da página (testids + texto visível) para diagnóstico
 * quando um passo estoura o timeout (ex.: tela travada em "Validando pagamento").
 */
async function pageSnapshot(page) {
  try {
    return await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('[data-testid]')).map((e) =>
        e.getAttribute('data-testid')
      );
      const text = (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 180);
      return {ids, text};
    });
  } catch (err) {
    return {ids: [], text: `(snapshot falhou: ${err instanceof Error ? err.message : String(err)})`};
  }
}

/**
 * Espera até que pelo menos um dos data-testid informados esteja presente no DOM.
 * Mais robusto que waitForSelector neste ambiente (poll do DOM direto).
 * Em caso de timeout, loga um snapshot da página para facilitar o diagnóstico.
 */
async function waitForTestIds(page, wanted, timeoutMs, label = '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const present = await listTestIds(page);
    const hit = wanted.find((w) => present.includes(w));
    if (hit) return hit;
    await sleep(300);
  }
  const snap = await pageSnapshot(page);
  log(
    `  ! Timeout (${timeoutMs}ms) aguardando [${wanted.join(', ')}]${
      label ? ` (${label})` : ''
    }. ids=${JSON.stringify(snap.ids)} texto="${snap.text}"`
  );
  return null;
}

/**
 * Garante que a chamada ficou ATIVA (data-call-active=true). Se a tela de toque
 * ainda estiver no ar, toca em "Atender" novamente — torna o teste robusto a um
 * tap que não pegou (evita falso negativo quando o app/TTS ainda carregam).
 */
async function waitForCallActive(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const active = await page
      .evaluate(() => {
        const el = document.querySelector('[data-testid="call-screen"]');
        return Boolean(el) && el.getAttribute('data-call-active') === 'true';
      })
      .catch(() => false);
    if (active) return true;
    const accept = await page.$('[data-testid="accept-call"]').catch(() => null);
    if (accept) await accept.click().catch(() => undefined);
    await sleep(300);
  }
  return false;
}

/** Espera o primeiro `audio-start` (saudação) aparecer no log de sincronia do app. */
async function waitForFirstAudio(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hasAudio = await page
      .evaluate(
        () =>
          Array.isArray(window.__SANTA_SYNC_LOG__) &&
          window.__SANTA_SYNC_LOG__.some((e) => e.type === 'audio-start')
      )
      .catch(() => false);
    if (hasAudio) return true;
    await sleep(300);
  }
  return false;
}

async function runCall(browser, plan, token) {
  const pendingConfig = {
    planId: plan.planId,
    childName: CHILD_NAME,
    childAge: '7',
    praise: 'Você foi muito corajoso e ajudou bastante em casa esta semana.',
    advice: 'Continue sendo gentil e escovando os dentes todos os dias.',
    farewellType: FAREWELL_TYPE,
    parentEmail: 'teste@noelchama.com.br',
  };

  const context = await browser.newContext({
    recordVideo: {dir: RAW_DIR, size: VIDEO_SIZE},
    viewport: VIDEO_SIZE,
    permissions: ['camera', 'microphone'],
    ignoreHTTPSErrors: true,
  });
  context.setDefaultTimeout(STEP_TIMEOUT_MS);
  context.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

  await context.addInitScript((cfg) => {
    try {
      sessionStorage.setItem('santa_pending_checkout', JSON.stringify({config: cfg}));
    } catch {
      // Ignore storage errors
    }
  }, pendingConfig);

  const page = await context.newPage();
  const events = [];
  const warnings = [];
  page.on('console', (msg) => {
    const text = msg.text();
    const parsed = parseSyncLine(text);
    if (parsed) events.push(parsed);
    if (msg.type() === 'error') warnings.push(text);
  });
  page.on('pageerror', (err) => warnings.push(`pageerror: ${err.message}`));

  const url = buildDebugUrl(plan.planId, token);
  const target = path.join(OUT_DIR, `chamada-${plan.planId}.webm`);
  let ended = false;

  try {
    log(`  → Abrindo ${url}`);
    await page.goto(url, {waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS});

    // A tela de preparação pode auto-avancar para o toque após 5s (ou o cold-start
    // do Vite dev pode atrasar o render). Aceita qualquer uma das duas ordens.
    log('  → Aguardando tela de preparação ("Passe o celular para a criança")...');
    const prepHit = await waitForTestIds(
      page,
      ['preparation-screen', 'accept-call'],
      STEP_TIMEOUT_MS,
      'tela de preparação'
    );
    if (!prepHit) {
      throw new Error(
        'A página não chegou à tela de preparação (possível trava em "Validando pagamento").'
      );
    }
    const acceptNow = await page.$('[data-testid="accept-now"]');
    if (acceptNow) {
      await acceptNow.click().catch(() => undefined);
    }

    log('  → Aguardando toque (chamada recebida)...');
    const acceptHit = await waitForTestIds(
      page,
      ['accept-call'],
      STEP_TIMEOUT_MS,
      'botão Atender (accept-call)'
    );
    if (!acceptHit) {
      throw new Error('O botão "Atender" não apareceu a tempo.');
    }

    log('  → Entrando na chamada ao vivo (gravando)...');
    await page
      .click('[data-testid="accept-call"]', {timeout: STEP_TIMEOUT_MS})
      .catch(() => undefined);
    // Garante que a chamada ficou realmente ativa (re-toca em "Atender" se o 1º tap
    // não pegar). Evita falso negativo quando o app/TTS ainda estão carregando.
    const becameActive = await waitForCallActive(page, STEP_TIMEOUT_MS);
    if (!becameActive) {
      throw new Error('A chamada não ficou ativa (data-call-active != true) após atender.');
    }
    // Confirma que o primeiro áudio (saudação) começou; se não, loga snapshot.
    const greetingStarted = await waitForFirstAudio(page, FIRST_AUDIO_TIMEOUT_MS);
    if (!greetingStarted) {
      log('  ! Nenhum áudio iniciou após atender (possível trava na preparação da saudação).');
    }

    // Espera a chamada terminar (call-end) ou estourar o timeout de segurança enxuto.
    const deadline = Date.now() + plan.durationSeconds * 1000 + CALL_SAFETY_MS;
    while (Date.now() < deadline) {
      if (events.some((e) => e.type === 'call-end')) {
        ended = true;
        break;
      }
      await sleep(250);
    }
    if (!ended) {
      log(`  ! Plano ${plan.planId}: sem evento call-end dentro do tempo de segurança.`);
    }
    // Pequena espera para o frame final ("Feliz Natal!") entrar no vídeo.
    await sleep(1500);
  } finally {
    // Sempre salva o vídeo (mesmo em erro) e fecha o contexto para não deixar processos presos.
    const video = page.video();
    try {
      await page.close();
    } catch {
      // Ignore close errors
    }
    try {
      if (video) await video.saveAs(target);
    } catch (err) {
      warnings.push(`Falha ao salvar vídeo: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await context.close();
    } catch {
      // Ignore close errors
    }
  }

  log(
    `  ✓ Plano ${plan.planId}: ${events.length} eventos de sincronia, ` +
      `${ended ? 'encerrou normalmente' : 'TIMEOUT (sem call-end)'}.`
  );

  return {
    plan,
    events,
    warnings,
    videoPath: path.relative(ROOT, target).split(path.sep).join('/'),
    ended,
  };
}


const sec = (ms) => (Math.max(0, ms) / 1000).toFixed(2);

/**
 * Analisa a lista de eventos [SYNC] e devolve uma timeline + diagnóstico.
 * Tempos são relativos ao evento `call-start` (rel=0).
 */
function analyze(events) {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const startEvent = sorted.find((e) => e.type === 'call-start');
  const originT = startEvent ? startEvent.t : sorted[0]?.t ?? Date.now();
  const rel = (t) => t - originT;
  const lastT = sorted.length ? sorted[sorted.length - 1].t : originT;

  // --- Segmentos de áudio (start -> end por rótulo) ---
  const audioSegments = [];
  let openAudio = null;
  for (const e of sorted) {
    if (e.type === 'audio-start') {
      const [label, declared] = e.detail.split(':');
      openAudio = {label, startT: e.t, declaredMs: Number(declared) || 0};
    } else if (e.type === 'audio-end') {
      if (openAudio) {
        openAudio.endT = e.t;
        openAudio.durationMs = e.t - openAudio.startT;
        audioSegments.push(openAudio);
        openAudio = null;
      }
    }
  }
  if (openAudio) {
    openAudio.endT = lastT;
    openAudio.durationMs = lastT - openAudio.startT;
    audioSegments.push(openAudio);
  }

  // --- Timeline de clipes ---
  const clips = [];
  for (const e of sorted) {
    if (e.type !== 'clip') continue;
    if (clips.length && clips[clips.length - 1].state === e.detail) continue;
    clips.push({state: e.detail, startT: e.t});
  }
  const callEnd = sorted.find((e) => e.type === 'call-end');
  // BUGFIX: cada clipe termina quando o PRÓXIMO clipe começa (antes só o último
  // recebia endT, o que esticava clipes 'talking' até o fim da chamada e gerava
  // falsos positivos de "boca mexendo sem som").
  const clipsEndT = callEnd ? callEnd.t : lastT;
  for (let i = 0; i < clips.length; i += 1) {
    clips[i].endT = i + 1 < clips.length ? clips[i + 1].startT : clipsEndT;
  }
  for (const c of clips) {
    c.durationMs = c.endT - c.startT;
  }

  // --- Buracos de silêncio entre falas consecutivas ---
  // O app usa o clipe 'listening' como PAUSA INTENCIONAL (janela de resposta da
  // criança — ver listeningIdleCapMs / ACT_GAP_MS no VideoCallScreen). Portanto um
  // buraco só é uma FALHA na parte que NÃO está coberta por um clipe 'listening'.
  const listeningClips = clips
    .filter((c) => c.state === 'listening')
    .sort((a, b) => a.startT - b.startT);
  const coveredByListening = (fromT, toT) => {
    let covered = 0;
    let cursor = fromT;
    for (const c of listeningClips) {
      if (c.endT <= cursor || c.startT >= toT) continue;
      const s = Math.max(cursor, c.startT);
      const e = Math.min(toT, c.endT);
      if (e > s) covered += e - s;
      cursor = Math.max(cursor, c.endT);
    }
    return covered;
  };
  const gaps = [];
  for (let i = 1; i < audioSegments.length; i += 1) {
    const prev = audioSegments[i - 1];
    const cur = audioSegments[i];
    const fromT = prev.endT ?? cur.startT;
    const toT = cur.startT;
    const gapMs = toT - fromT;
    if (gapMs <= SILENCE_GAP_ALERT_MS) continue;
    const intentionalMs = coveredByListening(fromT, toT);
    gaps.push({
      fromT,
      toT,
      gapMs,
      intentionalMs,
      unintendedMs: Math.max(0, gapMs - intentionalMs),
    });
  }

  // --- Boca mexendo sem som: clipe 'talking' fora de cobertura de áudio ---
  const talkingIntervals = clips.filter((c) => c.state === 'talking');
  const mouthNoSound = [];
  for (const ti of talkingIntervals) {
    const end = ti.endT ?? lastT;
    let cursor = ti.startT;
    const covers = audioSegments
      .filter((a) => (a.endT ?? lastT) > cursor && a.startT < end)
      .sort((a, b) => a.startT - b.startT);
    for (const a of covers) {
      if (a.startT > cursor) {
        mouthNoSound.push({fromT: cursor, toT: a.startT, ms: a.startT - cursor});
      }
      cursor = Math.max(cursor, a.endT ?? cursor);
    }
    if (end > cursor) {
      mouthNoSound.push({fromT: cursor, toT: end, ms: end - cursor});
    }
  }
  const relevantMouthNoSound = mouthNoSound.filter((m) => m.ms > MOUTH_NO_SOUND_ALERT_MS);

  // --- Cortes bruscos: troca de clipe (para algo != 'talking') no meio de um áudio ---
  const abruptCuts = [];
  for (let i = 1; i < clips.length; i += 1) {
    const prev = clips[i - 1];
    const cur = clips[i];
    const playing = audioSegments.find(
      (a) => (a.endT ?? lastT) - CLIP_CUT_TOLERANCE_MS > cur.startT && a.startT <= cur.startT
    );
    if (playing && cur.state !== 'talking') {
      abruptCuts.push({atT: cur.startT, from: prev.state, to: cur.state, audio: playing.label});
    }
  }

  const totalCallMs = callEnd ? callEnd.t - originT : lastT - originT;

  return {
    sorted,
    originT,
    lastT,
    rel,
    audioSegments,
    clips,
    gaps,
    mouthNoSound: relevantMouthNoSound,
    abruptCuts,
    callEndT: callEnd ? callEnd.t : null,
    totalCallMs,
  };
}


function renderTimeline(a) {
  const lines = [];
  lines.push('  TEMPO(s) | EVENTO       | DETALHE');
  lines.push('  ---------+--------------+------------------------------------------');
  for (const e of a.sorted) {
    const t = sec(a.rel(e.t));
    const type = e.type.padEnd(12, ' ');
    lines.push(`  ${t.padStart(8, ' ')} | ${type} | ${e.detail}`);
  }
  return lines.join('\n');
}

function renderDiagnosis(plan, a, videoPath, warnings) {
  const out = [];
  out.push(`PLANO ${plan.planId} (duração alvo ${plan.durationSeconds}s) — vídeo: ${videoPath}`);
  out.push(`Duração total gravada: ${sec(a.totalCallMs)}s`);
  out.push('');
  out.push('  ÁUDIOS (segundos):');
  if (a.audioSegments.length === 0) {
    out.push('    (nenhum áudio detectado)');
  } else {
    for (const seg of a.audioSegments) {
      out.push(
        `    - ${seg.label.padEnd(9, ' ')} início=${sec(seg.startT - a.originT)}s  ` +
          `fim=${sec((seg.endT ?? a.lastT) - a.originT)}s  ` +
          `duração=${sec(seg.durationMs)}s (declarado=${sec(seg.declaredMs)}s)`
      );
    }
  }
  out.push('');
  out.push('  CLIPES DE VÍDEO (segundos):');
  if (a.clips.length === 0) {
    out.push('    (nenhuma troca de clipe detectada)');
  } else {
    for (const c of a.clips) {
      out.push(
        `    - ${c.state.padEnd(9, ' ')} entra=${sec(c.startT - a.originT)}s  ` +
          `sai=${sec((c.endT ?? a.lastT) - a.originT)}s  duração=${sec(c.durationMs)}s`
      );
    }
  }
  out.push('');
  out.push('  DIAGNÓSTICO:');

  const unintendedGaps = a.gaps.filter((g) => g.unintendedMs > SILENCE_GAP_ALERT_MS);
  const intentionalGaps = a.gaps.filter((g) => g.unintendedMs <= SILENCE_GAP_ALERT_MS);
  if (unintendedGaps.length === 0) {
    out.push('    [OK] Sem buracos de silêncio NÃO intencionais entre falas (>0,6s).');
  } else {
    out.push(`    [ATENCAO] ${unintendedGaps.length} buraco(s) de silêncio NÃO intencional(is):`);
    for (const g of unintendedGaps) {
      out.push(
        `       - ${sec(g.fromT - a.originT)}s -> ${sec(g.toT - a.originT)}s ` +
          `(${sec(g.gapMs)}s no total, ${sec(g.unintendedMs)}s fora de escuta)`
      );
    }
  }
  for (const g of intentionalGaps) {
    out.push(
      `    [OK] Pausa de escuta intencional (clipe 'listening'): ` +
        `${sec(g.fromT - a.originT)}s -> ${sec(g.toT - a.originT)}s (${sec(g.intentionalMs)}s).`
    );
  }

  if (a.mouthNoSound.length === 0) {
    out.push('    [OK] Sem boca mexendo sem som (>0,35s).');
  } else {
    out.push(`    [ATENCAO] Boca mexendo sem som em ${a.mouthNoSound.length} trecho(s):`);
    for (const m of a.mouthNoSound) {
      out.push(
        `       - ${sec(m.fromT - a.originT)}s -> ${sec(m.toT - a.originT)}s (${sec(m.ms)}s)`
      );
    }
  }

  if (a.abruptCuts.length === 0) {
    out.push('    [OK] Sem corte brusco de clipe durante áudio.');
  } else {
    out.push(`    [ATENCAO] ${a.abruptCuts.length} corte(s) brusco(s) de clipe durante áudio:`);
    for (const c of a.abruptCuts) {
      out.push(
        `       - ${sec(c.atT - a.originT)}s: ${c.from} -> ${c.to} (durante áudio "${c.audio}")`
      );
    }
  }

  if (warnings.length) {
    out.push('');
    out.push(`  AVISOS DO CONSOLE (${warnings.length}):`);
    for (const w of warnings.slice(0, 8)) {
      out.push(`    ! ${w.slice(0, 200)}`);
    }
  }
  return out.join('\n');
}


function buildReport(results) {
  const header = [
    '===============================================================',
    ' RELATORIO DE SINCRONIA - CHAMADAS DE TESTE (Playwright)',
    '===============================================================',
    `Gerado em: ${new Date().toISOString()}`,
    `Servidor: ${BASE_URL}`,
    `Crianca de teste: ${CHILD_NAME}`,
    `Formato dos videos: WebM ${VIDEO_SIZE.width}x${VIDEO_SIZE.height}`,
    '',
    'Cada evento [SYNC] e emitido pelo app (console + window.__SANTA_SYNC_LOG__).',
    'O campo "rel" e o tempo em ms desde o inicio da chamada (evento call-start).',
    '',
  ].join('\n');

  const blocks = results.map((r) => {
    const a = analyze(r.events);
    const block = [];
    block.push('');
    block.push('###############################################################');
    block.push(`# RELATORIO - PLANO ${r.plan.planId}`);
    block.push('###############################################################');
    block.push('');
    block.push('---- TIMELINE COMPLETA (segundos) ----');
    block.push(renderTimeline(a));
    block.push('');
    block.push('---- ANALISE / DIAGNOSTICO ----');
    block.push(renderDiagnosis(r.plan, a, r.videoPath, r.warnings));
    return block.join('\n');
  });

  const footer = [
    '',
    '===============================================================',
    ' FIM DO RELATORIO',
    '===============================================================',
    '',
  ].join('\n');

  return [header, ...blocks, footer].join('\n');
}

function printSummary(results) {
  log('');
  log('===============================================================');
  log(' RESUMO DOS DIAGNOSTICOS');
  log('===============================================================');
  for (const r of results) {
    const a = analyze(r.events);
    const unintendedGaps = a.gaps.filter((g) => g.unintendedMs > SILENCE_GAP_ALERT_MS);
    const okGap = unintendedGaps.length === 0;
    const okMouth = a.mouthNoSound.length === 0;
    const okCut = a.abruptCuts.length === 0;
    log(
      `- Plano ${r.plan.planId}: ${a.audioSegments.length} audio(s), ${a.clips.length} clipe(s) | ` +
        `silencio:${okGap ? 'OK' : `${unintendedGaps.length}x`} | ` +
        `boca-sem-som:${okMouth ? 'OK' : `${a.mouthNoSound.length}x`} | ` +
        `cortes:${okCut ? 'OK' : `${a.abruptCuts.length}x`}`
    );
  }
}

async function launchBrowser() {
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--no-sandbox',
    '--disable-dev-shm-usage',
  ];
  const attempts = [];
  if (process.env.PW_CHANNEL) attempts.push({channel: process.env.PW_CHANNEL});
  attempts.push({}); // chromium embutido do Playwright (se baixado)
  attempts.push({channel: 'chrome'}); // Chrome do sistema
  attempts.push({channel: 'msedge'}); // Edge do sistema
  let lastErr = null;
  for (const extra of attempts) {
    const label = extra.channel ? `canal ${extra.channel}` : 'chromium embutido';
    try {
      const browser = await chromium.launch({headless: true, args, ...extra});
      log(`[browser] Playwright iniciado (${label}).`);
      return browser;
    } catch (err) {
      lastErr = err;
      const firstLine = String(err && err.message ? err.message : err).split('\n')[0];
      log(`[browser] Falha ao iniciar ${label}: ${firstLine}`);
    }
  }
  throw lastErr || new Error('Nenhum navegador Playwright disponível.');
}

async function main() {
  fs.mkdirSync(OUT_DIR, {recursive: true});
  fs.mkdirSync(RAW_DIR, {recursive: true});

  let serverProc = null;
  if (await isServerUp()) {
    log(`[server] Servidor ja esta no ar em ${BASE_URL}`);
  } else {
    serverProc = startDevServer();
    const up = await waitForServerUp(SERVER_BOOT_TIMEOUT_MS);
    if (!up) {
      log(`[erro] O servidor nao subiu em ${BASE_URL} a tempo.`);
      killProcessTree(serverProc);
      process.exitCode = 1;
      return;
    }
    log(`[server] Servidor no ar em ${BASE_URL}`);
  }

  let token;
  try {
    token = await getDebugToken();
  } catch (err) {
    log(`[erro] ${err instanceof Error ? err.message : String(err)}`);
    killProcessTree(serverProc);
    process.exitCode = 1;
    return;
  }
  log('[auth] Token de debug (Modo Teste) obtido com sucesso.');

  const browser = await launchBrowser();

  // Warm-up: a primeira navegação dispara o transform do Vite dev (cold start),
  // evitando que a primeira chamada estoure o timeout esperando o bundle.
  try {
    const warm = await browser.newPage();
    await warm.goto(BASE_URL, {waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS});
    await sleep(1500);
    await warm.close();
    log('[warmup] Página inicial carregada (Vite dev aquecido).');
  } catch (err) {
    log(`[warmup] Falha no warm-up: ${err instanceof Error ? err.message : String(err)}`);
  }

  log(
    `[planos] Gravando: ${PLANS.map((p) => p.planId).join(', ')} ` +
      `| criança=${CHILD_NAME} | despedida=${FAREWELL_TYPE} ` +
      `| ${
        PLANS.every((p) => p.planId === '15s')
          ? 'BANK-ONLY (0 créditos de TTS)'
          : 'ATENÇÃO: planos 30s/60s usam TTS no bridge (gastam créditos)'
      }`
  );

  const results = [];
  try {
    for (const plan of PLANS) {
      log('');
      log('============================================================');
      log(`Gravando chamada do plano ${plan.planId}...`);
      log('============================================================');
      try {
        const result = await runCall(browser, plan, token);
        results.push(result);
      } catch (err) {
        log(`[erro] Plano ${plan.planId} falhou: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await browser.close();
  }

  fs.writeFileSync(REPORT_PATH, buildReport(results), 'utf8');
  printSummary(results);
  log('');
  log(`Relatorio: ${path.relative(ROOT, REPORT_PATH).split(path.sep).join('/')}`);
  log(
    `Videos em: ${path.relative(ROOT, OUT_DIR).split(path.sep).join('/')}/chamada-{${PLANS.map(
      (p) => p.planId
    ).join(',')}}.webm`
  );

  try {
    fs.rmSync(RAW_DIR, {recursive: true, force: true});
  } catch {
    // Ignore cleanup errors
  }

  if (serverProc) {
    log('[server] Encerrando o servidor iniciado pelo teste...');
    killProcessTree(serverProc);
    serverProc = null;
    // Rede de segurança: se algum handle do servidor ainda segurar o event loop,
    // força a saída após 5s (o relatório já foi gravado de forma síncrona).
    const forceExit = setTimeout(() => {
      log('[server] Forcando encerramento do processo de teste.');
      process.exit(process.exitCode || 0);
    }, 5000);
    forceExit.unref();
  }
}

main().catch((err) => {
  log(`[erro] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});

