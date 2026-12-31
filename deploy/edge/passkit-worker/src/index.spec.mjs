import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './index.ts';

function createEnv(r2Objects = new Map()) {
  return {
    API_ORIGIN: 'https://api-origin.internal',
    CASH_UI_ORIGIN: 'https://cash-origin.internal/',
    ASSETS_R2: {
      async get(key) {
        return r2Objects.get(key) ?? null;
      },
    },
  };
}

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

test('Route 1 proxies PassKit POST/DELETE/GET transparently with Authorization, If-Modified-Since, Content-Type, body, query, and no redirects', async () => {
  const seen = [];
  await withMockFetch(
    async (url, init) => {
      seen.push({
        url: String(url),
        method: init.method,
        headers: new Headers(init.headers),
        body: init.body ? new TextDecoder().decode(init.body) : null,
        redirect: init.redirect,
      });
      return new Response('ok', { status: init.method === 'POST' ? 201 : 200 });
    },
    async () => {
      const env = createEnv();

      const postReq = new Request(
        'https://cash.umiconsulting.co/api/v1/passes/apple/v1/devices/dev1/registrations/pass.co.umi/serial1?ts=123',
        {
          method: 'POST',
          headers: {
            authorization: 'ApplePass secret-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ pushToken: 'abc' }),
        },
      );
      const postRes = await worker.fetch(postReq, env);
      assert.equal(postRes.status, 201);

      const getReq = new Request(
        'https://cash.umiconsulting.co/api/v1/passes/apple/v1/passes/pass.co.umi/serial1?v=2',
        {
          method: 'GET',
          headers: {
            authorization: 'ApplePass secret-token',
            'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT',
          },
        },
      );
      const getRes = await worker.fetch(getReq, env);
      assert.equal(getRes.status, 200);

      const deleteReq = new Request(
        'https://cash.umiconsulting.co/api/v1/passes/google/registrations/reg1',
        {
          method: 'DELETE',
          headers: { authorization: 'ApplePass delete-token' },
        },
      );
      const deleteRes = await worker.fetch(deleteReq, env);
      assert.equal(deleteRes.status, 200);
    },
  );

  assert.equal(seen.length, 3);
  assert.equal(
    seen[0].url,
    'https://api-origin.internal/api/v1/passes/apple/v1/devices/dev1/registrations/pass.co.umi/serial1?ts=123',
  );
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers.get('authorization'), 'ApplePass secret-token');
  assert.equal(seen[0].headers.get('content-type'), 'application/json');
  assert.equal(seen[0].body, '{"pushToken":"abc"}');
  assert.equal(seen[0].redirect, 'manual');

  assert.equal(
    seen[1].url,
    'https://api-origin.internal/api/v1/passes/apple/v1/passes/pass.co.umi/serial1?v=2',
  );
  assert.equal(seen[1].method, 'GET');
  assert.equal(seen[1].headers.get('authorization'), 'ApplePass secret-token');
  assert.equal(seen[1].headers.get('if-modified-since'), 'Wed, 21 Oct 2015 07:28:00 GMT');
  assert.equal(seen[1].body, null);
  assert.equal(seen[1].redirect, 'manual');

  assert.equal(seen[2].url, 'https://api-origin.internal/api/v1/passes/google/registrations/reg1');
  assert.equal(seen[2].method, 'DELETE');
  assert.equal(seen[2].headers.get('authorization'), 'ApplePass delete-token');
  assert.equal(seen[2].redirect, 'manual');
});

test('Route 1 uses redirect: manual and returns upstream responses transparently without synthesizing redirects', async () => {
  const seen = [];
  await withMockFetch(
    async (_url, init) => {
      seen.push(init.redirect);
      return new Response('direct pass bytes', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.pkpass' },
      });
    },
    async () => {
      const req = new Request('https://cash.umiconsulting.co/api/v2/passes/apple', {
        method: 'GET',
      });
      const res = await worker.fetch(req, createEnv());
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('location'), null);
      assert.equal(await res.text(), 'direct pass bytes');
    },
  );
  assert.deepEqual(seen, ['manual']);

  // Ensure trailing-slash-free PassKit path matches Route 1 and forwards upstream 302 untouched
  await withMockFetch(
    async (url, init) => {
      assert.equal(String(url), 'https://api-origin.internal/api/tenant/passes/google');
      assert.equal(init.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://pay.google.com/save' },
      });
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://cash.umiconsulting.co/api/tenant/passes/google'),
        createEnv(),
      );
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), 'https://pay.google.com/save');
    },
  );
});

test('Route 2 serves R2 logos with metadata and immutable cache header, returning 404 on miss', async () => {
  const r2 = new Map([
    [
      'logos/elgranribera-icon@2x.png',
      {
        body: new Uint8Array([137, 80, 78, 71]),
        httpEtag: '"etag-123"',
        writeHttpMetadata(headers) {
          headers.set('content-type', 'image/png');
        },
      },
    ],
  ]);
  const env = createEnv(r2);

  const hit = await worker.fetch(
    new Request('https://cash.umiconsulting.co/logos/elgranribera-icon@2x.png'),
    env,
  );
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('content-type'), 'image/png');
  assert.equal(hit.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(hit.headers.get('etag'), '"etag-123"');
  assert.deepEqual(new Uint8Array(await hit.arrayBuffer()), new Uint8Array([137, 80, 78, 71]));

  const miss = await worker.fetch(
    new Request('https://cash.umiconsulting.co/logos/missing.png'),
    env,
  );
  assert.equal(miss.status, 404);
});

test('Route 3 proxies catch-all UI routes with X-Forwarded-Host, cookies, Set-Cookie, and redirect: manual', async () => {
  let seen;
  await withMockFetch(
    async (url, init) => {
      seen = {
        url: String(url),
        method: init.method,
        headers: new Headers(init.headers),
        redirect: init.redirect,
      };
      const headers = new Headers({ 'content-type': 'text/html' });
      headers.append(
        'set-cookie',
        '__Host-umi_sid=next-session; Path=/; HttpOnly; Secure; SameSite=Lax',
      );
      headers.append('set-cookie', 'umi_theme=light; Path=/');
      return new Response('<html></html>', { status: 200, headers });
    },
    async () => {
      const req = new Request('https://cash.umiconsulting.co/dashboard?tab=cards', {
        method: 'GET',
        headers: {
          cookie: '__Host-umi_sid=abc123',
        },
      });
      const res = await worker.fetch(req, createEnv());
      assert.equal(res.status, 200);
      assert.deepEqual(res.headers.getSetCookie(), [
        '__Host-umi_sid=next-session; Path=/; HttpOnly; Secure; SameSite=Lax',
        'umi_theme=light; Path=/',
      ]);
    },
  );

  assert.equal(seen.url, 'https://cash-origin.internal/dashboard?tab=cards');
  assert.equal(seen.method, 'GET');
  assert.equal(seen.headers.get('x-forwarded-host'), 'cash.umiconsulting.co');
  assert.equal(seen.headers.get('cookie'), '__Host-umi_sid=abc123');
  assert.equal(seen.redirect, 'manual');
});
