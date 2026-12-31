import type { LoggerService } from '@nestjs/common';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { redactLogString, redactTelemetry } from '../operations/redaction';

export interface LoggerIdentity {
  service: string;
  environment: string;
  release: string;
}

export class JsonLogger implements LoggerService {
  constructor(private readonly identity: LoggerIdentity) {}

  log(message: unknown, context?: string): void {
    this.write('info', message, context);
  }

  warn(message: unknown, context?: string): void {
    this.write('warn', message, context);
  }

  error(message: unknown, traceStr?: string, context?: string): void {
    this.write('error', message, context, traceStr);
  }

  debug(message: unknown, context?: string): void {
    this.write('debug', message, context);
  }

  verbose(message: unknown, context?: string): void {
    this.write('debug', message, context);
  }

  fatal(message: unknown, context?: string): void {
    this.write('fatal', message, context);
  }

  private write(severity: string, message: unknown, context?: string, traceStr?: string): void {
    const safeMessage =
      typeof message === 'string' ? redactLogString(message) : redactTelemetry(message);
    const spanContext = trace.getActiveSpan()?.spanContext();
    const traceFields =
      spanContext && isSpanContextValid(spanContext)
        ? { trace_id: spanContext.traceId, span_id: spanContext.spanId }
        : {};
    process.stdout.write(
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        ...this.identity,
        severity,
        message: safeMessage,
        ...traceFields,
        ...(traceStr ? { stack: redactLogString(traceStr) } : {}),
        ...(context ? { category: context } : {}),
      })}\n`,
    );
  }
}
