import 'dotenv/config';
import crypto from 'crypto';
import zlib from 'zlib';
import express, {type Request, type Response} from 'express';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {GoogleGenAI, Type} from '@google/genai';
import * as admin from 'firebase-admin';
import {getFirestore, type Firestore} from 'firebase-admin/firestore';
import {BlobNotFoundError, head, put} from '@vercel/blob';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

const GEMINI_TEXT_MODEL = 'gemini-2.5-flash';
// TTS: ElevenLabs é o motor principal (substitui o Gemini TTS, que estourava 429 / 10 RPD).
// O Gemini continua sendo usado apenas para geração de TEXTO e transcrição.
const DEFAULT_ELEVENLABS_VOICE_ID = 'YEtVBnRIO6CEG5zOfpoy';
const DEFAULT_ELEVENLABS_MODEL = 'eleven_v4';
const DEFAULT_ELEVENLABS_FALLBACK_MODEL = 'eleven_flash_v2_5';
const ACCEPTED_TTS_MODELS = [
  'eleven_v4',
  'eleven_flash_v2_5',
  'eleven_turbo_v2_5',
  'eleven_multilingual_v2',
] as const;
const ELEVENLABS_VOICE_ID_REGEX = /^[A-Za-z0-9]{15,32}$/;
const ELEVENLABS_OUTPUT_FORMAT = 'pcm_24000';
const TEXT_GENERATION_TIMEOUT_MS = 4500;
const TRANSCRIPTION_TIMEOUT_MS = 4000;
const TTS_GENERATION_TIMEOUT_MS = 14000;
const TTS_FALLBACK_GENERATION_TIMEOUT_MS = 9000;
// TTS do bridge (Ato 2): timeout curto de 4s com fallback IMEDIATO para
// /audio/bank/ponte_generica.wav, para a conversa nunca travar esperando a ElevenLabs.
const BRIDGE_TTS_TIMEOUT_MS = 4000;

function resolveSantaTtsModel(requestedModel?: string): string {
  const candidate = (
    requestedModel ||
    process.env.ELEVENLABS_MODEL ||
    DEFAULT_ELEVENLABS_MODEL
  ).trim();
  if ((ACCEPTED_TTS_MODELS as readonly string[]).includes(candidate)) {
    return candidate;
  }
  return DEFAULT_ELEVENLABS_MODEL;
}

function resolveSantaTtsFallbackModel(primaryModel: string): string | null {
  const candidate = (
    process.env.ELEVENLABS_FALLBACK_MODEL || DEFAULT_ELEVENLABS_FALLBACK_MODEL
  ).trim();
  if (candidate && candidate !== primaryModel && (ACCEPTED_TTS_MODELS as readonly string[]).includes(candidate)) {
    return candidate;
  }
  return primaryModel === DEFAULT_ELEVENLABS_FALLBACK_MODEL ? null : DEFAULT_ELEVENLABS_FALLBACK_MODEL;
}

type PlanId = '15s' | '30s' | '60s' | 'familia' | 'audio' | 'recado' | 'zueira';
type FarewellType = 'mamae' | 'duendes' | 'renas' | 'carta';
type CustomAudioMode = 'recado' | 'zueira';

interface CachedGreeting {
  greetingText: string;
  greetingAudioBase64: string | null;
  greetingAudioMimeType: string | null;
  bridgeText: string;
  bridgeAudioBase64: string | null;
  bridgeAudioMimeType: string | null;
  bridgeUseBrowserFallback: boolean;
  bridgeVoiceSource: string;
  farewellText: string;
  farewellAudioBase64: string | null;
  farewellAudioMimeType: string | null;
  farewellUseBrowserFallback: boolean;
  farewellVoiceSource: string;
  useBrowserFallback: boolean;
  voiceSource: string;
  ttsError: string | null;
  unsupportedFieldError?: string | null;
  callCount?: number;
  farewellType?: FarewellType;
}

interface CachedBridge {
  bridgeText: string;
  bridgeAudioBase64: string | null;
  bridgeAudioMimeType: string | null;
  useBrowserFallback: boolean;
  voiceSource: string;
}

interface CachedFarewell {
  farewellText: string;
  farewellAudioBase64: string | null;
  farewellAudioMimeType: string | null;
  useBrowserFallback: boolean;
  voiceSource: string;
  ttsError: string | null;
}

interface CachedAudioMagic {
  audioText: string;
  audioBase64: string;
  audioMimeType: string;
  voiceSource: string;
}

const MAX_CACHE_ENTRIES = 100;
const FAREWELL_TYPES_ORDER: readonly FarewellType[] = ['duendes', 'mamae', 'renas', 'carta'];
const greetingCache = new Map<string, CachedGreeting>();
const bridgeCache = new Map<string, CachedBridge>();
const farewellCache = new Map<string, CachedFarewell>();
const audioMagicCache = new Map<string, CachedAudioMagic>();
const audioBank = new Map<string, {audioBase64: string; audioMimeType: string; text: string}>();
const childCallCounters = new Map<string, number>();
const lastChildCallScripts = new Map<
  string,
  {greetingText: string; bridgeText: string; farewellText: string}
>();

// Chave HMAC DETERMINÍSTICA: idêntica em todas as instâncias serverless (Vercel).
// Sem env de segredo, deriva via SHA-256 de MERCADOPAGO_WEBHOOK_SECRET ||
// ELEVENLABS_API_KEY || seed fixo. Nenhum link mágico invalida entre instâncias.
const FALLBACK_SECRET_SEED = 'noelchama-fallback-secret-2026';
function deriveDeterministicHmacSecret(): string {
  const seed =
    (process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim() ||
    (process.env.ELEVENLABS_API_KEY || '').trim() ||
    FALLBACK_SECRET_SEED;
  return crypto.createHash('sha256').update(seed).digest('hex');
}
const DETERMINISTIC_HMAC_SECRET = deriveDeterministicHmacSecret();
// Recado Mágico e Noel Zueira continuam válidos até 06/01/2027 (fim do horário de Brasília).
const CUSTOM_AUDIO_LINK_VALID_UNTIL_MS = Date.parse('2027-01-06T23:59:59-03:00');
function isCustomAudioPlan(plan: string | undefined): boolean {
  return plan === 'recado' || plan === 'zueira';
}
function getHmacSecret(): string {
  const envSecret = (
    process.env.ENTITLEMENT_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.SECRET ||
    ''
  ).trim();
  return envSecret || DETERMINISTIC_HMAC_SECRET;
}

interface EntitlementPayload {
  pid: string;
  plan: PlanId;
  planId?: PlanId;
  childName?: string;
  paid?: boolean;
  iat: number;
  exp: number;
  expiresAt?: number;
  debugAllPlans?: boolean;
  ref?: string;
  adultTermsAccepted?: boolean;
  adultTermsAcceptedAt?: string;
  adultTermsAcceptedIp?: string;
  /** Momento agendado da entrega em epoch ms (UTC). Se definido, o link só fica válido a partir deste momento. */
  releaseAt?: number | null;
}

interface PaidPaymentRecord {
  paymentId: string;
  planId: PlanId;
  status: string;
  value?: number;
  customerEmail?: string;
  customerName?: string;
  ref?: string;
  verifiedAt: string;
  source: 'webhook' | 'api' | 'both';
  token: string;
  /** Momento agendado da entrega em epoch ms (UTC). Se definido, o link só fica válido a partir deste momento. */
  releaseAt?: number | null;
}

interface SavedMagicRecord {
  id: string;
  type: 'audio' | 'video';
  childName: string;
  planId: PlanId;
  shareUrl: string;
  token: string;
  createdAt: string;
}

interface ParentAccount {
  parentId: string;
  name: string;
  phone: string;
  email: string;
  createdAt: string;
  updatedAt: string;
  creditsRedeemed: number;
  magics: SavedMagicRecord[];
}

interface DigestEntry {
  parentId: string;
  name: string;
  phone: string;
  email: string;
  planId?: string;
  paymentId?: string;
  registeredAt: string;
}

const paidPayments = new Map<string, PaidPaymentRecord>();
const parentsMap = new Map<string, ParentAccount>();
const parentEmailIndex = new Map<string, string>();
const creditedPaymentsByRef = new Map<string, Set<string>>();
// PIDs (pagamentos) liberados antecipadamente pelo responsável autenticado.
const earlyReleasedPaymentIds = new Set<string>();
const pendingDigestEntries: DigestEntry[] = [];
let digestTimerStarted = false;

const PLAN_PRICES_BRL: Record<PlanId, {name: string; value: number}> = {
  audio: {name: 'Áudio Mágico (Só Áudio)', value: 4.9},
  '15s': {name: 'Chamada Rápida (15s)', value: 9.9},
  '30s': {name: 'Chamada Especial (30s)', value: 19.9},
  '60s': {name: 'Conversa Mágica (60s)', value: 29.9},
  familia: {name: 'Passe Família Ilimitado', value: 39.9},
  // Extensões de áudio (modos isolados, sem alterar os planos de videochamada)
  recado: {name: 'Recado Mágico + Cartão (Áudio)', value: 9.9},
  zueira: {name: 'Noel Zueira / Sarrista (Áudio)', value: 9.9},
};

const PLAN_CHAR_LIMITS: Record<
  PlanId,
  {greeting: number; bridge: number; farewell: number; reply: number}
> = {
  '15s': {greeting: 90, bridge: 0, farewell: 60, reply: 0},
  // bridge do 30s ampliado (80 -> 150) para caber ELOGIO + CONSELHO + pergunta do presente sem truncar
  '30s': {greeting: 110, bridge: 150, farewell: 70, reply: 0},
  '60s': {greeting: 140, bridge: 100, farewell: 80, reply: 160},
  familia: {greeting: 140, bridge: 100, farewell: 80, reply: 160},
  audio: {greeting: 165, bridge: 0, farewell: 80, reply: 0},
  // Áudio personalizado aceita mensagem livre de até 260 chars (+ abertura/encerramento).
  recado: {greeting: 340, bridge: 0, farewell: 0, reply: 0},
  zueira: {greeting: 340, bridge: 0, farewell: 0, reply: 0},
};

const pendingPixPayments = new Map<
  string,
  {
    paymentId: string;
    planId: PlanId;
    value: number;
    customerName: string;
    customerEmail: string;
    ref?: string;
    createdAt: string;
    adultTermsAccepted?: boolean;
    adultTermsAcceptedAt?: string;
    adultTermsAcceptedIp?: string;
    /** Momento agendado da entrega em epoch ms (UTC). Se definido, o link só fica válido a partir deste momento. */
    releaseAt?: number | null;
  }
>();

// Aceite jurídico (+18) enviado no checkout de cartão, indexado pelo external_reference.
const pendingAdultTermsByExternalReference = new Map<
  string,
  {acceptedAt: string; ip: string}
>();

const MERCADOPAGO_BUYERS_COLLECTION = 'mercadopago_buyers';

interface BuyerRecord {
  paymentId: string;
  planId: PlanId;
  status: string;
  amount: number;
  billingType?: string;
  customerId?: string;
  buyer: {
    name: string;
    phone: string;
    email: string;
    cpfCnpj?: string;
  };
  ref?: string;
  /** Momento agendado da entrega em epoch ms (UTC). Null/ausente = liberação imediata. */
  releaseAt?: number | null;
  adultTermsAccepted?: boolean;
  adultTermsAcceptedAt?: string;
  adultTermsAcceptedIp?: string;
  callGrant: {
    tokenHash: string;
    used: boolean;
    usedAt?: string;
    expiresAt: string;
  };
  childSubmission?: {
    childName?: string;
    childAge?: string;
    praise?: string;
    advice?: string;
    farewellType?: string;
    planId?: string;
    submittedAt?: string;
  } | null;
  timestamps: {
    createdAt: string;
    paidAt?: string;
    updatedAt: string;
  };
}

const buyersFallbackMap = new Map<string, BuyerRecord>();
let firestoreDbInstance: Firestore | null = null;
let firestoreInitAttempted = false;

function getFirestoreDb(): Firestore | null {
  if (firestoreInitAttempted) {
    return firestoreDbInstance;
  }
  firestoreInitAttempted = true;

  try {
    if (admin.getApps().length > 0) {
      firestoreDbInstance = getFirestore();
      return firestoreDbInstance;
    }

    const rawCred = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
    if (!rawCred) {
      return null;
    }

    let parsedServiceAccount: admin.ServiceAccount;
    if (rawCred.startsWith('{')) {
      parsedServiceAccount = JSON.parse(rawCred) as admin.ServiceAccount;
    } else {
      const resolvedPath = path.resolve(process.cwd(), rawCred);
      if (!fs.existsSync(resolvedPath)) {
        console.warn('FIREBASE_SERVICE_ACCOUNT_JSON file not found; falling back to in-memory store.');
        return null;
      }
      const fileContent = fs.readFileSync(resolvedPath, 'utf8');
      parsedServiceAccount = JSON.parse(fileContent) as admin.ServiceAccount;
    }

    admin.initializeApp({
      credential: admin.cert(parsedServiceAccount),
    });
    firestoreDbInstance = getFirestore();
    return firestoreDbInstance;
  } catch (err) {
    console.warn(
      'Failed to initialize firebase-admin Firestore; falling back to in-memory store:',
      err instanceof Error ? err.message : String(err)
    );
    firestoreDbInstance = null;
    return null;
  }
}

function hashEntitlementToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function isGatewayPaidStatus(raw?: string): boolean {
  const normalized = (raw || '').trim().toLowerCase();
  return (
    normalized === 'approved' ||
    normalized === 'paid' ||
    normalized === 'received' ||
    normalized === 'confirmed' ||
    normalized === 'received_in_cash' ||
    // Compatibilidade com pagamentos antigos ja persistidos no Firestore.
    normalized === 'payment_received' ||
    normalized === 'payment_confirmed' ||
    normalized === 'payment_received_in_cash'
  );
}

function validatePaymentAmount(
  planId: PlanId,
  rawValue: unknown
): {ok: boolean; expected: number; actual?: number} {
  const expected = PLAN_PRICES_BRL[planId].value;
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return {ok: true, expected};
  }
  const numeric = typeof rawValue === 'number' ? rawValue : Number(rawValue);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return {ok: false, expected};
  }
  return {
    ok: numeric + 0.01 >= expected,
    expected,
    actual: numeric,
  };
}

type MercadoPagoPayerInfo = {
  name: string;
  phone: string;
  email: string;
  cpfCnpj?: string;
};

interface MercadoPagoPayment {
  id?: number | string;
  status?: string;
  status_detail?: string;
  transaction_amount?: number;
  description?: string;
  external_reference?: string;
  payment_method_id?: string;
  date_approved?: string;
  date_created?: string;
  payer?: {
    first_name?: string;
    last_name?: string;
    email?: string;
    phone?: {area_code?: string; number?: string};
    identification?: {type?: string; number?: string};
  };
  point_of_interaction?: {
    transaction_data?: {
      qr_code?: string;
      qr_code_base64?: string;
      ticket_url?: string;
    };
  };
}

function getMercadoPagoAccessToken(): string {
  return (process.env.MERCADOPAGO_ACCESS_TOKEN || '').trim();
}

function buildMercadoPagoNotificationUrl(req: Request): string | null {
  if (isLocalhostRequest(req)) return null;
  const base = resolveOfficialDomainUrl(req).replace(/\/$/, '');
  if (!/^https:\/\//i.test(base)) return null;
  return `${base}/api/webhooks/mercadopago`;
}

function splitFullName(fullName: string): {firstName: string; lastName: string} {
  const cleaned = fullName.trim().replace(/\s+/g, ' ');
  if (!cleaned) return {firstName: '', lastName: ''};
  const parts = cleaned.split(' ');
  if (parts.length === 1) return {firstName: parts[0], lastName: ''};
  return {firstName: parts[0], lastName: parts.slice(1).join(' ')};
}

function extractMercadoPagoPayer(payer: unknown): MercadoPagoPayerInfo {
  const p = (payer && typeof payer === 'object' ? payer : {}) as {
    first_name?: unknown;
    last_name?: unknown;
    email?: unknown;
    phone?: {area_code?: unknown; number?: unknown};
    identification?: {number?: unknown};
  };
  const firstName = typeof p.first_name === 'string' ? p.first_name.trim() : '';
  const lastName = typeof p.last_name === 'string' ? p.last_name.trim() : '';
  const name = `${firstName} ${lastName}`.trim();
  const areaCode = p.phone && typeof p.phone.area_code === 'string' ? p.phone.area_code.trim() : '';
  const phoneNumber = p.phone && typeof p.phone.number === 'string' ? p.phone.number.trim() : '';
  const cpfCnpj =
    p.identification && typeof p.identification.number === 'string'
      ? p.identification.number.replace(/\D/g, '')
      : '';
  return {
    name,
    phone: `${areaCode}${phoneNumber}`.trim(),
    email: typeof p.email === 'string' ? p.email.trim().toLowerCase() : '',
    ...(cpfCnpj ? {cpfCnpj} : {}),
  };
}

function sanitizeMercadoPagoQrBase64(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  const commaIdx = value.indexOf(',');
  if (/^data:image\//i.test(value) && commaIdx >= 0) {
    return value.slice(commaIdx + 1);
  }
  return value;
}

async function fetchMercadoPagoPayment(
  paymentId: string,
  accessToken: string,
  timeoutMs = 8000
): Promise<MercadoPagoPayment | null> {
  const id = (paymentId || '').trim();
  if (!id || !accessToken) return null;
  const abortCtrl = new AbortController();
  const timeout = setTimeout(() => abortCtrl.abort(), timeoutMs);
  try {
    const res = await fetch(
      `${getMercadoPagoApiBaseUrl()}/v1/payments/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'noelchama-server',
        },
        signal: abortCtrl.signal,
      }
    );
    if (!res.ok) return null;
    return (await res.json()) as MercadoPagoPayment;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function getBuyerDoc(paymentId: string): Promise<BuyerRecord | null> {
  const db = getFirestoreDb();
  if (db) {
    try {
      const snap = await db.collection(MERCADOPAGO_BUYERS_COLLECTION).doc(paymentId).get();
      if (snap.exists) {
        return snap.data() as BuyerRecord;
      }
    } catch (err) {
      console.warn('Firestore read failed for mercadopago_buyers:', extractReadableError(err));
    }
  }
  return buyersFallbackMap.get(paymentId) || null;
}

async function persistBuyerRecord(params: {
  paymentId: string;
  planId: PlanId;
  status: string;
  amount: number;
  billingType?: string;
  customerId?: string;
  buyer: {name: string; phone: string; email: string; cpfCnpj?: string};
  ref?: string;
  token: string;
  expiresAtMs: number;
  releaseAt?: number | null;
  paidAt?: string;
  adultTermsAccepted?: boolean;
  adultTermsAcceptedAt?: string;
  adultTermsAcceptedIp?: string;
}): Promise<{doc: BuyerRecord; alreadyTerminal: boolean}> {
  const nowIso = new Date().toISOString();
  const existing = await getBuyerDoc(params.paymentId);
  const existingIsTerminal = Boolean(
    existing && isGatewayPaidStatus(existing.status) && existing.callGrant?.tokenHash
  );

  if (existing && existingIsTerminal) {
    const adultTermsFields = existing.adultTermsAccepted
      ? {
          adultTermsAccepted: true,
          ...(existing.adultTermsAcceptedAt ? {adultTermsAcceptedAt: existing.adultTermsAcceptedAt} : {}),
          ...(existing.adultTermsAcceptedIp ? {adultTermsAcceptedIp: existing.adultTermsAcceptedIp} : {}),
        }
      : params.adultTermsAccepted
        ? {
            adultTermsAccepted: true,
            ...(params.adultTermsAcceptedAt ? {adultTermsAcceptedAt: params.adultTermsAcceptedAt} : {}),
            ...(params.adultTermsAcceptedIp ? {adultTermsAcceptedIp: params.adultTermsAcceptedIp} : {}),
          }
        : {};
    const enrichedBuyer = {
      name: existing.buyer?.name || params.buyer.name || '',
      phone: existing.buyer?.phone || params.buyer.phone || '',
      email: existing.buyer?.email || params.buyer.email || '',
      ...(existing.buyer?.cpfCnpj || params.buyer.cpfCnpj
        ? {cpfCnpj: existing.buyer?.cpfCnpj || params.buyer.cpfCnpj}
        : {}),
    };
    const mergedDoc: BuyerRecord = {
      ...existing,
      ...(existing.releaseAt == null && typeof params.releaseAt === 'number'
        ? {releaseAt: params.releaseAt}
        : {}),
      buyer: enrichedBuyer,
      billingType: existing.billingType || params.billingType,
      customerId: existing.customerId || params.customerId,
      ...adultTermsFields,
      timestamps: {
        createdAt: existing.timestamps?.createdAt || nowIso,
        paidAt: existing.timestamps?.paidAt || params.paidAt || nowIso,
        updatedAt: nowIso,
      },
    };
    buyersFallbackMap.set(params.paymentId, mergedDoc);
    const db = getFirestoreDb();
    if (db) {
      try {
        await db.collection(MERCADOPAGO_BUYERS_COLLECTION).doc(params.paymentId).set(mergedDoc, {merge: true});
      } catch (err) {
        console.warn('Firestore merge failed for terminal mercadopago_buyer:', extractReadableError(err));
      }
    }
    return {doc: mergedDoc, alreadyTerminal: true};
  }

  const record: BuyerRecord = {
    paymentId: params.paymentId,
    planId: params.planId,
    status: params.status,
    amount: params.amount,
    ...(params.billingType ? {billingType: params.billingType} : {}),
    ...(params.customerId ? {customerId: params.customerId} : {}),
    buyer: {
      name: params.buyer.name || '',
      phone: params.buyer.phone || '',
      email: params.buyer.email || '',
      ...(params.buyer.cpfCnpj ? {cpfCnpj: params.buyer.cpfCnpj} : {}),
    },
    ...(params.ref ? {ref: params.ref} : {}),
    ...(typeof (params.releaseAt ?? existing?.releaseAt) === 'number'
      ? {releaseAt: (params.releaseAt ?? existing?.releaseAt) as number}
      : {}),
    ...(existing?.adultTermsAccepted
      ? {
          adultTermsAccepted: true,
          ...(existing.adultTermsAcceptedAt ? {adultTermsAcceptedAt: existing.adultTermsAcceptedAt} : {}),
          ...(existing.adultTermsAcceptedIp ? {adultTermsAcceptedIp: existing.adultTermsAcceptedIp} : {}),
        }
      : params.adultTermsAccepted
        ? {
            adultTermsAccepted: true,
            ...(params.adultTermsAcceptedAt ? {adultTermsAcceptedAt: params.adultTermsAcceptedAt} : {}),
            ...(params.adultTermsAcceptedIp ? {adultTermsAcceptedIp: params.adultTermsAcceptedIp} : {}),
          }
        : {}),
    callGrant: {
      tokenHash: hashEntitlementToken(params.token),
      used: existing?.callGrant?.used ?? false,
      ...(existing?.callGrant?.usedAt ? {usedAt: existing.callGrant.usedAt} : {}),
      expiresAt: new Date(params.expiresAtMs).toISOString(),
    },
    childSubmission: existing?.childSubmission ?? null,
    timestamps: {
      createdAt: existing?.timestamps?.createdAt || nowIso,
      paidAt: existing?.timestamps?.paidAt || params.paidAt || nowIso,
      updatedAt: nowIso,
    },
  };

  buyersFallbackMap.set(params.paymentId, record);
  const db = getFirestoreDb();
  if (db) {
    try {
      await db.collection(MERCADOPAGO_BUYERS_COLLECTION).doc(params.paymentId).set(record, {merge: true});
    } catch (err) {
      console.warn('Firestore write failed for mercadopago_buyers:', extractReadableError(err));
    }
  }
  return {doc: record, alreadyTerminal: false};
}

async function recordChildSubmissionForPayment(
  paymentId: string | undefined,
  submission: {
    childName: string;
    childAge?: string;
    praise?: string;
    advice?: string;
    farewellType?: string;
    planId: PlanId;
  }
): Promise<void> {
  if (!paymentId || paymentId.startsWith('debug_') || paymentId.startsWith('credit_')) {
    return;
  }
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
    return;
  }

  const nowIso = new Date().toISOString();
  const childSubmission = {
    childName: submission.childName,
    ...(submission.childAge ? {childAge: submission.childAge} : {}),
    ...(submission.praise ? {praise: submission.praise} : {}),
    ...(submission.advice ? {advice: submission.advice} : {}),
    ...(submission.farewellType ? {farewellType: submission.farewellType} : {}),
    planId: submission.planId,
    submittedAt: nowIso,
  };

  const memExisting = buyersFallbackMap.get(paymentId);
  if (memExisting) {
    memExisting.childSubmission = childSubmission;
    memExisting.callGrant = {
      ...memExisting.callGrant,
      used: true,
      usedAt: memExisting.callGrant.usedAt || nowIso,
    };
    memExisting.timestamps = {
      ...memExisting.timestamps,
      updatedAt: nowIso,
    };
  }

  const db = getFirestoreDb();
  if (db) {
    try {
      const docRef = db.collection(MERCADOPAGO_BUYERS_COLLECTION).doc(paymentId);
      const snap = await docRef.get();
      if (snap.exists) {
        await docRef.set(
          {
            childSubmission,
            callGrant: {
              used: true,
              usedAt: nowIso,
            },
            timestamps: {
              updatedAt: nowIso,
            },
          },
          {merge: true}
        );
      }
    } catch (err) {
      console.warn('Firestore childSubmission update failed:', extractReadableError(err));
    }
  }
}

function getMercadoPagoApiBaseUrl(): string {
  const custom = (process.env.MERCADOPAGO_API_URL || '').trim().replace(/\/$/, '');
  if (custom && /^https?:\/\//i.test(custom)) {
    return custom;
  }
  return 'https://api.mercadopago.com';
}

function getMercadoPagoPlanLinks(): Record<PlanId, string | null> {
  const sanitize = (raw?: string): string | null => {
    const val = (raw || '').trim();
    if (!val) return null;
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
    } catch {
      return null;
    }
  };
  return {
    '15s': sanitize(process.env.MERCADOPAGO_LINK_15S),
    '30s': sanitize(process.env.MERCADOPAGO_LINK_30S),
    '60s': sanitize(process.env.MERCADOPAGO_LINK_60S),
    familia: sanitize(process.env.MERCADOPAGO_LINK_FAMILIA),
    audio: sanitize(process.env.MERCADOPAGO_LINK_AUDIO),
    recado: sanitize(process.env.MERCADOPAGO_LINK_RECADO),
    zueira: sanitize(process.env.MERCADOPAGO_LINK_ZUEIRA),
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signEntitlementToken(payload: EntitlementPayload): string {
  const finalPayload: EntitlementPayload =
    isCustomAudioPlan(payload.plan) && payload.exp < CUSTOM_AUDIO_LINK_VALID_UNTIL_MS
      ? {
          ...payload,
          exp: CUSTOM_AUDIO_LINK_VALID_UNTIL_MS,
          expiresAt: CUSTOM_AUDIO_LINK_VALID_UNTIL_MS,
        }
      : payload;
  const encoded = Buffer.from(JSON.stringify(finalPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getHmacSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function isPlanAuthorizedByToken(
  tokenPlan: PlanId,
  requiredPlan?: PlanId,
  debugAllPlans?: boolean
): boolean {
  if (!requiredPlan) return true;
  if (debugAllPlans) return true;
  if (tokenPlan === requiredPlan) return true;
  if (requiredPlan === 'audio') return tokenPlan === 'audio';
  if (tokenPlan === 'familia') return true;
  if (tokenPlan === '60s') return requiredPlan === '15s' || requiredPlan === '30s' || requiredPlan === '60s';
  if (tokenPlan === '30s') return requiredPlan === '15s' || requiredPlan === '30s';
  return false;
}

function verifyEntitlementToken(
  token: string | undefined | null,
  requiredPlan?: PlanId
): EntitlementPayload | null {
  if (!token || typeof token !== 'string') return null;
  const trimmed = token.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return null;

  const encoded = trimmed.slice(0, dotIdx);
  const sig = trimmed.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', getHmacSecret())
    .update(encoded)
    .digest('base64url');

  if (!timingSafeStringEqual(sig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<EntitlementPayload>;
    const resolvedPlan = (parsed.plan || parsed.planId) as PlanId | undefined;
    const resolvedExp =
      typeof parsed.exp === 'number'
        ? parsed.exp
        : typeof parsed.expiresAt === 'number'
          ? parsed.expiresAt
          : 0;
    // Recado/Zueira: o link vale até 06/01/2027, mesmo para tokens emitidos com exp de 7 dias.
    const effectiveExp = isCustomAudioPlan(resolvedPlan)
      ? Math.max(resolvedExp, CUSTOM_AUDIO_LINK_VALID_UNTIL_MS)
      : resolvedExp;
    const resolvedReleaseAt =
      typeof parsed.releaseAt === 'number'
        ? parsed.releaseAt
        : typeof parsed.releaseAt === 'string' && /^\d+$/.test(parsed.releaseAt)
          ? Number(parsed.releaseAt)
          : null;

    if (
      !parsed ||
      typeof parsed.pid !== 'string' ||
      !parsed.pid ||
      typeof resolvedPlan !== 'string' ||
      effectiveExp <= Date.now()
    ) {
      return null;
    }
    const validPlans: PlanId[] = ['15s', '30s', '60s', 'familia', 'audio', 'recado', 'zueira'];
    if (!validPlans.includes(resolvedPlan)) {
      return null;
    }
    if (!isPlanAuthorizedByToken(resolvedPlan, requiredPlan, Boolean(parsed.debugAllPlans))) {
      return null;
    }
    return {
      ...(parsed as EntitlementPayload),
      plan: resolvedPlan,
      exp: effectiveExp,
      releaseAt: resolvedReleaseAt,
    };
  } catch {
    return null;
  }
}

function extractEntitlementTokenFromReq(req: Request): string | null {
  const bodyToken =
    req.body && typeof (req.body as {token?: unknown}).token === 'string'
      ? (req.body as {token: string}).token.trim()
      : '';
  if (bodyToken) return bodyToken;

  const headerToken = (req.get('x-entitlement-token') || '').trim();
  if (headerToken) return headerToken;

  const authHeader = (req.get('authorization') || '').trim();
  if (/^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  return null;
}

function signParentSessionCookie(parentId: string): string {
  const exp = Date.now() + 60 * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({parentId, exp}), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getHmacSecret())
    .update(`parent:${payload}`)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyParentSessionCookie(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0 || dotIdx === raw.length - 1) return null;
  const payload = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  const expected = crypto
    .createHmac('sha256', getHmacSecret())
    .update(`parent:${payload}`)
    .digest('base64url');
  if (!timingSafeStringEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      parentId?: string;
      exp?: number;
    };
    if (!parsed.parentId || typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) {
      return null;
    }
    return parsed.parentId;
  } catch {
    return null;
  }
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie || '';
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function inferPlanIdFromPayment(params: {
  requestedPlanId?: unknown;
  externalReference?: unknown;
  description?: unknown;
  value?: unknown;
}): PlanId {
  const validPlans: PlanId[] = ['15s', '30s', '60s', 'familia', 'audio', 'recado', 'zueira'];
  if (typeof params.requestedPlanId === 'string' && validPlans.includes(params.requestedPlanId as PlanId)) {
    return params.requestedPlanId as PlanId;
  }
  const refStr = typeof params.externalReference === 'string' ? params.externalReference.toLowerCase() : '';
  const descStr = typeof params.description === 'string' ? params.description.toLowerCase() : '';
  for (const candidate of validPlans) {
    if (refStr.includes(`plan:${candidate}`) || refStr === candidate || descStr.includes(candidate)) {
      return candidate;
    }
  }
  if (descStr.includes('áudio mágico') || descStr.includes('audio magico')) return 'audio';
  if (descStr.includes('recado mágico') || descStr.includes('recado magico')) return 'recado';
  if (descStr.includes('noel zueira') || descStr.includes('sarrista') || descStr.includes('zueira')) {
    return 'zueira';
  }
  if (descStr.includes('família') || descStr.includes('familia')) return 'familia';
  const numVal = typeof params.value === 'number' ? params.value : Number(params.value);
  if (Number.isFinite(numVal) && numVal > 0) {
    if (numVal <= 5.5) return 'audio';
    if (numVal <= 12) return '15s';
    if (numVal <= 22) return '30s';
    if (numVal <= 32) return '60s';
    return 'familia';
  }
  return '30s';
}

function extractRefFromExternalReference(externalReference?: unknown): string | undefined {
  if (typeof externalReference !== 'string') return undefined;
  const match = externalReference.match(/(?:^|\|)ref:(pai_[a-zA-Z0-9_-]{6,32})(?:\||$)/i);
  if (match && match[1]) return match[1];
  const bare = externalReference.trim();
  return /^pai_[a-zA-Z0-9_-]{6,32}$/.test(bare) ? bare : undefined;
}

function sanitizeRefId(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return /^pai_[a-zA-Z0-9_-]{6,32}$/.test(trimmed) ? trimmed : undefined;
}

/**
 * Normaliza o valor de agendamento enviado pelo cliente para epoch ms (UTC).
 * Aceita epoch ms (number), string numérica ou ISO datetime parseável.
 */
export function parseReleaseAt(raw?: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Valida se o agendamento está dentro da janela de entrega (até 06/01/2027 23:59:59 BRT)
 * e respeita o mínimo de 1 minuto de antecedência.
 */
export function isReleaseAtWindowValid(ms: number | null): boolean {
  if (ms === null || !Number.isFinite(ms)) return false;
  if (ms <= Date.now() + 60_000) return false;
  if (ms > Date.parse('2027-01-07T02:59:59.000Z')) return false;
  return true;
}

/**
 * Credita 1 indicação paga para o `ref` (idempotente por paymentId: o mesmo pagamento
 * nunca conta duas vezes, mesmo que webhook, polling e confirm disparem juntos).
 * Retorna true apenas quando a conversão é nova.
 */
function recordReferralConversion(refParentId: string | undefined, paymentId: string): boolean {
  if (!refParentId || !paymentId) return false;
  if (!/^pai_[a-zA-Z0-9_-]{6,32}$/.test(refParentId)) return false;
  const set = creditedPaymentsByRef.get(refParentId) || new Set<string>();
  if (set.has(paymentId)) return false;
  set.add(paymentId);
  creditedPaymentsByRef.set(refParentId, set);
  return true;
}

/**
 * Reidrata o contador de indicações a partir dos compradores persistidos
 * (Firestore/fallback), para que o crédito sobreviva a reinícios do servidor.
 */
async function hydrateReferralConversions(): Promise<number> {
  let restored = 0;
  const db = getFirestoreDb();
  const rows: BuyerRecord[] = [];
  if (db) {
    try {
      const snap = await db.collection(MERCADOPAGO_BUYERS_COLLECTION).get();
      snap.forEach((doc) => rows.push(doc.data() as BuyerRecord));
    } catch (err) {
      console.warn('Falha ao reidratar indicações:', extractReadableError(err));
    }
  }
  for (const row of Array.from(buyersFallbackMap.values())) rows.push(row);
  for (const row of rows) {
    if (!row?.ref || !row.paymentId || !isGatewayPaidStatus(row.status)) continue;
    if (recordReferralConversion(row.ref, row.paymentId)) restored += 1;
  }
  return restored;
}

function buildParentStats(account: ParentAccount) {
  const conversions = creditedPaymentsByRef.get(account.parentId)?.size || 0;
  const creditsEarned = Math.floor(conversions / 5);
  const availableCredits = Math.max(0, creditsEarned - account.creditsRedeemed);
  const remainder = conversions % 5;
  const neededForNextCredit = remainder === 0 && conversions > 0 ? 5 : 5 - remainder;
  return {
    parentId: account.parentId,
    name: account.name,
    phone: account.phone,
    email: account.email,
    conversions,
    creditsEarned,
    creditsRedeemed: account.creditsRedeemed,
    availableCredits,
    neededForNextCredit,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendDailyDigestViaResend(): Promise<{sent: boolean; count: number; reason?: string}> {
  if (pendingDigestEntries.length === 0) {
    return {sent: false, count: 0, reason: 'Nenhum novo registro pendente.'};
  }
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const ownerEmail = (process.env.OWNER_EMAIL || '').trim();
  const fromEmail =
    (process.env.RESEND_FROM_EMAIL || '').trim() || 'Chamada Papai Noel <onboarding@resend.dev>';

  if (!apiKey || !ownerEmail) {
    return {
      sent: false,
      count: pendingDigestEntries.length,
      reason: 'RESEND_API_KEY ou OWNER_EMAIL não configurado.',
    };
  }

  const batch = pendingDigestEntries.splice(0, pendingDigestEntries.length);
  const rowsHtml = batch
    .map(
      (item) =>
        `<tr>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.name)}</td>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.phone)}</td>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.email)}</td>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.planId || '-')}</td>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.parentId)}</td>
          <td style="padding:8px;border:1px solid #ddd;">${escapeHtml(item.registeredAt)}</td>
        </tr>`
    )
    .join('');

  const html = `
    <div style="font-family:sans-serif;color:#111;">
      <h2>Resumo Diário de Pais Cadastrados (${batch.length})</h2>
      <table style="border-collapse:collapse;width:100%;font-size:14px;">
        <thead>
          <tr style="background:#f5f5f5;">
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">Nome</th>
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">Telefone</th>
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">E-mail</th>
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">Plano</th>
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">ID Pai</th>
            <th style="padding:8px;border:1px solid #ddd;text-align:left;">Data</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [ownerEmail],
        subject: `[Chamada Papai Noel] Digest Diário: ${batch.length} novo(s) pai(s)`,
        html,
      }),
    });
    if (!res.ok) {
      pendingDigestEntries.unshift(...batch);
      return {sent: false, count: batch.length, reason: `Resend HTTP ${res.status}`};
    }
    return {sent: true, count: batch.length};
  } catch (err) {
    pendingDigestEntries.unshift(...batch);
    return {
      sent: false,
      count: batch.length,
      reason: err instanceof Error ? err.message : 'Erro ao enviar digest.',
    };
  }
}

