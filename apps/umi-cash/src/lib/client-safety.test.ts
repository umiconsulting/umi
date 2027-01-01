import { describe, expect, it, vi } from 'vitest';
import {
  extractApiError,
  safeStorageGet,
  safeStorageRemove,
  safeStorageSet,
} from './client-safety';

describe('extractApiError', () => {
  it('returns plain string error values unchanged', () => {
    expect(
      extractApiError({ error: 'Este teléfono ya está registrado' }, 'Error al registrarse'),
    ).toBe('Este teléfono ya está registrado');
  });

  it('never returns an object for umi-api AllExceptionsFilter envelopes', () => {
    const payload = {
      statusCode: 409,
      error: {
        code: 'CONFLICT',
        message: 'Conflict',
        retryable: false,
        correlationId: '51851189-ac62-4723-9a89-8bde41fdf764',
      },
      requestId: '51851189-ac62-4723-9a89-8bde41fdf764',
    };
    const result = extractApiError(payload, 'Error al registrarse');
    expect(typeof result).toBe('string');
    expect(result).toBe('Error al registrarse');
  });

  it('extracts descriptive message strings from nested error objects', () => {
    const payload = {
      statusCode: 400,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Número de teléfono no válido',
        retryable: false,
      },
    };
    expect(extractApiError(payload, 'Error al registrarse')).toBe('Número de teléfono no válido');
  });

  it('falls back cleanly for null, empty, or unexpected shapes', () => {
    expect(extractApiError(null, 'Fallback')).toBe('Fallback');
    expect(extractApiError({}, 'Fallback')).toBe('Fallback');
    expect(extractApiError({ error: { code: 'UNKNOWN' } }, 'Fallback')).toBe('Fallback');
    expect(extractApiError({ message: 'Mensaje directo' }, 'Fallback')).toBe('Mensaje directo');
  });
});

describe('safeStorage helpers', () => {
  it('swallows SecurityError when browser blocks storage (Brave Shields / Safari strict mode)', () => {
    const blocked = {
      getItem: vi.fn(() => {
        throw new DOMException('Blocked', 'SecurityError');
      }),
      setItem: vi.fn(() => {
        throw new DOMException('Blocked', 'SecurityError');
      }),
      removeItem: vi.fn(() => {
        throw new DOMException('Blocked', 'SecurityError');
      }),
    };

    expect(safeStorageGet('accessToken', blocked)).toBeNull();
    expect(() => safeStorageSet('accessToken', 'tok', blocked)).not.toThrow();
    expect(() => safeStorageRemove('accessToken', blocked)).not.toThrow();
  });

  it('reads, writes, and removes keys when storage is available', () => {
    const store = new Map<string, string>();
    const backing = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    safeStorageSet('accessToken', 'abc', backing);
    expect(safeStorageGet('accessToken', backing)).toBe('abc');
    safeStorageRemove('accessToken', backing);
    expect(safeStorageGet('accessToken', backing)).toBeNull();
  });
});
