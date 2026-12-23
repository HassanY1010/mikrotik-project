import * as http from 'http';
import * as https from 'https';
import {
  captiveProbeUrl,
  evaluateCaptiveEvidence,
  loginPageUrl,
  type CaptiveHttpExchange,
  type CaptiveProbeEvidence,
  type CaptiveProbeExpectations,
} from '@mikrotik-saas/shared-types';

/**
 * HTTP probe of the captive portal (Agent-side).
 *
 * The Agent runs on the customer LAN, so it is the vantage point that can
 * actually reach the Hotspot network. It gathers THREE independent pieces of
 * evidence and every judgement is delegated to the shared
 * `evaluateCaptiveEvidence` (identical logic in the API and Flutter probes):
 *
 *   A. direct serving  — does `http://<hotspot-address>/login.html` answer?
 *   B. captive redirect — is a controlled plain-HTTP URL intercepted and
 *                         redirected to the CONFIGURED portal (host + path)?
 *                         An arbitrary 302 is not a pass.
 *   C. login rendering — does the login URL really contain the login form?
 *
 * The probe NEVER fails a publish: it only labels the stages
 * PASS / FAIL / NOT_TESTED, and every NOT_TESTED carries a reason so the UI
 * can state exactly what was not proven. HTTPS failures are never used as
 * evidence about HTTP interception.
 */

export type PageProbeStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface HotspotPageProbeInput {
  host: string;
  /** `hotspot-address` of the resolved profile (falls back to `host`). */
  hotspotAddress?: string | null;
  /** `dns-name` of the resolved profile — the redirect destination to prove. */
  dnsName?: string | null;
  timeoutMs?: number;
}

export interface HotspotPageProbeResult {
  /** Backward-compatible headline status (mirrors `pageServedOverHttp`). */
  status: PageProbeStatus;
  url: string;
  detail: string;
  /** Independent evidence — see `CaptiveProbeEvidence`. */
  evidence: CaptiveProbeEvidence;
  /** Which machine produced the evidence (SaaS server, LAN Agent, phone). */
  vantage: 'agent';
}

export interface HotspotPageProbe {
  probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult>;
}

/** Codes meaning "host reachable but no portal service listening". */
const REACHABLE_NO_SERVICE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN']);

const MAX_REDIRECT_HOPS = 3;
const BODY_LIMIT = 65536;

function getOnce(
  url: string,
  timeoutMs: number,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      let settled = false;
      res.on('data', (chunk: Buffer) => {
        // Only enough body to recognise the login page.
        if (body.length < BODY_LIMIT) body += chunk.toString('utf8');
        if (!settled && body.length >= BODY_LIMIT) {
          settled = true;
          res.destroy();
          resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body });
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body });
      });
      res.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });
    req.on('error', reject);
  });
}

async function exchange(url: string, timeoutMs: number): Promise<CaptiveHttpExchange> {
  try {
    const res = await getOnce(url, timeoutMs);
    const location = res.headers.location ? String(res.headers.location) : undefined;
    const body = res.statusCode >= 200 && res.statusCode < 300 ? res.body : undefined;
    return { url, status: res.statusCode, location, body };
  } catch (err: any) {
    const code: string | undefined = err?.code;
    return {
      url,
      error: code ?? err?.message ?? 'unknown error',
      refused: Boolean(code && REACHABLE_NO_SERVICE.has(code)),
    };
  }
}

/** Follows at most `MAX_REDIRECT_HOPS` hops and returns the final exchange. */
async function follow(startUrl: string, timeoutMs: number): Promise<CaptiveHttpExchange> {
  let current = startUrl;
  let last = await exchange(current, timeoutMs);
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    if (!last.status || last.status < 300 || last.status >= 400 || !last.location) break;
    try {
      current = new URL(last.location, current).toString();
    } catch {
      break;
    }
    last = await exchange(current, timeoutMs);
  }
  return last;
}

export class HttpHotspotPageProbe implements HotspotPageProbe {
  async probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult> {
    const target = String(input.hotspotAddress || input.host || '').trim();
    const timeoutMs = input.timeoutMs ?? 3000;

    if (!target) {
      return {
        status: 'NOT_TESTED',
        url: '',
        detail: 'No address to probe.',
        evidence: evaluateCaptiveEvidence(
          { direct: null, redirect: null, rendered: null },
          { expectedHost: input.dnsName },
        ),
        vantage: 'agent',
      };
    }

    const directUrl = loginPageUrl(target);
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const redirectUrl = captiveProbeUrl(target, token);

    const direct = await exchange(directUrl, timeoutMs);
    const redirect = await exchange(redirectUrl, timeoutMs);
    const rendered = await follow(directUrl, timeoutMs);

    const expectations: CaptiveProbeExpectations = { expectedHost: input.dnsName };
    const evidence = evaluateCaptiveEvidence({ direct, redirect, rendered }, expectations);

    return {
      status: evidence.pageServedOverHttp.status,
      url: directUrl,
      detail: evidence.pageServedOverHttp.detail ?? '',
      evidence,
      vantage: 'agent',
    };
  }
}

export const defaultPageProbe: HotspotPageProbe = new HttpHotspotPageProbe();