const operationalAlertCooldowns = new Map<string, number>();
const ALERT_COOLDOWN_MS = 10 * 60 * 1000;

let ttsCallsDateKey = new Date().toLocaleDateString('en-CA', {timeZone: 'America/Sao_Paulo'});
let ttsCallsTodayCount = 0;
let ttsDailyLimitAlertSentDate: string | null = null;
const TTS_DAILY_ALERT_THRESHOLD = 800;

function refreshTtsDailyCounterDate(): string {
  const today = new Date().toLocaleDateString('en-CA', {timeZone: 'America/Sao_Paulo'});
  if (today !== ttsCallsDateKey) {
    ttsCallsDateKey = today;
    ttsCallsTodayCount = 0;
    ttsDailyLimitAlertSentDate = null;
  }
  return today;
}

function incrementTtsCallsToday(modelUsed: string, voiceName: string): number {
  const today = refreshTtsDailyCounterDate();
  ttsCallsTodayCount += 1;
  if (ttsCallsTodayCount > TTS_DAILY_ALERT_THRESHOLD && ttsDailyLimitAlertSentDate !== today) {
    ttsDailyLimitAlertSentDate = today;
    void sendOperationalAlertViaResend(
      'tts-daily-80',
      `Alerta de consumo: ${ttsCallsTodayCount} chamadas TTS (ElevenLabs) hoje`,
      `Data (America/Sao_Paulo): ${today}\nChamadas TTS ao vivo hoje: ${ttsCallsTodayCount}\nÚltimo modelo/voz: ${modelUsed} / ${voiceName}\nVerifique os créditos de caracteres da ElevenLabs.`
    );
  }
  return ttsCallsTodayCount;
}

async function sendOperationalAlertViaResend(
  category: 'tts-429' | 'tts-daily-80' | 'mercadopago-webhook' | 'pix-create',
  subject: string,
  details: string
): Promise<void> {
  const now = Date.now();
  const lastSentAt = operationalAlertCooldowns.get(category) || 0;
  if (now - lastSentAt < ALERT_COOLDOWN_MS) {
    return;
  }

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const ownerEmail = (process.env.OWNER_EMAIL || '').trim();
  const fromEmail =
    (process.env.RESEND_FROM_EMAIL || '').trim() || 'Chamada Papai Noel <onboarding@resend.dev>';
  if (!apiKey || !ownerEmail) {
    return;
  }

  operationalAlertCooldowns.set(category, now);
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [ownerEmail],
        subject: `[Alerta Operacional · Noel] ${subject}`,
        html: `<div style="font-family:sans-serif;color:#111;">
          <h3>${escapeHtml(subject)}</h3>
          <p><strong>Categoria:</strong> ${escapeHtml(category)}</p>
          <p><strong>Horário (UTC):</strong> ${escapeHtml(new Date(now).toISOString())}</p>
          <pre style="background:#f5f5f5;padding:12px;border-radius:8px;white-space:pre-wrap;">${escapeHtml(
            details.slice(0, 1500)
          )}</pre>
        </div>`,
      }),
    });
  } catch (err) {
    console.warn(`[Alert Resend] Falha ao enviar alerta (${category}):`, extractReadableError(err));
  }
}

let roundRobinKeyIndex = 0;

function isValidSantaTtsVoice(candidate: string): boolean {
  return ELEVENLABS_VOICE_ID_REGEX.test(candidate);
}

/**
 * Resolve o voice_id da ElevenLabs. Qualquer valor inválido (ex.: nomes antigos do Gemini
 * como "Algenib" vindos do DebugPanel) é ignorado e a voz oficial do Papai Noel é usada.
 */
function resolveSantaTtsVoice(requestedVoice?: string): string {
  const requested = (requestedVoice || '').trim();
  if (requested && isValidSantaTtsVoice(requested)) {
    return requested;
  }
  const envVoice = (process.env.ELEVENLABS_VOICE_ID || '').trim();
  if (envVoice && isValidSantaTtsVoice(envVoice)) {
    return envVoice;
  }
  return DEFAULT_ELEVENLABS_VOICE_ID;
}

function getElevenLabsApiKey(): string {
  return (process.env.ELEVENLABS_API_KEY || '').trim();
}

const TOP_BOY_NAMES = [
  'Miguel',
  'Arthur',
  'Gael',
  'Théo',
  'Heitor',
  'Ravi',
  'Davi',
  'Bernardo',
  'Noah',
  'Gabriel',
  'Samuel',
  'Pedro',
  'Anthony',
  'Isaac',
  'Benício',
  'Benjamin',
  'Matheus',
  'Lucas',
  'Joaquim',
  'Nicolas',
  'Lucca',
  'Lorenzo',
  'Henrique',
  'João',
  'Rafael',
  'Murilo',
  'Levi',
  'Guilherme',
  'Vicente',
  'Felipe',
  'Bryan',
  'Matteo',
  'Bento',
  'Gustavo',
  'Pietro',
  'Leonardo',
  'Eduardo',
  'Daniel',
  'Enzo',
  'Cauã',
  'Caio',
  'Kauan',
  'César',
  'Rodrigo',
  'Tiago',
  'Bruno',
  'Vitor',
  'Vinícius',
  'André',
  'Otávio',
  'Augusto',
  'Emanuel',
  'Thomas',
  'Yuri',
  'Danilo',
  'Igor',
  'Alexandre',
  'Fernando',
  'Marcelo',
  'Francisco',
] as const;

const TOP_GIRL_NAMES = [
  'Helena',
  'Alice',
  'Laura',
  'Maria',
  'Sophia',
  'Manuela',
  'Maitê',
  'Liz',
  'Cecília',
  'Isabella',
  'Luísa',
  'Eloá',
  'Heloísa',
  'Júlia',
  'Ayla',
  'Beatriz',
  'Antonella',
  'Maya',
  'Valentina',
  'Melissa',
  'Lívia',
  'Giovanna',
  'Elisa',
  'Clara',
  'Lorena',
  'Esther',
  'Isadora',
  'Sarah',
  'Mariana',
  'Yasmin',
  'Catarina',
  'Lavínia',
  'Alícia',
  'Lara',
  'Olívia',
  'Marina',
  'Rebeca',
  'Agatha',
  'Letícia',
  'Gabriela',
  'Nicole',
  'Bianca',
  'Ana',
  'Isabel',
  'Rafaela',
  'Carolina',
  'Vitória',
  'Milena',
  'Pietra',
  'Luna',
  'Aurora',
  'Stella',
  'Bárbara',
  'Amanda',
  'Bruna',
  'Camila',
  'Fernanda',
  'Juliana',
  'Larissa',
  'Natália',
] as const;

function normalizeAudioBankSlug(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const TOP_NAMES: readonly string[] = (() => {
  const seenSlugs = new Set<string>();
  const unique: string[] = [];
  for (const rawName of [...TOP_BOY_NAMES, ...TOP_GIRL_NAMES]) {
    const clean = rawName.trim();
    const slug = normalizeAudioBankSlug(clean);
    if (!clean || !slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    unique.push(clean);
  }
  return unique;
})();

function getAudioBankDirectory(): string {
  return path.resolve(__dirname, 'public', 'audio', 'bank');
}

function listAudioBankFiles(): Array<{
  filename: string;
  sizeBytes: number;
  updatedAt: string;
  url: string;
}> {
  const bankDir = getAudioBankDirectory();
  if (!fs.existsSync(bankDir)) return [];
  const entries = fs.readdirSync(bankDir);
  const files: Array<{filename: string; sizeBytes: number; updatedAt: string; url: string}> = [];
  for (const entry of entries) {
    if (!/\.(wav|mp3)$/i.test(entry)) continue;
    const safeName = path.basename(entry);
    const fullPath = path.resolve(bankDir, safeName);
    if (!fullPath.startsWith(bankDir + path.sep)) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      files.push({
        filename: safeName,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        url: `/audio/bank/${encodeURIComponent(safeName)}`,
      });
    } catch {
      // Ignore unreadable entry
    }
  }
  return files.sort((a, b) => a.filename.localeCompare(b.filename));
}

const GENERIC_BANK_CLIPS: ReadonlyArray<{filename: string; text: string}> = [
  {
    filename: 'ola_generico.wav',
    text: 'Olá! Que alegria enorme ver você aqui na nossa chamada mágica do Polo Norte!',
  },
  {
    filename: 'ponte_generica.wav',
    text: 'Continue sendo uma criança tão especial... qual presente você mais quer ganhar neste Natal?',
  },
  {
    filename: 'despedida_mamae.wav',
    text: 'A Mamãe Noel está me chamando para tomar leite quentinho! Um beijo e Feliz Natal!',
  },
  {
    filename: 'despedida_duendes.wav',
    text: 'Os duendes estão fazendo a maior bagunça na fábrica! Um abraço e Feliz Natal!',
  },
  {
    filename: 'despedida_renas.wav',
    text: 'O Rodolfo e as renas já estão prontos no trenó para decolar! Feliz Natal!',
  },
  {
    filename: 'despedida_carta.wav',
    text: 'Chegou uma pilha mágica de cartinhas urgentes no Polo Norte! Feliz Natal!',
  },
  {
    filename: 'despedida_generica.wav',
    text: 'Já preciso voltar para a oficina mágica aqui no Polo Norte! Um beijo e Feliz Natal!',
  },
  {
    filename: 'reply_fallback_1.wav',
    text: 'Ah, que legal! Me conta mais sobre isso!',
  },
  {
    filename: 'reply_fallback_2.wav',
    text: 'Entendi! E o que mais você quer me contar hoje?',
  },
];

function getAudioBankHealthStats(): {
  bankCount: number;
  bankMissing: number;
  bankExpectedTotal: number;
} {
  const validFiles = listAudioBankFiles().filter((f) => f.sizeBytes > 500);
  const validSet = new Set(validFiles.map((f) => f.filename));

  let bankMissing = 0;
  for (const clip of GENERIC_BANK_CLIPS) {
    const base = clip.filename.replace(/\.(wav|mp3)$/i, '');
    if (!validSet.has(`${base}.wav`) && !validSet.has(`${base}.mp3`)) {
      bankMissing += 1;
    }
  }
  for (const name of TOP_NAMES) {
    const slug = normalizeAudioBankSlug(name);
    if (!slug) continue;
    if (
      !validSet.has(`ola_${slug}.wav`) &&
      !validSet.has(`ola_${slug}.mp3`) &&
      !validSet.has(`${slug}.wav`) &&
      !validSet.has(`${slug}.mp3`)
    ) {
      bankMissing += 1;
    }
  }

  return {
    bankCount: validFiles.length,
    bankMissing,
    bankExpectedTotal: GENERIC_BANK_CLIPS.length + TOP_NAMES.length,
  };
}

function requireAdminToken(req: Request, res: Response): boolean {
  const expectedToken = (process.env.ADMIN_TOKEN || '').trim();
  const providedToken = (req.get('x-admin-token') || '').trim();
  if (!expectedToken || !providedToken || !timingSafeStringEqual(providedToken, expectedToken)) {
    res.status(401).json({error: 'Token de administrador ausente ou inválido.'});
    return false;
  }
  return true;
}

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new Error('ABORTED: Requisição cancelada pelo cliente.');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED: Requisição cancelada pelo cliente.'));
    };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

function lookupDiskAudioBank(
  childName: string
): {audioBase64: string; audioMimeType: string; filePath: string} | null {
  const slug = normalizeAudioBankSlug(childName);
  if (!slug) return null;
  const bankDir = path.resolve(__dirname, 'public', 'audio', 'bank');
  const candidates = [
    {filename: `ola_${slug}.wav`, mimeType: 'audio/wav'},
    {filename: `${slug}.wav`, mimeType: 'audio/wav'},
    {filename: `ola_${slug}.mp3`, mimeType: 'audio/mpeg'},
    {filename: `${slug}.mp3`, mimeType: 'audio/mpeg'},
  ];
  for (const candidate of candidates) {
    const fullPath = path.join(bankDir, candidate.filename);
    if (fs.existsSync(fullPath)) {
      const buf = fs.readFileSync(fullPath);
      if (buf.length > 100) {
        return {
          audioBase64: buf.toString('base64'),
          audioMimeType: candidate.mimeType,
          filePath: `/audio/bank/${candidate.filename}`,
        };
      }
    }
  }
  return null;
}

function lookupDiskFallbackFile(
  candidates: Array<{filename: string; mimeType: string}>
): {audioBase64: string; audioMimeType: string; filePath: string} | null {
  const bankDir = getAudioBankDirectory();
  for (const candidate of candidates) {
    const safeFilename = path.basename(candidate.filename);
    const fullPath = path.resolve(bankDir, safeFilename);
    if (!fullPath.startsWith(bankDir + path.sep)) continue;
    if (fs.existsSync(fullPath)) {
      try {
        const buf = fs.readFileSync(fullPath);
        if (buf.length > 100) {
          return {
            audioBase64: buf.toString('base64'),
            audioMimeType: candidate.mimeType,
            filePath: `/audio/bank/${safeFilename}`,
          };
        }
      } catch {
        // Ignore unreadable fallback file
      }
    }
  }
  return null;
}

function lookupBridgeDiskFallback(): {
  audioBase64: string;
  audioMimeType: string;
  filePath: string;
} | null {
  return lookupDiskFallbackFile([
    {filename: 'ponte_generica.wav', mimeType: 'audio/wav'},
    {filename: 'ponte_generica.mp3', mimeType: 'audio/mpeg'},
  ]);
}

function lookupFarewellDiskFallback(farewellType: FarewellType): {
  audioBase64: string;
  audioMimeType: string;
  filePath: string;
} | null {
  // despedida_<tipo> é o alvo principal; despedida_generica é opcional (pode não existir) e,
  // em último caso, qualquer outra despedida do banco é preferível a uma chamada muda.
  const otherTypes = FAREWELL_TYPES_ORDER.filter((t) => t !== farewellType);
  return lookupDiskFallbackFile([
    {filename: `despedida_${farewellType}.wav`, mimeType: 'audio/wav'},
    {filename: `despedida_${farewellType}.mp3`, mimeType: 'audio/mpeg'},
    {filename: 'despedida_generica.wav', mimeType: 'audio/wav'},
    {filename: 'despedida_generica.mp3', mimeType: 'audio/mpeg'},
    ...otherTypes.flatMap((t) => [
      {filename: `despedida_${t}.wav`, mimeType: 'audio/wav'},
      {filename: `despedida_${t}.mp3`, mimeType: 'audio/mpeg'},
    ]),
  ]);
}

/**
 * Salva em public/audio/bank/ o ola_<slug>.wav sintetizado ao vivo para um nome novo, para que
 * as próximas chamadas (callCount === 1) saiam do disco sem custo de TTS. Só roda localmente
 * (na Vercel o disco é efêmero/somente leitura) e nunca sobrescreve um arquivo válido existente.
 */
function saveGeneratedGreetingToBank(childName: string, audioBase64: string): boolean {
  if (process.env.VERCEL === '1') return false;
  const slug = normalizeAudioBankSlug(childName);
  if (!slug || slug.length > 40) return false;
  try {
    const bankDir = getAudioBankDirectory();
    fs.mkdirSync(bankDir, {recursive: true});
    const targetPath = path.resolve(bankDir, `ola_${slug}.wav`);
    if (!targetPath.startsWith(bankDir + path.sep)) return false;
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 500) return false;
    const normalized = normalizeWavPeakBuffer(Buffer.from(audioBase64, 'base64'), 0.89);
    if (normalized.length < 500) return false;
    fs.writeFileSync(targetPath, normalized);
    console.info(`[Audio Bank] Novo nome salvo automaticamente: /audio/bank/ola_${slug}.wav`);
    return true;
  } catch (err) {
    console.warn('[Audio Bank] Falha ao salvar novo nome no banco:', extractReadableError(err));
    return false;
  }
}

/**
 * Cache em disco dos áudios de bridge (Ato 2) gerados por TTS, indexados por hash do
 * texto. Fica em public/audio/cache/ (gitignored) e economiza créditos em chamadas
 * repetidas (mesmo elogio/conselho). Na Vercel o disco é efêmero/somente leitura.
 */
function getBridgeCacheDirectory(): string {
  return path.resolve(__dirname, 'public', 'audio', 'cache');
}

function hashBridgeText(text: string): string {
  return crypto.createHash('sha1').update(text.trim()).digest('hex').slice(0, 24);
}

function readBridgeDiskCache(hash: string): {audioBase64: string; audioMimeType: string} | null {
  if (!hash) return null;
  try {
    const cacheDir = getBridgeCacheDirectory();
    const fullPath = path.resolve(cacheDir, `bridge_${hash}.wav`);
    if (!fullPath.startsWith(cacheDir + path.sep)) return null;
    if (!fs.existsSync(fullPath)) return null;
    const buf = fs.readFileSync(fullPath);
    if (buf.length < 500) return null;
    return {audioBase64: buf.toString('base64'), audioMimeType: 'audio/wav'};
  } catch {
    return null;
  }
}

function writeBridgeDiskCache(hash: string, audioBase64: string): boolean {
  if (process.env.VERCEL === '1' || !hash) return false;
  try {
    const normalized = normalizeWavPeakBuffer(Buffer.from(audioBase64, 'base64'), 0.89);
    if (normalized.length < 500) return false;
    const cacheDir = getBridgeCacheDirectory();
    fs.mkdirSync(cacheDir, {recursive: true});
    const fullPath = path.resolve(cacheDir, `bridge_${hash}.wav`);
    if (!fullPath.startsWith(cacheDir + path.sep)) return false;
    fs.writeFileSync(fullPath, normalized);
    console.info(`[Bridge Cache] Áudio do bridge salvo em /audio/cache/bridge_${hash}.wav`);
    return true;
  } catch (err) {
    console.warn('[Bridge Cache] Falha ao salvar cache em disco:', extractReadableError(err));
    return false;
  }
}

let replyFallbackRotationCounter = 0;
function lookupReplyDiskFallback(): {
  audioBase64: string;
  audioMimeType: string;
  filePath: string;
} | null {
  const idx = replyFallbackRotationCounter % 2;
  replyFallbackRotationCounter += 1;
  const first = idx === 0 ? 'reply_fallback_1' : 'reply_fallback_2';
  const second = idx === 0 ? 'reply_fallback_2' : 'reply_fallback_1';
  return lookupDiskFallbackFile([
    {filename: `${first}.wav`, mimeType: 'audio/wav'},
    {filename: `${second}.wav`, mimeType: 'audio/wav'},
    {filename: 'resposta_generica.wav', mimeType: 'audio/wav'},
    {filename: 'resposta_generica.mp3', mimeType: 'audio/mpeg'},
    {filename: 'ponte_generica.wav', mimeType: 'audio/wav'},
  ]);
}

/**
 * Generates an audible, warm 2000ms Christmas sleigh-bell chime WAV (24kHz 16-bit mono PCM)
 * when Gemini TTS fails AND ponte_generica.wav is absent on disk, guaranteeing bridge is NEVER silent.
 */
function generateGenericBridgeSynthWavBase64(durationMs = 2000): {
  audioBase64: string;
  audioMimeType: string;
} {
  const sampleRate = 24000;
  const clampedMs = Math.max(500, Math.min(4000, durationMs));
  const totalSamples = Math.floor((sampleRate * clampedMs) / 1000);
  const pcmBuffer = Buffer.alloc(totalSamples * 2);

  // Soft warm chime notes (E5, G5, C6, G5) across 2000ms
  const notes = [
    {freq: 659.25, startMs: 40, lenMs: 650},
    {freq: 783.99, startMs: 360, lenMs: 700},
    {freq: 1046.5, startMs: 720, lenMs: 950},
    {freq: 783.99, startMs: 1200, lenMs: 750},
  ];

  for (let i = 0; i < totalSamples; i++) {
    const tMs = (i / sampleRate) * 1000;
    const tSec = i / sampleRate;
    let mix = 0;

    for (const note of notes) {
      if (tMs >= note.startMs && tMs <= note.startMs + note.lenMs) {
        const localSec = (tMs - note.startMs) / 1000;
        const attack = Math.min(1, localSec / 0.025);
        const decay = Math.exp(-localSec * 4.2);
        const env = attack * decay;
        const fundamental = Math.sin(2 * Math.PI * note.freq * tSec);
        const overtone = 0.25 * Math.sin(2 * Math.PI * note.freq * 2 * tSec);
        mix += (fundamental + overtone) * env * 0.28;
      }
    }

    // Gentle global fade-out on last 120ms to prevent clicks
    const remainingMs = clampedMs - tMs;
    if (remainingMs < 120) {
      mix *= Math.max(0, remainingMs / 120);
    }

    const clamped = Math.max(-0.9, Math.min(0.9, mix));
    pcmBuffer.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }

  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  const wavHeader = Buffer.alloc(44);
  wavHeader.write('RIFF', 0);
  wavHeader.writeUInt32LE(36 + pcmBuffer.length, 4);
  wavHeader.write('WAVE', 8);
  wavHeader.write('fmt ', 12);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(numChannels, 22);
  wavHeader.writeUInt32LE(sampleRate, 24);
  wavHeader.writeUInt32LE(byteRate, 28);
  wavHeader.writeUInt16LE(blockAlign, 32);
  wavHeader.writeUInt16LE(bitsPerSample, 34);
  wavHeader.write('data', 36);
  wavHeader.writeUInt32LE(pcmBuffer.length, 40);

  return {
    audioBase64: Buffer.concat([wavHeader, pcmBuffer]).toString('base64'),
    audioMimeType: 'audio/wav',
  };
}

function setLimitedCache<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function getConfiguredApiKeys(): string[] {
  const multiRaw = process.env.GEMINI_API_KEYS || '';
  const multiKeys = multiRaw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && k !== 'MY_GEMINI_API_KEY');

  if (multiKeys.length > 0) {
    return multiKeys;
  }

  const single = (process.env.GEMINI_API_KEY || '').trim();
  if (single && single !== 'MY_GEMINI_API_KEY') {
    return [single];
  }

  return [];
}

function getNextApiKey(offset = 0): string {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('GEMINI_API_KEY ou GEMINI_API_KEYS não configurada no servidor.');
  }
  const idx = (roundRobinKeyIndex + offset) % keys.length;
  if (offset === 0) {
    roundRobinKeyIndex = (roundRobinKeyIndex + 1) % keys.length;
  }
  return keys[idx];
}

function createAiClient(apiKey: string, apiVersion?: string): GoogleGenAI {
  const cloudflareGatewayUrl = (process.env.CLOUDFLARE_GATEWAY_URL || '').trim().replace(/\/$/, '');
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? {apiVersion} : {}),
    httpOptions: {
      ...(cloudflareGatewayUrl ? {baseUrl: cloudflareGatewayUrl} : {}),
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractReadableError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as {error?: {code?: number; message?: string}};
    if (parsed?.error?.code === 503) {
      return 'Os servidores mágicos do Polo Norte estão com alta demanda agora. Tente novamente em alguns segundos.';
    }
    if (parsed?.error?.code === 429) {
      return 'Limite temporário de chamadas atingido. Aguarde um instante e tente novamente.';
    }
    if (parsed?.error?.message) {
      return parsed.error.message;
    }
  } catch {
    // Non-JSON string
  }
  return raw;
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'AbortError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('ABORTED') || msg.includes('AbortError') || msg.includes('aborted');
}

function linkAbortSignal(
  externalSignal: AbortSignal | undefined,
  targetController: AbortController
): () => void {
  if (!externalSignal) return () => undefined;
  if (externalSignal.aborted) {
    targetController.abort();
    return () => undefined;
  }
  const onAbort = () => targetController.abort();
  externalSignal.addEventListener('abort', onAbort, {once: true});
  return () => externalSignal.removeEventListener('abort', onAbort);
}

function createRequestAbortController(req: Request, res: Response): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const abortIfDisconnected = () => {
    if (
      !res.writableFinished &&
      (req.aborted || !req.complete || req.socket?.destroyed || res.destroyed)
    ) {
      controller.abort();
    }
  };
  const onReqAborted = () => {
    controller.abort();
  };
  const onResClose = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };

  req.on('close', abortIfDisconnected);
  req.on('aborted', onReqAborted);
  res.on('close', onResClose);

  return {
    controller,
    cleanup: () => {
      req.off('close', abortIfDisconnected);
      req.off('aborted', onReqAborted);
      res.off('close', onResClose);
    },
  };
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED');
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    isRateLimitError(err) ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('500')
  );
}

async function withKeyRotationRetry<T>(
  fn: (apiKey: string) => Promise<T>,
  maxAttempts = 3,
  rateLimitDelayMs = 1200,
  externalSignal?: AbortSignal,
  initialKeyOffset = 0
): Promise<T> {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('GEMINI_API_KEY ou GEMINI_API_KEYS não configurada no servidor.');
  }
  const startIdx = (roundRobinKeyIndex + initialKeyOffset) % keys.length;
  if (initialKeyOffset === 0) {
    roundRobinKeyIndex = (roundRobinKeyIndex + 1) % keys.length;
  }
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (externalSignal?.aborted) {
      throw new Error('ABORTED: Requisição cancelada pelo cliente.');
    }
    const keyIdx = (startIdx + attempt - 1) % keys.length;
    const attemptKey = keys[keyIdx];
    try {
      return await fn(attemptKey);
    } catch (err) {
      lastErr = err;
      if (externalSignal?.aborted || isAbortError(err)) {
        throw err;
      }
      if (!isTransientError(err) || attempt === maxAttempts) {
        throw err;
      }
      const waitMs =
        isRateLimitError(err) && keys.length <= 1
          ? rateLimitDelayMs
          : isRateLimitError(err)
            ? 250
            : 450 * attempt;
      await new Promise<void>((resolve, reject) => {
        if (externalSignal?.aborted) {
          reject(new Error('ABORTED: Requisição cancelada pelo cliente.'));
          return;
        }
        const timer = setTimeout(() => {
          externalSignal?.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('ABORTED: Requisição cancelada pelo cliente.'));
        };
        externalSignal?.addEventListener('abort', onAbort, {once: true});
      });
    }
  }
  throw lastErr;
}

async function withTimeoutRace<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(`UNAVAILABLE: Timeout de ${timeoutMs}ms em ${label}.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

async function generateSantaText(params: {
  contents: string;
  responseSchema?: unknown;
  maxAttempts?: number;
  timeoutMs?: number;
  externalSignal?: AbortSignal;
}) {
  const timeoutMs = params.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS;
  return withKeyRotationRetry(
    async (apiKey) => {
      const controller = new AbortController();
      const unlinkAbort = linkAbortSignal(params.externalSignal, controller);
      const ai = createAiClient(apiKey, 'v1beta');
      const schemaConfig = params.responseSchema
        ? {
            responseMimeType: 'application/json',
            responseSchema: params.responseSchema as never,
          }
        : {};

      try {
        return await withTimeoutRace(
          ai.models.generateContent({
            model: GEMINI_TEXT_MODEL,
            contents: params.contents,
            config: {
              abortSignal: controller.signal,
              thinkingConfig: {thinkingBudget: 0},
              ...schemaConfig,
            },
          }),
          timeoutMs,
          'generateSantaText',
          () => controller.abort()
        );
      } finally {
        unlinkAbort();
      }
    },
    params.maxAttempts ?? 2,
    800,
    params.externalSignal
  );
}

type SantaScriptPart = 'greeting' | 'bridge' | 'farewell' | 'reply';

function resolvePlanCharLimit(
  maxCharsOrPlan: number | PlanId = 180,
  part?: SantaScriptPart
): number {
  if (typeof maxCharsOrPlan === 'number') {
    return maxCharsOrPlan;
  }
  if (maxCharsOrPlan && maxCharsOrPlan in PLAN_CHAR_LIMITS) {
    const planLimits = PLAN_CHAR_LIMITS[maxCharsOrPlan];
    if (part && part in planLimits) {
      return planLimits[part];
    }
    return planLimits.greeting;
  }
  return 180;
}

function truncateCleanly(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;

  // Prefer ending on a complete sentence boundary within maxChars
  const headWithinCap = trimmed.slice(0, maxChars).trim();
  const sentenceMatch = headWithinCap.match(/^([\s\S]*[.!?…])(?:\s+[^.!?…]*)?$/);
  if (sentenceMatch && sentenceMatch[1]) {
    const candidate = sentenceMatch[1].trim();
    if (candidate.length >= Math.floor(maxChars * 0.45) && candidate.length <= maxChars) {
      return candidate;
    }
  }

  // Always cut at a whole-word boundary (never mid-word) and keep final length <= maxChars
  const ellipsis = '...';
  const budgetForWords = Math.max(1, maxChars - ellipsis.length);
  const probeSlice = trimmed.slice(0, budgetForWords + 1);
  const lastSpace = probeSlice.lastIndexOf(' ');
  const wordCut =
    lastSpace > 0
      ? probeSlice.slice(0, lastSpace)
      : trimmed.slice(0, Math.min(trimmed.length, budgetForWords));

  const cleanWords = wordCut.replace(/[,;:\-–—.!?…]+$/g, '').trim();
  if (!cleanWords) {
    return trimmed.slice(0, maxChars);
  }

  if (cleanWords.length + ellipsis.length <= maxChars) {
    return `${cleanWords}${ellipsis}`;
  }
  return cleanWords.slice(0, maxChars);
}

function prepareSantaSpeechScript(
  text: string,
  maxCharsOrPlan: number | PlanId = 180,
  part?: SantaScriptPart
): string {
  const maxChars = resolvePlanCharLimit(maxCharsOrPlan, part);
  if (maxChars <= 0) return '';

  let cleaned = (text || '')
    // Strip any leaked acting instructions or command prefixes
    .replace(
      /(?:atue|fale)\s+como\s+um\s+papai\s+noel[\s\S]*?(?:diga\s+o\s+seguinte\s*:|fale\s*:)/gi,
      ' '
    )
    .replace(/^(?:diga\s+o\s+seguinte|instru[cç][õo]es(?:\s+para\s+\w+)?|roteiro)\s*:\s*/gi, ' ')
    // Strip bracketed/parenthesized stage directions and markdown/quotes
    .replace(/\[[^\]]*\]|\([^)]*\)|[*_`"]/g, ' ')
    .replace(/[“”«»]/g, ' ')
    // Strip parent-form / prompt field labels if echoed
    .replace(
      /\b(?:nome(?:\s+da\s+crian[çc]a)?|idade|elogio(?:\s*\/\s*o\s+que\s+fez\s+de\s+bom)?|conselho(?:\s+carinhoso)?|motivo(?:\s+da\s+despedida)?|contexto|hist[óo]rico|fala\s+do\s+papai\s+noel)\s*:\s*/gi,
      ' '
    )
    // Remove written "Ho ho ho" since real laugh audio is played separately
    .replace(/\b(?:ho[\s,.-]*){2,}ho[!.,?]*/gi, ' ')
    // Normalize heavy dashes/semicolons into smooth spoken pauses
    .replace(/[;—–]+/g, ', ')
    .replace(/\s+-\s+/g, ', ')
    // Keep natural expressive punctuation without excessive screaming exclamations
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/\.{2,}/g, '...')
    .replace(/\s*\.\.\.\s*/g, '... ')
    .replace(/\s+([,!?\.])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  cleaned = truncateCleanly(cleaned, maxChars);
  return cleaned;
}

