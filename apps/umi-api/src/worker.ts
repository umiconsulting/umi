import 'reflect-metadata';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { writeFileSync } from 'node:fs';
import { QUEUES } from './jobs/queues';
import { type AppConfig, validateConfig } from './shared/config/config.schema';
import { PgService } from './shared/database/pg.service';
import { JsonLogger } from './shared/logging/json.logger';
import { redactLogString } from './shared/operations/redaction';
import { startWorkerHeartbeat } from './worker-heartbeat';
import { WorkerModule } from './worker.module';

/**
 * Worker process. No HTTP listener — a Nest application context that runs the
 * BullMQ processors and the repeatable-job scheduler. Same codebase as the web
 * process; only the bootstrap differs. Slow work (AI turns, embeddings,
 * outbound sends, cash crons) lives here so it can never block ingress.
 */
async function bootstrap(): Promise<void> {
  const bootConfig = validateConfig(process.env);
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: new JsonLogger({
      service: 'umi-worker',
      environment: bootConfig.UMI_ENVIRONMENT,
      release: bootConfig.RELEASE_VERSION ?? 'development',
    }),
  });
  app.enableShutdownHooks();

  const pg = app.get(PgService);
  const systemQueue = app.get<Queue>(getQueueToken(QUEUES.system));
  const config = app.get<ConfigService<AppConfig, true>>(ConfigService);
  const heartbeat = startWorkerHeartbeat({
    checkDb: () => pg.healthCheck(),
    checkRedis: async () => {
      const client = (await systemQueue.waitUntilReady()) as unknown as {
        ping(): Promise<string>;
      };
      return (await client.ping()) === 'PONG';
    },
    pingUrl: config.get('HEALTHCHECKS_PING_URL', { infer: true }),
    onError: (err) => {
      const raw = err instanceof Error ? err.message : String(err);
      Logger.warn(`worker heartbeat check failed: ${redactLogString(raw)}`, 'WorkerHeartbeat');
    },
  });

  const stopHeartbeat = () => heartbeat.stop();
  process.once('SIGINT', stopHeartbeat);
  process.once('SIGTERM', stopHeartbeat);
  const originalClose = app.close.bind(app);
  app.close = async (...args) => {
    stopHeartbeat();
    return originalClose(...args);
  };

  writeFileSync(
    '/tmp/umi-worker-ready',
    JSON.stringify({
      service: 'umi-worker',
      environment: bootConfig.UMI_ENVIRONMENT,
      release: bootConfig.RELEASE_VERSION ?? 'development',
      gitCommit: bootConfig.RELEASE_GIT_COMMIT ?? 'unavailable',
      readyAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  Logger.log('umi-worker started — BullMQ processors online', 'Worker');
}

bootstrap().catch((err) => {
  Logger.error(
    'Failed to start umi-worker',
    err instanceof Error ? err.stack : String(err),
    'Worker',
  );
  process.exit(1);
});
