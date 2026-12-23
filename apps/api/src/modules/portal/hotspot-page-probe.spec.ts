import { HttpHotspotPageProbe } from './hotspot-page-probe';

/**
 * Contract tests for the SaaS-side three-evidence probe.
 *
 * These encode the remediation requirements:
 *   - three INDEPENDENT exchanges (direct, random-path redirect, rendered);
 *   - a direct 200 proves serving ONLY — the headline PASS never implies an
 *     interception or a rendered form;
 *   - an arbitrary 302 (wrong host / wrong path) is never a captive pass;
 *   - missing dns-name degrades the redirect judgement to NOT_TESTED;
 *   - ECONNREFUSED is a FAIL for serving, while a transport timeout is
 *     NOT_TESTED (unknown ≠ broken);
 *   - every detail carries the SaaS-vantage caveat (a SaaS PASS is never
 *     presented as client-side proof);
 *   - the probe never throws — it only labels stages.
 *
 * `global.fetch` is stubbed: no test touches the network.
 */

type FetchCall = { url: string; init?: RequestInit };

interface StubExchange {
  status?: number;
  location?: string;
  body?: string;
  error?: unknown;
}

function makeFetch(routes: (url: string) => StubExchange | undefined) {
  const calls: FetchCall[] = [];
  const fetchImpl = jest.fn(async (url: any, init?: any) => {
    const target = String(url);
    calls.push({ url: target, init });
    const route = routes(target);
    if (!route) throw new Error(`unexpected fetch: ${target}`);
    if (route.error) throw route.error;
    const headers = new Headers();
    if (route.location) headers.set('location', route.location);
    return {
      status: route.status ?? 200,
      headers,
      text: async () => route.body ?? '',
    } as unknown as Response;
  });
  return { fetchImpl, calls };
}

const LOGIN_BODY = '<html><form name="username"><input name="password"></form></html>';
const WRONG_BODY = '<html><body>plain file</body></html>';

describe('HttpHotspotPageProbe', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('returns NOT_TESTED for every stage when there is no address to probe', async () => {
    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '', hotspotAddress: null });

    expect(res.status).toBe('NOT_TESTED');
    expect(res.vantage).toBe('saas');
    expect(res.evidence.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(res.evidence.loginPageRendered.status).toBe('NOT_TESTED');
    expect(res.detail).toContain('لا يوجد عنوان');
  });

  it('proves THREE independent facts when everything works', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes('sudafi-captive-check')) {
        return { status: 302, location: 'http://login.sudafi.net/login.html?probe=1' };
      }
      if (url.includes('login.sudafi.net')) return { status: 200, body: LOGIN_BODY };
      if (url.endsWith('/login.html')) return { status: 200, body: LOGIN_BODY };
      return undefined;
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', hotspotAddress: '10.5.50.1', dnsName: 'login.sudafi.net' });

    expect(res.status).toBe('PASS');
    expect(res.url).toBe('http://10.5.50.1/login.html');
    expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
    expect(res.evidence.captiveRedirect.status).toBe('PASS');
    expect(res.evidence.loginPageRendered.status).toBe('PASS');
    expect(res.vantage).toBe('saas');
    // Exactly three exchange URLs: direct, random probe path, rendered.
    expect(calls).toHaveLength(3);
    expect(calls[1].url).toContain('sudafi-captive-check-');
    expect(calls[1].url.startsWith('http://10.5.50.1/')).toBe(true);
    // The SaaS caveat is appended to the headline detail.
    expect(res.detail).toContain('فحص من خادم السaaS');
    expect(res.detail).toContain('لا يُثبت وصول جهاز');
  });

  it('headline PASS proves serving ONLY: no interception → redirect FAIL', async () => {
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('sudafi-captive-check')) return { status: 200, body: WRONG_BODY };
      return { status: 200, body: LOGIN_BODY };
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', dnsName: 'login.sudafi.net' });

    expect(res.status).toBe('PASS'); // serving…
    expect(res.evidence.captiveRedirect.status).toBe('FAIL'); // …but NO interception
    expect(res.evidence.loginPageRendered.status).toBe('PASS');
  });

  it('an arbitrary 302 to the WRONG host is never a captive pass', async () => {
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('sudafi-captive-check')) {
        return { status: 302, location: 'http://evil.example.net/login.html' };
      }
      if (url.includes('evil.example.net')) return { status: 200, body: LOGIN_BODY };
      return { status: 200, body: LOGIN_BODY };
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', dnsName: 'login.sudafi.net' });

    expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
    expect(res.evidence.captiveRedirect.status).toBe('FAIL');
    expect(res.evidence.captiveRedirect.detail).toContain('البوابة المُهيّأة');
  });

  it('without a dns-name the redirect judgement is NOT_TESTED, never a pass', async () => {
    const { fetchImpl } = makeFetch((url) => {
      if (url.includes('sudafi-captive-check')) {
        return { status: 302, location: 'http://somewhere.example/login.html' };
      }
      return { status: 200, body: LOGIN_BODY };
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', dnsName: null });

    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(res.evidence.captiveRedirect.detail).toContain('UNKNOWN');
  });

  it('ECONNREFUSED → serving FAIL while redirect/render stay NOT_TESTED', async () => {
    const { fetchImpl } = makeFetch(() => {
      const err: any = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', dnsName: 'login.sudafi.net' });

    expect(res.status).toBe('FAIL');
    expect(res.evidence.pageServedOverHttp.status).toBe('FAIL');
    expect(res.evidence.pageServedOverHttp.detail).toContain('ECONNREFUSED');
    // A refused connection proves NOTHING about interception or rendering.
    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(res.evidence.loginPageRendered.status).toBe('NOT_TESTED');
  });

  it('a transport timeout → NOT_TESTED (unknown is not broken)', async () => {
    const { fetchImpl } = makeFetch(() => {
      const err: any = new Error('The operation was aborted due to timeout');
      err.cause = { code: 'ETIMEDOUT' };
      throw err;
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1' });

    expect(res.status).toBe('NOT_TESTED');
    expect(res.evidence.pageServedOverHttp.detail).toContain('لم يُجرَ');
    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
  });

  it('a 200 on the login URL without a form → rendering FAIL, serving PASS', async () => {
    const { fetchImpl } = makeFetch(() => {
      // Everything answers 200 — but the body is NOT a login page.
      return { status: 200, body: '<html><body>welcome</body></html>' };
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    const res = await probe.probe({ host: '192.168.88.1', dnsName: 'login.sudafi.net' });

    expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
    expect(res.evidence.loginPageRendered.status).toBe('FAIL');
    expect(res.evidence.loginPageRendered.detail).toContain('لا يحتوي على نموذج تسجيل الدخول');
  });

  it('never throws — a completely broken fetch only labels stages', async () => {
    const { fetchImpl } = makeFetch(() => {
      throw new TypeError('socket hang up');
    });
    globalThis.fetch = fetchImpl as unknown as typeof fetch;

    const probe = new HttpHotspotPageProbe();
    await expect(probe.probe({ host: '192.168.88.1' })).resolves.toBeDefined();
  });
});
