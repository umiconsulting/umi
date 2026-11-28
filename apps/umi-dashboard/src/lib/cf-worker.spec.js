import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../../public/_worker.js';

describe('Cloudflare Pages dashboard worker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds security headers and removes wildcard CORS on HTML responses', async () => {
    const assetsFetch = vi.fn(
      async () =>
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
          },
        }),
    );

    const res = await worker.fetch(new Request('https://dashboard.umiconsulting.co/'), {
      ASSETS: { fetch: assetsFetch },
    });

    expect(res.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('permissions-policy')).toBe(
      'camera=(self), microphone=(), geolocation=()',
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('isolates staging and dev auth cookies as host-only prefixed cookies', async () => {
    for (const [origin, prefix] of [
      ['https://api-staging.umiconsulting.co', 'umi_staging_'],
      ['https://api-dev.umiconsulting.co', 'umi_dev_'],
    ]) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('{"ok":true}', {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'umi_access=tok123; Path=/; Domain=.umiconsulting.co; HttpOnly; Secure',
          },
        }),
      );

      const req = new Request('https://umi-dashboard-dev.pages.dev/api/auth/me', {
        headers: {
          Cookie: `${prefix}access=tok123; umi_access=prod_should_be_stripped; theme=dark`,
        },
      });
      const res = await worker.fetch(req, { API_ORIGIN: origin });

      const forwardedReq = fetchSpy.mock.calls[0][0];
      expect(forwardedReq.url).toBe(`${origin}/api/auth/me`);
      expect(forwardedReq.headers.get('cookie')).toBe('umi_access=tok123; theme=dark');

      const setCookie = res.headers.get('set-cookie') || '';
      expect(setCookie).toContain(`${prefix}access=tok123`);
      expect(setCookie).not.toMatch(/Domain=/i);
    }
  });
});
