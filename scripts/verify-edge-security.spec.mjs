import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_URLS, parseArgs, verifyEdgeSecurity } from './verify-edge-security.mjs';

function makeSecureHeaders(overrides = {}) {
  const headers = new Headers({
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'",
    ...overrides,
  });
  return headers;
}

test('parseArgs applies defaults, supports repeated --url, and validates logout replay flags', () => {
  const defaults = parseArgs([]);
  assert.deepEqual(defaults.urls, [...DEFAULT_URLS]);
  assert.equal(defaults.passkitUrl, null);
  assert.equal(defaults.logoutUrl, null);

  const custom = parseArgs([
    '--url',
    'https://a.example',
    '--url',
    'https://b.example',
    '--passkit-url',
    'https://a.example/api/v1/passes/apple/v1/passes/type/serial',
    '--logout-url',
    'https://a.example/api/auth/logout',
    '--session-cookie',
    '__Host-umi_sid=tok',
    '--protected-url',
    'https://a.example/api/auth/me',
  ]);
  assert.deepEqual(custom.urls, ['https://a.example', 'https://b.example']);
  assert.equal(custom.passkitUrl, 'https://a.example/api/v1/passes/apple/v1/passes/type/serial');
  assert.equal(custom.logoutUrl, 'https://a.example/api/auth/logout');

  assert.throws(
    () => parseArgs(['--logout-url', 'https://a.example/logout']),
    /must all be provided together/,
  );
  assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
});

test('verifyEdgeSecurity passes when headers, PassKit, and logout replay all satisfy policy', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      cookie: new Headers(init.headers).get('cookie'),
      redirect: init.redirect,
    });
    if (url.endsWith('/passes/apple')) return new Response('pkpass', { status: 200 });
    if (url.endsWith('/logout')) return new Response(null, { status: 204 });
    if (url.endsWith('/me')) return new Response('unauthorized', { status: 401 });
    return new Response('ok', { status: 200, headers: makeSecureHeaders() });
  };

  const report = await verifyEdgeSecurity(
    {
      urls: ['https://api.example', 'https://cash.example'],
      passkitUrl: 'https://cash.example/api/v1/passes/apple',
      logoutUrl: 'https://cash.example/logout',
      sessionCookie: '__Host-umi_sid=secret-cookie-value',
      protectedUrl: 'https://cash.example/me',
      timeoutMs: 5000,
    },
    { fetchImpl: mockFetch },
  );

  assert.equal(report.ok, true);
  assert.deepEqual(report.failures, []);
  assert.equal(report.passkit.status, 200);
  assert.equal(report.logoutReplay.logoutStatus, 204);
  assert.equal(report.logoutReplay.replayStatus, 401);
  assert.equal(JSON.stringify(report).includes('secret-cookie-value'), false);

  const logoutCall = calls.find((c) => c.url.endsWith('/logout'));
  const replayCall = calls.find((c) => c.url.endsWith('/me'));
  assert.equal(logoutCall.method, 'POST');
  assert.equal(logoutCall.cookie, '__Host-umi_sid=secret-cookie-value');
  assert.equal(replayCall.method, 'GET');
  assert.equal(replayCall.cookie, '__Host-umi_sid=secret-cookie-value');
  assert.ok(calls.every((c) => c.redirect === 'manual'));
});

test('verifyEdgeSecurity reports missing security headers and ACAO wildcard', async () => {
  const mockFetch = async (url) => {
    if (url === 'https://missing.example') {
      return new Response('ok', {
        status: 200,
        headers: new Headers({ 'x-content-type-options': 'sniff' }),
      });
    }
    return new Response('ok', {
      status: 200,
      headers: makeSecureHeaders({ 'access-control-allow-origin': '*' }),
    });
  };

  const report = await verifyEdgeSecurity(
    { urls: ['https://missing.example', 'https://wildcard.example'], timeoutMs: 5000 },
    { fetchImpl: mockFetch },
  );

  assert.equal(report.ok, false);
  assert.equal(report.failures.length, 2);
  assert.deepEqual(report.targets[0].issues, [
    'missing strict-transport-security',
    'unexpected x-content-type-options: sniff',
    'missing x-frame-options',
    'missing content-security-policy',
  ]);
  assert.deepEqual(report.targets[1].issues, ['disallowed access-control-allow-origin: *']);
});

test('verifyEdgeSecurity fails when PassKit returns 301/302/307/308 redirect', async () => {
  for (const status of [301, 302, 307, 308]) {
    const mockFetch = async (url) => {
      if (url.includes('/passes/')) {
        return new Response(null, { status, headers: { location: 'https://other.example' } });
      }
      return new Response('ok', { status: 200, headers: makeSecureHeaders() });
    };

    const report = await verifyEdgeSecurity(
      {
        urls: ['https://cash.example'],
        passkitUrl: 'https://cash.example/api/v1/passes/apple/v1/devices',
        timeoutMs: 5000,
      },
      { fetchImpl: mockFetch },
    );

    assert.equal(report.ok, false);
    assert.equal(report.passkit.ok, false);
    assert.equal(report.passkit.status, status);
    assert.match(report.passkit.issues[0], new RegExp(String(status)));
  }
});

test('verifyEdgeSecurity fails when post-logout replay returns 200 instead of 401', async () => {
  const mockFetch = async (url) => {
    if (url.endsWith('/logout')) return new Response(null, { status: 200 });
    if (url.endsWith('/me')) return new Response('{"user":"still-in"}', { status: 200 });
    return new Response('ok', { status: 200, headers: makeSecureHeaders() });
  };

  const report = await verifyEdgeSecurity(
    {
      urls: ['https://cash.example'],
      logoutUrl: 'https://cash.example/logout',
      sessionCookie: '__Host-umi_sid=stale',
      protectedUrl: 'https://cash.example/me',
      timeoutMs: 5000,
    },
    { fetchImpl: mockFetch },
  );

  assert.equal(report.ok, false);
  assert.equal(report.logoutReplay.ok, false);
  assert.equal(report.logoutReplay.replayStatus, 200);
  assert.match(report.logoutReplay.issues[0], /expected 401.*got 200/);
});
