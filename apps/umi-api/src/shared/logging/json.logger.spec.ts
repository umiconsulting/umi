import { trace, type Span } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLogger } from './json.logger';

const identity = {
  service: 'umi-api',
  environment: 'test',
  release: '0.1.0',
};

describe('JsonLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureStdout(): { lines: () => Record<string, unknown>[] } {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    return {
      lines: () =>
        chunks
          .join('')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    };
  }

  it('injects trace_id and span_id when an active valid span exists', () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    const spanId = '0123456789abcdef';
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
      spanContext: () => ({ traceId, spanId, traceFlags: 1 }),
    } as unknown as Span);
    const out = captureStdout();

    new JsonLogger(identity).log('hello world', 'TestCtx');

    const [entry] = out.lines();
    expect(entry).toMatchObject({
      service: 'umi-api',
      environment: 'test',
      release: '0.1.0',
      severity: 'info',
      message: 'hello world',
      category: 'TestCtx',
      trace_id: traceId,
      span_id: spanId,
    });
  });

  it('omits trace_id and span_id when span context is absent or all-zero', () => {
    const out = captureStdout();
    const logger = new JsonLogger(identity);

    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
    logger.warn('no span');

    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({
      spanContext: () => ({
        traceId: '00000000000000000000000000000000',
        spanId: '0000000000000000',
        traceFlags: 0,
      }),
    } as unknown as Span);
    logger.warn('zero span');

    const [first, second] = out.lines();
    expect(first).not.toHaveProperty('trace_id');
    expect(first).not.toHaveProperty('span_id');
    expect(second).not.toHaveProperty('trace_id');
    expect(second).not.toHaveProperty('span_id');
  });

  it('includes a redacted stack on error when traceStr is provided', () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
    const out = captureStdout();

    new JsonLogger(identity).error(
      'boom',
      'Error: failed connecting to postgres://user:supersecret@db:5432/app\n    at foo.ts:1:1',
      'Db',
    );

    const [entry] = out.lines();
    expect(entry).toMatchObject({
      severity: 'error',
      message: 'boom',
      category: 'Db',
    });
    expect(entry.stack).toContain('postgres://user:[REDACTED]@db:5432/app');
    expect(String(entry.stack)).not.toContain('supersecret');
  });

  it('omits stack on error when traceStr is omitted', () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined);
    const out = captureStdout();

    new JsonLogger(identity).error('boom', undefined, 'Db');

    const [entry] = out.lines();
    expect(entry).not.toHaveProperty('stack');
  });
});
