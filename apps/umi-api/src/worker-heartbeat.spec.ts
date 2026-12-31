import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWorkerHeartbeat } from './worker-heartbeat';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('startWorkerHeartbeat', () => {
  let tmpDir: string;
  let heartbeatPath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T18:00:00.000Z'));
    tmpDir = mkdtempSync(join(process.cwd(), '.tmp-worker-heartbeat-'));
    heartbeatPath = join(tmpDir, 'heartbeat');
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes Unix epoch seconds (0o600) immediately at boot when DB and Redis are healthy', async () => {
    const handle = startWorkerHeartbeat({
      heartbeatPath,
      checkDb: vi.fn().mockResolvedValue(true),
      checkRedis: vi.fn().mockResolvedValue(true),
    });
    await flushMicrotasks();

    const expectedEpoch = String(Math.floor(Date.now() / 1000));
    expect(readFileSync(heartbeatPath, 'utf8')).toBe(expectedEpoch);
    expect(statSync(heartbeatPath).mode & 0o777).toBe(0o600);

    handle.stop();
  });

  it('does not write the heartbeat when DB or Redis is unhealthy or throws', async () => {
    const onError = vi.fn();
    const handle = startWorkerHeartbeat({
      heartbeatPath,
      checkDb: vi.fn().mockResolvedValue(false),
      checkRedis: vi.fn().mockResolvedValue(true),
      onError,
    });
    await flushMicrotasks();
    expect(existsSync(heartbeatPath)).toBe(false);
    handle.stop();

    const handle2 = startWorkerHeartbeat({
      heartbeatPath,
      checkDb: vi.fn().mockResolvedValue(true),
      checkRedis: vi.fn().mockRejectedValue(new Error('redis down')),
      onError,
    });
    await flushMicrotasks();
    expect(existsSync(heartbeatPath)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    handle2.stop();
  });

  it('ticks every 15s and pings HEALTHCHECKS_PING_URL at most every 60s without crashing on ping failure', async () => {
    const checkDb = vi.fn().mockResolvedValue(true);
    const checkRedis = vi.fn().mockResolvedValue(true);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue(new Response('ok'));
    const onError = vi.fn();

    const handle = startWorkerHeartbeat({
      heartbeatPath,
      checkDb,
      checkRedis,
      pingUrl: 'https://hc-ping.example/uuid',
      fetchFn,
      onError,
    });

    await flushMicrotasks();
    expect(checkDb).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('https://hc-ping.example/uuid', { method: 'GET' });
    expect(onError).toHaveBeenCalledTimes(1);

    // +15s, +30s, +45s: heartbeat updates, ping does not fire again yet.
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      await flushMicrotasks();
    }
    expect(checkDb).toHaveBeenCalledTimes(4);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // +60s: ping fires again and heartbeat reflects latest epoch.
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(checkDb).toHaveBeenCalledTimes(5);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(readFileSync(heartbeatPath, 'utf8')).toBe(String(Math.floor(Date.now() / 1000)));

    // After stop(), no further ticks occur.
    handle.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(checkDb).toHaveBeenCalledTimes(5);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('does not ping when unhealthy', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const handle = startWorkerHeartbeat({
      heartbeatPath,
      checkDb: vi.fn().mockResolvedValue(true),
      checkRedis: vi.fn().mockResolvedValue(false),
      pingUrl: 'https://hc-ping.example/uuid',
      fetchFn,
    });

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();

    expect(fetchFn).not.toHaveBeenCalled();
    expect(existsSync(heartbeatPath)).toBe(false);
    handle.stop();
  });
});
