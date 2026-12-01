import 'dotenv/config';
import crypto from 'crypto';
import express, {type Request, type Response} from 'express';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {GoogleGenAI, Type} from '@google/genai';
import * as admin from 'firebase-admin';
import {getFirestore, type Firestore} from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

const GEMINI_TEXT_MODEL = 'gemini-2.5-flash';
const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';
const ACCEPTED_TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] as const;
const ACCEPTED_TTS_VOICES = ['Algenib', 'Gacrux', 'Charon', 'Alnilam'] as const;
const TEXT_GENERATION_TIMEOUT_MS = 4500;
const TRANSCRIPTION_TIMEOUT_MS = 4000;
const TTS_GENERATION_TIMEOUT_MS = 14000;

function resolveSantaTtsModel(requestedModel?: string): string {
  const candidate = (requestedModel || process.env.GEMINI_TTS_MODEL || DEFAULT_GEMINI_TTS_MODEL).trim();
  if ((ACCEPTED_TTS_MODELS as readonly string[]).includes(candidate)) {
    return candidate;
  }
  return DEFAULT_GEMINI_TTS_MODEL;
}

type PlanId = '15s' | '30s' | '60s' | 'familia' | 'audio';
type FarewellType = 'mamae' | 'duendes' | 'renas' | 'carta';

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

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');
function getHmacSecret(): string {
  const envSecret = (process.env.SECRET || '').trim();
  return envSecret || EPHEMERAL_FALLBACK_SECRET;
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
const pendingDigestEntries: DigestEntry[] = [];
let digestTimerStarted = false;

const PLAN_PRICES_BRL: Record<PlanId, {name: string; value: number}> = {
  audio: {name: 'Áudio Mágico (Só Áudio)', value: 4.9},
  '15s': {name: 'Chamada Rápida (15s)', value: 9.9},
  '30s': {name: 'Chamada Especial (30s)', value: 19.9},
  '60s': {name: 'Conversa Mágica (60s)', value: 29.9},
  familia: {name: 'Passe Família Ilimitado', value: 39.9},
};

const PLAN_CHAR_LIMITS: Record<
  PlanId,
  {greeting: number; bridge: number; farewell: number; reply: number}
> = {
  '15s': {greeting: 90, bridge: 0, farewell: 60, reply: 0},
  '30s': {greeting: 110, bridge: 80, farewell: 70, reply: 0},
  '60s': {greeting: 140, bridge: 100, farewell: 80, reply: 160},
  familia: {greeting: 140, bridge: 100, farewell: 80, reply: 160},
  audio: {greeting: 165, bridge: 0, farewell: 80, reply: 0},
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
  }
>();

const ASAAS_BUYERS_COLLECTION = 'asaas_buyers';

interface AsaasBuyerRecord {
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

const asaasBuyersFallbackMap = new Map<string, AsaasBuyerRecord>();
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

function isAsaasPaidStatus(raw?: string): boolean {
  const normalized = (raw || '').trim().toUpperCase();
  return (
    normalized === 'PAYMENT_RECEIVED' ||
    normalized === 'PAYMENT_CONFIRMED' ||
    normalized === 'PAYMENT_RECEIVED_IN_CASH' ||
    normalized === 'RECEIVED' ||
    normalized === 'CONFIRMED' ||
    normalized === 'RECEIVED_IN_CASH' ||
    normalized === 'PAID'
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

async function fetchAsaasCustomer(
  customerId: unknown,
  apiKey: string
): Promise<{name: string; phone: string; email: string; cpfCnpj?: string}> {
  const id = typeof customerId === 'string' ? customerId.trim() : '';
  if (!id || !apiKey || !/^[A-Za-z0-9_-]{3,80}$/.test(id)) {
    return {name: '', phone: '', email: ''};
  }

  const abortCtrl = new AbortController();
  const timeout = setTimeout(() => abortCtrl.abort(), 5000);
  try {
    const res = await fetch(`${getAsaasApiBaseUrl()}/customers/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: {
        access_token: apiKey,
        'User-Agent': 'aistudio-build',
      },
      signal: abortCtrl.signal,
    });
    if (!res.ok) {
      return {name: '', phone: '', email: ''};
    }
    const customer = (await res.json()) as {
      name?: unknown;
      email?: unknown;
      phone?: unknown;
      mobilePhone?: unknown;
      cpfCnpj?: unknown;
    };
    return {
      name: typeof customer.name === 'string' ? customer.name.trim() : '',
      phone:
        typeof customer.mobilePhone === 'string' && customer.mobilePhone.trim()
          ? customer.mobilePhone.trim()
          : typeof customer.phone === 'string'
            ? customer.phone.trim()
            : '',
      email: typeof customer.email === 'string' ? customer.email.trim().toLowerCase() : '',
      ...(typeof customer.cpfCnpj === 'string' && customer.cpfCnpj.trim()
        ? {cpfCnpj: customer.cpfCnpj.trim()}
        : {}),
    };
  } catch {
    return {name: '', phone: '', email: ''};
  } finally {
    clearTimeout(timeout);
  }
}

async function createOrFindAsaasCustomer(params: {
  name: string;
  email: string;
  cpfCnpj?: string;
  apiKey: string;
}): Promise<{id: string; error?: string}> {
  const cleanName = params.name.trim();
  const cleanEmail = params.email.trim().toLowerCase();
  const cleanCpfCnpj = (params.cpfCnpj || '').replace(/\D/g, '');

  const abortCtrl = new AbortController();
  const timeout = setTimeout(() => abortCtrl.abort(), 8000);
  try {
    const searchRes = await fetch(
      `${getAsaasApiBaseUrl()}/customers?email=${encodeURIComponent(cleanEmail)}&limit=1`,
      {
        method: 'GET',
        headers: {
          access_token: params.apiKey,
          'User-Agent': 'aistudio-build',
        },
        signal: abortCtrl.signal,
      }
    );
    if (searchRes.ok) {
      const searchJson = (await searchRes.json().catch(() => ({}))) as {
        data?: Array<{id?: string}>;
      };
      const existingId = searchJson.data?.[0]?.id;
      if (existingId && typeof existingId === 'string') {
        return {id: existingId};
      }
    }

    const createRes = await fetch(`${getAsaasApiBaseUrl()}/customers`, {
      method: 'POST',
      headers: {
        access_token: params.apiKey,
        'Content-Type': 'application/json',
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        name: cleanName,
        email: cleanEmail,
        notificationDisabled: true,
        ...(cleanCpfCnpj ? {cpfCnpj: cleanCpfCnpj} : {}),
      }),
      signal: abortCtrl.signal,
    });
    const createJson = (await createRes.json().catch(() => ({}))) as {
      id?: string;
      errors?: Array<{description?: string}>;
    };
    if (!createRes.ok || !createJson.id) {
      return {
        id: '',
        error: createJson.errors?.[0]?.description || `HTTP ${createRes.status} ao criar cliente Asaas`,
      };
    }
    return {id: createJson.id};
  } catch (err) {
    return {id: '', error: extractReadableError(err)};
  } finally {
    clearTimeout(timeout);
  }
}

async function getAsaasBuyerDoc(paymentId: string): Promise<AsaasBuyerRecord | null> {
  const db = getFirestoreDb();
  if (db) {
    try {
      const snap = await db.collection(ASAAS_BUYERS_COLLECTION).doc(paymentId).get();
      if (snap.exists) {
        return snap.data() as AsaasBuyerRecord;
      }
    } catch (err) {
      console.warn('Firestore read failed for asaas_buyers:', extractReadableError(err));
    }
  }
  return asaasBuyersFallbackMap.get(paymentId) || null;
}

async function persistAsaasBuyerRecord(params: {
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
  paidAt?: string;
}): Promise<{doc: AsaasBuyerRecord; alreadyTerminal: boolean}> {
  const nowIso = new Date().toISOString();
  const existing = await getAsaasBuyerDoc(params.paymentId);
  const existingIsTerminal = Boolean(
    existing && isAsaasPaidStatus(existing.status) && existing.callGrant?.tokenHash
  );

  if (existing && existingIsTerminal) {
    const enrichedBuyer = {
      name: existing.buyer?.name || params.buyer.name || '',
      phone: existing.buyer?.phone || params.buyer.phone || '',
      email: existing.buyer?.email || params.buyer.email || '',
      ...(existing.buyer?.cpfCnpj || params.buyer.cpfCnpj
        ? {cpfCnpj: existing.buyer?.cpfCnpj || params.buyer.cpfCnpj}
        : {}),
    };
    const mergedDoc: AsaasBuyerRecord = {
      ...existing,
      buyer: enrichedBuyer,
      billingType: existing.billingType || params.billingType,
      customerId: existing.customerId || params.customerId,
      timestamps: {
        createdAt: existing.timestamps?.createdAt || nowIso,
        paidAt: existing.timestamps?.paidAt || params.paidAt || nowIso,
        updatedAt: nowIso,
      },
    };
    asaasBuyersFallbackMap.set(params.paymentId, mergedDoc);
    const db = getFirestoreDb();
    if (db) {
      try {
        await db.collection(ASAAS_BUYERS_COLLECTION).doc(params.paymentId).set(mergedDoc, {merge: true});
      } catch (err) {
        console.warn('Firestore merge failed for terminal asaas_buyer:', extractReadableError(err));
      }
    }
    return {doc: mergedDoc, alreadyTerminal: true};
  }

  const record: AsaasBuyerRecord = {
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

  asaasBuyersFallbackMap.set(params.paymentId, record);
  const db = getFirestoreDb();
  if (db) {
    try {
      await db.collection(ASAAS_BUYERS_COLLECTION).doc(params.paymentId).set(record, {merge: true});
    } catch (err) {
      console.warn('Firestore write failed for asaas_buyers:', extractReadableError(err));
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

  const memExisting = asaasBuyersFallbackMap.get(paymentId);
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
      const docRef = db.collection(ASAAS_BUYERS_COLLECTION).doc(paymentId);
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

function getAsaasApiBaseUrl(): string {
  const custom = (process.env.ASAAS_API_URL || '').trim().replace(/\/$/, '');
  if (custom && /^https?:\/\//i.test(custom)) {
    return custom;
  }
  const envMode = (process.env.ASAAS_ENV || '').trim().toLowerCase();
  if (envMode === 'sandbox') {
    return 'https://api-sandbox.asaas.com/v3';
  }
  return 'https://api.asaas.com/v3';
}

function getAsaasPlanLinks(): Record<PlanId, string | null> {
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
    '15s': sanitize(process.env.ASAAS_LINK_15S),
    '30s': sanitize(process.env.ASAAS_LINK_30S),
    '60s': sanitize(process.env.ASAAS_LINK_60S),
    familia: sanitize(process.env.ASAAS_LINK_FAMILIA),
    audio: sanitize(process.env.ASAAS_LINK_AUDIO),
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signEntitlementToken(payload: EntitlementPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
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

    if (
      !parsed ||
      typeof parsed.pid !== 'string' ||
      !parsed.pid ||
      typeof resolvedPlan !== 'string' ||
      resolvedExp <= Date.now()
    ) {
      return null;
    }
    const validPlans: PlanId[] = ['15s', '30s', '60s', 'familia', 'audio'];
    if (!validPlans.includes(resolvedPlan)) {
      return null;
    }
    if (!isPlanAuthorizedByToken(resolvedPlan, requiredPlan, Boolean(parsed.debugAllPlans))) {
      return null;
    }
    return {
      ...(parsed as EntitlementPayload),
      plan: resolvedPlan,
      exp: resolvedExp,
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
  const validPlans: PlanId[] = ['15s', '30s', '60s', 'familia', 'audio'];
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

function recordReferralConversion(refParentId: string | undefined, paymentId: string): void {
  if (!refParentId || !paymentId) return;
  const set = creditedPaymentsByRef.get(refParentId) || new Set<string>();
  set.add(paymentId);
  creditedPaymentsByRef.set(refParentId, set);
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
const TTS_DAILY_ALERT_THRESHOLD = 80;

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
      `Alerta de cota diária: ${ttsCallsTodayCount}/100 chamadas TTS hoje`,
      `Data (America/Sao_Paulo): ${today}\nChamadas TTS ao vivo hoje: ${ttsCallsTodayCount}\nÚltimo modelo/voz: ${modelUsed} / ${voiceName}\nAproximação do teto Tier 1 de 100 RPD.`
    );
  }
  return ttsCallsTodayCount;
}

async function sendOperationalAlertViaResend(
  category: 'tts-429' | 'tts-daily-80' | 'asaas-webhook' | 'pix-create',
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

const VOICE_DESIGN_ID_REGEX = /^voice_[A-Za-z0-9_-]+$/;

function isValidSantaTtsVoice(candidate: string): boolean {
  return (
    (ACCEPTED_TTS_VOICES as readonly string[]).includes(candidate) ||
    VOICE_DESIGN_ID_REGEX.test(candidate)
  );
}

function resolveSantaTtsVoice(requestedVoice?: string): string {
  const requested = (requestedVoice || '').trim();
  if (requested && isValidSantaTtsVoice(requested)) {
    return requested;
  }
  const envVoice = (process.env.GEMINI_TTS_VOICE || '').trim();
  if (envVoice && isValidSantaTtsVoice(envVoice)) {
    return envVoice;
  }
  return 'Algenib';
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
  return lookupDiskFallbackFile([
    {filename: `despedida_${farewellType}.wav`, mimeType: 'audio/wav'},
    {filename: `despedida_${farewellType}.mp3`, mimeType: 'audio/mpeg'},
    {filename: 'despedida_generica.wav', mimeType: 'audio/wav'},
    {filename: 'despedida_generica.mp3', mimeType: 'audio/mpeg'},
  ]);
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

const SANTA_STYLE =
  'Caloroso e acolhedor, ritmo lento e sem pressa, sorriso audível, ternura de avô, respiração calma.';

async function synthesizeSantaVoiceViaRestV1Beta(params: {
  apiKey: string;
  ttsModel: string;
  voiceName: string;
  directedText: string;
  style: string;
  includeSpeechMetadata: boolean;
  signal: AbortSignal;
}): Promise<{
  rawData: string;
  rawMime: string | null;
  finishReason: string | null;
  partsCount: number;
}> {
  const cloudflareGatewayUrl = (process.env.CLOUDFLARE_GATEWAY_URL || '').trim().replace(/\/$/, '');
  const baseUrl = cloudflareGatewayUrl || 'https://generativelanguage.googleapis.com';
  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(params.ttsModel)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;

  const partPayload: Record<string, unknown> = {text: params.directedText};
  if (params.includeSpeechMetadata) {
    partPayload.speech_metadata = {style: params.style};
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'aistudio-build',
    },
    signal: params.signal,
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [partPayload],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: params.voiceName,
            },
          },
        },
      },
    }),
  });

  const json = (await res.json().catch(() => ({}))) as {
    error?: {code?: number; message?: string; status?: string};
    candidates?: Array<{
      finishReason?: string;
      content?: {parts?: Array<{inlineData?: {data?: string; mimeType?: string}}>};
    }>;
  };

  if (!res.ok) {
    throw new Error(JSON.stringify({error: json.error || {code: res.status, message: res.statusText}}));
  }

  const cand = json.candidates?.[0];
  const respParts = cand?.content?.parts || [];
  const audioPart = respParts.find((p) => Boolean(p.inlineData?.data));
  const data = audioPart?.inlineData?.data;
  const mime = audioPart?.inlineData?.mimeType || null;

  if (!data) {
    throw new Error(
      `UNAVAILABLE: Resposta de áudio vazia do Gemini TTS REST (finishReason=${cand?.finishReason || 'unknown'}).`
    );
  }

  return {
    rawData: data,
    rawMime: mime,
    finishReason: cand?.finishReason || null,
    partsCount: respParts.length,
  };
}

/**
 * Gemini native neural TTS via @google/genai (gemini-3.8-flash-tts / gemini-3.8-flash-lite-tts)
 * sending sanitized Brazilian Santa script with <chuckle> tag and speechMetadata.style per part.
 */
async function synthesizeSantaVoice(
  text: string,
  requestedVoice?: string,
  requestedModel?: string,
  externalSignal?: AbortSignal,
  keyOffset = 0
): Promise<{
  audioBase64: string | null;
  audioMimeType: string | null;
  useBrowserFallback: boolean;
  voiceUsed: string;
  modelUsed: string;
  voiceSource: 'gemini-tts' | 'browser';
  ttsError?: string;
  unsupportedFieldError?: string;
}> {
  const voiceName = resolveSantaTtsVoice(requestedVoice);
  const ttsModel = resolveSantaTtsModel(requestedModel);
  const spokenText =
    prepareSantaSpeechScript(text, 180) || 'Olá, meu bem! Que alegria enorme falar com você!';
  const directedText = `<chuckle> ${spokenText}`;

  try {
    if (externalSignal?.aborted) {
      return {
        audioBase64: null,
        audioMimeType: null,
        useBrowserFallback: true,
        voiceUsed: voiceName,
        modelUsed: ttsModel,
        voiceSource: 'browser',
        ttsError: 'ABORTED: Requisição cancelada pelo cliente.',
      };
    }

    if (getConfiguredApiKeys().length === 0) {
      console.warn('[Gemini TTS] GEMINI_API_KEY não configurada no servidor.');
      return {
        audioBase64: null,
        audioMimeType: null,
        useBrowserFallback: true,
        voiceUsed: voiceName,
        modelUsed: ttsModel,
        voiceSource: 'browser',
        ttsError: 'GEMINI_API_KEY não configurada no servidor.',
      };
    }

    console.info(
      `[Gemini TTS] Chamando modelo=${ttsModel} (v1beta), voice=${voiceName}, textoLen=${directedText.length}, styleLen=${SANTA_STYLE.length}`
    );

    let unsupportedFieldError: string | undefined;

    const {rawData, rawMime, finishReason, partsCount} = await withKeyRotationRetry(
      async (apiKey) => {
        if (externalSignal?.aborted) {
          throw new Error('ABORTED: Requisição cancelada pelo cliente.');
        }

        incrementTtsCallsToday(ttsModel, voiceName);

        const controller = new AbortController();
        const unlinkSdkAbort = linkAbortSignal(externalSignal, controller);
        const ai = createAiClient(apiKey, 'v1beta');

        try {
          const response = await withTimeoutRace(
            ai.models.generateContent({
              model: ttsModel,
              contents: [
                {
                  role: 'user',
                  parts: [{text: directedText, speechMetadata: {style: SANTA_STYLE}}],
                },
              ],
              config: {
                abortSignal: controller.signal,
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName,
                    },
                  },
                },
              },
            }),
            TTS_GENERATION_TIMEOUT_MS,
            'synthesizeSantaVoice',
            () => controller.abort()
          );

          const cand = response.candidates?.[0];
          const respParts = cand?.content?.parts || [];
          const audioPart = respParts.find((p) => Boolean(p.inlineData?.data));
          const data = audioPart?.inlineData?.data;
          const mime = audioPart?.inlineData?.mimeType || null;

          if (!data) {
            throw new Error(
              `UNAVAILABLE: Resposta de áudio vazia do Gemini TTS (finishReason=${cand?.finishReason || 'unknown'}).`
            );
          }

          return {
            rawData: data,
            rawMime: mime,
            finishReason: cand?.finishReason || null,
            partsCount: respParts.length,
          };
        } catch (sdkErr) {
          if (externalSignal?.aborted || isAbortError(sdkErr)) {
            throw sdkErr;
          }

          const sdkMsg = sdkErr instanceof Error ? sdkErr.message : String(sdkErr);
          const isSpeechMetaRejected =
            /speechMetadata|speech_metadata|Unknown name|Invalid JSON payload/i.test(sdkMsg);

          if (!isSpeechMetaRejected) {
            throw sdkErr;
          }

          console.warn(
            `[Gemini TTS] SDK rejeitou speechMetadata (${sdkMsg}). Tentando REST v1beta com speech_metadata...`
          );

          const restController = new AbortController();
          const unlinkRestAbort = linkAbortSignal(externalSignal, restController);
          try {
            return await withTimeoutRace(
              synthesizeSantaVoiceViaRestV1Beta({
                apiKey,
                ttsModel,
                voiceName,
                directedText,
                style: SANTA_STYLE,
                includeSpeechMetadata: true,
                signal: restController.signal,
              }),
              TTS_GENERATION_TIMEOUT_MS,
              'synthesizeSantaVoiceREST',
              () => restController.abort()
            );
          } catch (restErr) {
            if (externalSignal?.aborted || isAbortError(restErr)) {
              throw restErr;
            }

            const restMsg = restErr instanceof Error ? restErr.message : String(restErr);
            unsupportedFieldError = restMsg;
            console.error(
              `[Gemini TTS] REST v1beta também rejeitou speech_metadata. Erro literal: ${restMsg}`
            );

            // Fallback final sem speech_metadata mantendo a tag <chuckle> no texto para não quebrar a chamada
            const plainController = new AbortController();
            const unlinkPlainAbort = linkAbortSignal(externalSignal, plainController);
            try {
              return await withTimeoutRace(
                synthesizeSantaVoiceViaRestV1Beta({
                  apiKey,
                  ttsModel,
                  voiceName,
                  directedText,
                  style: SANTA_STYLE,
                  includeSpeechMetadata: false,
                  signal: plainController.signal,
                }),
                TTS_GENERATION_TIMEOUT_MS,
                'synthesizeSantaVoiceRESTPlain',
                () => plainController.abort()
              );
            } finally {
              unlinkPlainAbort();
            }
          } finally {
            unlinkRestAbort();
          }
        } finally {
          unlinkSdkAbort();
        }
      },
      2,
      1200,
      externalSignal,
      keyOffset
    );

    console.info('[Gemini TTS] Resposta recebida:', {
      model: ttsModel,
      finishReason,
      partsCount,
      hasInlineData: Boolean(rawData),
      receivedMimeType: rawMime,
      rawBase64Length: rawData.length,
      ...(unsupportedFieldError ? {unsupportedFieldError} : {}),
    });

    if (!rawMime) {
      console.warn('[Gemini TTS] inlineData veio sem mimeType explícito; assumindo audio/L16;rate=24000.');
    }
    const playable = ensurePlayableAudio(rawData, rawMime || 'audio/L16;rate=24000');
    return {
      audioBase64: playable.audioBase64,
      audioMimeType: playable.audioMimeType,
      useBrowserFallback: false,
      voiceUsed: voiceName,
      modelUsed: ttsModel,
      voiceSource: 'gemini-tts',
      ...(unsupportedFieldError ? {unsupportedFieldError} : {}),
    };
  } catch (err) {
    const message = extractReadableError(err);
    if (externalSignal?.aborted || isAbortError(err)) {
      console.info(`[Gemini TTS] Síntese abortada após desconexão do cliente (${ttsModel}).`);
    } else {
      console.error(`[Gemini TTS] Erro (${ttsModel} / ${voiceName}):`, message);
      if (isRateLimitError(err) || /429|RESOURCE_EXHAUSTED|limite/i.test(message)) {
        void sendOperationalAlertViaResend(
          'tts-429',
          'Limite 429 / RESOURCE_EXHAUSTED no Gemini TTS',
          `Modelo: ${ttsModel}\nVoz: ${voiceName}\nErro: ${message}`
        );
      }
    }
    return {
      audioBase64: null,
      audioMimeType: null,
      useBrowserFallback: true,
      voiceUsed: voiceName,
      modelUsed: ttsModel,
      voiceSource: 'browser',
      ttsError: message,
    };
  }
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
      isAsaasPaidStatus(rec.status) &&
      !paymentId.startsWith('debug_') &&
      !paymentId.startsWith('credit_')
    ) {
      seenIds.add(paymentId);
    }
  }
  for (const [paymentId, rec] of asaasBuyersFallbackMap.entries()) {
    if (
      isAsaasPaidStatus(rec.status) &&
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
      'Atendimento direto via WhatsApp e e-mail para recuperar Link Mágico, confirmar Pix via Asaas e ajustar áudio no iPhone Safari ou Android Chrome.',
    path: '/suporte',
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

const payPixIpHits = new Map<string, number[]>();
const payLinkIpHits = new Map<string, number[]>();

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

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  if (process.env.VERCEL !== '1' && !digestTimerStarted) {
    digestTimerStarted = true;
    setInterval(() => {
      void sendDailyDigestViaResend();
    }, 24 * 60 * 60 * 1000).unref();
  }

  // Webhook Asaas captura rawBody para validação HMAC-SHA256 / asaas-access-token
  app.use(
    '/api/pay/asaas',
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
  app.use((req: Request, res: Response, next) => {
    if (
      req.path === '/api/santa/reply' ||
      req.path === '/api/santa/audio' ||
      req.path === '/api/pay/asaas'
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
      links: getAsaasPlanLinks(),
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
    res.json({
      valid: true,
      pid: validPayload.pid,
      planId: validPayload.plan,
      paid: validPayload.paid ?? true,
      childName: validPayload.childName,
      exp: validPayload.exp,
      expiresAt: validPayload.expiresAt ?? validPayload.exp,
      debug: Boolean(validPayload.debugAllPlans),
      ref: validPayload.ref,
    });
  });

  app.post('/api/pay/create-link', checkPayLinkRateLimit, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {planId?: unknown; ref?: unknown};
      const rawPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!rawPlanId || !(rawPlanId in PLAN_PRICES_BRL)) {
        res.status(400).json({error: 'planId inválido. Escolha 15s, 30s, 60s, familia ou audio.'});
        return;
      }

      const planId = rawPlanId as PlanId;
      const planSpec = PLAN_PRICES_BRL[planId];
      const refId = sanitizeRefId(body.ref);
      const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();
      const callbackBaseUrl = resolveOfficialDomainUrl(req);
      const successCallbackUrl = `${callbackBaseUrl}/?pagamento=ok`;

      if (!asaasApiKey) {
        const staticLink = getAsaasPlanLinks()[planId];
        if (staticLink) {
          res.json({url: staticLink, planId, source: 'static-link'});
          return;
        }
        res.status(503).json({
          error: 'ASAAS_API_KEY não configurada no servidor para criação dinâmica de link.',
        });
        return;
      }

      const externalReference = refId ? `plan:${planId}|ref:${refId}` : planId;
      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 8000);
      try {
        const apiRes = await fetch(`${getAsaasApiBaseUrl()}/paymentLinks`, {
          method: 'POST',
          headers: {
            access_token: asaasApiKey,
            'Content-Type': 'application/json',
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify({
            name: `Chamada Mágica - Plano ${planId.toUpperCase()}`,
            description: 'Videochamada personalizada do Papai Noel',
            value: planSpec.value,
            billingType: 'UNDEFINED',
            chargeType: 'DETACHED',
            externalReference,
            callback: {
              successUrl: successCallbackUrl,
              autoRedirect: true,
            },
          }),
          signal: abortCtrl.signal,
        });

        const json = (await apiRes.json().catch(() => ({}))) as {
          id?: string;
          url?: string;
          errors?: Array<{description?: string}>;
        };
        if (!apiRes.ok || !json.url) {
          const detail = json.errors?.[0]?.description || `HTTP ${apiRes.status}`;
          res.status(502).json({error: `Falha ao criar link Asaas: ${detail}`});
          return;
        }

        res.json({
          id: json.id,
          url: json.url,
          planId,
          value: planSpec.value,
          source: 'asaas-api',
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
      };
      const rawPlanId = typeof body.planId === 'string' ? body.planId.trim() : '';
      if (!rawPlanId || !(rawPlanId in PLAN_PRICES_BRL)) {
        res.status(400).json({error: 'planId inválido. Escolha 15s, 30s, 60s, familia ou audio.'});
        return;
      }

      const parentName = typeof body.parentName === 'string' ? body.parentName.trim() : '';
      const parentEmail =
        typeof body.parentEmail === 'string' ? body.parentEmail.trim().toLowerCase() : '';
      const parentCpfCnpj =
        typeof body.parentCpfCnpj === 'string' ? body.parentCpfCnpj.trim() : '';

      if (parentName.length < 2 || parentName.length > 80) {
        res.status(400).json({error: 'Informe seu nome completo para gerar o PIX.'});
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail) || parentEmail.length > 120) {
        res.status(400).json({error: 'Informe um e-mail válido para gerar o PIX.'});
        return;
      }

      const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();
      if (!asaasApiKey) {
        res.status(503).json({
          error: 'ASAAS_API_KEY não configurada no servidor para gerar PIX.',
        });
        return;
      }

      const planId = rawPlanId as PlanId;
      const planSpec = PLAN_PRICES_BRL[planId];
      const refId = sanitizeRefId(body.ref);
      const externalReference = refId ? `plan:${planId}|ref:${refId}` : planId;
      const callbackBaseUrl = resolveOfficialDomainUrl(req);

      const customerResult = await createOrFindAsaasCustomer({
        name: parentName,
        email: parentEmail,
        cpfCnpj: parentCpfCnpj || undefined,
        apiKey: asaasApiKey,
      });
      if (!customerResult.id) {
        const msg = `Falha ao registrar cliente no Asaas: ${customerResult.error || 'erro desconhecido'}`;
        void sendOperationalAlertViaResend('pix-create', 'Falha ao criar cliente Asaas no PIX', msg);
        res.status(502).json({
          error: msg,
        });
        return;
      }

      const tomorrowDueDate = new Date(Date.now() + 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);

      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 9000);
      try {
        const payRes = await fetch(`${getAsaasApiBaseUrl()}/payments`, {
          method: 'POST',
          headers: {
            access_token: asaasApiKey,
            'Content-Type': 'application/json',
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify({
            customer: customerResult.id,
            billingType: 'PIX',
            value: planSpec.value,
            dueDate: tomorrowDueDate,
            description: `Chamada Mágica - ${planSpec.name}`,
            externalReference,
            callback: {
              successUrl: `${callbackBaseUrl}/?pagamento=ok`,
              autoRedirect: true,
            },
          }),
          signal: abortCtrl.signal,
        });

        const payJson = (await payRes.json().catch(() => ({}))) as {
          id?: string;
          status?: string;
          errors?: Array<{description?: string}>;
        };
        if (!payRes.ok || !payJson.id) {
          const detail = payJson.errors?.[0]?.description || `HTTP ${payRes.status}`;
          const msg = `Falha ao criar cobrança PIX no Asaas: ${detail}`;
          void sendOperationalAlertViaResend('pix-create', 'Falha ao criar cobrança PIX no Asaas', msg);
          res.status(502).json({error: msg});
          return;
        }

        const qrRes = await fetch(
          `${getAsaasApiBaseUrl()}/payments/${encodeURIComponent(payJson.id)}/pixQrCode`,
          {
            method: 'GET',
            headers: {
              access_token: asaasApiKey,
              'User-Agent': 'aistudio-build',
            },
            signal: abortCtrl.signal,
          }
        );
        const qrJson = (await qrRes.json().catch(() => ({}))) as {
          encodedImage?: string;
          payload?: string;
          expirationDate?: string;
          errors?: Array<{description?: string}>;
        };
        if (!qrRes.ok || !qrJson.payload || !qrJson.encodedImage) {
          const detail = qrJson.errors?.[0]?.description || `HTTP ${qrRes.status}`;
          const msg = `Falha ao obter QR Code PIX no Asaas: ${detail}`;
          void sendOperationalAlertViaResend('pix-create', 'Falha ao obter QR Code PIX no Asaas', msg);
          res.status(502).json({error: msg});
          return;
        }

        pendingPixPayments.set(payJson.id, {
          paymentId: payJson.id,
          planId,
          value: planSpec.value,
          customerName: parentName,
          customerEmail: parentEmail,
          ref: refId,
          createdAt: new Date().toISOString(),
        });

        res.json({
          paymentId: payJson.id,
          planId,
          value: planSpec.value,
          payload: qrJson.payload,
          encodedImage: qrJson.encodedImage,
          expirationDate: qrJson.expirationDate,
          status: payJson.status || 'PENDING',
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
      const existingBuyer = await getAsaasBuyerDoc(paymentId);
      const pendingMeta = pendingPixPayments.get(paymentId);
      const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();

      let apiStatus = '';
      let apiPaymentData: {
        status?: string;
        value?: number;
        billingType?: string;
        description?: string;
        externalReference?: string;
        customer?: string;
        paymentDate?: string;
      } | null = null;

      if (asaasApiKey && (!webhookRecord || !webhookRecord.token)) {
        const abortCtrl = new AbortController();
        const timeout = setTimeout(() => abortCtrl.abort(), 7000);
        try {
          const apiRes = await fetch(
            `${getAsaasApiBaseUrl()}/payments/${encodeURIComponent(paymentId)}`,
            {
              method: 'GET',
              headers: {
                access_token: asaasApiKey,
                'User-Agent': 'aistudio-build',
              },
              signal: abortCtrl.signal,
            }
          );
          if (apiRes.ok) {
            apiPaymentData = (await apiRes.json()) as {
              status?: string;
              value?: number;
              billingType?: string;
              description?: string;
              externalReference?: string;
              customer?: string;
              paymentDate?: string;
            };
            apiStatus = (apiPaymentData.status || '').toUpperCase();
          }
        } finally {
          clearTimeout(timeout);
        }
      }

      const apiConfirmed = isAsaasPaidStatus(apiStatus);
      const existingPaid = Boolean(existingBuyer && isAsaasPaidStatus(existingBuyer.status));
      const webhookPaid = Boolean(webhookRecord);

      if (!apiConfirmed && !existingPaid && !webhookPaid) {
        res.json({
          paid: false,
          status: apiStatus || existingBuyer?.status || 'PENDING',
          paymentId,
        });
        return;
      }

      const finalPlanId =
        existingBuyer?.planId ||
        webhookRecord?.planId ||
        pendingMeta?.planId ||
        inferPlanIdFromPayment({
          externalReference: apiPaymentData?.externalReference,
          description: apiPaymentData?.description,
          value: apiPaymentData?.value,
        });

      const finalValue =
        apiPaymentData?.value ?? webhookRecord?.value ?? existingBuyer?.amount ?? pendingMeta?.value;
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
        extractRefFromExternalReference(apiPaymentData?.externalReference) ||
        pendingMeta?.ref;

      const fetchedCustomer = apiPaymentData?.customer
        ? await fetchAsaasCustomer(apiPaymentData.customer, asaasApiKey)
        : {name: '', phone: '', email: ''};

      const buyer = {
        name:
          fetchedCustomer.name ||
          existingBuyer?.buyer?.name ||
          webhookRecord?.customerName ||
          pendingMeta?.customerName ||
          '',
        phone: fetchedCustomer.phone || existingBuyer?.buyer?.phone || '',
        email: (
          fetchedCustomer.email ||
          existingBuyer?.buyer?.email ||
          webhookRecord?.customerEmail ||
          pendingMeta?.customerEmail ||
          ''
        ).toLowerCase(),
        ...(fetchedCustomer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj
          ? {cpfCnpj: fetchedCustomer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj}
          : {}),
      };

      const now = Date.now();
      const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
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
        });

      const source: PaidPaymentRecord['source'] =
        apiConfirmed && webhookRecord ? 'both' : apiConfirmed ? 'api' : 'webhook';
      const resolvedAmount =
        typeof finalValue === 'number' && Number.isFinite(finalValue)
          ? finalValue
          : PLAN_PRICES_BRL[finalPlanId].value;

      await persistAsaasBuyerRecord({
        paymentId,
        planId: finalPlanId,
        status: apiStatus || existingBuyer?.status || webhookRecord?.status || 'CONFIRMED',
        amount: resolvedAmount,
        billingType: apiPaymentData?.billingType || existingBuyer?.billingType || 'PIX',
        customerId: apiPaymentData?.customer || existingBuyer?.customerId,
        buyer,
        ref: finalRef,
        token,
        expiresAtMs,
        paidAt: apiPaymentData?.paymentDate || existingBuyer?.timestamps?.paidAt,
      });

      paidPayments.set(paymentId, {
        paymentId,
        planId: finalPlanId,
        status: apiStatus || existingBuyer?.status || webhookRecord?.status || 'CONFIRMED',
        value: resolvedAmount,
        customerName: buyer.name || undefined,
        customerEmail: buyer.email || undefined,
        ref: finalRef,
        verifiedAt: new Date().toISOString(),
        source,
        token,
      });

      if (finalRef) {
        recordReferralConversion(finalRef, paymentId);
      }

      const magicLink = `/?chamada=true&token=${encodeURIComponent(token)}`;
      res.json({
        paid: true,
        status: apiStatus || existingBuyer?.status || webhookRecord?.status || 'CONFIRMED',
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

  app.post('/api/pay/asaas', async (req: Request, res: Response) => {
    const webhookSecret = (process.env.ASAAS_WEBHOOK_TOKEN || '').trim();
    const envSecret = (process.env.SECRET || '').trim();
    const authSecret = webhookSecret || envSecret;

    if (!authSecret) {
      void sendOperationalAlertViaResend(
        'asaas-webhook',
        'Webhook Asaas sem ASAAS_WEBHOOK_TOKEN configurado',
        'Requisição recebida em /api/pay/asaas mas ASAAS_WEBHOOK_TOKEN está vazio.'
      );
      res.status(503).json({error: 'ASAAS_WEBHOOK_TOKEN não configurado no servidor.'});
      return;
    }

    const accessTokenHeader = (req.get('asaas-access-token') || '').trim();
    const sigHeaderRaw = (
      req.get('x-asaas-signature') ||
      req.get('asaas-signature') ||
      ''
    ).trim();

    let signatureValid = false;
    if (accessTokenHeader && timingSafeStringEqual(accessTokenHeader, authSecret)) {
      signatureValid = true;
    } else if (sigHeaderRaw) {
      const rawBody =
        (req as Request & {rawBody?: Buffer}).rawBody ||
        Buffer.from(JSON.stringify(req.body || {}), 'utf8');
      const normalizedSig = sigHeaderRaw.replace(/^sha256=/i, '');
      const expectedHex = crypto.createHmac('sha256', authSecret).update(rawBody).digest('hex');
      const expectedBase64 = crypto
        .createHmac('sha256', authSecret)
        .update(rawBody)
        .digest('base64');
      if (
        timingSafeStringEqual(normalizedSig.toLowerCase(), expectedHex.toLowerCase()) ||
        timingSafeStringEqual(normalizedSig, expectedBase64)
      ) {
        signatureValid = true;
      }
    }

    if (!signatureValid) {
      void sendOperationalAlertViaResend(
        'asaas-webhook',
        'Assinatura inválida no webhook Asaas',
        `IP: ${req.ip || 'unknown'} | header presente=${Boolean(accessTokenHeader || sigHeaderRaw)}`
      );
      res.status(401).json({error: 'Assinatura do webhook Asaas inválida.'});
      return;
    }

    interface AsaasWebhookPayment {
      id?: string;
      status?: string;
      value?: number;
      billingType?: string;
      description?: string;
      externalReference?: string;
      customer?: string;
      paymentDate?: string;
      customerEmail?: string;
      customerName?: string;
    }

    const body = (req.body || {}) as AsaasWebhookPayment & {
      event?: string;
      payment?: AsaasWebhookPayment;
    };

    const payment: AsaasWebhookPayment = body.payment || body;
    const paymentId = typeof payment.id === 'string' ? payment.id.trim() : '';
    const event = (body.event || '').toUpperCase();
    const status = (payment.status || '').toUpperCase();

    if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
      void sendOperationalAlertViaResend(
        'asaas-webhook',
        'Payload inválido no webhook Asaas (payment.id)',
        `Event: ${event} | Status: ${status}`
      );
      res.status(400).json({error: 'payment.id inválido no payload Asaas.'});
      return;
    }

    const isPaidEvent = isAsaasPaidStatus(event) || isAsaasPaidStatus(status);
    if (!isPaidEvent) {
      res.json({ok: true, received: true, paid: false, paymentId, status});
      return;
    }

    const existingDoc = await getAsaasBuyerDoc(paymentId);
    const existingMem = paidPayments.get(paymentId);
    if (existingDoc && isAsaasPaidStatus(existingDoc.status) && existingDoc.callGrant?.tokenHash) {
      if (existingMem?.token) {
        res.json({
          ok: true,
          received: true,
          paid: true,
          idempotent: true,
          paymentId,
          planId: existingDoc.planId,
          token: existingMem.token,
        });
        return;
      }
      res.json({
        ok: true,
        received: true,
        paid: true,
        idempotent: true,
        paymentId,
        planId: existingDoc.planId,
      });
      return;
    }

    const planId =
      existingMem?.planId ||
      inferPlanIdFromPayment({
        externalReference: payment.externalReference,
        description: payment.description,
        value: payment.value,
      });

    const amountCheck = validatePaymentAmount(planId, payment.value);
    if (!amountCheck.ok) {
      const msg = `Valor do pagamento divergente para o plano ${planId}: esperado >= R$ ${amountCheck.expected.toFixed(2)}.`;
      void sendOperationalAlertViaResend(
        'asaas-webhook',
        `Valor divergente no webhook Asaas (${paymentId})`,
        msg
      );
      res.status(400).json({
        error: msg,
      });
      return;
    }

    const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();
    const fetchedCustomer = await fetchAsaasCustomer(payment.customer, asaasApiKey);
    const buyer = {
      name: fetchedCustomer.name || payment.customerName || existingMem?.customerName || '',
      phone: fetchedCustomer.phone || '',
      email: (fetchedCustomer.email || payment.customerEmail || existingMem?.customerEmail || '').toLowerCase(),
      ...(fetchedCustomer.cpfCnpj ? {cpfCnpj: fetchedCustomer.cpfCnpj} : {}),
    };

    const ref = existingMem?.ref || extractRefFromExternalReference(payment.externalReference);
    const now = Date.now();
    const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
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
      });

    const finalAmount =
      typeof payment.value === 'number' && Number.isFinite(payment.value)
        ? payment.value
        : PLAN_PRICES_BRL[planId].value;

    await persistAsaasBuyerRecord({
      paymentId,
      planId,
      status: status || 'CONFIRMED',
      amount: finalAmount,
      billingType: typeof payment.billingType === 'string' ? payment.billingType : undefined,
      customerId: typeof payment.customer === 'string' ? payment.customer : undefined,
      buyer,
      ref,
      token,
      expiresAtMs,
      paidAt: typeof payment.paymentDate === 'string' ? payment.paymentDate : undefined,
    });

    paidPayments.set(paymentId, {
      paymentId,
      planId,
      status: status || 'CONFIRMED',
      value: finalAmount,
      customerEmail: buyer.email || undefined,
      customerName: buyer.name || undefined,
      ref,
      verifiedAt: new Date().toISOString(),
      source: existingMem?.source === 'api' ? 'both' : existingMem?.source || 'webhook',
      token,
    });

    if (ref) {
      recordReferralConversion(ref, paymentId);
    }

    res.json({ok: true, received: true, paid: true, paymentId, planId, token});
  });

  app.post('/api/pay/confirm', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {paymentId?: string; planId?: PlanId; ref?: string};
      const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
      if (!paymentId || !/^[A-Za-z0-9_-]{3,80}$/.test(paymentId)) {
        res.status(400).json({paid: false, error: 'ID do pagamento inválido.'});
        return;
      }

      const webhookRecord = paidPayments.get(paymentId);
      const existingBuyer = await getAsaasBuyerDoc(paymentId);
      const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();
      const incomingRef = sanitizeRefId(body.ref);

      let apiConfirmed = false;
      let apiPaymentData: {
        status?: string;
        value?: number;
        billingType?: string;
        description?: string;
        externalReference?: string;
        customer?: string;
        paymentDate?: string;
      } | null = null;

      if (asaasApiKey) {
        const abortCtrl = new AbortController();
        const timeout = setTimeout(() => abortCtrl.abort(), 8000);
        try {
          const apiRes = await fetch(
            `${getAsaasApiBaseUrl()}/payments/${encodeURIComponent(paymentId)}`,
            {
              method: 'GET',
              headers: {
                access_token: asaasApiKey,
                'User-Agent': 'aistudio-build',
              },
              signal: abortCtrl.signal,
            }
          );
          if (apiRes.ok) {
            apiPaymentData = (await apiRes.json()) as {
              status?: string;
              value?: number;
              billingType?: string;
              description?: string;
              externalReference?: string;
              customer?: string;
              paymentDate?: string;
            };
            apiConfirmed = isAsaasPaidStatus(apiPaymentData.status);
          }
        } finally {
          clearTimeout(timeout);
        }
      }

      const existingPaid = Boolean(existingBuyer && isAsaasPaidStatus(existingBuyer.status));
      const isConfirmed = apiConfirmed || Boolean(webhookRecord) || existingPaid;
      if (!isConfirmed) {
        res.status(402).json({
          paid: false,
          error: asaasApiKey
            ? 'Pagamento ainda não confirmado na API do Asaas.'
            : 'Pagamento não localizado via webhook Asaas.',
        });
        return;
      }

      const finalPlanId =
        existingBuyer?.planId ||
        webhookRecord?.planId ||
        inferPlanIdFromPayment({
          requestedPlanId: body.planId,
          externalReference: apiPaymentData?.externalReference,
          description: apiPaymentData?.description,
          value: apiPaymentData?.value,
        });

      const finalValue = apiPaymentData?.value ?? webhookRecord?.value ?? existingBuyer?.amount;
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
        extractRefFromExternalReference(apiPaymentData?.externalReference) ||
        incomingRef;

      const fetchedCustomer = apiPaymentData?.customer
        ? await fetchAsaasCustomer(apiPaymentData.customer, asaasApiKey)
        : {name: '', phone: '', email: ''};
      const buyer = {
        name: fetchedCustomer.name || existingBuyer?.buyer?.name || webhookRecord?.customerName || '',
        phone: fetchedCustomer.phone || existingBuyer?.buyer?.phone || '',
        email: (
          fetchedCustomer.email ||
          existingBuyer?.buyer?.email ||
          webhookRecord?.customerEmail ||
          ''
        ).toLowerCase(),
        ...(fetchedCustomer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj
          ? {cpfCnpj: fetchedCustomer.cpfCnpj || existingBuyer?.buyer?.cpfCnpj}
          : {}),
      };

      const now = Date.now();
      const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;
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
        });

      const source: PaidPaymentRecord['source'] =
        apiConfirmed && webhookRecord ? 'both' : apiConfirmed ? 'api' : 'webhook';
      const resolvedAmount =
        typeof finalValue === 'number' && Number.isFinite(finalValue)
          ? finalValue
          : PLAN_PRICES_BRL[finalPlanId].value;

      await persistAsaasBuyerRecord({
        paymentId,
        planId: finalPlanId,
        status: apiPaymentData?.status || existingBuyer?.status || webhookRecord?.status || 'CONFIRMED',
        amount: resolvedAmount,
        billingType: apiPaymentData?.billingType || existingBuyer?.billingType,
        customerId: apiPaymentData?.customer || existingBuyer?.customerId,
        buyer,
        ref: finalRef,
        token,
        expiresAtMs,
        paidAt: apiPaymentData?.paymentDate || existingBuyer?.timestamps?.paidAt,
      });

      paidPayments.set(paymentId, {
        paymentId,
        planId: finalPlanId,
        status: apiPaymentData?.status || existingBuyer?.status || webhookRecord?.status || 'CONFIRMED',
        value: resolvedAmount,
        customerName: buyer.name || undefined,
        customerEmail: buyer.email || undefined,
        ref: finalRef,
        verifiedAt: new Date().toISOString(),
        source,
        token,
      });

      if (finalRef) {
        recordReferralConversion(finalRef, paymentId);
      }

      const magicLink = `/?chamada=true&token=${encodeURIComponent(token)}`;
      res.json({
        paid: true,
        doubleConfirmed: apiConfirmed || source === 'webhook' || source === 'both',
        source,
        paymentId,
        planId: finalPlanId,
        token,
        magicLink,
        ...(finalRef ? {ref: finalRef} : {}),
      });
    } catch (err) {
      res.status(500).json({paid: false, error: extractReadableError(err)});
    }
  });

  app.post('/api/parents/register', (req: Request, res: Response) => {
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
      res.status(404).json({error: 'Sessão de responsável não encontrada.'});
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
      liveTtsNote: 'Nomes fora do banco usam síntese Gemini TTS ao vivo na chamada.',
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
      const maxPerDay = hasExplicitMaxPerDay ? Math.floor(Number(body.maxPerDay)) : 90;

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
            await abortableSleep(6500, routeAbortController.signal);
          } catch {
            break;
          }
        }
        didSynthesizeBefore = true;

        let synth: {audioBase64: string | null; audioMimeType?: string | null; ttsError?: string | null} = {audioBase64: null};
        let attempt = 0;
        const maxAttempts = 3;
        const backoffDelays = [30000, 60000, 120000];
        let lastErrorMsg = '';

        while (attempt < maxAttempts) {
          if (routeAbortController.signal.aborted) break;
          synth = await synthesizeSantaVoice(
            clip.text,
            undefined,
            DEFAULT_GEMINI_TTS_MODEL,
            routeAbortController.signal
          );
          if (synth.audioBase64) {
            lastErrorMsg = '';
            break;
          }
          const errMsg = synth.ttsError || 'Falha na síntese TTS.';
          lastErrorMsg = errMsg;
          const isQuota429 = /429|RESOURCE_EXHAUSTED|limite|cota/i.test(errMsg);
          if (isQuota429 && attempt < maxAttempts - 1) {
            const delayMs = backoffDelays[attempt] || 120000;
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
        source: 'asaas-api' | 'webhook' | 'api' | 'both';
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

    const asaasApiKey = (process.env.ASAAS_API_KEY || '').trim();
    let asaasError: string | null = null;

    if (asaasApiKey) {
      const abortCtrl = new AbortController();
      const timeout = setTimeout(() => abortCtrl.abort(), 5000);
      try {
        const asaasRes = await fetch(`${getAsaasApiBaseUrl()}/payments?limit=50`, {
          method: 'GET',
          headers: {
            access_token: asaasApiKey,
            'User-Agent': 'aistudio-build',
          },
          signal: abortCtrl.signal,
        });
        if (!asaasRes.ok) {
          asaasError = `HTTP ${asaasRes.status}`;
        } else {
          const json = (await asaasRes.json()) as {
            data?: Array<{
              id?: string;
              status?: string;
              value?: number;
              description?: string;
              externalReference?: string;
              dateCreated?: string;
              paymentDate?: string;
            }>;
          };
          for (const item of json.data || []) {
            const id = typeof item.id === 'string' ? item.id.trim() : '';
            if (!id) continue;
            const existing = paymentMap.get(id);
            const inferredPlan = inferPlanIdFromPayment({
              externalReference: item.externalReference,
              description: item.description,
              value: item.value,
            });
            const extractedRef = extractRefFromExternalReference(item.externalReference);
            paymentMap.set(id, {
              paymentId: id,
              planId: existing?.planId || inferredPlan,
              status: item.status || existing?.status || 'UNKNOWN',
              value: typeof item.value === 'number' ? item.value : existing?.value,
              customerName: existing?.customerName,
              customerEmail: existing?.customerEmail,
              ref: existing?.ref || extractedRef,
              verifiedAt: existing?.verifiedAt || item.paymentDate || item.dateCreated,
              source: existing ? existing.source : 'asaas-api',
            });
          }
        }
      } catch (err) {
        asaasError = extractReadableError(err);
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
      asaasConfigured: Boolean(asaasApiKey),
      asaasError,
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
      let records: AsaasBuyerRecord[] = [];
      let source: 'firestore' | 'memory' = 'memory';

      if (db) {
        source = 'firestore';
        try {
          const snap = await db
            .collection(ASAAS_BUYERS_COLLECTION)
            .orderBy('timestamps.createdAt', 'desc')
            .limit(200)
            .get();
          records = snap.docs.map((d) => d.data() as AsaasBuyerRecord);
        } catch (err) {
          console.warn('Firestore buyers query failed; using memory cache:', extractReadableError(err));
          source = 'memory';
          records = Array.from(asaasBuyersFallbackMap.values());
        }
      } else {
        records = Array.from(asaasBuyersFallbackMap.values());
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
      const record = await getAsaasBuyerDoc(paymentId);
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

    if (!isAuthenticated) {
      res.json({
        debugActive: true,
        requiresAdminToken: Boolean(expectedAdmin) || isProd,
        authenticated: false,
        environment: isProd ? 'production' : 'development',
      });
      return;
    }

    const configured: Record<string, boolean> = {
      GEMINI_API_KEY: getConfiguredApiKeys().length > 0,
      SECRET: hasEnv('SECRET'),
      ADMIN_TOKEN: hasEnv('ADMIN_TOKEN'),
      ASAAS_API_KEY: hasEnv('ASAAS_API_KEY'),
      ASAAS_WEBHOOK_TOKEN: hasEnv('ASAAS_WEBHOOK_TOKEN'),
      ASAAS_LINK_15S: hasEnv('ASAAS_LINK_15S'),
      ASAAS_LINK_30S: hasEnv('ASAAS_LINK_30S'),
      ASAAS_LINK_60S: hasEnv('ASAAS_LINK_60S'),
      ASAAS_LINK_FAMILIA: hasEnv('ASAAS_LINK_FAMILIA'),
      ASAAS_LINK_AUDIO: hasEnv('ASAAS_LINK_AUDIO'),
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
      requiresAdminToken: Boolean(expectedAdmin) || isProd,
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
              ? 'gemini-tts'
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
            voiceSource: 'gemini-tts',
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

        // Só escalona 400ms se Ato 1 também precisar de TTS ao vivo
        if (!hasBankGreeting) {
          await abortableSleep(400, routeAbortController.signal);
        }
        // T9 #3: 30s/60s/familia fazem 1 TTS apenas no bridge (elogio + conselho + pergunta do presente)
        const synthBridge = await synthesizeSantaVoice(
          bridgeText,
          undefined,
          undefined,
          routeAbortController.signal,
          hasBankGreeting ? 0 : 1
        );

        let finalAudioBase64 = synthBridge.audioBase64;
        let finalAudioMimeType = synthBridge.audioMimeType;
        const finalUseBrowserFallback = false;
        let finalVoiceSource: string = synthBridge.voiceSource;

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

      // Generate natural Santa voice via Gemini Flash Lite TTS (bucket separado e menor latência)
      const audio = await synthesizeSantaVoice(
        replyText,
        undefined,
        'gemini-3.8-flash-lite-tts',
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

      // T9 #5: Plano audio mantém 1 TTS personalizado; em 429 retry 1x (via withKeyRotationRetry maxAttempts=2) e depois fallback do banco
      const synth = await synthesizeSantaVoice(
        audioText,
        undefined,
        DEFAULT_GEMINI_TTS_MODEL,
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
