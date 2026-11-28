const GENERIC_HTTP_MESSAGES = new Set([
  'bad request',
  'conflict',
  'forbidden',
  'internal server error',
  'not found',
  'too many requests',
  'unauthorized',
]);

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function usableMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (GENERIC_HTTP_MESSAGES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

/**
 * Extracts a render-safe error string from either legacy umi-cash responses
 * (`{ error: "string" }`) or umi-api AllExceptionsFilter envelopes
 * (`{ statusCode, error: { code, message, retryable, correlationId } }`).
 *
 * Guarantees a plain string so React never crashes with Minified React error #31.
 */
export function extractApiError(payload: unknown, fallback: string): string {
  if (typeof payload === 'string') return usableMessage(payload) ?? fallback;
  if (!payload || typeof payload !== 'object') return fallback;

  const record = payload as { error?: unknown; message?: unknown };
  const directError = usableMessage(record.error);
  if (directError) return directError;

  if (record.error && typeof record.error === 'object') {
    const nested = record.error as { message?: unknown };
    const nestedMessage = usableMessage(nested.message);
    if (nestedMessage) return nestedMessage;
  }

  const directMessage = usableMessage(record.message);
  if (directMessage) return directMessage;

  return fallback;
}

export function safeStorageGet(key: string, storage?: StorageLike | null): string | null {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    return target ? target.getItem(key) : null;
  } catch {
    return null;
  }
}

export function safeStorageSet(key: string, value: string, storage?: StorageLike | null): void {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    target?.setItem(key, value);
  } catch {
    // Ignore SecurityError / QuotaExceededError (e.g. Brave Shields or strict private browsing).
  }
}

export function safeStorageRemove(key: string, storage?: StorageLike | null): void {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    target?.removeItem(key);
  } catch {
    // Ignore SecurityError when storage is blocked.
  }
}
