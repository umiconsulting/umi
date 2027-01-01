export interface R2ObjectBodyLike {
  body: ReadableStream | ArrayBuffer | string | null;
  httpEtag?: string;
  writeHttpMetadata(headers: Headers): void;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBodyLike | null>;
}

export interface Env {
  API_ORIGIN: string;
  CASH_UI_ORIGIN: string;
  ASSETS_R2: R2Bucket;
}

const PASSKIT_ROUTE_RE = /^\/api\/[^/]+\/passes\/(apple|google)(\/|$)/;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

function buildUpstreamUrl(origin: string, url: URL): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin;
  return `${base}${url.pathname}${url.search}`;
}

async function proxyRequest(
  request: Request,
  origin: string,
  url: URL,
  setForwardedHost: boolean,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.delete('host');
  if (setForwardedHost) headers.set('x-forwarded-host', url.host);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  return fetch(buildUpstreamUrl(origin, url), {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
    redirect: 'manual',
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (PASSKIT_ROUTE_RE.test(url.pathname)) {
      return proxyRequest(request, env.API_ORIGIN, url, false);
    }
    if (url.pathname.startsWith('/logos/')) {
      const key = url.pathname.slice(1);
      const object = key ? await env.ASSETS_R2.get(key) : null;
      if (!object) return new Response('Not Found', { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set('cache-control', IMMUTABLE_CACHE);
      if (object.httpEtag) headers.set('etag', object.httpEtag);
      return new Response(object.body, { status: 200, headers });
    }
    return proxyRequest(request, env.CASH_UI_ORIGIN, url, true);
  },
};
