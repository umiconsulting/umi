import { describe, expect, test } from '@jest/globals';
import { extractContactError } from '../ContactSection';

const FALLBACK = 'No pudimos enviar tu solicitud. Inténtalo de nuevo.';

describe('extractContactError', () => {
  test('returns string result.error trimmed', () => {
    expect(extractContactError({ error: '  Correo inválido.  ' }, FALLBACK)).toBe(
      'Correo inválido.',
    );
  });

  test('returns result.error.message for structured error objects', () => {
    expect(
      extractContactError(
        { error: { code: 'VALIDATION_ERROR', message: 'Revisa los campos obligatorios.' } },
        FALLBACK,
      ),
    ).toBe('Revisa los campos obligatorios.');
  });

  test('unwraps nested error strings and nested error.message objects', () => {
    expect(
      extractContactError({ error: { code: 'UPSTREAM', error: 'Servicio ocupado.' } }, FALLBACK),
    ).toBe('Servicio ocupado.');
    expect(
      extractContactError(
        { error: { error: { message: 'Error anidado de validación.' } } },
        FALLBACK,
      ),
    ).toBe('Error anidado de validación.');
  });

  test('falls back to top-level result.message when result.error has no usable message', () => {
    expect(extractContactError({ message: 'Demasiados intentos.' }, FALLBACK)).toBe(
      'Demasiados intentos.',
    );
    expect(
      extractContactError(
        { error: { code: 'BAD_REQUEST' }, message: 'Solicitud inválida.' },
        FALLBACK,
      ),
    ).toBe('Solicitud inválida.');
  });

  test('falls back cleanly for null, undefined, primitives, empty objects, and arrays', () => {
    const cases: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      'raw error text',
      0,
      42,
      false,
      [],
      ['error in array'],
      {},
      { error: null },
      { error: '' },
      { error: '   ' },
      { error: [] },
      { error: {} },
      { error: { code: 'EMPTY' } },
      { error: { message: '' } },
      { error: { message: {} } },
      { error: { message: ['a', 'b'] } },
      { message: '' },
      { message: {} },
      { message: ['a', 'b'] },
    ];

    for (const input of cases) {
      expect(extractContactError(input, FALLBACK)).toBe(FALLBACK);
    }
  });

  test('handles circular nested error objects without throwing', () => {
    const circular: Record<string, unknown> = { code: 'LOOP' };
    circular.error = circular;

    expect(extractContactError({ error: circular }, FALLBACK)).toBe(FALLBACK);
  });

  test('never returns "[object Object]" even if present in payload or fallback', () => {
    expect(extractContactError({ error: '[object Object]' }, FALLBACK)).toBe(FALLBACK);
    expect(extractContactError({ error: 'Detalle: [object Object]' }, FALLBACK)).toBe(FALLBACK);
    expect(extractContactError({ error: { message: '[object Object]' } }, FALLBACK)).toBe(FALLBACK);
    expect(extractContactError({ message: '[object Object]' }, FALLBACK)).toBe(FALLBACK);
    expect(extractContactError({}, '[object Object]')).toBe(FALLBACK);
    expect(extractContactError({}, '[object Object]')).not.toContain('[object Object]');
  });
});