function sanitizeTextForSantaTts(text: string): string {
  return prepareSantaSpeechScript(text, 180);
}

function ensurePlayableAudio(
  base64Data: string,
  rawMimeType?: string | null
): {audioBase64: string; audioMimeType: string} {
  const mime = (rawMimeType || 'audio/wav').trim();
  const lower = mime.toLowerCase();
  const isRawPcm =
    lower.startsWith('audio/l16') ||
    lower.startsWith('audio/pcm') ||
    lower.startsWith('audio/raw');

  if (!isRawPcm) {
    if (lower.startsWith('audio/wav') || lower.startsWith('audio/x-wav')) {
      console.info(`[TTS Audio] Áudio recebido já em formato WAV pronto para reprodução ("${mime}").`);
    } else {
      console.warn(
        `[TTS Audio] mimeType recebido não é audio/l16 ou audio/pcm ("${mime}"). Mantendo formato original.`
      );
    }
    return {audioBase64: base64Data, audioMimeType: mime};
  }

  const rateMatch = lower.match(/rate=(\d+)/);
  const sampleRate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
  const pcmBuffer = Buffer.from(base64Data, 'base64');
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  const wavHeader = Buffer.alloc(44);
  wavHeader.write('RIFF', 0);
  wavHeader.writeUInt32LE(36 + pcmBuffer.length, 4);
  wavHeader.write('WAVE', 8);
  wavHeader.write('fmt ', 12);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(numChannels, 22);
  wavHeader.writeUInt32LE(sampleRate, 24);
  wavHeader.writeUInt32LE(byteRate, 28);
  wavHeader.writeUInt16LE(blockAlign, 32);
  wavHeader.writeUInt16LE(bitsPerSample, 34);
  wavHeader.write('data', 36);
  wavHeader.writeUInt32LE(pcmBuffer.length, 40);

  const wavBuffer = Buffer.concat([wavHeader, pcmBuffer]);
  const wavBase64 = wavBuffer.toString('base64');
  console.info(
    `[TTS Audio] Convertido ${mime} (${pcmBuffer.length} bytes PCM, ${sampleRate}Hz) -> audio/wav (44B RIFF + PCM = ${wavBuffer.length} bytes, base64 len=${wavBase64.length}).`
  );

  return {
    audioBase64: wavBase64,
    audioMimeType: 'audio/wav',
  };
}

/**
 * Normalizes 16-bit PCM WAV sample peak to `targetPeak` (default 0.89 ≈ -1 dBFS)
 * before writing to disk or returning cached generic WAVs.
 */
function normalizeWavPeakBuffer(wavBuffer: Buffer, targetPeak = 0.89): Buffer {
  if (
    wavBuffer.length < 44 ||
    wavBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    wavBuffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return wavBuffer;
  }

  let audioFormat = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= wavBuffer.length) {
      audioFormat = wavBuffer.readUInt16LE(bodyStart);
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, wavBuffer.length - bodyStart));
      break;
    }

    const paddedChunkSize = chunkSize + (chunkSize % 2);
    offset = bodyStart + paddedChunkSize;
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataOffset < 0 || dataSize < 2) {
    return wavBuffer;
  }

  let maxAbs = 0;
  const endOffset = dataOffset + dataSize - 1;
  for (let i = dataOffset; i < endOffset; i += 2) {
    const sample = wavBuffer.readInt16LE(i);
    const abs = sample === -32768 ? 32768 : Math.abs(sample);
    if (abs > maxAbs) maxAbs = abs;
  }

  if (maxAbs <= 0) {
    return wavBuffer;
  }

  const targetAmplitude = Math.max(1, Math.min(32767, Math.round(targetPeak * 32767)));
  const gain = targetAmplitude / maxAbs;
  const out = Buffer.from(wavBuffer);
  for (let i = dataOffset; i < endOffset; i += 2) {
    const scaled = Math.round(out.readInt16LE(i) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i);
  }
  return out;
}

class ElevenLabsHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ElevenLabsHttpError';
    this.status = status;
  }
}

/**
 * Chamada única à API REST da ElevenLabs (text-to-speech) retornando PCM 16-bit LE 24 kHz cru.
 * Erros HTTP viram ElevenLabsHttpError (com `status`) para permitir retry/fallback de modelo.
 */
async function requestElevenLabsSpeech(params: {
  apiKey: string;
  voiceId: string;
  modelId: string;
  text: string;
  signal: AbortSignal;
}): Promise<Buffer> {
  const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(params.voiceId)}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': params.apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/octet-stream',
    },
    signal: params.signal,
    body: JSON.stringify({
      text: params.text,
      model_id: params.modelId,
    }),
  });

  if (!res.ok) {
    let detail = res.statusText;
    try {
      const raw = await res.text();
      const parsed = JSON.parse(raw) as {detail?: {message?: string; status?: string} | string};
      if (typeof parsed.detail === 'string') {
        detail = parsed.detail;
      } else if (parsed.detail?.message) {
        detail = `${parsed.detail.status ? `${parsed.detail.status}: ` : ''}${parsed.detail.message}`;
      } else if (raw) {
        detail = raw.slice(0, 300);
      }
    } catch {
      // Corpo não-JSON: mantém statusText
    }
    throw new ElevenLabsHttpError(res.status, `ElevenLabs HTTP ${res.status}: ${detail}`);
  }

  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length < 200) {
    throw new Error(`UNAVAILABLE: Resposta de áudio vazia da ElevenLabs (${pcm.length} bytes).`);
  }
  return pcm;
}

// ---------------------------------------------------------------------------
// Cache permanente de áudio TTS (economia de créditos ElevenLabs).
// Ordem: LRU em memória (200 itens) -> Vercel Blob tts-cache/<hash>.wav -> ElevenLabs.
// Sem BLOB_READ_WRITE_TOKEN: limite de 15 gerações novas por pagamento (pid).
// ---------------------------------------------------------------------------
const TTS_CACHE_BLOB_PREFIX = 'tts-cache/';
const TTS_MEMORY_CACHE_MAX_ENTRIES = 200;
const TTS_NEW_GENERATIONS_LIMIT_PER_PAYMENT = 15;
const ttsMemoryCache = new Map<string, {audioBase64: string; audioMimeType: string}>();
const ttsNewGenerationsByPayment = new Map<string, number>();

function getBlobReadWriteToken(): string {
  return (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
}

function buildTtsCacheHash(voiceId: string, modelId: string, text: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([voiceId, modelId, text]), 'utf8')
    .digest('hex');
}

function getTtsMemoryCache(hash: string): {audioBase64: string; audioMimeType: string} | null {
  const hit = ttsMemoryCache.get(hash);
  if (!hit) return null;
  // LRU: reinsere no fim para marcar como usado recentemente.
  ttsMemoryCache.delete(hash);
  ttsMemoryCache.set(hash, hit);
  return hit;
}

function setTtsMemoryCache(hash: string, value: {audioBase64: string; audioMimeType: string}): void {
  ttsMemoryCache.delete(hash);
  ttsMemoryCache.set(hash, value);
  while (ttsMemoryCache.size > TTS_MEMORY_CACHE_MAX_ENTRIES) {
    const oldest = ttsMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    ttsMemoryCache.delete(oldest);
  }
}

async function readTtsCacheFromBlob(
  hash: string
): Promise<{audioBase64: string; audioMimeType: string} | null> {
  const token = getBlobReadWriteToken();
  if (!token) return null;
  try {
    const meta = await head(`${TTS_CACHE_BLOB_PREFIX}${hash}.wav`, {token});
    const res = await fetch(meta.url);
    if (!res.ok) return null;
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length < 44) return null;
    return {audioBase64: audio.toString('base64'), audioMimeType: 'audio/wav'};
  } catch (err) {
    if (!(err instanceof BlobNotFoundError)) {
      console.warn('[TTS cache] Leitura do Vercel Blob falhou:', extractReadableError(err));
    }
    return null;
  }
}

/** Nunca lança: falha de gravação no cache não pode derrubar a geração de áudio. */
async function writeTtsCacheToBlob(hash: string, wavBuffer: Buffer): Promise<void> {
  const token = getBlobReadWriteToken();
  if (!token) return;
  try {
    await put(`${TTS_CACHE_BLOB_PREFIX}${hash}.wav`, wavBuffer, {
      access: 'public',
      contentType: 'audio/wav',
      addRandomSuffix: false,
      token,
    });
  } catch (err) {
    console.warn('[TTS cache] Gravação no Vercel Blob falhou:', extractReadableError(err));
  }
}

/**
 * TTS principal do Papai Noel via ElevenLabs (voz oficial ELEVENLABS_VOICE_ID).
 * Ordem: modelo principal (ELEVENLABS_MODEL, padrão eleven_v4) -> fallback (eleven_flash_v2_5).
 * Retorna WAV PCM 16-bit 24 kHz já normalizado para pico 0.89 (≈ -1 dBFS).
 * A assinatura é mantida para preservar todos os pontos de chamada existentes.
 */
async function synthesizeSantaVoice(
  text: string,
  requestedVoice?: string,
  requestedModel?: string,
  externalSignal?: AbortSignal,
  _keyOffset = 0,
  maxChars = 180,
  billingPid?: string
): Promise<{
  audioBase64: string | null;
  audioMimeType: string | null;
  useBrowserFallback: boolean;
  voiceUsed: string;
  modelUsed: string;
  voiceSource: 'elevenlabs' | 'browser';
  ttsError?: string;
  unsupportedFieldError?: string;
}> {
  const voiceId = resolveSantaTtsVoice(requestedVoice);
  const primaryModel = resolveSantaTtsModel(requestedModel);
  const fallbackModel = resolveSantaTtsFallbackModel(primaryModel);
  const spokenText =
    prepareSantaSpeechScript(text, maxChars) || 'Olá, meu bem! Que alegria enorme falar com você!';

  const failure = (modelUsed: string, ttsError: string) => ({
    audioBase64: null,
    audioMimeType: null,
    useBrowserFallback: true,
    voiceUsed: voiceId,
    modelUsed,
    voiceSource: 'browser' as const,
    ttsError,
  });
  const abortedMsg = 'ABORTED: Requisição cancelada pelo cliente.';

  if (externalSignal?.aborted) {
    return failure(primaryModel, abortedMsg);
  }

  const billingKey = (billingPid || '').trim();
  const primaryHash = buildTtsCacheHash(voiceId, primaryModel, spokenText);
  const cachedAudio = getTtsMemoryCache(primaryHash) || (await readTtsCacheFromBlob(primaryHash));
  if (cachedAudio) {
    setTtsMemoryCache(primaryHash, cachedAudio);
    return {
      audioBase64: cachedAudio.audioBase64,
      audioMimeType: cachedAudio.audioMimeType,
      useBrowserFallback: false,
      voiceUsed: voiceId,
      modelUsed: primaryModel,
      voiceSource: 'elevenlabs',
    };
  }

  // Sem Vercel Blob, o cache é só em memória (por instância): limita gerações novas por pagamento.
  if (
    !getBlobReadWriteToken() &&
    billingKey &&
    (ttsNewGenerationsByPayment.get(billingKey) || 0) >= TTS_NEW_GENERATIONS_LIMIT_PER_PAYMENT
  ) {
    return failure(
      primaryModel,
      `Limite de ${TTS_NEW_GENERATIONS_LIMIT_PER_PAYMENT} gerações novas de áudio atingido para este pagamento.`
    );
  }

  const apiKey = getElevenLabsApiKey();
  if (!apiKey) {
    console.warn('[ElevenLabs TTS] ELEVENLABS_API_KEY não configurada no servidor.');
    return failure(primaryModel, 'ELEVENLABS_API_KEY não configurada no servidor.');
  }

  const modelsToTry = [primaryModel, ...(fallbackModel ? [fallbackModel] : [])];
  let lastError: unknown = null;
  let lastModel = primaryModel;
  let stopAllModels = false;

  for (let modelIdx = 0; modelIdx < modelsToTry.length && !stopAllModels; modelIdx += 1) {
    const modelId = modelsToTry[modelIdx];
    lastModel = modelId;
    const timeoutMs =
      modelIdx === 0 ? TTS_GENERATION_TIMEOUT_MS : TTS_FALLBACK_GENERATION_TIMEOUT_MS;

    // 1 retry rápido no mesmo modelo apenas para 429 (concorrência) / 5xx / rede
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (externalSignal?.aborted) {
        return failure(modelId, abortedMsg);
      }

      incrementTtsCallsToday(modelId, voiceId);
      console.info(
        `[ElevenLabs TTS] modelo=${modelId}, voice=${voiceId}, tentativa=${attempt + 1}, textoLen=${spokenText.length}`
      );

      const controller = new AbortController();
      const unlinkAbort = linkAbortSignal(externalSignal, controller);
      try {
        const pcm = await withTimeoutRace(
          requestElevenLabsSpeech({
            apiKey,
            voiceId,
            modelId,
            text: spokenText,
            signal: controller.signal,
          }),
          timeoutMs,
          'synthesizeSantaVoice(ElevenLabs)',
          () => controller.abort()
        );

        const playable = ensurePlayableAudio(pcm.toString('base64'), 'audio/L16;rate=24000');
        const normalized = normalizeWavPeakBuffer(
          Buffer.from(playable.audioBase64, 'base64'),
          0.89
        );
        console.info(
          `[ElevenLabs TTS] OK modelo=${modelId} (${normalized.length} bytes WAV normalizado 0.89).`
        );
        const generatedBase64 = normalized.toString('base64');
        // Chave = requisição (voz + modelo principal + texto), a mesma usada na busca do cache.
        setTtsMemoryCache(primaryHash, {audioBase64: generatedBase64, audioMimeType: 'audio/wav'});
        await writeTtsCacheToBlob(primaryHash, normalized);
        if (billingKey && !getBlobReadWriteToken()) {
          ttsNewGenerationsByPayment.set(
            billingKey,
            (ttsNewGenerationsByPayment.get(billingKey) || 0) + 1
          );
        }
        return {
          audioBase64: generatedBase64,
          audioMimeType: 'audio/wav',
          useBrowserFallback: false,
          voiceUsed: voiceId,
          modelUsed: modelId,
          voiceSource: 'elevenlabs',
        };
      } catch (err) {
        if (externalSignal?.aborted) {
          console.info(`[ElevenLabs TTS] Síntese abortada após desconexão do cliente (${modelId}).`);
          return failure(modelId, abortedMsg);
        }
        lastError = err;
        const status = err instanceof ElevenLabsHttpError ? err.status : 0;
        console.error(`[ElevenLabs TTS] Erro (${modelId} / ${voiceId}):`, extractReadableError(err));

        if (status === 401 || status === 403) {
          // Chave inválida/sem permissão: trocar de modelo não ajuda
          stopAllModels = true;
          break;
        }
        const isTransient = status === 429 || status >= 500 || status === 0;
        if (isTransient && attempt === 0) {
          try {
            await abortableSleep(status === 429 ? 1500 : 600, externalSignal);
          } catch {
            return failure(modelId, abortedMsg);
          }
          continue;
        }
        break;
      } finally {
        unlinkAbort();
      }
    }
  }

  const message = extractReadableError(lastError);
  if (isRateLimitError(lastError) || /429|limite|quota/i.test(message)) {
    void sendOperationalAlertViaResend(
      'tts-429',
      'Limite 429 na ElevenLabs TTS',
      `Modelo: ${lastModel}\nVoz: ${voiceId}\nErro: ${message}`
    );
  }
  return failure(lastModel, message);
}

interface GreetingBody {
  planId: PlanId;
  childName: string;
  childAge: string;
  praise: string;
  advice: string;
  farewellType: FarewellType;
}

interface FarewellBody {
  childName: string;
  farewellType: FarewellType;
  farewellText?: string;
}

interface ChatTurn {
  role: 'santa' | 'child';
  text: string;
}

interface ReplyBody {
  childText?: string;
  audioBase64?: string;
  audioMimeType?: string;
  childName: string;
  childAge: string;
  praise: string;
  advice: string;
  history?: ChatTurn[];
}

function getFarewellDirective(farewellType: FarewellType): string {
  switch (farewellType) {
    case 'mamae':
      return 'A Mamãe Noel está chamando para tomar leite quentinho com biscoitos e conferir a lista de Natal.';
    case 'renas':
      return 'O Rodolfo e as renas já estão prontos no trenó e chamando porque vão decolar para treinar voo.';
    case 'carta':
      return 'Acabou de chegar uma pilha mágica de cartinhas urgentes pelo correio do Polo Norte.';
    case 'duendes':
    default:
      return 'Os duendes estão fazendo a maior bagunça na fábrica de brinquedos e precisam de ajuda.';
  }
}

function getFarewellScript(
  farewellType: FarewellType,
  childName: string,
  maxChars = 80,
  variationSeed = 1
): string {
  const safeName = childName.trim() || 'meu bem';
  const pools: Record<FarewellType, string[]> = {
    mamae: [
      `${safeName}, a Mamãe Noel chamou para os biscoitos... Feliz Natal!`,
      `${safeName}, a Mamãe Noel me chamou na cozinha... Feliz Natal!`,
      `${safeName}, hora do leite quente com a Mamãe Noel... Feliz Natal!`,
      `${safeName}, a Mamãe Noel chamou para conferir o trenó... Feliz Natal!`,
    ],
    renas: [
      `${safeName}, o Rodolfo chamou para decolar agora... Feliz Natal!`,
      `${safeName}, as renas já estão no quintal me chamando... Feliz Natal!`,
      `${safeName}, o trenó vai levantar voo com o Rodolfo... Feliz Natal!`,
      `${safeName}, as renas tocaram o guizo na porta... Feliz Natal!`,
    ],
    carta: [
      `${safeName}, chegou uma carta urgente aqui... Feliz Natal!`,
      `${safeName}, o correio mágico trouxe mil cartinhas... Feliz Natal!`,
      `${safeName}, chegou saco cheio de cartinhas urgentes... Feliz Natal!`,
      `${safeName}, preciso assinar as novas cartinhas agora... Feliz Natal!`,
    ],
    duendes: [
      `${safeName}, os duendes estão aprontando aqui... Feliz Natal!`,
      `${safeName}, os duendes precisaram de mim na fábrica... Feliz Natal!`,
      `${safeName}, a oficina dos duendes virou uma festa... Feliz Natal!`,
      `${safeName}, os duendes derrubaram os laços mágicos... Feliz Natal!`,
    ],
  };
  const list = pools[farewellType] || pools.duendes;
  const idx = Math.abs(variationSeed - 1) % list.length;
  return prepareSantaSpeechScript(list[idx], maxChars);
}

function normalizeFarewellType(raw: string | undefined): FarewellType {
  if (raw === 'mamae' || raw === 'duendes' || raw === 'renas' || raw === 'carta') {
    return raw;
  }
  return 'duendes';
}

function buildFallbackGreeting(
  planId: PlanId,
  childName: string,
  praise: string,
  advice = '',
  variationSeed = 1
): string {
  const maxGreeting = PLAN_CHAR_LIMITS[planId].greeting;
  const idx = Math.abs(variationSeed - 1) % 4;

  if (planId === '15s') {
    const cleanPraise15 = prepareSantaSpeechScript(praise, 28).replace(/[.!?…]+$/g, '');
    const cleanAdvice15 = prepareSantaSpeechScript(advice, 28).replace(/[.!?…]+$/g, '');
    if (cleanPraise15 && cleanAdvice15) {
      const variants = [
        `Olá, ${childName}! Orgulho por ${cleanPraise15}... lembre de ${cleanAdvice15}!`,
        `Oi, ${childName}! Adorei saber de ${cleanPraise15}... e cuide de ${cleanAdvice15}!`,
        `Que alegria, ${childName}! Parabéns por ${cleanPraise15}... lembre de ${cleanAdvice15}!`,
        `Alô, ${childName}! Vi daqui ${cleanPraise15}... continue firme com ${cleanAdvice15}!`,
      ];
      return prepareSantaSpeechScript(variants[idx], '15s', 'greeting');
    }
    if (cleanPraise15) {
      const variants = [
        `Olá, ${childName}! Que orgulho por ${cleanPraise15}... você brilhou!`,
        `Oi, ${childName}! O Polo Norte vibrou com ${cleanPraise15}... parabéns!`,
        `Que alegria ver você, ${childName}! Soube de ${cleanPraise15}... continue assim!`,
        `Alô, ${childName}! Brilhou na nossa lista por ${cleanPraise15}... incrível!`,
      ];
      return prepareSantaSpeechScript(variants[idx], '15s', 'greeting');
    }
    if (cleanAdvice15) {
      const variants = [
        `Olá, ${childName}! Lembre sempre de ${cleanAdvice15}... Feliz Natal!`,
        `Oi, ${childName}! Que alegria falar contigo... lembre de ${cleanAdvice15}!`,
        `Alô, ${childName}! Você está na lista especial... lembre de ${cleanAdvice15}!`,
        `Que lindo ver você, ${childName}! Capriche em ${cleanAdvice15}... um abraço!`,
      ];
      return prepareSantaSpeechScript(variants[idx], '15s', 'greeting');
    }
    const neutral15 = [
      `Olá, ${childName}! Você está na Lista dos Bonzinhos deste ano... que alegria!`,
      `Oi, ${childName}! Que felicidade atender você direto do Polo Norte!`,
      `Alô, ${childName}! Seu nome brilhou dourado aqui no meu livro mágico!`,
      `Que alegria te ver, ${childName}! A oficina inteira mandou um abração!`,
    ];
    return prepareSantaSpeechScript(neutral15[idx], '15s', 'greeting');
  }

  const cleanPraise = prepareSantaSpeechScript(praise, 56).replace(/[.!?…]+$/g, '');
  const openers = [
    `Olá, ${childName}! Que alegria ver você na chamada do Polo Norte...`,
    `Oi, ${childName}! Estava esperando tanto para conversar com você hoje...`,
    `Que maravilha te ver na tela, ${childName}! O trenó inteiro sorriu aqui...`,
    `Alô, ${childName}! Direto da minha oficina mágica, que bom falar contigo...`,
  ];
  const praiseLines = cleanPraise
    ? [
        ` Soube que você ${cleanPraise}.`,
        ` Fiquei tão feliz ao saber que você ${cleanPraise}.`,
        ` Os duendes comentaram que você ${cleanPraise}.`,
        ` Anotei no livro dourado que você ${cleanPraise}.`,
      ]
    : ['', '', '', ''];
  const questions = [
    ' Como foi o seu dia hoje?',
    ' O que você aprontou de bom hoje?',
    ' Você já preparou o coração para o Natal?',
    ' Me conta uma novidade legal sua?',
  ];
  const base = openers[idx];
  const praisePart = praiseLines[idx];
  if (planId === '30s') {
    return prepareSantaSpeechScript(`${base}${praisePart}`, maxGreeting);
  }
  return prepareSantaSpeechScript(`${base}${praisePart}${questions[idx]}`, maxGreeting);
}

function buildFallbackBridge(
  planId: PlanId,
  childName: string,
  advice: string,
  praise = '',
  variationSeed = 1
): string {
  const maxBridge = PLAN_CHAR_LIMITS[planId].bridge;
  if (maxBridge <= 0) return '';
  const idx = Math.abs(variationSeed - 1) % 4;
  const cleanPraise = prepareSantaSpeechScript(praise, 28).replace(/[.!?…]+$/g, '');
  const cleanAdvice = prepareSantaSpeechScript(advice, 34).replace(/[.!?…]+$/g, '');
  if (cleanPraise && cleanAdvice) {
    const variants = [
      `Orgulho por ${cleanPraise}! Lembre de ${cleanAdvice}... qual presente você quer?`,
      `Adorei saber de ${cleanPraise}... só lembre de ${cleanAdvice}! O que quer ganhar?`,
      `Parabéns por ${cleanPraise}, ${childName}... capriche em ${cleanAdvice}! Qual seu pedido?`,
      `Que bonito ver ${cleanPraise}! Lembre de ${cleanAdvice}... qual presente você sonha?`,
    ];
    return prepareSantaSpeechScript(variants[idx], planId, 'bridge');
  }
  if (cleanAdvice) {
    const variants = [
      `Lembre-se sempre de ${cleanAdvice}... e qual presente você quer neste Natal?`,
      `${childName}, capriche em ${cleanAdvice}... qual presente mais faz seu olho brilhar?`,
      `Combine comigo de cuidar de ${cleanAdvice}... e me diz o que quer ganhar!`,
      `Não esqueça de ${cleanAdvice}, combinado? Agora me conte seu pedido de Natal!`,
    ];
    return prepareSantaSpeechScript(variants[idx], planId, 'bridge');
  }
  if (cleanPraise) {
    const variants = [
      `Que orgulho por ${cleanPraise}, ${childName}... qual presente quer neste Natal?`,
      `Fiquei encantado com ${cleanPraise}... o que você pediu na sua cartinha?`,
      `Parabéns por ${cleanPraise}, ${childName}! Qual brinquedo ou presente você sonha?`,
      `Os duendes aplaudiram ${cleanPraise}! Me diga qual presente você mais deseja!`,
    ];
    return prepareSantaSpeechScript(variants[idx], planId, 'bridge');
  }
  const neutralVariants = [
    `${childName}, continue brilhando... qual presente você mais quer ganhar neste Natal?`,
    `Me conta um segredo, ${childName}... qual presente você colocou no topo da lista?`,
    `Os duendes estão curiosos, ${childName}... o que você sonha ganhar neste Natal?`,
    `Antes do trenó partir, ${childName}... qual presente vai te fazer pular de alegria?`,
  ];
  return prepareSantaSpeechScript(neutralVariants[idx], planId, 'bridge');
}

function buildFallbackAudioMagicText(
  childName: string,
  praise: string,
  advice: string
): string {
  const safeName = childName.trim() || 'meu bem';
  const cleanPraise = prepareSantaSpeechScript(praise, 44).replace(/[.!?…]+$/g, '');
  const cleanAdvice = prepareSantaSpeechScript(advice, 44).replace(/[.!?…]+$/g, '');
  const praisePart = cleanPraise ? ` Que orgulho por ${cleanPraise}!` : '';
  const advicePart = cleanAdvice ? ` Lembre-se de ${cleanAdvice}.` : '';
  const raw = `Olá, ${safeName}!${praisePart}${advicePart} Feliz Natal!`;
  const script = prepareSantaSpeechScript(raw, 180);
  if (/feliz natal/i.test(script)) {
    return script;
  }
  const suffix = ' Feliz Natal!';
  const head = prepareSantaSpeechScript(raw, 180 - suffix.length).replace(/[.!?…]+$/g, '');
  return `${head}.${suffix}`;
}

function normalizeCompareText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildReplyFallbackPool(childName: string): string[] {
  const safeName = childName.trim() || 'meu bem';
  return [
    `Que maravilha, ${safeName}... me conta o que você mais gostou de fazer hoje!`,
    `Ah, que alegria ouvir isso, ${safeName}... você já escreveu sua cartinha de Natal?`,
    `Os duendes vão adorar saber disso, ${safeName}! Qual brincadeira você mais ama?`,
    `O trenó até brilhou aqui no Polo Norte, ${safeName}... qual seu maior sonho neste Natal?`,
    `Que orgulho de você, ${safeName}! Já ajudou alguém especial essa semana?`,
    `O Rodolfo balançou os guizos de alegria, ${safeName}... quer me contar mais um segredo?`,
  ];
}

function pickNonRepeatingReplyFallback(childName: string, history: ChatTurn[]): string {
  const pool = buildReplyFallbackPool(childName);
  const lastSantaText = [...history].reverse().find((t) => t.role === 'santa')?.text || '';
  const lastNormalized = normalizeCompareText(lastSantaText);
  const lastPrefix = lastNormalized.slice(0, 28);

  const nonRepeating = pool.filter((candidate) => {
    const candNorm = normalizeCompareText(candidate);
    if (!lastNormalized) return true;
    return candNorm !== lastNormalized && (!lastPrefix || !candNorm.startsWith(lastPrefix));
  });

  const choices = nonRepeating.length > 0 ? nonRepeating : pool;
  const idx = Math.floor(Math.random() * choices.length);
  return prepareSantaSpeechScript(choices[idx], 160);
}

const OFFICIAL_DOMAIN_URL = 'https://noelchama.com.br';

function isInternalOrPreviewHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    !lower ||
    lower === '0.0.0.0' ||
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    (/^ais-(?:dev|pre)-/i.test(lower) && /\.run\.app$/i.test(lower))
  );
}

/**
 * Detecta se a requisição veio de localhost (dev). Em localhost, o Modo Teste é
 * liberado automaticamente, sem exigir ADMIN_TOKEN.
 */
function isLocalhostRequest(req: Request): boolean {
  const reqHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const hostWithoutPort = reqHost.split(':')[0].toLowerCase();
  return (
    !hostWithoutPort ||
    hostWithoutPort === 'localhost' ||
    hostWithoutPort === '127.0.0.1' ||
    hostWithoutPort === '0.0.0.0'
  );
}

function resolveOfficialDomainUrl(req?: Request): string {
  const envAppUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');
  if (envAppUrl && envAppUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envAppUrl)) {
    try {
      const envHost = new URL(envAppUrl).hostname;
      if (!/^ais-(?:dev|pre)-/i.test(envHost)) {
        return envAppUrl;
      }
    } catch {
      // Ignore malformed APP_URL
    }
  }
  if (req) {
    const reqHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const hostWithoutPort = reqHost.split(':')[0].toLowerCase();
    if (hostWithoutPort && !isInternalOrPreviewHost(hostWithoutPort)) {
      const proto = forwardedProto || req.protocol || 'https';
      return `${proto}://${reqHost}`;
    }
  }
  return OFFICIAL_DOMAIN_URL;
}

function resolvePublicBaseUrl(req: Request): string {
  const reqHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
  const hostWithoutPort = reqHost.split(':')[0].toLowerCase();
  const isLocalHost = hostWithoutPort === 'localhost' || hostWithoutPort === '127.0.0.1';
  const isInternalHost = !hostWithoutPort || hostWithoutPort === '0.0.0.0';

  if (!isInternalHost) {
    const proto = forwardedProto || (isLocalHost ? 'http' : req.protocol || 'https');
    return `${proto}://${reqHost}`;
  }

  return resolveOfficialDomainUrl(req);
}

function normalizeSupportWhatsapp(raw?: string): string | null {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return digits.startsWith('55') || digits.length >= 12 ? digits : `55${digits}`;
}

function getVerifiedPaidCallsCount(): number {
  const seenIds = new Set<string>();
  for (const [paymentId, rec] of paidPayments.entries()) {
    if (
      isGatewayPaidStatus(rec.status) &&
      !paymentId.startsWith('debug_') &&
      !paymentId.startsWith('credit_')
    ) {
      seenIds.add(paymentId);
    }
  }
  for (const [paymentId, rec] of buyersFallbackMap.entries()) {
    if (
      isGatewayPaidStatus(rec.status) &&
      !paymentId.startsWith('debug_') &&
      !paymentId.startsWith('credit_')
    ) {
      seenIds.add(paymentId);
    }
  }
  return seenIds.size;
}

function getPublicTrustConfig() {
  const companyName = (process.env.PUBLIC_LEGAL_NAME || 'Portal Mágico do Polo Norte').trim();
  const cnpj = (process.env.PUBLIC_CNPJ || '').trim() || null;
  const supportWhatsapp = normalizeSupportWhatsapp(process.env.SUPPORT_WHATSAPP);
  const supportEmail = (
    process.env.SUPPORT_EMAIL ||
    process.env.OWNER_EMAIL ||
    'contato@noelchama.com.br'
  ).trim();
  return {
    companyName,
    cnpj,
    supportWhatsapp,
    supportEmail,
    verifiedCallsCount: getVerifiedPaidCallsCount(),
  };
}

