#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

export const DEFAULT_URLS = Object.freeze([
  'https://api.umiconsulting.co',
  'https://cash.umiconsulting.co',
  'https://www.umiconsulting.co',
]);

const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

export function parseArgs(argv) {
  const opts = {
    urls: [],
    passkitUrl: null,
    logoutUrl: null,
    sessionCookie: null,
    protectedUrl: null,
    timeoutMs: 10000,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    const readValue = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return next;
    };
    switch (arg) {
      case '--url':
        opts.urls.push(readValue());
        break;
      case '--passkit-url':
        opts.passkitUrl = readValue();
        break;
      case '--logout-url':
        opts.logoutUrl = readValue();
        break;
      case '--session-cookie':
        opts.sessionCookie = readValue();
        break;
      case '--protected-url':
        opts.protectedUrl = readValue();
        break;
      case '--timeout-ms': {
        const parsed = Number.parseInt(readValue(), 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error('--timeout-ms must be a positive integer');
        }
        opts.timeoutMs = parsed;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.urls.length === 0) {
    opts.urls = [...DEFAULT_URLS];
  }

  const logoutFlags = [opts.logoutUrl, opts.sessionCookie, opts.protectedUrl];
  const providedLogoutFlags = logoutFlags.filter(Boolean).length;
  if (providedLogoutFlags > 0 && providedLogoutFlags < 3) {
    throw new Error(
      '--logout-url, --session-cookie, and --protected-url must all be provided together',
    );
  }

  return opts;
}

function makeSignal(timeoutMs) {
  return timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

export async function checkTargetHeaders(
  url,
  { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {},
) {
  const issues = [];
  let status = null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: makeSignal(timeoutMs),
    });
    status = res.status;
    const headers = res.headers;

    const hsts = headers.get('strict-transport-security')?.trim();
    if (!hsts) issues.push('missing strict-transport-security');

    const xcto = headers.get('x-content-type-options')?.trim().toLowerCase();
    if (xcto !== 'nosniff') {
      issues.push(
        xcto ? `unexpected x-content-type-options: ${xcto}` : 'missing x-content-type-options',
      );
    }

    const xfo = headers.get('x-frame-options')?.trim();
    if (!xfo) issues.push('missing x-frame-options');

    const csp = headers.get('content-security-policy')?.trim();
    if (!csp) issues.push('missing content-security-policy');

    const acao = headers.get('access-control-allow-origin')?.trim();
    if (acao === '*') issues.push('disallowed access-control-allow-origin: *');
  } catch (err) {
    issues.push(`fetch error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    url,
    status,
    ok: issues.length === 0,
    issues,
  };
}

export async function checkPasskitNoRedirect(
  url,
  { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {},
) {
  const issues = [];
  let status = null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: makeSignal(timeoutMs),
    });
    status = res.status;
    if (REDIRECT_STATUSES.has(status)) {
      issues.push(`passkit endpoint returned redirect status ${status}`);
    }
  } catch (err) {
    issues.push(`fetch error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    url,
    status,
    ok: issues.length === 0,
    issues,
  };
}

export async function checkLogoutReplay(
  { logoutUrl, sessionCookie, protectedUrl },
  { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {},
) {
  const issues = [];
  let logoutStatus = null;
  let replayStatus = null;
  try {
    const logoutRes = await fetchImpl(logoutUrl, {
      method: 'POST',
      headers: { cookie: sessionCookie },
      redirect: 'manual',
      signal: makeSignal(timeoutMs),
    });
    logoutStatus = logoutRes.status;

    const replayRes = await fetchImpl(protectedUrl, {
      method: 'GET',
      headers: { cookie: sessionCookie },
      redirect: 'manual',
      signal: makeSignal(timeoutMs),
    });
    replayStatus = replayRes.status;

    if (replayStatus !== 401) {
      issues.push(`expected 401 on post-logout replay, got ${replayStatus}`);
    }
  } catch (err) {
    issues.push(`fetch error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    logoutUrl,
    protectedUrl,
    logoutStatus,
    replayStatus,
    ok: issues.length === 0,
    issues,
  };
}

export async function verifyEdgeSecurity(opts, { fetchImpl = globalThis.fetch } = {}) {
  const targets = [];
  for (const url of opts.urls) {
    targets.push(await checkTargetHeaders(url, { fetchImpl, timeoutMs: opts.timeoutMs }));
  }

  const passkit = opts.passkitUrl
    ? await checkPasskitNoRedirect(opts.passkitUrl, { fetchImpl, timeoutMs: opts.timeoutMs })
    : null;

  const logoutReplay = opts.logoutUrl
    ? await checkLogoutReplay(
        {
          logoutUrl: opts.logoutUrl,
          sessionCookie: opts.sessionCookie,
          protectedUrl: opts.protectedUrl,
        },
        { fetchImpl, timeoutMs: opts.timeoutMs },
      )
    : null;

  const failures = [
    ...targets
      .filter((t) => !t.ok)
      .map((t) => ({ check: 'headers', url: t.url, issues: t.issues })),
    ...(passkit && !passkit.ok
      ? [{ check: 'passkit', url: passkit.url, issues: passkit.issues }]
      : []),
    ...(logoutReplay && !logoutReplay.ok
      ? [{ check: 'logoutReplay', url: logoutReplay.protectedUrl, issues: logoutReplay.issues }]
      : []),
  ];

  return {
    ok: failures.length === 0,
    targets,
    ...(passkit ? { passkit } : {}),
    ...(logoutReplay ? { logoutReplay } : {}),
    failures,
  };
}

function usage() {
  return [
    'Usage: verify-edge-security.mjs [--url <url>]... [--passkit-url <url>] [--logout-url <url> --session-cookie <cookie> --protected-url <url>] [--timeout-ms <ms>]',
    `Default URLs: ${DEFAULT_URLS.join(', ')}`,
  ].join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const report = await verifyEdgeSecurity(opts);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
