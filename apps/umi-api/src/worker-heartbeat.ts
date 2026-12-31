import { writeFileSync } from 'node:fs';

export const DEFAULT_HEARTBEAT_PATH = '/tmp/umi-worker-heartbeat';
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_PING_INTERVAL_MS = 60_000;

export interface WorkerHeartbeatDeps {
  checkDb: () => Promise<boolean>;
  checkRedis: () => Promise<boolean>;
  heartbeatPath?: string;
  intervalMs?: number;
  pingUrl?: string;
  pingIntervalMs?: number;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  onError?: (err: unknown) => void;
}

export interface WorkerHeartbeatHandle {
  stop: () => void;
}

async function safeCheck(
  check: () => Promise<boolean>,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  try {
    return (await check()) === true;
  } catch (err) {
    onError?.(err);
    return false;
  }
}

/**
 * Periodically verifies BOTH Postgres and Redis before refreshing the worker
 * heartbeat file with the current Unix epoch (seconds). Optionally sends a
 * rate-limited dead-man's-switch GET ping to `HEALTHCHECKS_PING_URL` when healthy.
 */
export function startWorkerHeartbeat(deps: WorkerHeartbeatDeps): WorkerHeartbeatHandle {
  const heartbeatPath = deps.heartbeatPath ?? DEFAULT_HEARTBEAT_PATH;
  const intervalMs = deps.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const nowMs = deps.nowMs ?? Date.now;

  let stopped = false;
  let inFlight = false;
  let lastPingAtMs: number | null = null;

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const [dbOk, redisOk] = await Promise.all([
        safeCheck(deps.checkDb, deps.onError),
        safeCheck(deps.checkRedis, deps.onError),
      ]);
      if (stopped || !dbOk || !redisOk) return;

      const now = nowMs();
      try {
        writeFileSync(heartbeatPath, String(Math.floor(now / 1000)), { mode: 0o600 });
      } catch (err) {
        deps.onError?.(err);
        return;
      }

      if (deps.pingUrl && (lastPingAtMs === null || now - lastPingAtMs >= pingIntervalMs)) {
        lastPingAtMs = now;
        void Promise.resolve()
          .then(() => fetchFn(deps.pingUrl!, { method: 'GET' }))
          .catch((err: unknown) => {
            deps.onError?.(err);
          });
      }
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