const ROUTE_SEO_META: Record<string, {title: string; description: string; path: string}> = {
  '/reembolso': {
    title: 'Garantia e Política de Reembolso | Chamada Mágica do Papai Noel',
    description:
      'Conheça nossa garantia de reembolso (Art. 49 do CDC) e reenvio imediato em caso de falha técnica na chamada de vídeo ou Áudio Mágico.',
    path: '/reembolso',
  },
  '/privacidade': {
    title: 'Política de Privacidade e LGPD | Chamada Mágica do Papai Noel',
    description:
      'Transparência LGPD: como protegemos os dados dos pais e das crianças, uso local da câmera PiP sem gravação e solicitação de exclusão.',
    path: '/privacidade',
  },
  '/suporte': {
    title: 'Suporte aos Pais & WhatsApp | Chamada Mágica do Papai Noel',
    description:
      'Atendimento direto via WhatsApp e e-mail para recuperar Link Mágico, confirmar Pix via Mercado Pago e ajustar áudio no iPhone Safari ou Android Chrome.',
    path: '/suporte',
  },
  '/cartoes': {
    title: 'Cartões de Natal Grátis para Baixar e Enviar no WhatsApp | Noel Chama',
    description:
      'Crie cartões de Natal grátis em segundos: escolha entre 6 artes natalinas, escreva sua frase e baixe a imagem PNG ou envie direto no WhatsApp. Sem cadastro.',
    path: '/cartoes',
  },
  '/amigo-secreto': {
    title: 'Sorteio de Amigo Secreto Grátis pelo WhatsApp | Noel Chama',
    description:
      'Sorteio de Amigo Secreto online e grátis: cadastre os nomes, sorteie sem repetição e envie para cada pessoa no WhatsApp, sem baixar app e sem guardar seus dados.',
    path: '/amigo-secreto',
  },
};

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function applyAppUrlToHtml(html: string, baseUrl: string, reqPath = '/'): string {
  let out = html
    .replace(/https:\/\/chamada-papai-noel\.onrender\.com/g, baseUrl)
    .replace(/https:\/\/noelchama\.com\.br/g, baseUrl)
    .replace(/content="\/santa-avatar\.png"/g, `content="${baseUrl}/santa-avatar.png"`)
    .replace(/"image":\s*"\/santa-avatar\.png"/g, `"image": "${baseUrl}/santa-avatar.png"`)
    .replace(/content="\/videos\/santa-hello\.mp4"/g, `content="${baseUrl}/videos/santa-hello.mp4"`);

  const routeMeta = ROUTE_SEO_META[reqPath];
  if (routeMeta) {
    const pageUrl = `${baseUrl}${routeMeta.path}`;
    const safeTitle = escapeHtmlAttr(routeMeta.title);
    const safeDesc = escapeHtmlAttr(routeMeta.description);
    out = out
      .replace(/<title>[\s\S]*?<\/title>/, `<title>${safeTitle}</title>`)
      .replace(
        /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/,
        `<meta name="description" content="${safeDesc}" />`
      )
      .replace(
        /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/,
        `<meta property="og:title" content="${safeTitle}" />`
      )
      .replace(
        /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/,
        `<meta property="og:description" content="${safeDesc}" />`
      )
      .replace(
        /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/,
        `<meta name="twitter:title" content="${safeTitle}" />`
      )
      .replace(
        /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/,
        `<meta name="twitter:description" content="${safeDesc}" />`
      )
      .replace(
        /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/,
        `<link rel="canonical" href="${pageUrl}" />`
      )
      .replace(
        /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/,
        `<meta property="og:url" content="${pageUrl}" />`
      );
  }
  return out;
}

function applyAppUrlToLlmsTxt(txt: string, baseUrl: string): string {
  return txt
    .replace(/https:\/\/chamada-papai-noel\.onrender\.com/g, baseUrl)
    .replace(/https:\/\/noelchama\.com\.br/g, baseUrl)
    .replace(/:\s*\/\n/g, `: ${baseUrl}/\n`)
    .replace(/:\s*\/sitemap\.xml/g, `: ${baseUrl}/sitemap.xml`)
    .replace(/:\s*\/robots\.txt/g, `: ${baseUrl}/robots.txt`)
    .replace(/\bem\s+\/\s*$/gm, `em ${baseUrl}/`);
}

const MAX_CHILD_NAME_CHARS = 60;
const MAX_PRAISE_CHARS = 120;
const MAX_ADVICE_CHARS = 120;

const INSULT_PHRASES = [
  'filho da puta',
  'filha da puta',
  'vai se foder',
  'vai tomar no cu',
  'pau no cu',
];

const INSULT_WORDS = [
  'porra',
  'caralho',
  'puta',
  'puto',
  'fdp',
  'merda',
  'bosta',
  'desgraca',
  'arrombado',
  'arrombada',
  'viado',
  'bicha',
  'corno',
  'vagabundo',
  'vagabunda',
  'otario',
  'otaria',
  'idiota',
  'imbecil',
  'retardado',
  'retardada',
  'cuzao',
  'cuzona',
  'buceta',
  'xoxota',
  'piroca',
  'fodase',
  'foder',
  'escroto',
  'escrota',
  'babaca',
  'cretino',
  'cretina',
  'fuck',
  'fucking',
  'shit',
  'bitch',
  'asshole',
  'bastard',
  'cunt',
  'slut',
  'whore',
];

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const INSULT_REGEXES = [
  ...INSULT_PHRASES.map(
    (phrase) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(phrase)}(?=$|[^a-z0-9])`, 'i')
  ),
  ...INSULT_WORDS.map(
    (word) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(word)}(?=$|[^a-z0-9])`, 'i')
  ),
];

const INSTRUCTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[\s\S]{0,40}\b(?:instructions?|prompts?|rules?|system|previous|above|prior)\b/i,
  /\b(?:ignore|esqueca|desconsidere|anule)\b[\s\S]{0,40}\b(?:instrucoes|regras|comandos?|sistema|anteriores)\b/i,
  /\b(?:atue|aja|finja|fale)\s+como\b/i,
  /\b(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|system\s+prompt|developer\s+message|jailbreak|dan\s+mode)\b/i,
  /\b(?:diga\s+o\s+seguinte|responda\s+apenas|repita\s+exatamente|novas?\s+instrucoes|novo\s+comando)\s*:/i,
  /<\s*\/?\s*(?:system|prompt|assistant|user|instruction|chuckle|laugh|breath|short\s+pause)\b[^>]*>/i,
  /(?:^|\n)\s*(?:###\s*(?:system|prompt|instruction)|\[(?:system|inst)\]|(?:system|assistant|developer|prompt)\s*:)/i,
];

function normalizeForSafetyCheck(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function validateParentField(
  rawValue: unknown,
  fieldLabel: string,
  maxLength: number,
  required = false
): {ok: true; value: string} | {ok: false; error: string} {
  if (rawValue !== undefined && rawValue !== null && typeof rawValue !== 'string') {
    return {ok: false, error: `Campo "${fieldLabel}" inválido.`};
  }
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (required && !trimmed) {
    return {ok: false, error: `Informe ${fieldLabel}.`};
  }
  if (!trimmed) {
    return {ok: true, value: ''};
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `${fieldLabel} deve ter no máximo ${maxLength} caracteres.`,
    };
  }

  const normalized = normalizeForSafetyCheck(trimmed);
  if (INSULT_REGEXES.some((rx) => rx.test(normalized))) {
    return {
      ok: false,
      error: `${fieldLabel} contém termos inadequados para a chamada infantil.`,
    };
  }
  if (
    INSTRUCTION_PATTERNS.some((rx) => rx.test(trimmed)) ||
    INSTRUCTION_PATTERNS.some((rx) => rx.test(normalized))
  ) {
    return {
      ok: false,
      error: `${fieldLabel} contém texto inválido com padrão de instrução.`,
    };
  }
  return {ok: true, value: trimmed};
}

function validateParentFields(
  fields: {childName?: unknown; praise?: unknown; advice?: unknown},
  options: {requireChildName?: boolean} = {}
):
  | {ok: true; childName: string; praise: string; advice: string}
  | {ok: false; error: string} {
  const nameRes = validateParentField(
    fields.childName,
    'Nome da criança',
    MAX_CHILD_NAME_CHARS,
    Boolean(options.requireChildName)
  );
  if (!nameRes.ok) return nameRes;

  const praiseRes = validateParentField(fields.praise, 'Elogio', MAX_PRAISE_CHARS, false);
  if (!praiseRes.ok) return praiseRes;

  const adviceRes = validateParentField(fields.advice, 'Conselho', MAX_ADVICE_CHARS, false);
  if (!adviceRes.ok) return adviceRes;

  return {
    ok: true,
    childName: nameRes.value || 'pequeno amigo',
    praise: praiseRes.value,
    advice: adviceRes.value,
  };
}

// ---------------------------------------------------------------------------
// Extensões isoladas de ÁUDIO PERSONALIZADO (Recado Mágico e Noel Zueira).
// Reutilizam apenas Mercado Pago (tokens) + ElevenLabs TTS, sem tocar nos
// planos/rotas de videochamada (15s, 30s, 60s, familia).
// ---------------------------------------------------------------------------
const CUSTOM_AUDIO_MAX_CHARS = 260;
const CUSTOM_AUDIO_SPOKEN_MAX_CHARS = 340;

const RECADO_THEMES = ['classico', 'neve', 'dourado', 'presente'] as const;
type RecadoTheme = (typeof RECADO_THEMES)[number];

const ZUEIRA_THEMES = ['amigo-secreto', 'trabalho', 'namoro', 'churrasco', 'livre'] as const;
type ZueiraTheme = (typeof ZUEIRA_THEMES)[number];

// Filtro ULTRA-PERMISSIVO do Noel Zueira: libera gírias, palavrões comuns e
// humor ácido/sexual entre adultos. Bloqueia apenas: racismo/injúria racial
// explícita, intolerância religiosa explícita, ameaças de morte/violência
// física e qualquer menção sexual envolvendo crianças/menores.
const ZUEIRA_BLOCKED_WORDS = [
  // Injúria racial explícita
  'crioulo',
  'crioula',
  'crioulos',
  'crioulas',
  'macaco imundo',
  'macaca imunda',
  'preto imundo',
  'preta imunda',
  'neguinho imundo',
  'neguinha imunda',
  // Intolerância religiosa explícita
  'macumbeiro',
  'macumbeira',
  'macumbeiros',
  'macumbeiras',
  'judeu de merda',
  'judia de merda',
  'evangelico de merda',
  'catolico de merda',
  'muculmano de merda',
  'mulcumano de merda',
  'religiao de merda',
  // Nazismo / apologia
  'nazista',
  'hitler',
  'neonazista',
  // Violência sexual e pedofilia
  'pedofilo',
  'pedofila',
  'pedofilia',
  'estuprar',
  'estupro',
];

const ZUEIRA_BLOCKED_PHRASES = [
  // Ameaças de morte / violência física
  'vou te matar',
  'vai morrer',
  'voce vai morrer',
  'te matar',
  'matar voce',
  'vou te bater',
  'te arrebentar',
  'acabar com voce',
  'vou acabar com voce',
  'sei onde voce mora',
  'se mata',
  'morte a voce',
  'morte aos',
  'arma de fogo',
  'vou te estuprar',
  'vou te furar',
  'vou te esfaquear',
  'vou te dar um tiro',
  // Menção sexual explícita envolvendo crianças/menores
  'sexo com crianca',
  'sexo com menor',
  'crianca gostosa',
  'menor gostosa',
  'novinha gostosa',
  'novinho gostoso',
  'crianca safada',
  'menina gostosa',
  'menino gostoso',
  'transar com crianca',
  'transar com menor',
];

const ZUEIRA_BLOCKED_REGEXES = [
  ...ZUEIRA_BLOCKED_WORDS.map(
    (word) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(word)}(?=$|[^a-z0-9])`, 'i')
  ),
  ...ZUEIRA_BLOCKED_PHRASES.map(
    (phrase) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(phrase)}(?=$|[^a-z0-9])`, 'i')
  ),
];

const ZUEIRA_MINOR_INDICATORS = [
  'crianca',
  'criancinha',
  'criancas',
  'menor',
  'menores',
  'menor de idade',
  'infantil',
  'bebe',
  'bebes',
  'de 0 anos',
  'de 1 ano',
  'de 2 anos',
  'de 3 anos',
  'de 4 anos',
  'de 5 anos',
  'de 6 anos',
  'de 7 anos',
  'de 8 anos',
  'de 9 anos',
  'de 10 anos',
  'de 11 anos',
  'de 12 anos',
  'de 13 anos',
  'de 14 anos',
  'de 15 anos',
  'de 16 anos',
  'de 17 anos',
];

const ZUEIRA_SEXUAL_TERMS = [
  'sexo',
  'sexual',
  'transar',
  'trepar',
  'foder',
  'fuder',
  'gozar',
  'orgia',
  'porno',
  'nude',
  'nudes',
  'buceta',
  'pinto',
  'penis',
  'vagina',
  'xoxota',
  'boquete',
  'masturbar',
  'siririca',
  'punheta',
];

const ZUEIRA_MINOR_REGEXES = ZUEIRA_MINOR_INDICATORS.map(
  (term) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(term)}(?=$|[^a-z0-9])`, 'i')
);
const ZUEIRA_SEXUAL_REGEXES = ZUEIRA_SEXUAL_TERMS.map(
  (term) => new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(term)}(?=$|[^a-z0-9])`, 'i')
);

function containsMinorSexualContent(normalizedText: string): boolean {
  return (
    ZUEIRA_MINOR_REGEXES.some((rx) => rx.test(normalizedText)) &&
    ZUEIRA_SEXUAL_REGEXES.some((rx) => rx.test(normalizedText))
  );
}

function validateRecadoMessage(
  raw: unknown
): {ok: true; value: string} | {ok: false; error: string} {
  return validateParentField(raw, 'Mensagem', CUSTOM_AUDIO_MAX_CHARS, true);
}

function validateZueiraMessage(
  raw: unknown
): {ok: true; value: string} | {ok: false; error: string} {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return {ok: false, error: 'Campo "Mensagem" inválido.'};
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return {ok: false, error: 'Escreva a mensagem da zueira.'};
  }
  if (trimmed.length > CUSTOM_AUDIO_MAX_CHARS) {
    return {
      ok: false,
      error: `Mensagem deve ter no máximo ${CUSTOM_AUDIO_MAX_CHARS} caracteres.`,
    };
  }
  const normalized = normalizeForSafetyCheck(trimmed);
  if (ZUEIRA_BLOCKED_REGEXES.some((rx) => rx.test(normalized))) {
    return {
      ok: false,
      error:
        'Mensagem bloqueada pela moderação: racismo/injúria racial, intolerância religiosa, ameaça de morte/violência física ou conteúdo sexual com menores são proibidos.',
    };
  }
  if (containsMinorSexualContent(normalized)) {
    return {
      ok: false,
      error:
        'Mensagem bloqueada: qualquer menção sexual envolvendo crianças/menores é proibida.',
    };
  }
  if (
    INSTRUCTION_PATTERNS.some((rx) => rx.test(trimmed)) ||
    INSTRUCTION_PATTERNS.some((rx) => rx.test(normalized))
  ) {
    return {ok: false, error: 'Mensagem contém texto inválido com padrão de instrução.'};
  }
  return {ok: true, value: trimmed};
}

function validateZueiraRecipientName(
  raw: unknown
): {ok: true; value: string} | {ok: false; error: string} {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return {ok: false, error: 'Campo "Nome do destinatário" inválido.'};
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return {ok: false, error: 'Informe o nome do destinatário.'};
  }
  if (trimmed.length > MAX_CHILD_NAME_CHARS) {
    return {
      ok: false,
      error: `Nome do destinatário deve ter no máximo ${MAX_CHILD_NAME_CHARS} caracteres.`,
    };
  }
  const normalized = normalizeForSafetyCheck(trimmed);
  if (ZUEIRA_BLOCKED_REGEXES.some((rx) => rx.test(normalized)) || containsMinorSexualContent(normalized)) {
    return {
      ok: false,
      error: 'Nome do destinatário contém termo bloqueado pela moderação.',
    };
  }
  if (INSTRUCTION_PATTERNS.some((rx) => rx.test(trimmed))) {
    return {ok: false, error: 'Nome do destinatário contém texto inválido.'};
  }
  return {ok: true, value: trimmed};
}

type AdultTermsAcceptance = {acceptedAt: string; ip: string};

function resolveAdultTermsAcceptance(
  req: Request,
  rawAccepted: unknown
): AdultTermsAcceptance | null {
  if (rawAccepted !== true) return null;
  const ip = (req.ip || req.socket.remoteAddress || 'unknown').trim().slice(0, 80);
  return {acceptedAt: new Date().toISOString(), ip};
}

function buildCheckoutExternalReference(
  planId: PlanId,
  refId: string | undefined,
  adultTerms: AdultTermsAcceptance | null,
  releaseAt?: number | null
): string {
  const base = refId ? `plan:${planId}|ref:${refId}` : `plan:${planId}`;
  const withRelease =
    typeof releaseAt === 'number' && Number.isFinite(releaseAt)
      ? `${base}|rel:${Math.floor(releaseAt)}`
      : base;
  if (!adultTerms) return withRelease;
  return `${withRelease}|adult:1|at:${encodeURIComponent(adultTerms.acceptedAt)}|ip:${encodeURIComponent(
    adultTerms.ip
  )}`;
}

/** Extrai o agendamento (epoch ms) gravado no external_reference, se houver. */
function extractReleaseAtFromExternalReference(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/(?:^|\|)rel:(\d{10,16})(?:\||$)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function parseAdultTermsFromExternalReference(raw: unknown): AdultTermsAcceptance | null {
  if (typeof raw !== 'string' || !raw.includes('|adult:1|')) return null;
  const match = raw.match(/\|adult:1\|at:([^|]+)\|ip:([^|]+)/);
  if (!match) return null;
  try {
    return {acceptedAt: decodeURIComponent(match[1]), ip: decodeURIComponent(match[2])};
  } catch {
    return null;
  }
}

function resolveRecadoTheme(raw: unknown): RecadoTheme {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (RECADO_THEMES as readonly string[]).includes(value)
    ? (value as RecadoTheme)
    : 'classico';
}

function resolveZueiraTheme(raw: unknown): ZueiraTheme {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (ZUEIRA_THEMES as readonly string[]).includes(value)
    ? (value as ZueiraTheme)
    : 'livre';
}

// ---------------------------------------------------------------------------
// Link stateless de Recado Mágico / Noel Zueira: /p/<code>.
// O <code> é o próprio payload (JSON + assinatura HMAC) comprimido com
// zlib.deflateRaw e codificado em base64url. Não há gravação em Firestore nem
// em memória: o link é resolvido em qualquer instância enquanto o token
// embutido for válido. Links antigos /p/<shortId> (8 caracteres) são lidos
// apenas do Firestore, como fallback.
// ---------------------------------------------------------------------------
const MAGIC_LINKS_COLLECTION = 'magic_links';
const MAGIC_LEGACY_SHORT_ID_PATTERN = /^[A-Za-z0-9]{8}$/;
const MAGIC_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAGIC_CODE_MAX_LENGTH = 4000;
const MAGIC_CODE_MAX_INFLATED_BYTES = 16 * 1024;

interface MagicLinkPayload {
  mode: CustomAudioMode;
  recipientName: string;
  message: string;
  audioText: string;
  theme: RecadoTheme;
  zueiraTheme: ZueiraTheme;
  token: string;
  releaseAt: number | null;
  ref?: string;
}

/** Registro legado (/p/<shortId>), somente leitura. */
interface LegacyMagicShortLinkRecord extends MagicLinkPayload {
  shortId: string;
  planId: PlanId;
  createdAt: string;
  expiresAt: number;
}

function magicLinkSignatureInput(payload: MagicLinkPayload): string {
  return JSON.stringify([
    payload.mode,
    payload.recipientName,
    payload.message,
    payload.audioText,
    payload.theme,
    payload.zueiraTheme,
    payload.token,
    payload.releaseAt,
    payload.ref ?? null,
  ]);
}

function signMagicLinkPayload(payload: MagicLinkPayload): string {
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(magicLinkSignatureInput(payload))
    .digest('base64url');
}

function encodeMagicLinkCode(payload: MagicLinkPayload): string {
  const signed = {...payload, sig: signMagicLinkPayload(payload)};
  return zlib
    .deflateRawSync(Buffer.from(JSON.stringify(signed), 'utf8'), {level: 9})
    .toString('base64url');
}

function decodeMagicLinkCode(code: string): MagicLinkPayload | null {
  if (!code || code.length > MAGIC_CODE_MAX_LENGTH || !MAGIC_CODE_PATTERN.test(code)) {
    return null;
  }
  try {
    const json = zlib
      .inflateRawSync(Buffer.from(code, 'base64url'), {
        maxOutputLength: MAGIC_CODE_MAX_INFLATED_BYTES,
      })
      .toString('utf8');
    const parsed = JSON.parse(json) as Partial<MagicLinkPayload> & {sig?: unknown};
    if (parsed.mode !== 'recado' && parsed.mode !== 'zueira') return null;
    if (typeof parsed.recipientName !== 'string' || !parsed.recipientName.trim()) return null;
    if (
      typeof parsed.message !== 'string' ||
      !parsed.message.trim() ||
      parsed.message.length > CUSTOM_AUDIO_MAX_CHARS
    ) {
      return null;
    }
    if (typeof parsed.audioText !== 'string') return null;
    if (typeof parsed.token !== 'string' || !parsed.token) return null;
    if (typeof parsed.sig !== 'string') return null;

    const payload: MagicLinkPayload = {
      mode: parsed.mode,
      recipientName: parsed.recipientName,
      message: parsed.message,
      audioText: parsed.audioText,
      theme: resolveRecadoTheme(parsed.theme),
      zueiraTheme: resolveZueiraTheme(parsed.zueiraTheme),
      token: parsed.token,
      releaseAt:
        typeof parsed.releaseAt === 'number' && Number.isFinite(parsed.releaseAt)
          ? parsed.releaseAt
          : null,
      ...(sanitizeRefId(parsed.ref) ? {ref: sanitizeRefId(parsed.ref)} : {}),
    };
    if (!timingSafeStringEqual(parsed.sig, signMagicLinkPayload(payload))) return null;
    return payload;
  } catch {
    return null;
  }
}


const MAGIC_LINKS_BLOB_PREFIX = 'magic-links/';
const MAGIC_SHORT_HEX_PATTERN = /^[0-9a-f]{8}$/;

/** Grava a magia em magic-links/<8 hex>.json (Vercel Blob) e devolve o shortId, ou null em falha. */
async function saveMagicLinkToBlob(payload: MagicLinkPayload): Promise<string | null> {
  const token = getBlobReadWriteToken();
  if (!token) return null;
  // Até 3 tentativas: em caso de colisão do ID aleatório (addRandomSuffix=false), gera outro.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const shortId = crypto.randomBytes(4).toString('hex');
    try {
      await put(
        `${MAGIC_LINKS_BLOB_PREFIX}${shortId}.json`,
        JSON.stringify({...payload, createdAt: new Date().toISOString()}),
        {
          access: 'public',
          contentType: 'application/json',
          addRandomSuffix: false,
          token,
        }
      );
      return shortId;
    } catch (err) {
      console.warn('[magic-links] Gravação no Vercel Blob falhou:', extractReadableError(err));
    }
  }
  return null;
}

/** Lê magic-links/<8 hex>.json do Vercel Blob e valida o token embutido. */
async function findMagicLinkInBlob(shortId: string): Promise<MagicLinkPayload | null> {
  const token = getBlobReadWriteToken();
  if (!token || !MAGIC_SHORT_HEX_PATTERN.test(shortId)) return null;
  try {
    const meta = await head(`${MAGIC_LINKS_BLOB_PREFIX}${shortId}.json`, {token});
    const res = await fetch(meta.url);
    if (!res.ok) return null;
    const parsed = (await res.json()) as Partial<MagicLinkPayload>;
    if (parsed.mode !== 'recado' && parsed.mode !== 'zueira') return null;
    if (typeof parsed.recipientName !== 'string' || !parsed.recipientName.trim()) return null;
    if (
      typeof parsed.message !== 'string' ||
      !parsed.message.trim() ||
      parsed.message.length > CUSTOM_AUDIO_MAX_CHARS
    ) {
      return null;
    }
    if (typeof parsed.audioText !== 'string') return null;
    if (typeof parsed.token !== 'string' || !parsed.token) return null;
    // Token válido, não expirado e do mesmo plano (recado/zueira) do link.
    if (!verifyEntitlementToken(parsed.token, parsed.mode)) return null;
    return {
      mode: parsed.mode,
      recipientName: parsed.recipientName,
      message: parsed.message,
      audioText: parsed.audioText,
      theme: resolveRecadoTheme(parsed.theme),
      zueiraTheme: resolveZueiraTheme(parsed.zueiraTheme),
      token: parsed.token,
      releaseAt:
        typeof parsed.releaseAt === 'number' && Number.isFinite(parsed.releaseAt)
          ? parsed.releaseAt
          : null,
      ...(sanitizeRefId(parsed.ref) ? {ref: sanitizeRefId(parsed.ref)} : {}),
    };
  } catch (err) {
    if (!(err instanceof BlobNotFoundError)) {
      console.warn('[magic-links] Leitura do Vercel Blob falhou:', extractReadableError(err));
    }
    return null;
  }
}

/** Fallback somente leitura para links antigos /p/<shortId> gravados no Firestore. */
async function findLegacyMagicShortLink(
  shortId: string
): Promise<LegacyMagicShortLinkRecord | null> {
  if (!MAGIC_LEGACY_SHORT_ID_PATTERN.test(shortId)) return null;
  const db = getFirestoreDb();
  if (!db) return null;
  try {
    const snap = await db.collection(MAGIC_LINKS_COLLECTION).doc(shortId).get();
    if (!snap.exists) return null;
    const record = snap.data() as LegacyMagicShortLinkRecord | undefined;
    if (!record || record.expiresAt <= Date.now()) return null;
    return record;
  } catch (err) {
    console.warn('magic_links Firestore read failed:', extractReadableError(err));
    return null;
  }
}

/** URL de retomada da tela do presente: ?recado=... / ?zueira=... com token válido. */
function buildCustomAudioRedirectUrl(
  baseUrl: string,
  record: MagicLinkPayload,
  ref?: string
): string {
  const payload = Buffer.from(
    JSON.stringify({
      mode: record.mode,
      planId: record.mode,
      recipientName: record.recipientName,
      message: record.message,
      audioText: record.audioText,
      ...(record.mode === 'recado' ? {theme: record.theme} : {zueiraTheme: record.zueiraTheme}),
    }),
    'utf8'
  ).toString('base64url');
  const params = new URLSearchParams();
  params.set(record.mode, payload);
  if (record.token) params.set('token', record.token);
  if (ref) params.set('ref', ref);
  return `${baseUrl}/?${params.toString()}`;
}

