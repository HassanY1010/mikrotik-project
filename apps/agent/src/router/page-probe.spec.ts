import * as http from 'http';
import { AddressInfo } from 'net';
import { HttpHotspotPageProbe, defaultPageProbe } from './page-probe';

/**
 * Contract tests for the AGENT-side three-evidence probe.
 *
 * The Agent is the vantage point that can actually reach the Hotspot network,
 * so these tests exercise the REAL http transport against a loopback server
 * (no external network, no router): every exchange, redirect hop and error
 * path is scripted locally.
 *
 * They encode the remediation requirements:
 *   - three INDEPENDENT exchanges (direct, random-path redirect, rendered);
 *   - a direct 200 proves serving ONLY — never interception, never rendering;
 *   - an arbitrary/wrong-host 302 is never a captive pass;
 *   - missing dns-name degrades the redirect judgement to NOT_TESTED;
 *   - ECONNREFUSED is a FAIL for serving while redirect/render stay
 *     NOT_TESTED (a refused connection proves nothing about interception);
 *   - `vantage` is always `agent` (the SaaS probe never speaks for it);
 *   - the probe never throws — it only labels stages.
 */

interface ScriptedServer {
  port: number;
  requests: string[];
  close: () => Promise<void>;
}

const LOGIN_BODY = '<html><body><form name="username"><input name="password"></form></body></html>';
const PLAIN_BODY = '<html><body>nothing to see</body></html>';

type Route = (url: string) => { status: number; location?: string; body?: string };

async function startServer(route: Route): Promise<ScriptedServer> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const out = route(req.url ?? '');
    if (out.location) res.setHeader('location', out.location);
    res.writeHead(out.status, { 'content-type': 'text/html' });
    res.end(out.body ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A port that is guaranteed CLOSED (nothing ever listens on it). */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('HttpHotspotPageProbe (Agent vantage point)', () => {
  it('returns NOT_TESTED for every stage when there is no address to probe', async () => {
    const res = await new HttpHotspotPageProbe().probe({ host: '', hotspotAddress: null });

    expect(res.status).toBe('NOT_TESTED');
    expect(res.vantage).toBe('agent');
    expect(res.evidence.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(res.evidence.loginPageRendered.status).toBe('NOT_TESTED');
    expect(res.detail).toContain('No address');
  });

  it('proves THREE independent facts against a working portal', async () => {
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) {
        // Interception → the CONFIGURED portal (host must match dns-name).
        return { status: 302, location: `http://127.0.0.1:${server.port}/login.html` };
      }
      if (url.startsWith('/login.html')) return { status: 200, body: LOGIN_BODY };
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({
        host,
        hotspotAddress: host,
        dnsName: host,
      });

      expect(res.status).toBe('PASS');
      expect(res.url).toBe(`http://${host}/login.html`);
      expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
      expect(res.evidence.captiveRedirect.status).toBe('PASS');
      expect(res.evidence.loginPageRendered.status).toBe('PASS');
      expect(res.vantage).toBe('agent');

      // Exactly three exchanges: direct, random probe path, rendered.
      expect(server.requests).toHaveLength(3);
      expect(server.requests[1]).toContain('sudafi-captive-check-');
    } finally {
      await server.close();
    }
  });

  it('headline PASS proves serving ONLY: no interception → redirect FAIL', async () => {
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) return { status: 200, body: PLAIN_BODY };
      if (url.startsWith('/login.html')) return { status: 200, body: LOGIN_BODY };
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({ host, dnsName: host });

      expect(res.status).toBe('PASS'); // the file IS served…
      expect(res.evidence.captiveRedirect.status).toBe('FAIL'); // …but nothing is intercepted
      expect(res.evidence.loginPageRendered.status).toBe('PASS');
    } finally {
      await server.close();
    }
  });

  it('a 302 to the WRONG host is never a captive pass', async () => {
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) {
        return { status: 302, location: 'http://wrong-host.example/login.html' };
      }
      if (url.startsWith('/login.html')) return { status: 200, body: LOGIN_BODY };
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({ host, dnsName: host });

      expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
      expect(res.evidence.captiveRedirect.status).toBe('FAIL');
      expect(res.evidence.captiveRedirect.detail).toContain('البوابة المُهيّأة');
    } finally {
      await server.close();
    }
  });

  it('without a dns-name the redirect judgement is NOT_TESTED, never a pass', async () => {
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) {
        return { status: 302, location: `http://127.0.0.1:${server.port}/login.html` };
      }
      if (url.startsWith('/login.html')) return { status: 200, body: LOGIN_BODY };
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({ host, dnsName: null });

      expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
      expect(res.evidence.captiveRedirect.detail).toContain('UNKNOWN');
      // Serving and rendering are still judged independently.
      expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
      expect(res.evidence.loginPageRendered.status).toBe('PASS');
    } finally {
      await server.close();
    }
  });

  it('ECONNREFUSED → serving FAIL while redirect/render stay NOT_TESTED', async () => {
    const port = await closedPort();
    const res = await new HttpHotspotPageProbe().probe({
      host: `127.0.0.1:${port}`,
      dnsName: 'login.sudafi.net',
    });

    expect(res.status).toBe('FAIL');
    expect(res.evidence.pageServedOverHttp.status).toBe('FAIL');
    expect(res.evidence.pageServedOverHttp.detail).toContain('ECONNREFUSED');
    // A refused connection proves NOTHING about interception or rendering.
    expect(res.evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(res.evidence.loginPageRendered.status).toBe('NOT_TESTED');
  });

  it('a login URL without a form → rendering FAIL while serving stays PASS', async () => {
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) return { status: 200, body: PLAIN_BODY };
      if (url.startsWith('/login.html')) return { status: 200, body: PLAIN_BODY };
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({ host, dnsName: host });

      expect(res.evidence.pageServedOverHttp.status).toBe('PASS');
      expect(res.evidence.loginPageRendered.status).toBe('FAIL');
    } finally {
      await server.close();
    }
  });

  it('a redirect that is never followed to a form does NOT prove rendering', async () => {
    // /login.html answers 302 forever → `follow` exhausts its hops and the
    // final exchange is still a redirect, never a rendered form.
    const server = await startServer((url) => {
      if (url.startsWith('/sudafi-captive-check')) {
        return { status: 302, location: `http://127.0.0.1:${server.port}/login.html` };
      }
      if (url.startsWith('/login.html')) {
        return { status: 302, location: `http://127.0.0.1:${server.port}/login.html` };
      }
      return { status: 404 };
    });

    try {
      const host = `127.0.0.1:${server.port}`;
      const res = await new HttpHotspotPageProbe().probe({ host, dnsName: host });

      expect(res.evidence.captiveRedirect.status).toBe('PASS');
      expect(res.evidence.loginPageRendered.status).toBe('FAIL');
      // follow() is bounded: direct + probe + at most 3 hops + rendered start.
      expect(server.requests.length).toBeLessThanOrEqual(6);
    } finally {
      await server.close();
    }
  });

  it('never throws — an unreachable target only labels stages', async () => {
    const port = await closedPort();
    await expect(
      new HttpHotspotPageProbe().probe({ host: `127.0.0.1:${port}`, timeoutMs: 500 }),
    ).resolves.toBeDefined();
  });

  it('exports a shared default probe instance', () => {
    expect(defaultPageProbe).toBeInstanceOf(HttpHotspotPageProbe);
  });
});
