// Programa de indicações: o código `?ref=pai_...` precisa sobreviver a
// navegação, reloads e retorno do checkout. Por isso a fonte primária é o
// localStorage (persistente), com sessionStorage mantido por compatibilidade.

export const REF_STORAGE_KEY = 'santa_ref_id';
export const REF_PATTERN = /^pai_[A-Za-z0-9_-]{6,32}$/;

export function isValidReferralId(raw: unknown): raw is string {
  return typeof raw === 'string' && REF_PATTERN.test(raw.trim());
}

function readStorage(kind: 'local' | 'session'): string {
  if (typeof window === 'undefined') return '';
  try {
    const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
    return storage.getItem(REF_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/** Lê o código de indicação salvo (localStorage primeiro, sessionStorage como fallback legado). */
export function readReferralId(): string {
  const fromLocal = readStorage('local').trim();
  if (isValidReferralId(fromLocal)) return fromLocal;
  const fromSession = readStorage('session').trim();
  return isValidReferralId(fromSession) ? fromSession : '';
}

/** Salva o código de indicação validado nas duas storages. Retorna o código aceito. */
export function storeReferralId(raw?: string | null): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!isValidReferralId(candidate)) return '';
  if (typeof window === 'undefined') return candidate;
  for (const kind of ['local', 'session'] as const) {
    try {
      const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
      storage.setItem(REF_STORAGE_KEY, candidate);
    } catch {
      // Storage indisponível (modo privado): o fluxo segue com o valor em memória.
    }
  }
  return candidate;
}

export function clearReferralId(): void {
  if (typeof window === 'undefined') return;
  for (const kind of ['local', 'session'] as const) {
    try {
      const storage = kind === 'local' ? window.localStorage : window.sessionStorage;
      storage.removeItem(REF_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
}

/**
 * Resolve o `ref` a enviar ao Mercado Pago: prioriza a prop de estado e cai
 * para o valor persistido (útil quando o pagamento abre em outra aba).
 */
export function resolveRefForCheckout(fallback?: string | null): string | undefined {
  if (isValidReferralId(fallback)) return (fallback as string).trim();
  const stored = readReferralId();
  return stored || undefined;
}