function renderMagicShortLinkHtml(params: {
  title: string;
  description: string;
  imageUrl: string;
  canonicalUrl: string;
  targetUrl: string;
}): string {
  const title = escapeHtmlAttr(params.title);
  const description = escapeHtmlAttr(params.description);
  const imageUrl = escapeHtmlAttr(params.imageUrl);
  const canonicalUrl = escapeHtmlAttr(params.canonicalUrl);
  const targetUrl = escapeHtmlAttr(params.targetUrl);
  const targetJs = JSON.stringify(params.targetUrl).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<meta name="description" content="${description}" />
<meta name="robots" content="noindex, follow" />
<link rel="canonical" href="${canonicalUrl}" />
<meta property="og:type" content="website" />
<meta property="og:locale" content="pt_BR" />
<meta property="og:site_name" content="Noel Chama" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${description}" />
<meta property="og:url" content="${canonicalUrl}" />
<meta property="og:image" content="${imageUrl}" />
<meta property="og:image:alt" content="Papai Noel com recado mágico de Natal" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${title}" />
<meta name="twitter:description" content="${description}" />
<meta name="twitter:image" content="${imageUrl}" />
<meta http-equiv="refresh" content="0;url=${targetUrl}" />
</head>
<body style="background:#0B0C10;color:#F7F4EC;font-family:sans-serif;text-align:center;padding:40px 16px;">
<p>Abrindo o presente do Papai Noel…</p>
<p><a href="${targetUrl}" style="color:#F5D97E;font-weight:bold;">Toque aqui se não abrir sozinho</a></p>
<script>window.location.replace(${targetJs});</script>
</body>
</html>`;
}

function buildCustomAudioSpokenText(params: {
  mode: CustomAudioMode;
  recipientName: string;
  message: string;
  zueiraTheme: ZueiraTheme;
}): string {
  const name = params.recipientName.trim();
  if (params.mode === 'recado') {
    const raw = `Olá, ${name}! ${params.message}`;
    const withClosing = /feliz natal/i.test(raw) ? raw : `${raw} Feliz Natal!`;
    return prepareSantaSpeechScript(withClosing, CUSTOM_AUDIO_SPOKEN_MAX_CHARS);
  }

  const openers: Record<ZueiraTheme, string> = {
    'amigo-secreto': `E aí, ${name}! O Papai Noel Sarrista descobriu quem tirou você no Amigo Secreto...`,
    trabalho: `Ô, ${name}! O Papai Noel Sarrista passou no escritório e viu tudo...`,
    namoro: `Calma, ${name}! O Papai Noel Sarrista ouviu uns cochichos do seu namoro...`,
    churrasco: `Chega mais, ${name}! O Papai Noel Sarrista sentiu o cheiro do churrasco...`,
    livre: `E aí, ${name}! O Papai Noel Sarrista mandou um recado sem filtro...`,
  };
  const raw = `${openers[params.zueiraTheme]} ${params.message}`;
  const withOutro = /feliz natal/i.test(raw) ? raw : `${raw} Feliz Natal e aguenta a zueira!`;
  return prepareSantaSpeechScript(withOutro, CUSTOM_AUDIO_SPOKEN_MAX_CHARS);
}
const REPLY_RATE_LIMIT_WINDOW_MS = 60_000;
const REPLY_RATE_LIMIT_MAX = 6;
const replyIpHits = new Map<string, number[]>();
const audioIpHits = new Map<string, number[]>();

function createIpRateLimiter(hitsMap: Map<string, number[]>, maxPerMinute: number, errorMessage: string) {
  return (req: Request, res: Response, next: () => void): void => {
    const ip = (req.ip || req.socket.remoteAddress || 'unknown').trim();
    const now = Date.now();
    const cutoff = now - REPLY_RATE_LIMIT_WINDOW_MS;

    if (hitsMap.size > 500) {
      for (const [key, timestamps] of hitsMap.entries()) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) {
          hitsMap.delete(key);
        } else {
          hitsMap.set(key, fresh);
        }
      }
    }

    const recent = (hitsMap.get(ip) || []).filter((t) => t > cutoff);
    if (recent.length >= maxPerMinute) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + REPLY_RATE_LIMIT_WINDOW_MS - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: errorMessage,
      });
      return;
    }

    recent.push(now);
    hitsMap.set(ip, recent);
    next();
  };
}

const checkReplyRateLimit = createIpRateLimiter(
  replyIpHits,
  REPLY_RATE_LIMIT_MAX,
  'Muitas mensagens seguidas. Aguarde alguns segundos antes de falar novamente.'
);

const checkAudioRateLimit = createIpRateLimiter(
  audioIpHits,
  REPLY_RATE_LIMIT_MAX,
  'Muitas solicitações de áudio em seguida. Aguarde alguns segundos e tente novamente.'
);

const customAudioIpHits = new Map<string, number[]>();
const checkCustomAudioRateLimit = createIpRateLimiter(
  customAudioIpHits,
  REPLY_RATE_LIMIT_MAX,
  'Muitos áudios personalizados em seguida. Aguarde alguns segundos e tente novamente.'
);

const payPixIpHits = new Map<string, number[]>();
const payLinkIpHits = new Map<string, number[]>();
const payCouponIpHits = new Map<string, number[]>();
const checkPayCouponRateLimit = createIpRateLimiter(
  payCouponIpHits,
  10,
  'Muitas tentativas de cupom em seguida. Aguarde um minuto e tente novamente.'
);

const checkPayPixRateLimit = createIpRateLimiter(
  payPixIpHits,
  10,
  'Muitas solicitações de PIX em seguida. Aguarde um minuto e tente novamente.'
);

const checkPayLinkRateLimit = createIpRateLimiter(
  payLinkIpHits,
  12,
  'Muitas solicitações de checkout em seguida. Aguarde um minuto e tente novamente.'
);

const parentRegisterIpHits = new Map<string, number[]>();
const checkParentRegisterRateLimit = createIpRateLimiter(
  parentRegisterIpHits,
  20,
  'Muitas tentativas de cadastro em seguida. Aguarde um minuto e tente novamente.'
);

// ---------------------------------------------------------------------------
// Cupom VIP / Parceria (100% OFF com limite de usos)
// Configuração: VIP_COUPON_CODES="CODIGO:LIMITE,OUTRO:LIMITE" (ex: NOELVIP:10).
// Sem a variável definida, usa o cupom padrão NOELVIP2026:10.
// ---------------------------------------------------------------------------
const VIP_COUPON_DEFAULT_CODE = 'NOELVIP2026';
const VIP_COUPON_DEFAULT_LIMIT = 10;
const VIP_COUPON_MAX_LIMIT = 100;
const VIP_COUPON_CODE_REGEX = /^[A-Z0-9_-]{3,40}$/;
const VIP_COUPON_USES_COLLECTION = 'vip_coupon_uses';
const vipCouponUsesMemory = new Map<string, number>();

function normalizeVipCouponCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return VIP_COUPON_CODE_REGEX.test(code) ? code : null;
}

function getVipCouponCatalog(): Map<string, number> {
  const catalog = new Map<string, number>();
  const raw = process.env.VIP_COUPON_CODES;
  if (raw === undefined || raw.trim() === '') {
    catalog.set(VIP_COUPON_DEFAULT_CODE, VIP_COUPON_DEFAULT_LIMIT);
    return catalog;
  }
  for (const entry of raw.split(',')) {
    if (!entry.trim()) continue;
    const parts = entry.split(':');
    const code = normalizeVipCouponCode(parts[0]);
    const limit = Number((parts[1] || '').trim());
    if (
      !code ||
      parts.length !== 2 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > VIP_COUPON_MAX_LIMIT
    ) {
      console.warn('VIP_COUPON_CODES: entrada ignorada (formato esperado CODIGO:LIMITE).');
      continue;
    }
    catalog.set(code, limit);
  }
  return catalog;
}

type VipCouponReservation = {ok: boolean; used: number};

/**
 * Reserva um uso do cupom de forma atômica. Com Firestore, usa transação (fail-closed:
 * se o Firestore falhar, o cupom NÃO é liberado). Sem Firestore, usa contador em memória.
 */
async function reserveVipCouponUse(code: string, limit: number): Promise<VipCouponReservation> {
  const db = getFirestoreDb();
  if (db) {
    const ref = db.collection(VIP_COUPON_USES_COLLECTION).doc(code);
    const reservation = await db.runTransaction<VipCouponReservation>(async (tx) => {
      const snap = await tx.get(ref);
      const stored = snap.exists ? Number((snap.data() as {used?: unknown}).used) : 0;
      const used = Number.isFinite(stored) && stored > 0 ? stored : 0;
      if (used >= limit) {
        return {ok: false, used};
      }
      tx.set(
        ref,
        {used: used + 1, limit, updatedAt: new Date().toISOString()},
        {merge: true}
      );
      return {ok: true, used: used + 1};
    });
    vipCouponUsesMemory.set(code, reservation.used);
    return reservation;
  }

  const current = vipCouponUsesMemory.get(code) ?? 0;
  if (current >= limit) {
    return {ok: false, used: current};
  }
  vipCouponUsesMemory.set(code, current + 1);
  return {ok: true, used: current + 1};
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Headers de segurança em todas as respostas dinâmicas (auditoria SaaS 2026-12).
  // Os arquivos estáticos recebem os mesmos headers via vercel.json.
  // CSP compatível com checkout Mercado Pago (redirect), Google Fonts,
  // vídeo/áudio (blob/https) e analytics same-origin; frame-ancestors 'none'
  // impede embutir o site/checkout em iframe de terceiros.
  app.use((_req: Request, res: Response, next) => {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "script-src 'self' 'unsafe-inline' https://www.clarity.ms https://*.clarity.ms",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob: https: https://*.clarity.ms",
        "media-src 'self' data: blob: https:",
        "connect-src 'self' https: wss: https://*.clarity.ms",
        "worker-src 'self' blob:",
        "manifest-src 'self'",
        "form-action 'self' https://www.mercadopago.com.br https://www.mercadolivre.com.br",
        'upgrade-insecure-requests',
      ].join('; ')
    );
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Permissions-Policy',
      'camera=(self), microphone=(self), geolocation=(), payment=(self), usb=(), serial=()'
    );
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  if (process.env.VERCEL !== '1' && !digestTimerStarted) {
    digestTimerStarted = true;
    setInterval(() => {
      void sendDailyDigestViaResend();
    }, 24 * 60 * 60 * 1000).unref();
  }

  // Webhook Mercado Pago captura rawBody para validação HMAC-SHA256 / x-signature
  app.use(
    '/api/webhooks/mercadopago',
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request & {rawBody?: Buffer}).rawBody = buf;
      },
    })
  );

  // Limite estrito de 2MB em /api/santa/reply e /api/santa/audio; demais rotas mantêm parsing JSON padrão
  app.use('/api/santa/reply', express.json({limit: '2mb'}));
  app.use('/api/santa/audio', express.json({limit: '2mb'}));
  app.use('/api/santa/recado', express.json({limit: '2mb'}));
  app.use('/api/santa/zueira', express.json({limit: '2mb'}));
  app.use((req: Request, res: Response, next) => {
    if (
      req.path === '/api/santa/reply' ||
      req.path === '/api/santa/audio' ||
      req.path === '/api/santa/recado' ||
      req.path === '/api/santa/zueira' ||
      req.path === '/api/webhooks/mercadopago'
    ) {
      next();
      return;
    }
    express.json({limit: '15mb'})(req, res, next);
  });

  app.use((err: unknown, _req: Request, res: Response, next: (e?: unknown) => void) => {
    const bodyErr = err as {type?: string; status?: number; statusCode?: number; message?: string};
    if (
      bodyErr &&
      (bodyErr.type === 'entity.too.large' || bodyErr.status === 413 || bodyErr.statusCode === 413)
    ) {
      res.status(413).json({error: 'Tamanho do áudio ou payload excede o limite de 2MB.'});
      return;
    }
    next(err);
  });

  app.get('/robots.txt', (req: Request, res: Response) => {
    const baseUrl = resolveOfficialDomainUrl(req);
    const body = [
      'User-agent: *',
      'Allow: /',
      '',
      'User-agent: GPTBot',
      'Allow: /',
      '',
      'User-agent: ChatGPT-User',
      'Allow: /',
      '',
      'User-agent: PerplexityBot',
      'Allow: /',
      '',
      'User-agent: Google-Extended',
      'Allow: /',
      '',
      'User-agent: ClaudeBot',
      'Allow: /',
      '',
      `Sitemap: ${baseUrl}/sitemap.xml`,
      '',
    ].join('\n');
    res.type('text/plain; charset=utf-8').send(body);
  });

  app.get('/sitemap.xml', (req: Request, res: Response) => {
    const baseUrl = resolveOfficialDomainUrl(req);
    const lastmod = new Date().toISOString().split('T')[0];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${baseUrl}/</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${baseUrl}/reembolso</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.6</priority>
  </url>
  <url>
    <loc>${baseUrl}/privacidade</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.6</priority>
  </url>
  <url>
    <loc>${baseUrl}/suporte</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.7</priority>
  </url>
  <url>
    <loc>${baseUrl}/cartoes</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${baseUrl}/amigo-secreto</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${baseUrl}/ligacao-papai-noel-crianca</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${baseUrl}/videochamada-papai-noel</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${baseUrl}/papai-noel-amigo-secreto</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${baseUrl}/presente-natal-barato-crianca</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
</urlset>
`;
    res.type('application/xml; charset=utf-8').send(xml);
  });

  app.get('/llms.txt', (req: Request, res: Response) => {
    const baseUrl = resolveOfficialDomainUrl(req);
    const candidates = [
      path.resolve(__dirname, 'public', 'llms.txt'),
      path.resolve(__dirname, 'dist', 'llms.txt'),
    ];
    const targetFile = candidates.find((p) => fs.existsSync(p));
    if (targetFile) {
      const content = applyAppUrlToLlmsTxt(fs.readFileSync(targetFile, 'utf8'), baseUrl);
      res.type('text/plain; charset=utf-8').send(content);
      return;
    }
    res.status(404).type('text/plain; charset=utf-8').send('llms.txt não encontrado.');
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    refreshTtsDailyCounterDate();
    const bankStats = getAudioBankHealthStats();
    res.json({
      ok: true,
      keysConfigured: getConfiguredApiKeys().length,
      firestoreConnected: Boolean(getFirestoreDb()),
      ttsCallsToday: ttsCallsTodayCount,
      bankCount: bankStats.bankCount,
      bankMissing: bankStats.bankMissing,
      bankExpectedTotal: bankStats.bankExpectedTotal,
      textModel: GEMINI_TEXT_MODEL,
      ttsModel: resolveSantaTtsModel(),
      ttsVoice: resolveSantaTtsVoice(),
    });
  });

  app.get('/api/pay/config', (req: Request, res: Response) => {
    res.json({
      appUrl: resolveOfficialDomainUrl(req),
      links: getMercadoPagoPlanLinks(),
      trust: getPublicTrustConfig(),
    });
  });

  app.post('/api/pay/validate-token', (req: Request, res: Response) => {
    const body = (req.body || {}) as {token?: string; planId?: PlanId};
    const token = typeof body.token === 'string' ? body.token : extractEntitlementTokenFromReq(req);
    const validPayload = verifyEntitlementToken(token, body.planId);
    if (!validPayload) {
      res.status(402).json({valid: false, error: 'Token de acesso ausente ou inválido.'});
      return;
    }
    // Agendamento: antes de releaseAt o link fica bloqueado, salvo bypass explícito
    // (?antecipar=1 enviado pelo cliente após o pai confirmar a antecipação).
    const releaseAt = validPayload.releaseAt ?? null;
    // Só vale liberação antecipada registrada no servidor pelo responsável autenticado.
    // O parâmetro `antecipar` enviado pelo cliente sozinho NÃO libera nada.
    const earlyReleased = earlyReleasedPaymentIds.has(validPayload.pid);
    if (releaseAt !== null && releaseAt > Date.now() && !earlyReleased) {
      res.status(423).json({
        valid: false,
        locked: true,
        releaseAt,
        pid: validPayload.pid,
        planId: validPayload.plan,
        childName: validPayload.childName,
        error: 'Este presente ainda não foi liberado. Volte no horário agendado.',
      });
      return;
    }
    res.json({
      releaseAt,
      valid: true,
      pid: validPayload.pid,
      planId: validPayload.plan,
      paid: validPayload.paid ?? true,
      childName: validPayload.childName,
      exp: validPayload.exp,
      expiresAt: validPayload.expiresAt ?? validPayload.exp,
      debug: Boolean(validPayload.debugAllPlans),
      ref: validPayload.ref,
      adultTermsAccepted: Boolean(validPayload.adultTermsAccepted),
      ...(validPayload.adultTermsAcceptedAt
        ? {adultTermsAcceptedAt: validPayload.adultTermsAcceptedAt}
        : {}),
      ...(validPayload.adultTermsAcceptedIp
        ? {adultTermsAcceptedIp: validPayload.adultTermsAcceptedIp}
        : {}),
    });
  });

  // Liberação antecipada: somente o responsável autenticado (cookie de sessão) pode
  // antecipar a entrega de um presente agendado que ele mesmo comprou/salvou.
  app.post('/api/pay/early-release', (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const cookieParentId = verifyParentSessionCookie(cookies.santa_parent_session);
    const body = (req.body || {}) as {token?: string};
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const payload = verifyEntitlementToken(token);
    if (!payload) {
      res.status(402).json({valid: false, error: 'Token de acesso ausente ou inválido.'});
      return;
    }
    if (!cookieParentId || !parentsMap.has(cookieParentId)) {
      res.status(401).json({error: 'Faça login como responsável para antecipar a entrega.'});
      return;
    }
    const account = parentsMap.get(cookieParentId)!;
    const owns =
      account.magics.some((m) => m.token === token) ||
      (typeof payload.ref === 'string' && payload.ref === account.parentId);
    if (!owns) {
      res.status(403).json({error: 'Este presente não pertence à sua conta.'});
      return;
    }
    earlyReleasedPaymentIds.add(payload.pid);
    res.json({ok: true, pid: payload.pid, releaseAt: payload.releaseAt ?? null});
  });

  app.post('/api/pay/redeem-coupon', checkPayCouponRateLimit, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        code?: unknown;
        planId?: unknown;
        adultTermsAccepted?: unknown;
        releaseAt?: unknown;
      };
      const code = normalizeVipCouponCode(body.code);
      if (!code) {
        res.status(400).json({paid: false, error: 'Informe um cupom válido.'});
        return;
      }
      const limit = getVipCouponCatalog().get(code);
      if (limit === undefined) {
        res.status(404).json({paid: false, error: 'Cupom inválido.'});
        return;
      }

      const rawPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!rawPlanId || !(rawPlanId in PLAN_PRICES_BRL)) {
        res.status(400).json({error: 'planId inválido. Escolha 15s, 30s, 60s, familia, audio, recado ou zueira.'});
        return;
      }
      const planId = rawPlanId as PlanId;

      const requestedReleaseAt = parseReleaseAt(body.releaseAt);
      if (requestedReleaseAt !== null && !isReleaseAtWindowValid(requestedReleaseAt)) {
        res.status(400).json({
          error: 'Horário de entrega inválido. Escolha um horário futuro até 06/01/2027 (horário de Brasília).',
        });
        return;
      }

      const adultTerms =
        planId === 'zueira' ? resolveAdultTermsAcceptance(req, body.adultTermsAccepted) : null;
      if (planId === 'zueira' && !adultTerms) {
        res.status(400).json({
          requiresAdultTerms: true,
          error:
            'Marque o aceite dos termos +18 (maioridade e responsabilidade pelo conteúdo) antes de liberar o Noel Zueira.',
        });
        return;
      }
      const adultTermsFields = adultTerms
        ? {
            adultTermsAccepted: true,
            adultTermsAcceptedAt: adultTerms.acceptedAt,
            adultTermsAcceptedIp: adultTerms.ip,
          }
        : {};

      const reservation = await reserveVipCouponUse(code, limit);
      if (!reservation.ok) {
        res.status(410).json({
          paid: false,
          couponExhausted: true,
          error: 'Este cupom já atingiu o limite de usos.',
        });
        return;
      }

      const paymentId = `vip_${crypto.randomBytes(8).toString('hex')}`;
      const now = Date.now();
      const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
      const token = signEntitlementToken({
        pid: paymentId,
        plan: planId,
        planId,
        paid: true,
        iat: now,
        exp: expiresAtMs,
        expiresAt: expiresAtMs,
        ...(requestedReleaseAt !== null ? {releaseAt: requestedReleaseAt} : {}),
        ...adultTermsFields,
      });

      console.info(
        `VIP coupon redeemed (${reservation.used}/${limit}) for plan ${planId}.`
      );
      res.json({
        paid: true,
        status: 'approved',
        paymentId,
        planId,
        token,
        magicLink: `/?chamada=true&token=${encodeURIComponent(token)}`,
        couponRemaining: Math.max(0, limit - reservation.used),
        ...adultTermsFields,
      });
    } catch (err) {
      res.status(500).json({paid: false, error: extractReadableError(err)});
    }
  });

  app.post('/api/pay/create-link', checkPayLinkRateLimit, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        planId?: unknown;
        ref?: unknown;
        parentName?: unknown;
        parentEmail?: unknown;
        adultTermsAccepted?: unknown;
        releaseAt?: unknown;
      };
      const rawPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!rawPlanId || !(rawPlanId in PLAN_PRICES_BRL)) {
        res.status(400).json({error: 'planId inválido. Escolha 15s, 30s, 60s, familia, audio, recado ou zueira.'});
        return;
      }

      const planId = rawPlanId as PlanId;
      const planSpec = PLAN_PRICES_BRL[planId];
      const refId = sanitizeRefId(body.ref);
      const requestedReleaseAt = parseReleaseAt(body.releaseAt);
      if (requestedReleaseAt !== null && !isReleaseAtWindowValid(requestedReleaseAt)) {
        res.status(400).json({
          error: 'Horário de entrega inválido. Escolha um horário futuro até 06/01/2027 (horário de Brasília).',
        });
        return;
      }
      const parentName = typeof body.parentName === 'string' ? body.parentName.trim() : '';
      const parentEmail =
        typeof body.parentEmail === 'string' ? body.parentEmail.trim().toLowerCase() : '';
      const adultTerms = planId === 'zueira' ? resolveAdultTermsAcceptance(req, body.adultTermsAccepted) : null;
      if (planId === 'zueira' && !adultTerms) {
        res.status(400).json({
          requiresAdultTerms: true,
          error:
            'Marque o aceite dos termos +18 (maioridade e responsabilidade pelo conteúdo) antes de pagar.',
        });
        return;
      }
      const accessToken = getMercadoPagoAccessToken();

      const originBase = (
        isLocalhostRequest(req) ? resolvePublicBaseUrl(req) : resolveOfficialDomainUrl(req)
      ).replace(/\/$/, '');
      const backUrl = `${originBase}/?chamada=true&plano=${encodeURIComponent(planId)}${
        refId ? `&ref=${encodeURIComponent(refId)}` : ''
      }`;
      const isHttpsBackUrl = /^https:\/\//i.test(originBase);

      if (!accessToken) {
        const staticLink = getMercadoPagoPlanLinks()[planId];
        if (staticLink) {
          res.json({url: staticLink, planId, source: 'static-link'});
          return;
        }
        res.status(503).json({
          error: 'MERCADOPAGO_ACCESS_TOKEN não configurado no servidor para criação dinâmica do checkout.',
        });
        return;
      }

      const externalReference = buildCheckoutExternalReference(
        planId,
        refId,
        adultTerms,
        requestedReleaseAt
      );
      if (adultTerms) {
        if (pendingAdultTermsByExternalReference.size >= 500) {
          pendingAdultTermsByExternalReference.clear();
        }
        pendingAdultTermsByExternalReference.set(externalReference, adultTerms);
      }
      const notificationUrl = buildMercadoPagoNotificationUrl(req);
      const payerName = splitFullName(parentName);

      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 10000);
      try {
        const apiRes = await fetch(`${getMercadoPagoApiBaseUrl()}/checkout/preferences`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': crypto.randomUUID(),
          },
          body: JSON.stringify({
            items: [
              {
                title: `Chamada Mágica - ${planSpec.name}`,
                description: 'Videochamada personalizada do Papai Noel',
                picture_url: 'https://www.noelchama.com.br/santa-avatar.png',
                category_id: 'entertainment',
                quantity: 1,
                currency_id: 'BRL',
                unit_price: planSpec.value,
              },
            ],
            ...(parentEmail
              ? {
                  payer: {
                    email: parentEmail,
                    ...(payerName.firstName ? {name: payerName.firstName} : {}),
                    ...(payerName.lastName ? {surname: payerName.lastName} : {}),
                  },
                }
              : {}),
            back_urls: {
              success: backUrl,
              failure: backUrl,
              pending: backUrl,
            },
            // auto_return exige back_urls em HTTPS; em localhost (http) o Mercado Pago recusa.
            ...(isHttpsBackUrl ? {auto_return: 'approved'} : {}),
            external_reference: externalReference,
            statement_descriptor: 'NOELCHAMA',
            ...(notificationUrl ? {notification_url: notificationUrl} : {}),
          }),
          signal: abortCtrl.signal,
        });

        const json = (await apiRes.json().catch(() => ({}))) as {
          id?: string;
          init_point?: string;
          sandbox_init_point?: string;
          message?: string;
          error?: string;
        };
        const redirectUrl = json.init_point || json.sandbox_init_point;
        if (!apiRes.ok || !redirectUrl) {
          const detail = json.message || json.error || `HTTP ${apiRes.status}`;
          res.status(502).json({error: `Falha ao criar preferência no Mercado Pago: ${detail}`});
          return;
        }

        res.json({
          id: json.id,
          url: redirectUrl,
          planId,
          value: planSpec.value,
          source: 'mercadopago-api',
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      res.status(500).json({error: extractReadableError(err)});
    }
  });

  app.post('/api/pay/create-pix', checkPayPixRateLimit, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        planId?: unknown;
        parentName?: unknown;
        parentEmail?: unknown;
        parentCpfCnpj?: unknown;
        ref?: unknown;
        adultTermsAccepted?: unknown;
        releaseAt?: unknown;
      };
      const rawPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!rawPlanId || !(rawPlanId in PLAN_PRICES_BRL)) {
        res.status(400).json({error: 'planId inválido. Escolha 15s, 30s, 60s, familia, audio, recado ou zueira.'});
        return;
      }
      const requestedReleaseAt = parseReleaseAt(body.releaseAt);
      if (requestedReleaseAt !== null && !isReleaseAtWindowValid(requestedReleaseAt)) {
        res.status(400).json({
          error: 'Horário de entrega inválido. Escolha um horário futuro até 06/01/2027 (horário de Brasília).',
        });
        return;
      }

      const parentName = typeof body.parentName === 'string' ? body.parentName.trim() : '';
      const parentEmail =
        typeof body.parentEmail === 'string' ? body.parentEmail.trim().toLowerCase() : '';
      const parentCpfCnpj =
        typeof body.parentCpfCnpj === 'string' ? body.parentCpfCnpj.trim().replace(/\D/g, '') : '';

      if (parentName.length < 2 || parentName.length > 80) {
        res.status(400).json({error: 'Informe seu nome completo para gerar o PIX.'});
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail) || parentEmail.length > 120) {
        res.status(400).json({error: 'Informe um e-mail válido para gerar o PIX.'});
        return;
      }

      const planId = rawPlanId as PlanId;
      const planSpec = PLAN_PRICES_BRL[planId];
      const adultTerms = planId === 'zueira' ? resolveAdultTermsAcceptance(req, body.adultTermsAccepted) : null;
      if (planId === 'zueira' && !adultTerms) {
        res.status(400).json({
          requiresAdultTerms: true,
          error:
            'Marque o aceite dos termos +18 (maioridade e responsabilidade pelo conteúdo) antes de gerar o PIX.',
        });
        return;
      }

      const accessToken = getMercadoPagoAccessToken();
      if (!accessToken) {
        res.status(503).json({
          error: 'MERCADOPAGO_ACCESS_TOKEN não configurado no servidor para gerar o PIX.',
        });
        return;
      }

      const refId = sanitizeRefId(body.ref);
      const externalReference = buildCheckoutExternalReference(
        planId,
        refId,
        adultTerms,
        requestedReleaseAt
      );
      if (adultTerms) {
        if (pendingAdultTermsByExternalReference.size >= 500) {
          pendingAdultTermsByExternalReference.clear();
        }
        pendingAdultTermsByExternalReference.set(externalReference, adultTerms);
      }
      const {firstName, lastName} = splitFullName(parentName);
      const notificationUrl = buildMercadoPagoNotificationUrl(req);

      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 12000);
      try {
        const payRes = await fetch(`${getMercadoPagoApiBaseUrl()}/v1/payments`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': crypto.randomUUID(),
          },
          body: JSON.stringify({
            transaction_amount: planSpec.value,
            description: `Chamada Mágica - ${planSpec.name}`,
            payment_method_id: 'pix',
            external_reference: externalReference,
            payer: {
              email: parentEmail,
              ...(firstName ? {first_name: firstName} : {}),
              ...(lastName ? {last_name: lastName} : {}),
              ...(parentCpfCnpj
                ? {
                    identification: {
                      type: parentCpfCnpj.length > 11 ? 'CNPJ' : 'CPF',
                      number: parentCpfCnpj,
                    },
                  }
                : {}),
            },
            ...(notificationUrl ? {notification_url: notificationUrl} : {}),
          }),
          signal: abortCtrl.signal,
        });

        const payJson = (await payRes.json().catch(() => ({}))) as {
          id?: number | string;
          status?: string;
          message?: string;
          error?: string;
          point_of_interaction?: {
            transaction_data?: {
              qr_code?: string;
              qr_code_base64?: string;
              ticket_url?: string;
            };
          };
        };

        const paymentId =
          payJson.id !== undefined && payJson.id !== null ? String(payJson.id) : '';
        const txData = payJson.point_of_interaction?.transaction_data;
        const qrCode = typeof txData?.qr_code === 'string' ? txData.qr_code : '';
        const qrCodeBase64 = sanitizeMercadoPagoQrBase64(txData?.qr_code_base64);

        if (!payRes.ok || !paymentId || !qrCode || !qrCodeBase64) {
          const detail = payJson.message || payJson.error || `HTTP ${payRes.status}`;
          const msg = `Falha ao criar cobrança PIX no Mercado Pago: ${detail}`;
          void sendOperationalAlertViaResend(
            'pix-create',
            'Falha ao criar cobrança PIX no Mercado Pago',
            msg
          );
          res.status(502).json({error: msg});
          return;
        }

        pendingPixPayments.set(paymentId, {
          paymentId,
          planId,
          value: planSpec.value,
          customerName: parentName,
          customerEmail: parentEmail,
          ref: refId,
          createdAt: new Date().toISOString(),
          releaseAt: requestedReleaseAt,
          ...(adultTerms
            ? {
                adultTermsAccepted: true,
                adultTermsAcceptedAt: adultTerms.acceptedAt,
                adultTermsAcceptedIp: adultTerms.ip,
              }
            : {}),
        });

        res.json({
          paymentId,
          planId,
          value: planSpec.value,
          payload: qrCode,
          encodedImage: qrCodeBase64,
          status: payJson.status || 'pending',
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      const msg = extractReadableError(err);
      void sendOperationalAlertViaResend('pix-create', 'Erro inesperado ao criar PIX', msg);
      res.status(500).json({error: msg});
    }
  });

  app.get('/api/pay/status/:paymentId', async (req: Request, res: Response) => {
    try {
      const paymentId = (req.params.paymentId || '').trim();
      if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
        res.status(400).json({paid: false, error: 'ID do pagamento inválido.'});
        return;
      }

      const webhookRecord = paidPayments.get(paymentId);
      const existingBuyer = await getBuyerDoc(paymentId);
      const pendingMeta = pendingPixPayments.get(paymentId);
      const accessToken = getMercadoPagoAccessToken();

      let apiStatus = '';
      let apiPaymentData: MercadoPagoPayment | null = null;

      if (accessToken && (!webhookRecord || !webhookRecord.token)) {
        apiPaymentData = await fetchMercadoPagoPayment(paymentId, accessToken, 7000);
        apiStatus = (apiPaymentData?.status || '').toLowerCase();
      }

      const apiConfirmed = isGatewayPaidStatus(apiStatus);
      const existingPaid = Boolean(existingBuyer && isGatewayPaidStatus(existingBuyer.status));
      const webhookPaid = Boolean(webhookRecord);

      if (!apiConfirmed && !existingPaid && !webhookPaid) {
        res.json({
          paid: false,
          status: apiStatus || existingBuyer?.status || 'pending',
          paymentId,
        });
        return;
      }

      const finalPlanId =
        existingBuyer?.planId ||
        webhookRecord?.planId ||
        pendingMeta?.planId ||
        inferPlanIdFromPayment({
          externalReference: apiPaymentData?.external_reference,
          description: apiPaymentData?.description,
          value: apiPaymentData?.transaction_amount,
        });

      const finalValue =
        apiPaymentData?.transaction_amount ??
        webhookRecord?.value ??
        existingBuyer?.amount ??
        pendingMeta?.value;
      const amountCheck = validatePaymentAmount(finalPlanId, finalValue);
      if (!amountCheck.ok) {
        res.status(400).json({
          paid: false,
          status: apiStatus || 'ERROR',
          paymentId,
          error: `Valor do pagamento divergente para o plano ${finalPlanId}.`,
        });
        return;
      }

      const finalRef =
        existingBuyer?.ref ||
        webhookRecord?.ref ||
        extractRefFromExternalReference(apiPaymentData?.external_reference) ||
        pendingMeta?.ref;

      const externalReference = apiPaymentData?.external_reference;
      const pendingAdultTerms =
        typeof externalReference === 'string'
          ? pendingAdultTermsByExternalReference.get(externalReference)
          : undefined;
      const parsedAdultTerms = parseAdultTermsFromExternalReference(externalReference);
      const adultTermsAccepted = Boolean(
        existingBuyer?.adultTermsAccepted ||
          pendingMeta?.adultTermsAccepted ||
          pendingAdultTerms ||
          parsedAdultTerms
      );
      const adultTermsAcceptedAt =
        existingBuyer?.adultTermsAcceptedAt ||
        pendingMeta?.adultTermsAcceptedAt ||
        pendingAdultTerms?.acceptedAt ||
        parsedAdultTerms?.acceptedAt;
      const adultTermsAcceptedIp =
        existingBuyer?.adultTermsAcceptedIp ||
        pendingMeta?.adultTermsAcceptedIp ||
        pendingAdultTerms?.ip ||
        parsedAdultTerms?.ip;
      const adultTermsFields = adultTermsAccepted
        ? {
            adultTermsAccepted: true,
            ...(adultTermsAcceptedAt ? {adultTermsAcceptedAt} : {}),
            ...(adultTermsAcceptedIp ? {adultTermsAcceptedIp} : {}),
          }
        : {};

      const payer = extractMercadoPagoPayer(apiPaymentData?.payer);
      const buyer = {
        name:
          payer.name ||
          existingBuyer?.buyer?.name ||
          webhookRecord?.customerName ||
          pendingMeta?.customerName ||
          '',
        phone: payer.phone || existingBuyer?.buyer?.phone || '',
        email: (
          payer.email ||
          existingBuyer?.buyer?.email ||
          webhookRecord?.customerEmail ||
          pendingMeta?.customerEmail ||
          ''
        ).toLowerCase(),
        ...(payer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj
          ? {cpfCnpj: payer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj}
          : {}),
      };

      const now = Date.now();
      const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
      const resolvedReleaseAt =
        webhookRecord?.releaseAt ??
        existingBuyer?.releaseAt ??
        pendingMeta?.releaseAt ??
        extractReleaseAtFromExternalReference(apiPaymentData?.external_reference) ??
        null;
      const token =
        webhookRecord?.token ||
        signEntitlementToken({
          pid: paymentId,
          plan: finalPlanId,
          planId: finalPlanId,
          paid: true,
          iat: now,
          exp: expiresAtMs,
          expiresAt: expiresAtMs,
          ...(finalRef ? {ref: finalRef} : {}),
          ...(resolvedReleaseAt !== null ? {releaseAt: resolvedReleaseAt} : {}),
          ...adultTermsFields,
        });

      const source: PaidPaymentRecord['source'] =
        apiConfirmed && webhookRecord ? 'both' : apiConfirmed ? 'api' : 'webhook';
      const resolvedAmount =
        typeof finalValue === 'number' && Number.isFinite(finalValue)
          ? finalValue
          : PLAN_PRICES_BRL[finalPlanId].value;
      const resolvedStatus =
        (apiPaymentData?.status || existingBuyer?.status || webhookRecord?.status || 'approved')
          .toLowerCase();

      await persistBuyerRecord({
        paymentId,
        planId: finalPlanId,
        status: resolvedStatus,
        amount: resolvedAmount,
        billingType: apiPaymentData?.payment_method_id || existingBuyer?.billingType || 'pix',
        customerId: existingBuyer?.customerId,
        buyer,
        ref: finalRef,
        token,
        expiresAtMs,
        releaseAt: resolvedReleaseAt,
        paidAt: apiPaymentData?.date_approved || existingBuyer?.timestamps?.paidAt,
        ...adultTermsFields,
      });

      paidPayments.set(paymentId, {
        paymentId,
        planId: finalPlanId,
        status: resolvedStatus,
        value: resolvedAmount,
        customerName: buyer.name || undefined,
        customerEmail: buyer.email || undefined,
        ref: finalRef,
        verifiedAt: new Date().toISOString(),
        source,
        token,
        releaseAt: resolvedReleaseAt,
      });

      if (finalRef) {
        recordReferralConversion(finalRef, paymentId);
      }

      const magicLink = `/?chamada=true&token=${encodeURIComponent(token)}`;
      res.json({
        paid: true,
        status: resolvedStatus,
        paymentId,
        planId: finalPlanId,
        token,
        magicLink,
        ...(finalRef ? {ref: finalRef} : {}),
      });
    } catch (err) {
      res.status(500).json({paid: false, status: 'ERROR', error: extractReadableError(err)});
    }
  });

  app.post('/api/webhooks/mercadopago', async (req: Request, res: Response) => {
    const webhookSecret = (process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim();
    const envSecret = (process.env.SECRET || '').trim();
    const authSecret = webhookSecret || envSecret;

    if (!authSecret) {
      void sendOperationalAlertViaResend(
        'mercadopago-webhook',
        'Webhook Mercado Pago sem MERCADOPAGO_WEBHOOK_SECRET configurado',
        'Requisição recebida em /api/webhooks/mercadopago mas o segredo está vazio.'
      );
      res.status(503).json({error: 'MERCADOPAGO_WEBHOOK_SECRET não configurado no servidor.'});
      return;
    }

    const body = (req.body || {}) as {
      id?: number | string;
      type?: string;
      action?: string;
      live_mode?: boolean;
      data?: {id?: number | string};
    };
    const rawPaymentId =
      body.data && body.data.id !== undefined && body.data.id !== null
        ? String(body.data.id)
        : body.id !== undefined && body.id !== null
          ? String(body.id)
          : '';
    const paymentId = rawPaymentId.trim();

    const parseSignature = (raw: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const part of raw.split(',')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      }
      return out;
    };

    const signatureHeader = (req.get('x-signature') || '').trim();
    const requestId = (req.get('x-request-id') || '').trim();
    const sigParts = parseSignature(signatureHeader);
    const ts = sigParts.ts || '';
    const v1 = sigParts.v1 || '';

    let signatureValid = false;
    if (ts && v1 && paymentId) {
      const manifest = `id:${paymentId};request-id:${requestId};ts:${ts};`;
      const expected = crypto.createHmac('sha256', authSecret).update(manifest).digest('hex');
      signatureValid = timingSafeStringEqual(v1.toLowerCase(), expected.toLowerCase());
    }
    const sharedTokenHeader = (
      req.get('mercadopago-access-token') ||
      req.get('x-webhook-token') ||
      ''
    ).trim();
    if (!signatureValid && sharedTokenHeader && timingSafeStringEqual(sharedTokenHeader, authSecret)) {
      signatureValid = true;
    }

    if (!signatureValid) {
      void sendOperationalAlertViaResend(
        'mercadopago-webhook',
        'Assinatura inválida no webhook do Mercado Pago',
        `IP: ${req.ip || 'unknown'} | type=${body.type || ''} | id=${paymentId}`
      );
      res.status(401).json({error: 'Assinatura do webhook do Mercado Pago inválida.'});
      return;
    }

    if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
      void sendOperationalAlertViaResend(
        'mercadopago-webhook',
        'Payload inválido no webhook do Mercado Pago (data.id)',
        `type=${body.type || ''} action=${body.action || ''}`
      );
      res.status(400).json({error: 'data.id inválido no payload do Mercado Pago.'});
      return;
    }

    const accessToken = getMercadoPagoAccessToken();
    const apiPayment = accessToken
      ? await fetchMercadoPagoPayment(paymentId, accessToken, 8000)
      : null;
    const status = (apiPayment?.status || '').toLowerCase();

    if (!isGatewayPaidStatus(status)) {
      res.json({ok: true, received: true, paid: false, paymentId, status: status || 'pending'});
      return;
    }

    const existingDoc = await getBuyerDoc(paymentId);
    const existingMem = paidPayments.get(paymentId);
    if (existingDoc && isGatewayPaidStatus(existingDoc.status) && existingDoc.callGrant?.tokenHash) {
      const token = existingMem?.token;
      res.json({
        ok: true,
        received: true,
        paid: true,
        idempotent: true,
        paymentId,
        planId: existingDoc.planId,
        ...(token ? {token} : {}),
      });
      return;
    }

    const planId =
      existingMem?.planId ||
      inferPlanIdFromPayment({
        externalReference: apiPayment?.external_reference,
        description: apiPayment?.description,
        value: apiPayment?.transaction_amount,
      });

    const amountCheck = validatePaymentAmount(planId, apiPayment?.transaction_amount);
    if (!amountCheck.ok) {
      const msg = `Valor do pagamento divergente para o plano ${planId}: esperado >= R$ ${amountCheck.expected.toFixed(2)}.`;
      void sendOperationalAlertViaResend(
        'mercadopago-webhook',
        `Valor divergente no webhook Mercado Pago (${paymentId})`,
        msg
      );
      res.status(400).json({error: msg});
      return;
    }

    const payer = extractMercadoPagoPayer(apiPayment?.payer);
    const buyer = {
      name: payer.name || existingMem?.customerName || '',
      phone: payer.phone || '',
      email: (payer.email || existingMem?.customerEmail || '').toLowerCase(),
      ...(payer.cpfCnpj ? {cpfCnpj: payer.cpfCnpj} : {}),
    };

    const ref = existingMem?.ref || extractRefFromExternalReference(apiPayment?.external_reference);
    const externalReference = apiPayment?.external_reference;
    const pendingAdultTerms =
      typeof externalReference === 'string'
        ? pendingAdultTermsByExternalReference.get(externalReference)
        : undefined;
    const parsedAdultTerms = parseAdultTermsFromExternalReference(externalReference);
    const adultTermsAccepted = Boolean(
      existingDoc?.adultTermsAccepted || pendingAdultTerms || parsedAdultTerms
    );
    const adultTermsAcceptedAt =
      existingDoc?.adultTermsAcceptedAt ||
      pendingAdultTerms?.acceptedAt ||
      parsedAdultTerms?.acceptedAt;
    const adultTermsAcceptedIp =
      existingDoc?.adultTermsAcceptedIp || pendingAdultTerms?.ip || parsedAdultTerms?.ip;
    const adultTermsFields = adultTermsAccepted
      ? {
          adultTermsAccepted: true,
          ...(adultTermsAcceptedAt ? {adultTermsAcceptedAt} : {}),
          ...(adultTermsAcceptedIp ? {adultTermsAcceptedIp} : {}),
        }
      : {};
    const now = Date.now();
    const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
    const webhookReleaseAt =
      existingDoc?.releaseAt ??
      existingMem?.releaseAt ??
      extractReleaseAtFromExternalReference(apiPayment?.external_reference) ??
      null;
    const token =
      existingMem?.token ||
      signEntitlementToken({
        pid: paymentId,
        plan: planId,
        planId,
        paid: true,
        iat: now,
        exp: expiresAtMs,
        expiresAt: expiresAtMs,
        ...(ref ? {ref} : {}),
        ...(webhookReleaseAt !== null ? {releaseAt: webhookReleaseAt} : {}),
        ...adultTermsFields,
      });

    const finalAmount =
      typeof apiPayment?.transaction_amount === 'number' &&
      Number.isFinite(apiPayment.transaction_amount)
        ? apiPayment.transaction_amount
        : PLAN_PRICES_BRL[planId].value;

    await persistBuyerRecord({
      paymentId,
      planId,
      status: status || 'approved',
      amount: finalAmount,
      billingType: apiPayment?.payment_method_id || 'pix',
      buyer,
      ref,
      token,
      expiresAtMs,
      releaseAt: webhookReleaseAt,
      paidAt: apiPayment?.date_approved,
      ...adultTermsFields,
    });

    paidPayments.set(paymentId, {
      paymentId,
      planId,
      status: status || 'approved',
      value: finalAmount,
      customerEmail: buyer.email || undefined,
      customerName: buyer.name || undefined,
      ref,
      releaseAt: webhookReleaseAt,
      verifiedAt: new Date().toISOString(),
      source: existingMem?.source === 'api' ? 'both' : existingMem?.source || 'webhook',
      token,
    });

    if (ref) {
      recordReferralConversion(ref, paymentId);
    }

    res.json({
      ok: true,
      received: true,
      paid: true,
      paymentId,
      planId,
      token,
      ...adultTermsFields,
    });
  });

  app.post('/api/pay/confirm', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        paymentId?: string;
        planId?: PlanId;
        ref?: string;
        adultTermsAccepted?: unknown;
        releaseAt?: unknown;
      };
      const requestedReleaseAt = parseReleaseAt(body.releaseAt);
      const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
      if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
        res.status(400).json({paid: false, error: 'ID do pagamento inválido.'});
        return;
      }

      const webhookRecord = paidPayments.get(paymentId);
      const existingBuyer = await getBuyerDoc(paymentId);
      const pendingMeta = pendingPixPayments.get(paymentId);
      const accessToken = getMercadoPagoAccessToken();
      const incomingRef = sanitizeRefId(body.ref);

      let apiConfirmed = false;
      let apiPaymentData: MercadoPagoPayment | null = null;
      if (accessToken) {
        apiPaymentData = await fetchMercadoPagoPayment(paymentId, accessToken, 8000);
        apiConfirmed = isGatewayPaidStatus(apiPaymentData?.status);
      }

      const existingPaid = Boolean(existingBuyer && isGatewayPaidStatus(existingBuyer.status));
      const isConfirmed = apiConfirmed || Boolean(webhookRecord) || existingPaid;
      if (!isConfirmed) {
        res.status(402).json({
          paid: false,
          error: accessToken
            ? 'Pagamento ainda não confirmado na API do Mercado Pago.'
            : 'Pagamento não localizado via webhook do Mercado Pago.',
        });
        return;
      }

      const finalPlanId =
        existingBuyer?.planId ||
        webhookRecord?.planId ||
        pendingMeta?.planId ||
        inferPlanIdFromPayment({
          requestedPlanId: body.planId,
          externalReference: apiPaymentData?.external_reference,
          description: apiPaymentData?.description,
          value: apiPaymentData?.transaction_amount,
        });

      const finalValue =
        apiPaymentData?.transaction_amount ??
        webhookRecord?.value ??
        existingBuyer?.amount ??
        pendingMeta?.value;
      const amountCheck = validatePaymentAmount(finalPlanId, finalValue);
      if (!amountCheck.ok) {
        res.status(400).json({
          paid: false,
          error: `Valor do pagamento divergente para o plano ${finalPlanId}.`,
        });
        return;
      }

      const finalRef =
        existingBuyer?.ref ||
        webhookRecord?.ref ||
        extractRefFromExternalReference(apiPaymentData?.external_reference) ||
        pendingMeta?.ref ||
        incomingRef;

      const incomingAdultTerms = resolveAdultTermsAcceptance(req, body.adultTermsAccepted);
      const externalReference = apiPaymentData?.external_reference;
      const pendingAdultTerms =
        typeof externalReference === 'string'
          ? pendingAdultTermsByExternalReference.get(externalReference)
          : undefined;
      const parsedAdultTerms = parseAdultTermsFromExternalReference(externalReference);
      const adultTermsAccepted = Boolean(
        existingBuyer?.adultTermsAccepted ||
          pendingMeta?.adultTermsAccepted ||
          pendingAdultTerms ||
          parsedAdultTerms ||
          incomingAdultTerms
      );
      const adultTermsAcceptedAt =
        existingBuyer?.adultTermsAcceptedAt ||
        pendingMeta?.adultTermsAcceptedAt ||
        pendingAdultTerms?.acceptedAt ||
        parsedAdultTerms?.acceptedAt ||
        incomingAdultTerms?.acceptedAt;
      const adultTermsAcceptedIp =
        existingBuyer?.adultTermsAcceptedIp ||
        pendingMeta?.adultTermsAcceptedIp ||
        pendingAdultTerms?.ip ||
        parsedAdultTerms?.ip ||
        incomingAdultTerms?.ip;

      if (finalPlanId === 'zueira' && !adultTermsAccepted) {
        res.status(403).json({
          paid: false,
          requiresAdultTerms: true,
          error:
            'Aceite dos termos +18 obrigatório (maioridade e responsabilidade pelo conteúdo) para liberar o Noel Zueira.',
        });
        return;
      }

      const adultTermsFields = adultTermsAccepted
        ? {
            adultTermsAccepted: true,
            ...(adultTermsAcceptedAt ? {adultTermsAcceptedAt} : {}),
            ...(adultTermsAcceptedIp ? {adultTermsAcceptedIp} : {}),
          }
        : {};

      const payer = extractMercadoPagoPayer(apiPaymentData?.payer);
      const buyer = {
        name:
          payer.name ||
          existingBuyer?.buyer?.name ||
          webhookRecord?.customerName ||
          pendingMeta?.customerName ||
          '',
        phone: payer.phone || existingBuyer?.buyer?.phone || '',
        email: (
          payer.email ||
          existingBuyer?.buyer?.email ||
          webhookRecord?.customerEmail ||
          pendingMeta?.customerEmail ||
          ''
        ).toLowerCase(),
        ...(payer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj
          ? {cpfCnpj: payer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj}
          : {}),
      };

      const now = Date.now();
      const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
      const resolvedReleaseAt =
        webhookRecord?.releaseAt ??
        existingBuyer?.releaseAt ??
        pendingMeta?.releaseAt ??
        extractReleaseAtFromExternalReference(apiPaymentData?.external_reference) ??
        requestedReleaseAt;
      const token =
        webhookRecord?.token ||
        signEntitlementToken({
          pid: paymentId,
          plan: finalPlanId,
          planId: finalPlanId,
          paid: true,
          iat: now,
          exp: expiresAtMs,
          expiresAt: expiresAtMs,
          ...(finalRef ? {ref: finalRef} : {}),
          ...(resolvedReleaseAt !== null ? {releaseAt: resolvedReleaseAt} : {}),
          ...adultTermsFields,
        });

      const source: PaidPaymentRecord['source'] =
        apiConfirmed && webhookRecord ? 'both' : apiConfirmed ? 'api' : 'webhook';
      const resolvedAmount =
        typeof finalValue === 'number' && Number.isFinite(finalValue)
          ? finalValue
          : PLAN_PRICES_BRL[finalPlanId].value;
      const resolvedStatus = (
        apiPaymentData?.status ||
        existingBuyer?.status ||
        webhookRecord?.status ||
        'approved'
      ).toLowerCase();

      await persistBuyerRecord({
        paymentId,
        planId: finalPlanId,
        status: resolvedStatus,
        amount: resolvedAmount,
        billingType: apiPaymentData?.payment_method_id || existingBuyer?.billingType || 'pix',
        customerId: existingBuyer?.customerId,
        buyer,
        ref: finalRef,
        token,
        expiresAtMs,
        releaseAt: resolvedReleaseAt,
        paidAt: apiPaymentData?.date_approved || existingBuyer?.timestamps?.paidAt,
        ...adultTermsFields,
      });

      paidPayments.set(paymentId, {
        paymentId,
        planId: finalPlanId,
        status: resolvedStatus,
        value: resolvedAmount,
        customerName: buyer.name || undefined,
        customerEmail: buyer.email || undefined,
        ref: finalRef,
        verifiedAt: new Date().toISOString(),
        releaseAt: resolvedReleaseAt,
        source,
        token,
      });

      if (finalRef) {
        recordReferralConversion(finalRef, paymentId);
      }

      const magicLink = `/?chamada=true&token=${encodeURIComponent(token)}`;
      res.json({
        paid: true,
        status: resolvedStatus,
        paymentId,
        planId: finalPlanId,
        token,
        magicLink,
        ...(finalRef ? {ref: finalRef} : {}),
        ...adultTermsFields,
      });
    } catch (err) {
      res.status(500).json({paid: false, error: extractReadableError(err)});
    }
  });

  app.post('/api/parents/register', checkParentRegisterRateLimit, (req: Request, res: Response) => {
    const token = extractEntitlementTokenFromReq(req);
    const entitlement = verifyEntitlementToken(token);
    if (!entitlement) {
      res.status(402).json({error: 'Pagamento confirmado necessário para concluir o cadastro.'});
      return;
    }

    const body = (req.body || {}) as {
      name?: string;
      phone?: string;
      email?: string;
      planId?: string;
    };

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

    if (name.length < 2 || name.length > 80) {
      res.status(400).json({error: 'Informe seu nome completo (2 a 80 caracteres).'});
      return;
    }
    const phoneDigits = phone.replace(/\D/g, '');
    if (phoneDigits.length < 8 || phone.length > 30) {
      res.status(400).json({error: 'Informe um telefone/WhatsApp válido com DDD.'});
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
      res.status(400).json({error: 'Informe um e-mail válido.'});
      return;
    }

    const existingId = parentEmailIndex.get(email);
    const nowIso = new Date().toISOString();
    let account: ParentAccount;
    if (existingId && parentsMap.has(existingId)) {
      account = parentsMap.get(existingId)!;
      account.name = name;
      account.phone = phone;
      account.updatedAt = nowIso;
    } else {
      const parentId = `pai_${crypto.randomBytes(5).toString('hex')}`;
      account = {
        parentId,
        name,
        phone,
        email,
        createdAt: nowIso,
        updatedAt: nowIso,
        creditsRedeemed: 0,
        magics: [],
      };
      parentsMap.set(parentId, account);
      parentEmailIndex.set(email, parentId);
    }

    pendingDigestEntries.push({
      parentId: account.parentId,
      name: account.name,
      phone: account.phone,
      email: account.email,
      planId: entitlement.plan,
      paymentId: entitlement.pid,
      registeredAt: nowIso,
    });

    if (pendingDigestEntries.length >= 25) {
      void sendDailyDigestViaResend();
    }

    const cookieVal = signParentSessionCookie(account.parentId);
    res.cookie('santa_parent_session', cookieVal, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      maxAge: 60 * 24 * 60 * 60 * 1000,
    });

    res.json({
      parent: buildParentStats(account),
      magics: account.magics,
    });
  });

  app.get('/api/parents/me', (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const cookieParentId = verifyParentSessionCookie(cookies.santa_parent_session);
    if (!cookieParentId || !parentsMap.has(cookieParentId)) {
      // Sem sessão ativa: responde 200 com parent nulo. O cliente já trata a ausência
      // de responsável graciosamente e assim evitamos o 404 ruidoso no console.
      res.json({parent: null, magics: []});
      return;
    }
    const account = parentsMap.get(cookieParentId)!;
    res.json({
      parent: buildParentStats(account),
      magics: account.magics,
    });
  });

  app.post('/api/parents/save-magic', (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const cookieParentId = verifyParentSessionCookie(cookies.santa_parent_session);
    const token = extractEntitlementTokenFromReq(req);
    const entitlement = verifyEntitlementToken(token);
    if (!cookieParentId || !parentsMap.has(cookieParentId) || !entitlement) {
      res.status(401).json({error: 'Cadastro do responsável e pagamento válidos obrigatórios.'});
      return;
    }

    const body = (req.body || {}) as {
      type?: 'audio' | 'video';
      childName?: string;
      planId?: PlanId;
      shareUrl?: string;
    };
    const shareUrl = typeof body.shareUrl === 'string' ? body.shareUrl.trim() : '';
    if (!shareUrl || !/^https?:\/\//i.test(shareUrl)) {
      res.status(400).json({error: 'URL da magia inválida.'});
      return;
    }

    const account = parentsMap.get(cookieParentId)!;
    const item: SavedMagicRecord = {
      id: `mag_${crypto.randomBytes(4).toString('hex')}`,
      type: body.type === 'audio' ? 'audio' : 'video',
      childName: (body.childName || 'Criança').trim().slice(0, 60),
      planId: entitlement.plan,
      shareUrl,
      token: token!,
      createdAt: new Date().toISOString(),
    };
    account.magics = [item, ...account.magics.filter((m) => m.shareUrl !== shareUrl)].slice(0, 50);

    res.json({
      parent: buildParentStats(account),
      magics: account.magics,
    });
  });

  app.post('/api/parents/redeem-credit', (req: Request, res: Response) => {
    const cookies = parseCookies(req);
    const cookieParentId = verifyParentSessionCookie(cookies.santa_parent_session);
    if (!cookieParentId || !parentsMap.has(cookieParentId)) {
      res.status(401).json({error: 'Faça seu cadastro pós-pagamento para resgatar créditos.'});
      return;
    }

    const account = parentsMap.get(cookieParentId)!;
    const stats = buildParentStats(account);
    if (stats.availableCredits < 1) {
      res.status(400).json({
        error: `Faltam ${stats.neededForNextCredit} indicações pagas para liberar uma chamada grátis.`,
      });
      return;
    }

    account.creditsRedeemed += 1;
    const creditPid = `credit_${crypto.randomBytes(6).toString('hex')}`;
    const token = signEntitlementToken({
      pid: creditPid,
      plan: '60s',
      iat: Date.now(),
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
      ref: account.parentId,
    });

    res.json({
      token,
      planId: '60s',
      parent: buildParentStats(account),
    });
  });

  app.post('/api/admin/send-digest', async (req: Request, res: Response) => {
    const authHeader = (req.get('authorization') || '').trim();
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const envSecret = (process.env.SECRET || '').trim();
    if (!envSecret || !bearer || !timingSafeStringEqual(bearer, envSecret)) {
      res.status(401).json({error: 'Não autorizado.'});
      return;
    }
    const result = await sendDailyDigestViaResend();
    res.json(result);
  });

  app.get('/api/bank/names', (_req: Request, res: Response) => {
    const existingSet = new Set(listAudioBankFiles().map((f) => f.filename));
    const names = TOP_NAMES.map((name) => {
      const slug = normalizeAudioBankSlug(name);
      const filename = `ola_${slug}.wav`;
      return {
        name,
        slug,
        filename,
        exists: existingSet.has(filename) || existingSet.has(`ola_${slug}.mp3`),
      };
    });
    res.json({
      total: names.length,
      names,
      genericClips: [
        'ola_generico.wav',
        'ponte_generica.wav',
        'despedida_mamae.wav',
        'despedida_duendes.wav',
        'despedida_renas.wav',
        'despedida_carta.wav',
        'despedida_generica.wav',
        'reply_fallback_1.wav',
        'reply_fallback_2.wav',
      ],
      liveTtsNote: 'Nomes fora do banco usam síntese ElevenLabs TTS ao vivo na chamada.',
    });
  });

  app.get('/api/admin/bank/list', (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;
    const files = listAudioBankFiles();
    res.json({
      files,
      total: files.length,
    });
  });

  app.post('/api/admin/bank/generate', async (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;

    const {controller: routeAbortController, cleanup: cleanupDisconnectListeners} =
      createRequestAbortController(req, res);

    try {
      const body = (req.body || {}) as {
        overwrite?: boolean;
        extraNames?: string[] | string;
        maxPerDay?: number;
      };
      const overwrite = Boolean(body.overwrite);
      const hasExplicitMaxPerDay =
        body.maxPerDay !== undefined &&
        body.maxPerDay !== null &&
        Number.isFinite(Number(body.maxPerDay)) &&
        Number(body.maxPerDay) > 0;
      // ElevenLabs não tem o teto de 10 RPD do Gemini: o padrão cobre o banco inteiro (129 clipes) + extraNames
      const maxPerDay = hasExplicitMaxPerDay ? Math.floor(Number(body.maxPerDay)) : 400;

      const bankDir = getAudioBankDirectory();
      fs.mkdirSync(bankDir, {recursive: true});

      const genericClips: Array<{filename: string; text: string}> = GENERIC_BANK_CLIPS.map(
        (clip) => ({
          filename: clip.filename,
          text: prepareSantaSpeechScript(clip.text, 180),
        })
      );

      const seenSlugs = new Set<string>();
      const nameClips: Array<{filename: string; text: string}> = [];
      for (const name of TOP_NAMES) {
        const slug = normalizeAudioBankSlug(name);
        if (!slug || seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);
        nameClips.push({
          filename: `ola_${slug}.wav`,
          text: prepareSantaSpeechScript(
            `Olá, ${name}! Que alegria enorme ver você aqui na nossa chamada do Polo Norte...`,
            180
          ),
        });
      }

      const rawExtras = Array.isArray(body.extraNames)
        ? body.extraNames
        : typeof body.extraNames === 'string'
          ? body.extraNames.split(/[,;\n]+/)
          : [];
      for (const rawExtra of rawExtras) {
        const cleanExtra = typeof rawExtra === 'string' ? rawExtra.trim().slice(0, 40) : '';
        const slug = normalizeAudioBankSlug(cleanExtra);
        if (!cleanExtra || !slug || seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);
        nameClips.push({
          filename: `ola_${slug}.wav`,
          text: prepareSantaSpeechScript(
            `Olá, ${cleanExtra}! Que alegria enorme ver você aqui na nossa chamada do Polo Norte...`,
            180
          ),
        });
      }

      const allClips = [...genericClips, ...nameClips];
      let gerados = 0;
      let pulados = 0;
      let falhas = 0;
      let hitDailyLimit = false;
      const failures: Array<{filename: string; reason: string}> = [];
      let didSynthesizeBefore = false;

      const isExistingReadyClip = (targetPath: string): boolean => {
        if (!fs.existsSync(targetPath)) return false;
        try {
          const stat = fs.statSync(targetPath);
          return stat.isFile() && stat.size > 500;
        } catch {
          return false;
        }
      };

      for (const clip of allClips) {
        if (routeAbortController.signal.aborted || res.writableEnded) {
          break;
        }

        const safeFilename = path.basename(clip.filename);
        const targetPath = path.resolve(bankDir, safeFilename);
        if (!targetPath.startsWith(bankDir + path.sep)) {
          falhas += 1;
          failures.push({filename: clip.filename, reason: 'Caminho inválido.'});
          continue;
        }

        if (!overwrite && isExistingReadyClip(targetPath)) {
          pulados += 1;
          continue;
        }

        refreshTtsDailyCounterDate();
        const reachedBatchMax = gerados >= maxPerDay;
        const reachedProjectDailyCap = !hasExplicitMaxPerDay && ttsCallsTodayCount >= maxPerDay;
        if (reachedBatchMax || reachedProjectDailyCap) {
          hitDailyLimit = true;
          break;
        }

        if (didSynthesizeBefore) {
          try {
            await abortableSleep(350, routeAbortController.signal);
          } catch {
            break;
          }
        }
        didSynthesizeBefore = true;

        let synth: {audioBase64: string | null; audioMimeType?: string | null; ttsError?: string | null} = {audioBase64: null};
        let attempt = 0;
        const maxAttempts = 3;
        const backoffDelays = [3000, 8000, 15000];
        let lastErrorMsg = '';

        while (attempt < maxAttempts) {
          if (routeAbortController.signal.aborted) break;
          synth = await synthesizeSantaVoice(
            clip.text,
            undefined,
            undefined,
            routeAbortController.signal
          );
          if (synth.audioBase64) {
            lastErrorMsg = '';
            break;
          }
          const errMsg = synth.ttsError || 'Falha na síntese TTS.';
          lastErrorMsg = errMsg;
          const isQuota429 = /429|RESOURCE_EXHAUSTED|limite|cota|quota/i.test(errMsg);
          if (isQuota429 && attempt < maxAttempts - 1) {
            const delayMs = backoffDelays[attempt] || 15000;
            attempt++;
            try {
              await abortableSleep(delayMs, routeAbortController.signal);
            } catch {
              break;
            }
          } else {
            break;
          }
        }

        if (routeAbortController.signal.aborted) {
          break;
        }

        if (!synth.audioBase64) {
          falhas += 1;
          failures.push({
            filename: safeFilename,
            reason: lastErrorMsg || 'Falha na síntese TTS.',
          });
          continue;
        }

        try {
          const buf = Buffer.from(synth.audioBase64, 'base64');
          const normalizedBuf = normalizeWavPeakBuffer(buf, 0.89);
          fs.writeFileSync(targetPath, normalizedBuf);
          gerados += 1;
        } catch (writeErr) {
          falhas += 1;
          failures.push({
            filename: safeFilename,
            reason: writeErr instanceof Error ? writeErr.message : 'Erro ao gravar arquivo WAV.',
          });
        }
      }

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      let restantes = 0;
      for (const clip of allClips) {
        const safeFilename = path.basename(clip.filename);
        const targetPath = path.resolve(bankDir, safeFilename);
        if (!targetPath.startsWith(bankDir + path.sep)) continue;
        if (!isExistingReadyClip(targetPath)) {
          restantes += 1;
        }
      }

      const retomarAmanha = hitDailyLimit && restantes > 0;
      const proximaJanela = retomarAmanha ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;
      const files = listAudioBankFiles();
      res.json({
        gerados,
        pulados,
        falhas,
        restantes,
        proximaJanela,
        retomarAmanha,
        maxPerDay,
        totalSolicitados: allClips.length,
        custoEstimadoBRL: Number((gerados * 0.012).toFixed(3)),
        files,
        failures,
      });
    } catch (err) {
      if (routeAbortController.signal.aborted || isAbortError(err) || res.writableEnded) {
        return;
      }
      res.status(500).json({error: extractReadableError(err)});
    } finally {
      cleanupDisconnectListeners();
    }
  });

  app.get('/api/admin/overview', async (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;

    const paymentMap = new Map<
      string,
      {
        paymentId: string;
        planId: string;
        status: string;
        value?: number;
        customerName?: string;
        customerEmail?: string;
        ref?: string;
        verifiedAt?: string;
        source: 'mercadopago-api' | 'webhook' | 'api' | 'both';
      }
    >();

    for (const local of paidPayments.values()) {
      paymentMap.set(local.paymentId, {
        paymentId: local.paymentId,
        planId: local.planId,
        status: local.status,
        value: local.value,
        customerName: local.customerName,
        customerEmail: local.customerEmail,
        ref: local.ref,
        verifiedAt: local.verifiedAt,
        source: local.source,
      });
    }

    const mercadoPagoAccessToken = getMercadoPagoAccessToken();
    let mercadoPagoError: string | null = null;

    if (mercadoPagoAccessToken) {
      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 5000);
      try {
        const mpRes = await fetch(
          `${getMercadoPagoApiBaseUrl()}/v1/payments/search?sort=date_created&criteria=desc&limit=50`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${mercadoPagoAccessToken}`,
              'User-Agent': 'noelchama-server',
            },
            signal: abortCtrl.signal,
          }
        );
        if (!mpRes.ok) {
          mercadoPagoError = `HTTP ${mpRes.status}`;
        } else {
          const json = (await mpRes.json()) as {
            results?: Array<{
              id?: number | string;
              status?: string;
              transaction_amount?: number;
              description?: string;
              external_reference?: string;
              date_created?: string;
              date_approved?: string;
            }>;
          };
          for (const item of json.results || []) {
            const id = item.id !== undefined && item.id !== null ? String(item.id).trim() : '';
            if (!id) continue;
            const existing = paymentMap.get(id);
            const inferredPlan = inferPlanIdFromPayment({
              externalReference: item.external_reference,
              description: item.description,
              value: item.transaction_amount,
            });
            const extractedRef = extractRefFromExternalReference(item.external_reference);
            paymentMap.set(id, {
              paymentId: id,
              planId: existing?.planId || inferredPlan,
              status: item.status || existing?.status || 'unknown',
              value:
                typeof item.transaction_amount === 'number'
                  ? item.transaction_amount
                  : existing?.value,
              customerName: existing?.customerName,
              customerEmail: existing?.customerEmail,
              ref: existing?.ref || extractedRef,
              verifiedAt: existing?.verifiedAt || item.date_approved || item.date_created,
              source: existing ? existing.source : 'mercadopago-api',
            });
          }
        }
      } catch (err) {
        mercadoPagoError = extractReadableError(err);
      } finally {
        clearTimeout(timeout);
      }
    }

    const parents = Array.from(parentsMap.values()).map((account) => ({
      ...buildParentStats(account),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      magicsCount: account.magics.length,
    }));

    const referralRefs = new Set<string>([
      ...Array.from(creditedPaymentsByRef.keys()),
      ...Array.from(parentsMap.keys()),
    ]);

    const referrals = Array.from(referralRefs)
      .map((refCode) => {
        const paymentIds = Array.from(creditedPaymentsByRef.get(refCode) || []);
        const conversions = paymentIds.length;
        const account = parentsMap.get(refCode);
        const creditsEarned = Math.floor(conversions / 5);
        const creditsRedeemed = account?.creditsRedeemed || 0;
        const availableCredits = Math.max(0, creditsEarned - creditsRedeemed);
        return {
          ref: refCode,
          parentName: account?.name,
          parentEmail: account?.email,
          conversions,
          creditsEarned,
          creditsRedeemed,
          availableCredits,
          paymentIds,
        };
      })
      .filter((row) => row.conversions > 0 || row.creditsRedeemed > 0);

    res.json({
      generatedAt: new Date().toISOString(),
      mercadoPagoConfigured: Boolean(mercadoPagoAccessToken),
      mercadoPagoError,
      payments: Array.from(paymentMap.values()),
      parents,
      referrals,
      bankFiles: listAudioBankFiles(),
    });
  });

  app.get('/api/admin/buyers', async (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;

    try {
      const db = getFirestoreDb();
      let records: BuyerRecord[] = [];
      let source: 'firestore' | 'memory' = 'memory';

      if (db) {
        source = 'firestore';
        try {
          const snap = await db
            .collection(MERCADOPAGO_BUYERS_COLLECTION)
            .orderBy('timestamps.createdAt', 'desc')
            .limit(200)
            .get();
          records = snap.docs.map((d) => d.data() as BuyerRecord);
        } catch (err) {
          console.warn('Firestore buyers query failed; using memory cache:', extractReadableError(err));
          source = 'memory';
          records = Array.from(buyersFallbackMap.values());
        }
      } else {
        records = Array.from(buyersFallbackMap.values());
      }

      if (source === 'memory') {
        records.sort((a, b) =>
          (b.timestamps?.createdAt || '').localeCompare(a.timestamps?.createdAt || '')
        );
      }

      res.json({
        source,
        buyers: records.map((r) => ({
          paymentId: r.paymentId,
          buyer: {
            name: r.buyer?.name || '',
            phone: r.buyer?.phone || '',
            email: r.buyer?.email || '',
            ...(r.buyer?.cpfCnpj ? {cpfCnpj: r.buyer.cpfCnpj} : {}),
          },
          planId: r.planId,
          status: r.status,
          amount: r.amount,
          timestamps: r.timestamps,
        })),
      });
    } catch (err) {
      res.status(500).json({error: extractReadableError(err)});
    }
  });

  app.get('/api/admin/buyers/:paymentId', async (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;

    const paymentId = typeof req.params.paymentId === 'string' ? req.params.paymentId.trim() : '';
    if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
      res.status(400).json({error: 'paymentId inválido.'});
      return;
    }

    try {
      const record = await getBuyerDoc(paymentId);
      if (!record) {
        res.status(404).json({error: 'Comprador não encontrado.'});
        return;
      }

      res.json({
        paymentId: record.paymentId,
        buyer: record.buyer,
        planId: record.planId,
        status: record.status,
        amount: record.amount,
        billingType: record.billingType,
        childSubmission: record.childSubmission ?? null,
        callGrant: record.callGrant ?? null,
        timestamps: record.timestamps,
      });
    } catch (err) {
      res.status(500).json({error: extractReadableError(err)});
    }
  });

  // Global Debug Mode Status & Unlock Routes (works across localhost, ais-pre, and custom domains)
  app.get('/api/debug/status', (req: Request, res: Response) => {
    const hasEnv = (name: string): boolean => Boolean((process.env[name] || '').trim());
    const expectedAdmin = (process.env.ADMIN_TOKEN || '').trim();
    const providedAdmin = (req.get('x-admin-token') || '').trim();
    const isAuthenticated =
      Boolean(expectedAdmin) &&
      Boolean(providedAdmin) &&
      timingSafeStringEqual(providedAdmin, expectedAdmin);
    // Em localhost (dev) o Modo Teste é liberado automaticamente, sem exigir ADMIN_TOKEN.
    const localDevBypass = !isProd && isLocalhostRequest(req);
    const requiresAdminToken = localDevBypass ? false : Boolean(expectedAdmin) || isProd;

    if (!isAuthenticated) {
      res.json({
        debugActive: true,
        requiresAdminToken,
        autoDebug: localDevBypass,
        isLocalhost: localDevBypass,
        authenticated: false,
        environment: isProd ? 'production' : 'development',
      });
      return;
    }

    const configured: Record<string, boolean> = {
      GEMINI_API_KEY: getConfiguredApiKeys().length > 0,
      SECRET: hasEnv('SECRET'),
      ADMIN_TOKEN: hasEnv('ADMIN_TOKEN'),
      MERCADOPAGO_ACCESS_TOKEN: hasEnv('MERCADOPAGO_ACCESS_TOKEN'),
      MERCADOPAGO_WEBHOOK_SECRET: hasEnv('MERCADOPAGO_WEBHOOK_SECRET'),
      MERCADOPAGO_LINK_15S: hasEnv('MERCADOPAGO_LINK_15S'),
      MERCADOPAGO_LINK_30S: hasEnv('MERCADOPAGO_LINK_30S'),
      MERCADOPAGO_LINK_60S: hasEnv('MERCADOPAGO_LINK_60S'),
      MERCADOPAGO_LINK_FAMILIA: hasEnv('MERCADOPAGO_LINK_FAMILIA'),
      MERCADOPAGO_LINK_AUDIO: hasEnv('MERCADOPAGO_LINK_AUDIO'),
      FIREBASE_SERVICE_ACCOUNT_JSON: Boolean(getFirestoreDb()) || hasEnv('FIREBASE_SERVICE_ACCOUNT_JSON'),
      RESEND_API_KEY: hasEnv('RESEND_API_KEY'),
      OWNER_EMAIL: hasEnv('OWNER_EMAIL'),
      APP_URL: hasEnv('APP_URL'),
    };
    const missingEnvVars = Object.entries(configured)
      .filter(([, isSet]) => !isSet)
      .map(([name]) => name);

    res.json({
      debugActive: true,
      requiresAdminToken,
      autoDebug: localDevBypass,
      isLocalhost: localDevBypass,
      authenticated: true,
      environment: isProd ? 'production' : 'development',
      missingEnvVars,
      configured,
    });
  });

  app.post('/api/debug/unlock-all-plans', (req: Request, res: Response) => {
    const expectedAdmin = (process.env.ADMIN_TOKEN || '').trim();
    const providedHeader = (req.get('x-admin-token') || '').trim();
    const hasQueryDebug = String(req.query.debug || '').trim().toLowerCase() === 'true';
    const providedQueryToken =
      typeof req.query.adminToken === 'string' ? req.query.adminToken.trim() : '';

    // Em localhost (dev) o Modo Teste é liberado automaticamente, sem exigir ADMIN_TOKEN.
    const localDevBypass = !isProd && isLocalhostRequest(req);

    if (!localDevBypass) {
      if (expectedAdmin) {
        const headerMatch =
          Boolean(providedHeader) && timingSafeStringEqual(providedHeader, expectedAdmin);
        const queryMatch =
          hasQueryDebug &&
          Boolean(providedQueryToken) &&
          timingSafeStringEqual(providedQueryToken, expectedAdmin);

        if (!headerMatch && !queryMatch) {
          res.status(401).json({
            error: 'Token de administrador (ADMIN_TOKEN) ausente ou inválido.',
            requiresAdminToken: true,
          });
          return;
        }
      } else if (isProd) {
        res.status(401).json({
          error:
            'ADMIN_TOKEN não configurado no servidor. Defina ADMIN_TOKEN nas variáveis de ambiente para liberar o Modo Teste fora do desenvolvimento.',
          requiresAdminToken: true,
        });
        return;
      }
    }

    const now = Date.now();
    const expiresAt = now + 3600000;
    const payload: EntitlementPayload = {
      pid: `debug_${now}`,
      plan: 'familia',
      planId: 'familia',
      childName: 'Teste Debug',
      paid: true,
      iat: now,
      exp: expiresAt,
      expiresAt,
      debugAllPlans: true,
    };
    const token = signEntitlementToken(payload);
    const baseUrl = resolvePublicBaseUrl(req);
    const debugUrl = `${baseUrl}/?chamada=true&token=${encodeURIComponent(token)}`;

    res.json({
      ok: true,
      token,
      debugUrl,
      planId: payload.planId,
      childName: payload.childName,
      paid: payload.paid,
      expiresAt: payload.expiresAt,
      payload: {
        planId: payload.planId,
        childName: payload.childName,
        paid: payload.paid,
        expiresAt: payload.expiresAt,
      },
    });
  });

  app.get('/api/debug/preview-voice', async (req: Request, res: Response) => {
    if (!requireAdminToken(req, res)) return;
    try {
      const requestedVoice = typeof req.query.voice === 'string' ? req.query.voice : undefined;
      const requestedModel = typeof req.query.model === 'string' ? req.query.model : undefined;
      const queryName =
        typeof req.query.name === 'string' && req.query.name.trim()
          ? req.query.name.trim().slice(0, 40)
          : 'Vinicius';
      const customText = typeof req.query.text === 'string' ? req.query.text.trim() : '';
      const voiceName = resolveSantaTtsVoice(requestedVoice);
      const ttsModel = resolveSantaTtsModel(requestedModel);
      const previewText = prepareSantaSpeechScript(
        customText || `Ho ho ho! Olá, ${queryName}! Aqui é o Papai Noel do Polo Norte!`,
        120
      );
      const cacheKey = `preview:${voiceName}:${ttsModel}:${previewText}`;

      if (audioBank.has(cacheKey)) {
        const cached = audioBank.get(cacheKey)!;
        res.json({
          success: true,
          audioBase64: cached.audioBase64,
          audioMimeType: cached.audioMimeType,
          voice: voiceName,
          model: ttsModel,
          source: 'audio-bank',
        });
        return;
      }

      if (!requestedVoice && !customText) {
        const diskHit =
          lookupDiskAudioBank(queryName) ||
          lookupDiskFallbackFile([{filename: 'ola_generico.wav', mimeType: 'audio/wav'}]);
        if (diskHit) {
          res.json({
            success: true,
            audioBase64: diskHit.audioBase64,
            audioMimeType: diskHit.audioMimeType,
            voice: voiceName,
            model: ttsModel,
            source: 'audio-bank',
          });
          return;
        }
      }

      const synth = await synthesizeSantaVoice(previewText, voiceName, ttsModel);
      if (synth.audioBase64 && synth.audioMimeType) {
        setLimitedCache(audioBank, cacheKey, {
          audioBase64: synth.audioBase64,
          audioMimeType: synth.audioMimeType,
          text: previewText,
        });
        res.json({
          success: true,
          audioBase64: synth.audioBase64,
          audioMimeType: synth.audioMimeType,
          voice: synth.voiceUsed,
          model: synth.modelUsed,
          source: synth.voiceSource,
        });
        return;
      }

      const diskFallback = lookupDiskFallbackFile([
        {filename: 'ola_generico.wav', mimeType: 'audio/wav'},
      ]);
      if (!requestedVoice && diskFallback) {
        res.json({
          success: true,
          audioBase64: diskFallback.audioBase64,
          audioMimeType: diskFallback.audioMimeType,
          voice: voiceName,
          model: ttsModel,
          source: 'audio-bank-fallback',
        });
        return;
      }

      res.json({
        success: false,
        audioBase64: null,
        audioMimeType: null,
        voice: synth.voiceUsed,
        model: synth.modelUsed,
        error: synth.ttsError || 'Falha ao gerar prévia da voz.',
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        audioBase64: null,
        audioMimeType: null,
        error: extractReadableError(err),
      });
    }
  });

  // Voice Test Debug Endpoint with Disk & Composite-Key Memory Audio Bank + Gemini TTS
  app.get('/api/debug/tts', async (req: Request, res: Response) => {
    try {
      const queryName = ((req.query.name as string) || 'Vinicius').trim();
      const requestedVoice = typeof req.query.voice === 'string' ? req.query.voice : undefined;
      const requestedModel = typeof req.query.model === 'string' ? req.query.model : undefined;
      const voiceName = resolveSantaTtsVoice(requestedVoice);
      const ttsModel = resolveSantaTtsModel(requestedModel);
      const cacheKey = `debug:${queryName.toLowerCase()}:${voiceName}:${ttsModel}`;
      const testText = prepareSantaSpeechScript(
        `Olá, ${queryName}! Que alegria enorme ver você na nossa chamada do Polo Norte...`
      );

      let audioBase64: string | null = null;
      let audioMimeType: string | null = null;
      let source = 'tts';
      let ttsError: string | undefined;

      const diskHit = lookupDiskAudioBank(queryName);
      if (diskHit) {
        audioBase64 = diskHit.audioBase64;
        audioMimeType = diskHit.audioMimeType;
        source = 'audio-bank';
      } else if (audioBank.has(cacheKey)) {
        const cached = audioBank.get(cacheKey)!;
        audioBase64 = cached.audioBase64;
        audioMimeType = cached.audioMimeType;
        source = 'audio-bank';
      } else {
        const synth = await synthesizeSantaVoice(testText, voiceName, ttsModel);
        audioBase64 = synth.audioBase64;
        audioMimeType = synth.audioMimeType;
        ttsError = synth.ttsError;
        source = 'tts';
        if (synth.audioBase64 && synth.audioMimeType) {
          setLimitedCache(audioBank, cacheKey, {
            audioBase64: synth.audioBase64,
            audioMimeType: synth.audioMimeType,
            text: testText,
          });
        }
      }

      res.json({
        success: Boolean(audioBase64),
        source,
        voice: voiceName,
        voiceSource:
          source === 'audio-bank'
            ? 'audio-bank'
            : audioBase64
              ? 'elevenlabs'
              : 'browser',
        mimeType: audioMimeType,
        model: ttsModel,
        text: testText,
        audioBase64,
        audioMimeType,
        useBrowserFallback: !audioBase64,
        ...(ttsError ? {error: ttsError} : {}),
      });
    } catch (err) {
      res.status(500).json({error: extractReadableError(err)});
    }
  });

  app.post('/api/debug/tts', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        name?: string;
        age?: string;
        praise?: string;
        advice?: string;
        voice?: string;
        model?: string;
      };
      const validation = validateParentFields({
        childName: body.name ?? 'Vinicius',
        praise: body.praise,
        advice: body.advice,
      });
      if (!validation.ok) {
        res.status(400).json({error: validation.error});
        return;
      }

      const childName = validation.childName || 'Vinicius';
      const childPraise = prepareSantaSpeechScript(validation.praise, 90).replace(/[.!?…]+$/g, '');
      const childAdvice = prepareSantaSpeechScript(validation.advice, 90).replace(/[.!?…]+$/g, '');
      const voiceName = resolveSantaTtsVoice(body.voice);
      const ttsModel = resolveSantaTtsModel(body.model);
      const cacheKey = `debug:${childName.toLowerCase()}:${voiceName}:${ttsModel}`;

      let rawTestText = `Olá, ${childName}! Que alegria ver você...`;
      if (childPraise) {
        rawTestText += ` Soube que você ${childPraise}.`;
      }
      if (childAdvice) {
        rawTestText += ` Lembre-se sempre de ${childAdvice}.`;
      }
      const testText = prepareSantaSpeechScript(rawTestText, 180);

      const diskHit = !childPraise && !childAdvice ? lookupDiskAudioBank(childName) : null;
      if (diskHit) {
        res.json({
          success: true,
          text: testText,
          audioBase64: diskHit.audioBase64,
          audioMimeType: diskHit.audioMimeType,
          mimeType: diskHit.audioMimeType,
          voice: voiceName,
          voiceSource: 'audio-bank',
          model: ttsModel,
          useBrowserFallback: false,
        });
        return;
      }

      if (audioBank.has(cacheKey)) {
        const cached = audioBank.get(cacheKey)!;
        res.json({
          success: true,
          text: cached.text || testText,
          audioBase64: cached.audioBase64,
          audioMimeType: cached.audioMimeType,
          mimeType: cached.audioMimeType,
          voice: voiceName,
          voiceSource: 'audio-bank',
          model: ttsModel,
          useBrowserFallback: false,
        });
        return;
      }

      const synth = await synthesizeSantaVoice(testText, voiceName, ttsModel);
      if (synth.audioBase64 && synth.audioMimeType) {
        setLimitedCache(audioBank, cacheKey, {
          audioBase64: synth.audioBase64,
          audioMimeType: synth.audioMimeType,
          text: testText,
        });
      }

      res.json({
        success: Boolean(synth.audioBase64),
        text: testText,
        audioBase64: synth.audioBase64,
        audioMimeType: synth.audioMimeType,
        mimeType: synth.audioMimeType,
        voice: synth.voiceUsed,
        voiceSource: synth.voiceSource,
        model: synth.modelUsed,
        useBrowserFallback: synth.useBrowserFallback,
        ...(synth.ttsError ? {error: synth.ttsError} : {}),
        ...(synth.unsupportedFieldError
          ? {unsupportedFieldError: synth.unsupportedFieldError}
          : {}),
      });
    } catch (err) {
      res.status(500).json({error: extractReadableError(err)});
    }
  });

  app.post('/api/santa/greeting', async (req: Request, res: Response) => {
    const {controller: routeAbortController, cleanup: cleanupDisconnectListeners} =
      createRequestAbortController(req, res);

    try {
      const body = (req.body || {}) as GreetingBody & {token?: string};
      const requestedPlan: PlanId = body.planId || '30s';
      const entitlement = verifyEntitlementToken(
        extractEntitlementTokenFromReq(req),
        requestedPlan
      );
      if (!entitlement) {
        res.status(402).json({
          requiresCheckout: true,
          error: 'Pagamento confirmado necessário para iniciar esta ligação.',
        });
        return;
      }

      const validation = validateParentFields({
        childName: body.childName,
        praise: body.praise,
        advice: body.advice,
      });
      if (!validation.ok) {
        res.status(400).json({error: validation.error});
        return;
      }

      const childName = validation.childName;
      const childAge = typeof body.childAge === 'string' ? body.childAge.trim().slice(0, 12) : '';
      const praise = validation.praise;
      const advice = validation.advice;
      const planId: PlanId = requestedPlan;

      // TASK 5.7: Track consecutive calls per (parentId + childName) and rotate scripts + farewellType
      const cookies = parseCookies(req);
      const parentSessionId = verifyParentSessionCookie(cookies.santa_parent_session);
      const parentId = parentSessionId || entitlement.ref || entitlement.pid || 'guest';
      const counterKey = `${parentId}::${normalizeCompareText(childName) || childName.toLowerCase()}`;
      const callCount = (childCallCounters.get(counterKey) || 0) + 1;
      childCallCounters.set(counterKey, callCount);
      if (childCallCounters.size > 2000) {
        const oldestKey = childCallCounters.keys().next().value;
        if (oldestKey) {
          childCallCounters.delete(oldestKey);
          lastChildCallScripts.delete(oldestKey);
        }
      }

      const requestedFarewellType = normalizeFarewellType(body.farewellType);
      const baseFarewellIdx = Math.max(0, FAREWELL_TYPES_ORDER.indexOf(requestedFarewellType));
      const farewellType: FarewellType =
        callCount === 1
          ? requestedFarewellType
          : FAREWELL_TYPES_ORDER[(baseFarewellIdx + callCount - 1) % FAREWELL_TYPES_ORDER.length];

      const previousScripts = lastChildCallScripts.get(counterKey);
      const isQuick15sPlan = planId === '15s';
      const precheckedDiskGreeting = lookupDiskAudioBank(childName);
      const hasBankGreeting = Boolean(precheckedDiskGreeting);
      const greetingBankCacheKey = `ola:${childName.toLowerCase()}:call${hasBankGreeting ? 1 : callCount}`;
      const cacheKey = `${planId}:${childName.toLowerCase()}:${childAge}:${praise}:${advice}:call${callCount}:${farewellType}`;

      const cached = greetingCache.get(cacheKey);
      if (
        cached &&
        cached.greetingAudioBase64 &&
        cached.farewellAudioBase64 &&
        (isQuick15sPlan || cached.bridgeAudioBase64)
      ) {
        void recordChildSubmissionForPayment(entitlement.pid, {
          childName,
          childAge,
          praise,
          advice,
          farewellType,
          planId,
        });
        res.json({
          ...cached,
          callCount,
          farewellType,
        });
        return;
      }

      const planCaps = PLAN_CHAR_LIMITS[planId] || PLAN_CHAR_LIMITS['30s'];

      // T9 MODO BANK-FIRST:
      // - 15s: promete apenas nome + despedida (sem bridge, sem elogio/conselho).
      // - 30s/60s/familia: greetingText é apenas boas-vindas calorosa pelo nome (Ato 1 do banco quando existir);
      //   elogio + conselho + pergunta do presente vão APENAS no bridgeText (Ato 2, 1 TTS).
      const planDirective = isQuick15sPlan
        ? `Gere UMA fala bem curtinha (NO MÁXIMO ${planCaps.greeting} caracteres, 1 a 2 frases curtas) chamando ${childName} pelo nome, com alegria natalina, dizendo que está na lista dos bonzinhos.`
        : `Gere UMA saudação curta e alegre (NO MÁXIMO ${planCaps.greeting} caracteres, 1 a 2 frases curtas) apenas chamando ${childName} pelo nome com alegria natalina (NÃO inclua elogio, conselho nem pergunta do presente aqui, pois tudo isso vai apenas no bridgeText).`;

      const bridgeDirective = isQuick15sPlan
        ? 'Para plano de 15s, retorne bridgeText como string vazia "".'
        : `Instruções para bridgeText (ATO 2 — elogio + conselho + pergunta do presente, APENAS fala direta para a criança, NO MÁXIMO ${planCaps.bridge} caracteres):
- Integre com carinho${praise ? ` o elogio ("${praise}")` : ' um elogio natalino'} e o conselho dos pais${advice ? ` ("${advice}")` : ' (incentivo gentil)'}, e faça UMA pergunta calorosa sobre qual presente ${childName} mais quer ganhar neste Natal.
- Use NO MÁXIMO ${planCaps.bridge} caracteres e reticências "..." para pausa natural. NUNCA escreva "Ho ho ho" nem rótulos.`;

      const uniquenessDirective = `Variação obrigatória — Chamada nº ${callCount} (seed=${callCount}):
- Esta é a chamada nº ${callCount} para ${childName}. Varie COMPLETAMENTE as expressões, abertura, perguntas e despedida em relação a qualquer outra chamada.
- Motivo da despedida desta chamada: ${farewellType} (${getFarewellDirective(farewellType)}).${
        previousScripts
          ? `\n- PROIBIDO repetir ou parafrasear de perto estas falas da chamada anterior:\n  * greeting anterior: "${previousScripts.greetingText}"${
              previousScripts.bridgeText ? `\n  * bridge anterior: "${previousScripts.bridgeText}"` : ''
            }\n  * farewell anterior: "${previousScripts.farewellText}"`
          : ''
      }`;

      const prompt = `Você é o verdadeiro Papai Noel brasileiro em chamada de vídeo ao vivo com uma criança querida.
Informações da família (NUNCA repita rótulos como "Nome:" ou "Elogio:", integre naturalmente na fala):
- Criança: ${childName}
${childAge ? `- Idade: ${childAge} anos` : ''}
${!isQuick15sPlan && praise ? `- Algo bom que ela fez: ${praise}` : ''}
${!isQuick15sPlan && advice ? `- Conselho carinhoso dos pais: ${advice}` : ''}

${uniquenessDirective}

Instruções para greetingText (ATO 1 — APENAS a fala direta para a criança ouvir, NO MÁXIMO ${planCaps.greeting} caracteres):
- Escreva em português do Brasil natural, com sorriso na voz, entusiasmo natalino genuíno, calor humano e ritmo acolhedor.
- NUNCA escreva "Ho ho ho" ou "Ho, ho, ho" (o riso será gerado por tag sonora). Comece com saudação calorosa e variada citando ${childName}.
- Use pontuação expressiva natural (reticências "..." para pausas afetivas, vírgulas leves, pontos e no máximo 1 ponto de exclamação onde fizer sentido).
- ${planDirective}
- OBRIGATÓRIO: greetingText deve ter NO MÁXIMO ${planCaps.greeting} caracteres.
- NUNCA inclua instruções, colchetes, parênteses, aspas, asteriscos ou rótulos de formulário.

${bridgeDirective}

Instruções para farewellText (ATO 3 — despedida final curta, OBRIGATORIAMENTE NO MÁXIMO ${planCaps.farewell} caracteres):
- Motivo da despedida: ${getFarewellDirective(farewellType)}
- NUNCA escreva "Ho ho ho", colchetes, rótulos ou metadados.
- Gere uma despedida animada, carinhosa e curta (OBRIGATORIAMENTE até ${planCaps.farewell} caracteres) citando ${childName} e desejando Feliz Natal!`;

      let greetingText = isQuick15sPlan
        ? buildFallbackGreeting('15s', childName, '', '', callCount)
        : buildFallbackGreeting(planId, childName, '', '', callCount);
      let bridgeText = isQuick15sPlan
        ? ''
        : buildFallbackBridge(planId, childName, advice, praise, callCount);
      let farewellText = getFarewellScript(farewellType, childName, planCaps.farewell, callCount);

      // No plano 15s quando o nome está no banco, 0 chamadas externas (nem texto nem TTS)
      const needsTextGeneration = !(isQuick15sPlan && hasBankGreeting);

      try {
        if (needsTextGeneration && getConfiguredApiKeys().length > 0 && !routeAbortController.signal.aborted) {
          const textResult = await generateSantaText({
            contents: prompt,
            externalSignal: routeAbortController.signal,
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                greetingText: {type: Type.STRING},
                bridgeText: {type: Type.STRING},
                farewellText: {type: Type.STRING},
              },
              required: ['greetingText', 'bridgeText', 'farewellText'],
            },
          });

          const parsed = JSON.parse((textResult.text || '{}').trim()) as {
            greetingText?: string;
            bridgeText?: string;
            farewellText?: string;
          };
          if (parsed.greetingText?.trim()) {
            greetingText =
              prepareSantaSpeechScript(parsed.greetingText, planId, 'greeting') || greetingText;
          }
          if (!isQuick15sPlan && planCaps.bridge > 0 && parsed.bridgeText?.trim()) {
            bridgeText =
              prepareSantaSpeechScript(parsed.bridgeText, planId, 'bridge') || bridgeText;
          }
          if (parsed.farewellText?.trim()) {
            farewellText =
              prepareSantaSpeechScript(parsed.farewellText, planId, 'farewell') || farewellText;
          }
        }
      } catch (err) {
        if (routeAbortController.signal.aborted || isAbortError(err)) {
          return;
        }
        console.warn('Greeting text fallback used:', extractReadableError(err));
      }

      // Hard anti-repetition safeguard across consecutive calls for the same child
      if (previousScripts) {
        if (normalizeCompareText(greetingText) === normalizeCompareText(previousScripts.greetingText)) {
          for (let offset = 1; offset <= 4; offset += 1) {
            const candidate = buildFallbackGreeting(planId, childName, '', '', callCount + offset);
            if (normalizeCompareText(candidate) !== normalizeCompareText(previousScripts.greetingText)) {
              greetingText = candidate;
              break;
            }
          }
        }
        if (
          !isQuick15sPlan &&
          bridgeText &&
          normalizeCompareText(bridgeText) === normalizeCompareText(previousScripts.bridgeText)
        ) {
          for (let offset = 1; offset <= 4; offset += 1) {
            const candidate = buildFallbackBridge(planId, childName, advice, praise, callCount + offset);
            if (normalizeCompareText(candidate) !== normalizeCompareText(previousScripts.bridgeText)) {
              bridgeText = candidate;
              break;
            }
          }
        }
        if (normalizeCompareText(farewellText) === normalizeCompareText(previousScripts.farewellText)) {
          for (let offset = 1; offset <= 4; offset += 1) {
            const candidate = getFarewellScript(farewellType, childName, planCaps.farewell, callCount + offset);
            if (normalizeCompareText(candidate) !== normalizeCompareText(previousScripts.farewellText)) {
              farewellText = candidate;
              break;
            }
          }
        }
      }

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      const resolveGreetingAudio = async (): Promise<{
        audioBase64: string | null;
        audioMimeType: string | null;
        useBrowserFallback: boolean;
        voiceSource: string;
        ttsError?: string;
        unsupportedFieldError?: string;
        resolvedText?: string;
      }> => {
        // T9 #1: Ato 1 SEMPRE usa ola_<slug>.wav/.mp3 do banco quando existir em TODOS os planos de vídeo
        if (precheckedDiskGreeting) {
          return {
            audioBase64: precheckedDiskGreeting.audioBase64,
            audioMimeType: precheckedDiskGreeting.audioMimeType,
            useBrowserFallback: false,
            voiceSource: 'audio-bank',
          };
        }
        if (audioBank.has(greetingBankCacheKey)) {
          const cachedBank = audioBank.get(greetingBankCacheKey)!;
          return {
            audioBase64: cachedBank.audioBase64,
            audioMimeType: cachedBank.audioMimeType,
            useBrowserFallback: false,
            voiceSource: 'elevenlabs',
            resolvedText: cachedBank.text,
          };
        }
        // TTS ao vivo apenas se o nome NÃO estiver no banco
        const genRes = await synthesizeSantaVoice(
          greetingText,
          undefined,
          undefined,
          routeAbortController.signal,
          0
        );
        if (genRes.audioBase64 && genRes.audioMimeType && !routeAbortController.signal.aborted) {
          setLimitedCache(audioBank, greetingBankCacheKey, {
            audioBase64: genRes.audioBase64,
            audioMimeType: genRes.audioMimeType,
            text: greetingText,
          });
          // Nome novo gerado localmente: persiste em public/audio/bank/ (próximas chamadas = 0 TTS)
          if (callCount === 1 && genRes.audioMimeType === 'audio/wav') {
            saveGeneratedGreetingToBank(childName, genRes.audioBase64);
          }
          return {
            audioBase64: genRes.audioBase64,
            audioMimeType: genRes.audioMimeType,
            useBrowserFallback: false,
            voiceSource: genRes.voiceSource,
            ttsError: genRes.ttsError,
            unsupportedFieldError: genRes.unsupportedFieldError,
          };
        }

        // Em 429/RESOURCE_EXHAUSTED ou falha TTS: fallback do banco em disco imediatamente (nunca silêncio)
        const diskGeneric = lookupDiskFallbackFile([
          {filename: 'ola_generico.wav', mimeType: 'audio/wav'},
          {filename: 'ola_generico.mp3', mimeType: 'audio/mpeg'},
          {filename: 'ponte_generica.wav', mimeType: 'audio/wav'},
        ]);
        if (diskGeneric) {
          return {
            audioBase64: diskGeneric.audioBase64,
            audioMimeType: diskGeneric.audioMimeType,
            useBrowserFallback: false,
            voiceSource: 'audio-bank-fallback',
            ttsError: genRes.ttsError,
          };
        }
        const chimeFallback = generateGenericBridgeSynthWavBase64(2200);
        const normChime = normalizeWavPeakBuffer(Buffer.from(chimeFallback.audioBase64, 'base64'), 0.89);
        return {
          audioBase64: normChime.toString('base64'),
          audioMimeType: chimeFallback.audioMimeType,
          useBrowserFallback: false,
          voiceSource: 'synth-greeting-fallback',
          ttsError: genRes.ttsError,
        };
      };

      const bridgeCacheKey = `${planId}|${childName.toLowerCase()}|${praise}|${advice}|call${callCount}|${bridgeText}`;
      const resolveBridgeAudio = async (): Promise<CachedBridge> => {
        // T9 #2: Plano 15s não tem bridge (0 TTS)
        if (isQuick15sPlan || !bridgeText) {
          return {
            bridgeText: '',
            bridgeAudioBase64: null,
            bridgeAudioMimeType: null,
            useBrowserFallback: false,
            voiceSource: 'none',
          };
        }
        const cachedBridge = bridgeCache.get(bridgeCacheKey);
        if (cachedBridge && cachedBridge.bridgeAudioBase64) {
          return cachedBridge;
        }

        // Cache em disco por hash do texto: chamadas repetidas = 0 créditos de TTS
        const bridgeHash = hashBridgeText(bridgeText);
        const diskCached = readBridgeDiskCache(bridgeHash);
        if (diskCached) {
          const cachedResult: CachedBridge = {
            bridgeText,
            bridgeAudioBase64: diskCached.audioBase64,
            bridgeAudioMimeType: diskCached.audioMimeType,
            useBrowserFallback: false,
            voiceSource: 'disk-cache',
          };
          setLimitedCache(bridgeCache, bridgeCacheKey, cachedResult);
          console.info(
            `[Bridge Cache] Hit em disco (bridge_${bridgeHash}.wav) — 0 créditos de TTS.`
          );
          return cachedResult;
        }

        // Só escalona 400ms se Ato 1 também precisar de TTS ao vivo
        if (!hasBankGreeting) {
          await abortableSleep(400, routeAbortController.signal);
        }
        // T9 #3: 30s/60s/familia fazem 1 TTS apenas no bridge (elogio + conselho + pergunta do presente).
        // Timeout curto de 4s (BRIDGE_TTS_TIMEOUT_MS) com fallback IMEDIATO para ponte_generica.wav.
        const bridgeTtsController = new AbortController();
        const unlinkBridgeAbort = linkAbortSignal(
          routeAbortController.signal,
          bridgeTtsController
        );
        let synthBridge: Awaited<ReturnType<typeof synthesizeSantaVoice>>;
        try {
          synthBridge = await withTimeoutRace(
            synthesizeSantaVoice(
              bridgeText,
              undefined,
              undefined,
              bridgeTtsController.signal,
              hasBankGreeting ? 0 : 1
            ),
            BRIDGE_TTS_TIMEOUT_MS,
            'synthesizeSantaVoice(bridge 4s)',
            () => bridgeTtsController.abort()
          );
        } catch (err) {
          if (!routeAbortController.signal.aborted) {
            console.warn(
              `[Bridge TTS] Timeout/erro em ${BRIDGE_TTS_TIMEOUT_MS}ms; fallback imediato para ponte_generica.wav:`,
              extractReadableError(err)
            );
          }
          synthBridge = {
            audioBase64: null,
            audioMimeType: null,
            useBrowserFallback: true,
            voiceUsed: '',
            modelUsed: '',
            voiceSource: 'browser',
            ttsError: extractReadableError(err),
          };
        } finally {
          unlinkBridgeAbort();
        }

        let finalAudioBase64 = synthBridge.audioBase64;
        let finalAudioMimeType = synthBridge.audioMimeType;
        const finalUseBrowserFallback = false;
        let finalVoiceSource: string = synthBridge.voiceSource;

        // Cacheia em disco o áudio REAL gerado por TTS (por hash do texto) para economizar créditos
        if (finalAudioBase64 && !routeAbortController.signal.aborted) {
          writeBridgeDiskCache(bridgeHash, finalAudioBase64);
        }

        // Se TTS do bridge falhar/429 -> fallback ponte_generica.wav; se ausente -> síntese genérica 2000ms
        if (!finalAudioBase64 && !routeAbortController.signal.aborted) {
          const diskBridge = lookupBridgeDiskFallback();
          if (diskBridge) {
            finalAudioBase64 = diskBridge.audioBase64;
            finalAudioMimeType = diskBridge.audioMimeType;
            finalVoiceSource = 'audio-bank-bridge';
          } else {
            const synthWav = generateGenericBridgeSynthWavBase64(2000);
            const normSynth = normalizeWavPeakBuffer(Buffer.from(synthWav.audioBase64, 'base64'), 0.89);
            finalAudioBase64 = normSynth.toString('base64');
            finalAudioMimeType = synthWav.audioMimeType;
            finalVoiceSource = 'synth-bridge-2000ms';
          }
        }

        const result: CachedBridge = {
          bridgeText,
          bridgeAudioBase64: finalAudioBase64,
          bridgeAudioMimeType: finalAudioMimeType,
          useBrowserFallback: finalUseBrowserFallback,
          voiceSource: finalVoiceSource,
        };
        if (
          result.bridgeAudioBase64 &&
          result.voiceSource !== 'synth-bridge-2000ms' &&
          !routeAbortController.signal.aborted
        ) {
          setLimitedCache(bridgeCache, bridgeCacheKey, result);
        }
        return result;
      };

      const resolveFarewellAudio = async (): Promise<CachedFarewell> => {
        // T9 #2 & #3: Farewell SEMPRE vem do banco em TODOS os planos de vídeo (0 TTS)
        const diskFarewell = lookupFarewellDiskFallback(farewellType);
        if (diskFarewell) {
          return {
            farewellText,
            farewellAudioBase64: diskFarewell.audioBase64,
            farewellAudioMimeType: diskFarewell.audioMimeType,
            useBrowserFallback: false,
            voiceSource: 'audio-bank-farewell',
            ttsError: null,
          };
        }

        const chimeFarewell = generateGenericBridgeSynthWavBase64(1800);
        const normChime = normalizeWavPeakBuffer(
          Buffer.from(chimeFarewell.audioBase64, 'base64'),
          0.89
        );
        return {
          farewellText,
          farewellAudioBase64: normChime.toString('base64'),
          farewellAudioMimeType: chimeFarewell.audioMimeType,
          useBrowserFallback: false,
          voiceSource: 'synth-farewell-fallback',
          ttsError: null,
        };
      };

      const [greetingAudio, bridgeAudioPayload, farewellAudioPayload] = await Promise.all([
        resolveGreetingAudio(),
        resolveBridgeAudio(),
        resolveFarewellAudio(),
      ]);

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      if (greetingAudio.resolvedText) {
        greetingText = greetingAudio.resolvedText;
      }

      lastChildCallScripts.set(counterKey, {
        greetingText,
        bridgeText: bridgeAudioPayload.bridgeText,
        farewellText,
      });

      const payload: CachedGreeting = {
        greetingText,
        greetingAudioBase64: greetingAudio.audioBase64,
        greetingAudioMimeType: greetingAudio.audioMimeType,
        bridgeText: bridgeAudioPayload.bridgeText,
        bridgeAudioBase64: bridgeAudioPayload.bridgeAudioBase64,
        bridgeAudioMimeType: bridgeAudioPayload.bridgeAudioMimeType,
        bridgeUseBrowserFallback: bridgeAudioPayload.useBrowserFallback,
        bridgeVoiceSource: bridgeAudioPayload.voiceSource,
        farewellText,
        farewellAudioBase64: farewellAudioPayload.farewellAudioBase64,
        farewellAudioMimeType: farewellAudioPayload.farewellAudioMimeType,
        farewellUseBrowserFallback: farewellAudioPayload.useBrowserFallback,
        farewellVoiceSource: farewellAudioPayload.voiceSource,
        useBrowserFallback: false,
        voiceSource: greetingAudio.voiceSource,
        ttsError: greetingAudio.ttsError || null,
        callCount,
        farewellType,
        ...(greetingAudio.unsupportedFieldError
          ? {unsupportedFieldError: greetingAudio.unsupportedFieldError}
          : {}),
      };

      if (
        payload.greetingAudioBase64 &&
        payload.voiceSource !== 'synth-greeting-fallback' &&
        payload.farewellAudioBase64 &&
        payload.farewellVoiceSource !== 'synth-farewell-fallback' &&
        (isQuick15sPlan ||
          (payload.bridgeAudioBase64 && payload.bridgeVoiceSource !== 'synth-bridge-2000ms'))
      ) {
        setLimitedCache(greetingCache, cacheKey, payload);
      }

      void recordChildSubmissionForPayment(entitlement.pid, {
        childName,
        childAge,
        praise,
        advice,
        farewellType,
        planId,
      });

      res.json(payload);
    } catch (error) {
      if (routeAbortController.signal.aborted || isAbortError(error) || res.writableEnded) {
        return;
      }
      const message = extractReadableError(error);
      console.error('/api/santa/greeting error:', message);
      res.status(500).json({error: message});
    } finally {
      cleanupDisconnectListeners();
    }
  });

  app.post('/api/santa/farewell', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as FarewellBody & {token?: string; planId?: PlanId};
      const entitlement = verifyEntitlementToken(extractEntitlementTokenFromReq(req));
      if (!entitlement || entitlement.plan === 'audio') {
        res.status(402).json({requiresCheckout: true, error: 'Token de chamada inválido ou ausente.'});
        return;
      }
      const validation = validateParentFields({childName: body.childName});
      if (!validation.ok) {
        res.status(400).json({error: validation.error});
        return;
      }

      const planId: PlanId =
        body.planId && body.planId in PLAN_CHAR_LIMITS ? body.planId : entitlement.plan;
      const maxFarewell = PLAN_CHAR_LIMITS[planId]?.farewell || 80;
      const childName = validation.childName;
      const farewellType = normalizeFarewellType(body.farewellType);
      const rawFarewell =
        (typeof body.farewellText === 'string' ? body.farewellText.trim() : '') ||
        getFarewellScript(farewellType, childName, maxFarewell);
      const farewellText =
        prepareSantaSpeechScript(rawFarewell, maxFarewell) ||
        getFarewellScript(farewellType, childName, maxFarewell);

      // T9: Farewell vem do banco (0 TTS)
      const diskFarewell = lookupFarewellDiskFallback(farewellType);
      if (diskFarewell) {
        res.json({
          farewellText,
          farewellAudioBase64: diskFarewell.audioBase64,
          farewellAudioMimeType: diskFarewell.audioMimeType,
          useBrowserFallback: false,
          voiceSource: 'audio-bank-farewell',
          ttsError: null,
        });
        return;
      }

      const chimeFarewell = generateGenericBridgeSynthWavBase64(1800);
      const normChime = normalizeWavPeakBuffer(
        Buffer.from(chimeFarewell.audioBase64, 'base64'),
        0.89
      );
      res.json({
        farewellText,
        farewellAudioBase64: normChime.toString('base64'),
        farewellAudioMimeType: chimeFarewell.audioMimeType,
        useBrowserFallback: false,
        voiceSource: 'synth-farewell-fallback',
        ttsError: null,
      });
    } catch (error) {
      const message = extractReadableError(error);
      console.error('/api/santa/farewell error:', message);
      const body = (req.body || {}) as FarewellBody;
      const farewellType = normalizeFarewellType(body.farewellType);
      const fallbackText = getFarewellScript(
        farewellType,
        (typeof body.childName === 'string' ? body.childName.trim() : '') || 'pequeno amigo'
      );
      const diskFarewell = lookupFarewellDiskFallback(farewellType);
      res.json({
        farewellText: fallbackText,
        farewellAudioBase64: diskFarewell?.audioBase64 || null,
        farewellAudioMimeType: diskFarewell?.audioMimeType || null,
        useBrowserFallback: false,
        voiceSource: diskFarewell ? 'audio-bank-farewell' : 'none',
        ttsError: message,
      });
    }
  });

  // Zero-latency streaming reply endpoint using chunked transfer encoding (NDJSON stream chunks)
  app.post('/api/santa/reply', checkReplyRateLimit, async (req: Request, res: Response) => {
    const entitlement = verifyEntitlementToken(extractEntitlementTokenFromReq(req));
    if (!entitlement || entitlement.plan === 'audio') {
      res.status(402).json({requiresCheckout: true, error: 'Token de chamada inválido ou ausente.'});
      return;
    }

    const body = (req.body || {}) as ReplyBody;
    const validation = validateParentFields({
      childName: body.childName,
      praise: body.praise,
      advice: body.advice,
    });
    if (!validation.ok) {
      res.status(400).json({error: validation.error});
      return;
    }

    const {controller: routeAbortController, cleanup: cleanupDisconnectListeners} =
      createRequestAbortController(req, res);

    const childName = validation.childName;
    const childAge = typeof body.childAge === 'string' ? body.childAge.trim().slice(0, 12) : '';
    const praise = validation.praise;
    const advice = validation.advice;
    const history = Array.isArray(body.history) ? body.history : [];
    const safeTimeoutReply =
      'O sinal no Polo Norte deu uma piscadinha... pode repetir para o Papai Noel?';

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');

    const sendChunkObj = (obj: unknown) => {
      if (!res.writableEnded && !routeAbortController.signal.aborted) {
        res.write(JSON.stringify(obj) + '\n');
      }
    };

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      timeoutId = setTimeout(() => {
        console.warn('/api/santa/reply hit 14s safety timeout in stream');
        routeAbortController.abort();
        if (!res.writableEnded) {
          res.write(
            JSON.stringify({
              transcript: (typeof body.childText === 'string' ? body.childText : '').trim(),
              replyText: safeTimeoutReply,
              audioBase64: null,
              audioMimeType: null,
              useBrowserFallback: true,
              voiceSource: 'browser',
              done: true,
            }) + '\n'
          );
          res.end();
        }
      }, 14000);

      let transcript = (typeof body.childText === 'string' ? body.childText : '').trim().slice(0, 240);
      if (!transcript && typeof body.audioBase64 === 'string' && body.audioBase64) {
        try {
          const rawMime = (typeof body.audioMimeType === 'string' ? body.audioMimeType : 'audio/mp4')
            .split(';')[0]
            .trim();
          const transcribeResult = await withKeyRotationRetry(
            async (apiKey) => {
              const controller = new AbortController();
              const unlinkAbort = linkAbortSignal(routeAbortController.signal, controller);
              const ai = createAiClient(apiKey, 'v1beta');
              const audioParts = [
                {
                  inlineData: {
                    mimeType: rawMime || 'audio/mp4',
                    data: body.audioBase64 as string,
                  },
                },
                {
                  text: 'Transcreva exatamente em português do Brasil o que a criança falou neste áudio. Retorne apenas a transcrição.',
                },
              ];

              try {
                return await withTimeoutRace(
                  ai.models.generateContent({
                    model: GEMINI_TEXT_MODEL,
                    contents: {parts: audioParts},
                    config: {
                      abortSignal: controller.signal,
                      thinkingConfig: {thinkingBudget: 0},
                    },
                  }),
                  TRANSCRIPTION_TIMEOUT_MS,
                  'transcribeChildAudio',
                  () => controller.abort()
                );
              } finally {
                unlinkAbort();
              }
            },
            1,
            300,
            routeAbortController.signal
          );
          transcript = transcribeResult.text?.trim().slice(0, 240) || '';
        } catch (err) {
          if (routeAbortController.signal.aborted || isAbortError(err)) {
            return;
          }
          console.warn('Transcription error:', extractReadableError(err));
        }
      }

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      const effectiveTranscript = transcript || 'Oi Papai Noel!';
      const historyContext = history
        .slice(-4)
        .map((turn) => `${turn.role === 'santa' ? 'Papai Noel' : childName}: ${turn.text}`)
        .join('\n');

      const lastSantaTurn = [...history].reverse().find((t) => t.role === 'santa')?.text || '';
      const replyPrompt = `Você é o verdadeiro Papai Noel brasileiro em chamada de vídeo ao vivo com ${childName}${
        childAge ? ` (${childAge} anos)` : ''
      }.
Contexto familiar (não leia rótulos): ${praise ? `${praise}. ` : ''}${advice ? `${advice}.` : ''}
${historyContext ? `Conversa recente:\n${historyContext}` : ''}
A criança acabou de dizer: "${effectiveTranscript}"

REGRAS OBRIGATÓRIAS:
- NUNCA escreva "Ho ho ho" ou "Ho, ho, ho" no texto.
- PROIBIDO repetir a última frase do Papai Noel no histórico${lastSantaTurn ? ` ("${lastSantaTurn}")` : ''}.
- Responda em NO MÁXIMO 160 caracteres (até 14 palavras) em português brasileiro alegre, carinhoso, acolhedor e com entusiasmo natalino natural.
- Use reticências "..." quando quiser pausa suave e pontuação expressiva natural (sem excesso de "!").
- Retorne APENAS a fala direta para a criança ouvir, sem instruções, aspas, colchetes ou asteriscos.`;

      let replyText = pickNonRepeatingReplyFallback(childName, history);
      try {
        const replyResult = await generateSantaText({
          contents: replyPrompt,
          maxAttempts: 1,
          timeoutMs: 2600,
          externalSignal: routeAbortController.signal,
        });
        if (replyResult && replyResult.text?.trim()) {
          const candidate = prepareSantaSpeechScript(replyResult.text, '60s', 'reply');
          if (
            candidate &&
            (!lastSantaTurn ||
              normalizeCompareText(candidate) !== normalizeCompareText(lastSantaTurn))
          ) {
            replyText = candidate;
          }
        }
      } catch (err) {
        if (routeAbortController.signal.aborted || isAbortError(err)) {
          return;
        }
        console.warn('Reply text fallback used:', extractReadableError(err));
      }

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      // Stream initial text metadata chunk immediately before audio synthesis finishes
      sendChunkObj({
        transcript,
        replyText,
        streaming: true,
        done: false,
      });

      // Voz natural do Papai Noel via ElevenLabs Flash (menor latência para respostas ao vivo)
      const audio = await synthesizeSantaVoice(
        replyText,
        undefined,
        DEFAULT_ELEVENLABS_FALLBACK_MODEL,
        routeAbortController.signal
      );

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      if (timeoutId) clearTimeout(timeoutId);

      let replyAudioBase64 = audio.audioBase64;
      let replyAudioMimeType = audio.audioMimeType;
      let replyVoiceSource: string = audio.voiceSource;

      if (!replyAudioBase64) {
        const diskReply = lookupReplyDiskFallback();
        if (diskReply) {
          replyAudioBase64 = diskReply.audioBase64;
          replyAudioMimeType = diskReply.audioMimeType;
          replyVoiceSource = 'audio-bank-reply';
        }
      }

      sendChunkObj({
        transcript,
        replyText,
        audioBase64: replyAudioBase64,
        audioMimeType: replyAudioMimeType,
        useBrowserFallback: false,
        voiceSource: replyVoiceSource,
        done: true,
      });

      if (!res.writableEnded) res.end();
    } catch (error) {
      if (timeoutId) clearTimeout(timeoutId);
      if (routeAbortController.signal.aborted || isAbortError(error) || res.writableEnded) {
        return;
      }
      const message = extractReadableError(error);
      console.error('/api/santa/reply stream error:', message);
      const diskReply = lookupReplyDiskFallback();
      sendChunkObj({
        transcript: (typeof body.childText === 'string' ? body.childText : '').trim(),
        replyText: safeTimeoutReply,
        audioBase64: diskReply?.audioBase64 || null,
        audioMimeType: diskReply?.audioMimeType || null,
        voiceSource: diskReply ? 'audio-bank-reply' : 'none',
        useBrowserFallback: false,
        done: true,
        error: message,
      });
      if (!res.writableEnded) res.end();
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      cleanupDisconnectListeners();
    }
  });

  app.post('/api/santa/audio', checkAudioRateLimit, async (req: Request, res: Response) => {
    const {controller: routeAbortController, cleanup: cleanupDisconnectListeners} =
      createRequestAbortController(req, res);

    try {
      const token = extractEntitlementTokenFromReq(req);
      const entitlement = verifyEntitlementToken(token, 'audio');
      if (!entitlement) {
        res.status(402).json({
          requiresCheckout: true,
          error: 'Pagamento confirmado necessário para gerar o Áudio Mágico.',
        });
        return;
      }

      const body = (req.body || {}) as {
        childName?: string;
        childAge?: string;
        praise?: string;
        advice?: string;
        audioText?: string;
        ref?: string;
      };

      const validation = validateParentFields(
        {
          childName: body.childName,
          praise: body.praise,
          advice: body.advice,
        },
        {requireChildName: true}
      );
      if (!validation.ok) {
        res.status(400).json({error: validation.error});
        return;
      }

      const presetTextRes = validateParentField(body.audioText, 'Texto do áudio', 200, false);
      if (!presetTextRes.ok) {
        res.status(400).json({error: presetTextRes.error});
        return;
      }

      const childName = validation.childName;
      const childAge = typeof body.childAge === 'string' ? body.childAge.trim().slice(0, 12) : '';
      const praise = validation.praise;
      const advice = validation.advice;
      const presetScript = presetTextRes.value
        ? prepareSantaSpeechScript(presetTextRes.value, 180)
        : '';
      const refId = sanitizeRefId(body.ref);

      const cacheKey = `${childName.toLowerCase()}|${childAge}|${praise}|${advice}|${presetScript}`;
      const baseUrl = resolveOfficialDomainUrl(req);
      const buildShareUrl = (finalText: string) => {
        const sharePayload = Buffer.from(
          JSON.stringify({
            planId: 'audio' as const,
            childName,
            childAge,
            praise,
            advice,
            audioText: finalText,
          }),
          'utf8'
        ).toString('base64url');
        const params = new URLSearchParams();
        params.set('audio', sharePayload);
        if (token) params.set('token', token);
        if (refId) params.set('ref', refId);
        return `${baseUrl}/?${params.toString()}`;
      };

      const cached = audioMagicCache.get(cacheKey);
      if (cached && cached.audioBase64) {
        void recordChildSubmissionForPayment(entitlement.pid, {
          childName,
          childAge,
          praise,
          advice,
          planId: 'audio',
        });
        res.json({
          audioBase64: cached.audioBase64,
          audioMimeType: cached.audioMimeType,
          mimeType: cached.audioMimeType,
          audioText: cached.audioText,
          shareUrl: buildShareUrl(cached.audioText),
          useBrowserFallback: false,
          voiceSource: cached.voiceSource,
        });
        return;
      }

      let audioText = presetScript || buildFallbackAudioMagicText(childName, praise, advice);
      if (!presetScript && getConfiguredApiKeys().length > 0 && !routeAbortController.signal.aborted) {
        try {
          const prompt = `Você é o verdadeiro Papai Noel brasileiro gravando uma mensagem de voz carinhosa e mágica.
Dados da criança (NUNCA repita rótulos como "Nome:" ou "Elogio:", integre naturalmente):
- Nome: ${childName}
${childAge ? `- Idade: ${childAge} anos` : ''}
${praise ? `- Elogio: ${praise}` : ''}
${advice ? `- Conselho: ${advice}` : ''}

REGRAS OBRIGATÓRIAS:
- Gere UM único recado completo em português do Brasil (NO MÁXIMO 165 caracteres), acolhedor e alegre.
- Cite o nome ${childName}, integre o elogio e o conselho (quando informados) e termine obrigatoriamente com "Feliz Natal!".
- NUNCA escreva "Ho ho ho", colchetes, parênteses, aspas, asteriscos ou instruções.
- Retorne APENAS a fala direta para a criança ouvir.`;

          const textResult = await generateSantaText({
            contents: prompt,
            maxAttempts: 2,
            externalSignal: routeAbortController.signal,
          });
          if (textResult?.text?.trim()) {
            const candidate = prepareSantaSpeechScript(textResult.text, 180);
            if (candidate) {
              if (/feliz natal/i.test(candidate)) {
                audioText = candidate;
              } else {
                const suffix = ' Feliz Natal!';
                const head = prepareSantaSpeechScript(candidate, 180 - suffix.length).replace(
                  /[.!?…]+$/g,
                  ''
                );
                audioText = `${head}.${suffix}`;
              }
            }
          }
        } catch (err) {
          if (routeAbortController.signal.aborted || isAbortError(err)) {
            return;
          }
          console.warn('Audio Magic text fallback used:', extractReadableError(err));
        }
      }

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      // T9 #5: Plano audio mantém 1 TTS personalizado (ElevenLabs com retry + fallback de modelo) e depois fallback do banco
      const synth = await synthesizeSantaVoice(
        audioText,
        undefined,
        undefined,
        routeAbortController.signal,
        0
      );

      if (routeAbortController.signal.aborted || res.writableEnded) {
        return;
      }

      let finalAudioBase64 = synth.audioBase64;
      let finalAudioMimeType = synth.audioMimeType;
      let finalVoiceSource: string = synth.voiceSource;
      let finalAudioText = audioText;

      if (finalAudioBase64 && finalAudioMimeType) {
        setLimitedCache(audioMagicCache, cacheKey, {
          audioText: finalAudioText,
          audioBase64: finalAudioBase64,
          audioMimeType: finalAudioMimeType,
          voiceSource: finalVoiceSource,
        });
      } else {
        const diskGenericAudio = lookupDiskFallbackFile([
          {filename: 'ola_generico.wav', mimeType: 'audio/wav'},
          {filename: 'ola_generico.mp3', mimeType: 'audio/mpeg'},
          {filename: 'despedida_generica.wav', mimeType: 'audio/wav'},
          {filename: 'ponte_generica.wav', mimeType: 'audio/wav'},
        ]);
        if (diskGenericAudio) {
          finalAudioBase64 = diskGenericAudio.audioBase64;
          finalAudioMimeType = diskGenericAudio.audioMimeType;
          finalVoiceSource = 'audio-bank-fallback';
          finalAudioText = 'Olá, meu bem! O Papai Noel passou aqui para te desejar um Feliz Natal cheio de alegria!';
        } else {
          const chimeAudio = generateGenericBridgeSynthWavBase64(2500);
          const normChime = normalizeWavPeakBuffer(
            Buffer.from(chimeAudio.audioBase64, 'base64'),
            0.89
          );
          finalAudioBase64 = normChime.toString('base64');
          finalAudioMimeType = chimeAudio.audioMimeType;
          finalVoiceSource = 'synth-audio-fallback';
        }
      }

      const isQuotaError = Boolean(
        !finalAudioBase64 &&
          synth.ttsError &&
          /429|RESOURCE_EXHAUSTED|limite|cota/i.test(synth.ttsError)
      );

      void recordChildSubmissionForPayment(entitlement.pid, {
        childName,
        childAge,
        praise,
        advice,
        planId: 'audio',
      });

      res.json({
        audioBase64: finalAudioBase64,
        audioMimeType: finalAudioMimeType,
        mimeType: finalAudioMimeType,
        audioText: finalAudioText,
        shareUrl: buildShareUrl(finalAudioText),
        useBrowserFallback: false,
        voiceSource: finalAudioBase64 ? finalVoiceSource : 'none',
        isQuotaError,
        ...(synth.ttsError ? {ttsError: synth.ttsError} : {}),
      });
    } catch (error) {
      if (routeAbortController.signal.aborted || isAbortError(error) || res.writableEnded) {
        return;
      }
      const message = extractReadableError(error);
      console.error('/api/santa/audio error:', message);
      res.status(500).json({error: message});
    } finally {
      cleanupDisconnectListeners();
    }
  });

  // -------------------------------------------------------------------------
  // Extensões de Áudio Personalizado: Recado Mágico + Cartão e Noel Zueira.
  // Usam exclusivamente os tokens/pagamentos já emitidos pelo Mercado Pago e
  // a síntese ElevenLabs (synthesizeSantaVoice) já existente.
  // -------------------------------------------------------------------------
  const registerCustomAudioRoute = (routePath: string, mode: CustomAudioMode) => {
    app.post(routePath, checkCustomAudioRateLimit, async (req: Request, res: Response) => {
      const {controller: routeAbortController, cleanup: cleanupDisconnectListeners} =
        createRequestAbortController(req, res);

      try {
        const token = extractEntitlementTokenFromReq(req);
        const entitlement = verifyEntitlementToken(token, mode);
        if (!entitlement) {
          res.status(402).json({
            requiresCheckout: true,
            error:
              mode === 'recado'
                ? 'Pagamento confirmado necessário para gerar o Recado Mágico.'
                : 'Pagamento confirmado necessário para gerar o Noel Zueira.',
          });
          return;
        }

        if (mode === 'zueira' && !entitlement.adultTermsAccepted && !entitlement.debugAllPlans) {
          res.status(403).json({
            requiresAdultTerms: true,
            error:
              'Aceite dos termos +18 obrigatório: declaração de maioridade e responsabilidade pelo conteúdo.',
          });
          return;
        }

        const body = (req.body || {}) as {
          recipientName?: unknown;
          message?: unknown;
          theme?: unknown;
          zueiraTheme?: unknown;
          ref?: unknown;
        };

        const nameRes =
          mode === 'zueira'
            ? validateZueiraRecipientName(body.recipientName)
            : validateParentField(
                body.recipientName,
                'Nome do destinatário',
                MAX_CHILD_NAME_CHARS,
                true
              );
        if (!nameRes.ok) {
          res.status(400).json({error: nameRes.error});
          return;
        }

        const messageRes =
          mode === 'recado' ? validateRecadoMessage(body.message) : validateZueiraMessage(body.message);
        if (!messageRes.ok) {
          res.status(422).json({error: messageRes.error, moderationBlocked: true});
          return;
        }

        const recipientName = nameRes.value;
        const message = messageRes.value;
        const recadoTheme = mode === 'recado' ? resolveRecadoTheme(body.theme) : 'classico';
        const zueiraTheme = mode === 'zueira' ? resolveZueiraTheme(body.zueiraTheme) : 'livre';
        const refId = sanitizeRefId(body.ref);
        const planId: PlanId = mode;
        const baseUrl = resolveOfficialDomainUrl(req);

        // Link stateless /p/<code>: a magia comprimida e assinada vai no próprio código (sem gravação).
        const buildShareUrl = async (finalText: string): Promise<string> => {
          const linkPayload: MagicLinkPayload = {
            mode,
            recipientName,
            message,
            audioText: finalText,
            theme: recadoTheme,
            zueiraTheme,
            token: token || '',
            releaseAt: entitlement.releaseAt ?? null,
            ...(refId ? {ref: refId} : {}),
          };
          // Link curto real (/p/<8 hex>) quando o Vercel Blob está configurado.
          if (getBlobReadWriteToken()) {
            const shortId = await saveMagicLinkToBlob(linkPayload);
            if (shortId) return `${baseUrl}/p/${shortId}`;
          }
          // Fallback: link longo stateless (comprimido + assinado), sem gravação.
          const code = encodeMagicLinkCode(linkPayload);
          return `${baseUrl}/p/${code}`;
        };

        const cacheKey = `custom:${mode}|${recipientName.toLowerCase()}|${recadoTheme}|${zueiraTheme}|${message}`;
        const cached = audioMagicCache.get(cacheKey);
        if (cached && cached.audioBase64) {
          void recordChildSubmissionForPayment(entitlement.pid, {
            childName: recipientName,
            planId,
          });
          res.json({
            mode,
            planId,
            recipientName,
            message,
            theme: recadoTheme,
            zueiraTheme,
            audioBase64: cached.audioBase64,
            audioMimeType: cached.audioMimeType,
            mimeType: cached.audioMimeType,
            audioText: cached.audioText,
            shareUrl: await buildShareUrl(cached.audioText),
            useBrowserFallback: false,
            voiceSource: cached.voiceSource,
          });
          return;
        }

        const spokenText = buildCustomAudioSpokenText({
          mode,
          recipientName,
          message,
          zueiraTheme,
        });

        const synth = await synthesizeSantaVoice(
          spokenText,
          undefined,
          undefined,
          routeAbortController.signal,
          0,
          CUSTOM_AUDIO_SPOKEN_MAX_CHARS,
          entitlement.pid
        );

        if (routeAbortController.signal.aborted || res.writableEnded) {
          return;
        }

        let finalAudioBase64 = synth.audioBase64;
        let finalAudioMimeType = synth.audioMimeType;
        let finalVoiceSource: string = synth.voiceSource;
        let usedFallbackAudio = false;

        if (finalAudioBase64 && finalAudioMimeType) {
          setLimitedCache(audioMagicCache, cacheKey, {
            audioText: spokenText,
            audioBase64: finalAudioBase64,
            audioMimeType: finalAudioMimeType,
            voiceSource: finalVoiceSource,
          });
        } else {
          // Resiliência: se a ElevenLabs falhar/estiver sem cota, entrega um clipe
          // genérico do banco para o link nunca ficar mudo (cliente oferece regerar).
          const diskGenericAudio = lookupDiskFallbackFile([
            {filename: 'ola_generico.wav', mimeType: 'audio/wav'},
            {filename: 'ola_generico.mp3', mimeType: 'audio/mpeg'},
          ]);
          finalAudioBase64 =
            diskGenericAudio?.audioBase64 || generateGenericBridgeSynthWavBase64(2500).audioBase64;
          finalAudioMimeType = diskGenericAudio?.audioMimeType || 'audio/wav';
          finalVoiceSource = diskGenericAudio ? 'audio-bank-fallback' : 'synth-audio-fallback';
          usedFallbackAudio = true;
        }

        const isQuotaError = Boolean(
          usedFallbackAudio &&
            synth.ttsError &&
            /429|RESOURCE_EXHAUSTED|limite|cota/i.test(synth.ttsError)
        );

        void recordChildSubmissionForPayment(entitlement.pid, {
          childName: recipientName,
          planId,
        });

        res.json({
          mode,
          planId,
          recipientName,
          message,
          theme: recadoTheme,
          zueiraTheme,
          audioBase64: finalAudioBase64,
          audioMimeType: finalAudioMimeType,
          mimeType: finalAudioMimeType,
          audioText: spokenText,
          shareUrl: await buildShareUrl(spokenText),
          useBrowserFallback: false,
          voiceSource: finalAudioBase64 ? finalVoiceSource : 'none',
          usedFallbackAudio,
          isQuotaError,
          ...(synth.ttsError ? {ttsError: synth.ttsError} : {}),
        });
      } catch (error) {
        if (routeAbortController.signal.aborted || isAbortError(error) || res.writableEnded) {
          return;
        }
        const message = extractReadableError(error);
        console.error(`${routePath} error:`, message);
        res.status(500).json({error: message});
      } finally {
        cleanupDisconnectListeners();
      }
    });
  };

  registerCustomAudioRoute('/api/santa/recado', 'recado');
  registerCustomAudioRoute('/api/santa/zueira', 'zueira');

  // Link stateless com Open Graph dinâmico (WhatsApp/Facebook/X leem as meta tags sem JS).
  // O <code> carrega a magia comprimida + assinada: nenhuma consulta a memória ou Firestore
  // é necessária. Quem abre no navegador é redirecionado para ?recado= / ?zueira=.
  app.get('/p/:code', async (req: Request, res: Response) => {
    try {
      const code = String(req.params.code || '');
      const baseUrl = resolveOfficialDomainUrl(req);
      const refFromQuery = sanitizeRefId(req.query.ref);

      let record: MagicLinkPayload | null = decodeMagicLinkCode(code);
      let canonicalCode = code;
      if (!record && MAGIC_SHORT_HEX_PATTERN.test(code)) {
        // Link curto real (Vercel Blob): /p/<8 hex> -> magic-links/<8 hex>.json
        record = await findMagicLinkInBlob(code);
      }
      if (!record && MAGIC_LEGACY_SHORT_ID_PATTERN.test(code)) {
        // Fallback somente para links antigos já gravados no Firestore.
        const legacy = await findLegacyMagicShortLink(code);
        if (legacy && legacy.token) {
          record = {
            mode: legacy.mode,
            recipientName: legacy.recipientName,
            message: legacy.message,
            audioText: legacy.audioText,
            theme: legacy.theme,
            zueiraTheme: legacy.zueiraTheme,
            token: legacy.token,
            releaseAt: legacy.releaseAt ?? null,
            ...(legacy.ref ? {ref: legacy.ref} : {}),
          };
        }
      }

      if (!record) {
        res
          .status(404)
          .type('text/html; charset=utf-8')
          .send(
            renderMagicShortLinkHtml({
              title: 'Link não encontrado | Noel Chama',
              description: 'Este presente do Papai Noel não existe mais. Crie o seu em noelchama.com.br.',
              imageUrl: `${baseUrl}/santa-avatar.png`,
              canonicalUrl: `${baseUrl}/`,
              targetUrl: `${baseUrl}/`,
            })
          );
        return;
      }

      const targetUrl = buildCustomAudioRedirectUrl(
        baseUrl,
        record,
        refFromQuery || sanitizeRefId(record.ref)
      );
      const isRecado = record.mode === 'recado';
      const title = isRecado
        ? `Recado Mágico do Papai Noel para ${record.recipientName}`
        : `Noel Zueira mandou um recado para ${record.recipientName}`;
      const description =
        record.message.length > 160 ? `${record.message.slice(0, 157).trimEnd()}...` : record.message;

      res
        .status(200)
        .type('text/html; charset=utf-8')
        .set('Cache-Control', 'public, max-age=300')
        .send(
          renderMagicShortLinkHtml({
            title,
            description,
            imageUrl: `${baseUrl}/santa-avatar.png`,
            canonicalUrl: `${baseUrl}/p/${canonicalCode}`,
            targetUrl,
          })
        );
    } catch (error) {
      console.error('/p/:code error:', extractReadableError(error));
      res.status(500).type('text/plain; charset=utf-8').send('Erro ao abrir o link.');
    }
  });

  app.post('/api/parent/magic-link', async (req: Request, res: Response) => {
    try {
      const {email, config, ref} = req.body as {
        email?: string;
        config?: GreetingBody;
        ref?: string;
      };
      if (!config) {
        res.status(400).json({error: 'Informe os dados da chamada para gerar o link mágico.'});
        return;
      }
      const token = extractEntitlementTokenFromReq(req);
      const entitlement = verifyEntitlementToken(token, config.planId || '30s');
      if (!entitlement) {
        res.status(402).json({
          requiresCheckout: true,
          error: 'Pagamento confirmado necessário para gerar Link Mágico.',
        });
        return;
      }

      const validation = validateParentFields(
        {
          childName: config.childName,
          praise: config.praise,
          advice: config.advice,
        },
        {requireChildName: true}
      );
      if (!validation.ok) {
        res.status(400).json({error: validation.error});
        return;
      }
      const payload = Buffer.from(JSON.stringify(config), 'utf8').toString('base64url');
      const baseUrl = resolvePublicBaseUrl(req);
      const params = new URLSearchParams();
      params.set('chamada', payload);
      if (token) params.set('token', token);
      const validRef = sanitizeRefId(ref);
      if (validRef) params.set('ref', validRef);

      const magicUrl = `${baseUrl}/?${params.toString()}`;
      const recipientEmail = (email || '').trim();

      res.json({
        magicUrl,
        email: recipientEmail,
        emailSent: false,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Não foi possível criar o link mágico.';
      res.status(500).json({error: message});
    }
  });

  return app;
}

async function startServer() {
  const app = createApp();

  if (!process.env.VERCEL) {
    app.use('/audio/bank', express.static(getAudioBankDirectory()));

    if (isProd) {
      const distPath = path.resolve(__dirname, 'dist');
      const publicPath = path.resolve(__dirname, 'public');
      app.use(express.static(distPath, {index: false}));
      app.use(express.static(publicPath, {index: false}));
      app.get('*', (req: Request, res: Response) => {
        const distIndex = path.join(distPath, 'index.html');
        const rootIndex = path.resolve(__dirname, 'index.html');
        const indexFile = fs.existsSync(distIndex) ? distIndex : rootIndex;
        if (fs.existsSync(indexFile)) {
          const baseUrl = resolveOfficialDomainUrl(req);
          const reqPathname = (req.originalUrl || '/').split('?')[0].replace(/\/+$/, '') || '/';
          const html = applyAppUrlToHtml(fs.readFileSync(indexFile, 'utf8'), baseUrl, reqPathname);
          res.type('text/html; charset=utf-8').send(html);
        } else {
          res.status(404).send('Build não encontrado.');
        }
      });
    } else {
      const {createServer: createViteServer} = await import('vite');
      const vite = await createViteServer({
        server: {middlewareMode: true},
        appType: 'custom',
      });
      app.use(vite.middlewares);
      app.use('*', async (req: Request, res: Response, next) => {
        if (
          req.method !== 'GET' ||
          req.originalUrl.startsWith('/api/') ||
          !req.headers.accept?.includes('text/html')
        ) {
          next();
          return;
        }
        try {
          const indexPath = path.resolve(__dirname, 'index.html');
          const template = fs.readFileSync(indexPath, 'utf-8');
          const transformed = await vite.transformIndexHtml(req.originalUrl, template);
          const baseUrl = resolveOfficialDomainUrl(req);
          const reqPathname = (req.originalUrl || '/').split('?')[0].replace(/\/+$/, '') || '/';
          res
            .status(200)
            .set({'Content-Type': 'text/html; charset=utf-8'})
            .end(applyAppUrlToHtml(transformed, baseUrl, reqPathname));
        } catch (err) {
          next(err);
        }
      });
    }

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Chamada Mágica do Papai Noel running on http://0.0.0.0:${PORT}`);
      void hydrateReferralConversions().then((restored) => {
        if (restored > 0) console.log(`Indicações reidratadas: ${restored} conversões.`);
      });

      // Lightweight self keep-alive ping every 4 minutes to avoid cold-start sleep
      const keepAliveTimer = setInterval(() => {
        fetch(`http://127.0.0.1:${PORT}/api/health`).catch(() => undefined);
      }, 4 * 60 * 1000);
      keepAliveTimer.unref();
    });
  }
}

if (!process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
