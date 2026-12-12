import * as http from 'http';
import * as https from 'https';

/**
 * HTTP probe of the captive portal login page (Agent-side).
 *
 * The Agent runs on the customer LAN, so it is the one vantage point that can
 * actually prove the login page is served. The probe NEVER fails a publish: it
 * only labels the `pageServedOverHttp` verification stage
 * PASS / FAIL / NOT_TESTED, and every NOT_TESTED carries a reason so the UI can
 * state exactly what was not proven.
 */

export type PageProbeStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface HotspotPageProbeInput {
  host: string;
  /** `hotspot-address` of the resolved profile (falls back to `host`). */
  hotspotAddress?: string | null;
  timeoutMs?: number;
}

export interface HotspotPageProbeResult {
  status: PageProbeStatus;
  url: string;
  detail: string;
}

export interface HotspotPageProbe {
  probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult>;
}

/** Codes meaning "host reachable but no portal service listening". */
const REACHABLE_NO_SERVICE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN']);

function getOnce(url: string, timeoutMs: number): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      let settled = false;
      res.on('data', (chunk: Buffer) => {
        // Only enough body to recognise the login page.
        if (body.length < 65536) body += chunk.toString('utf8');
        if (!settled && body.length >= 65536) {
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

export class HttpHotspotPageProbe implements HotspotPageProbe {
  async probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult> {
    const target = String(input.hotspotAddress || input.host || '').trim();
    const url = `http://${target}/login.html`;
    const timeoutMs = input.timeoutMs ?? 3000;

    if (!target) {
      return { status: 'NOT_TESTED', url, detail: 'No address to probe.' };
    }

    try {
      const res = await getOnce(url, timeoutMs);

      if (res.statusCode >= 300 && res.statusCode < 400) {
        const location = String(res.headers.location ?? '');
        if (/login/i.test(location)) {
          return {
            status: 'PASS',
            url,
            detail: `Router redirected the request to (${location}) — the Hotspot interception service is answering and the login page is being served.`,
          };
        }
        return {
          status: 'FAIL',
          url,
          detail: `Redirect ${res.statusCode} to (${location || 'no location'}) does not point at a login page.`,
        };
      }

      if (res.statusCode >= 200 && res.statusCode < 300) {
        if (/link-login-only|<form/i.test(res.body)) {
          return {
            status: 'PASS',
            url,
            detail: `HTTP ${res.statusCode} with a login form (${res.body.length} bytes).`,
          };
        }
        return {
          status: 'FAIL',
          url,
          detail: `HTTP ${res.statusCode} but the body is not a Hotspot login page (${res.body.length} bytes).`,
        };
      }

      return { status: 'FAIL', url, detail: `HTTP ${res.statusCode} from the router.` };
    } catch (err: any) {
      const code: string | undefined = err?.code;
      if (code && REACHABLE_NO_SERVICE.has(code)) {
        return {
          status: 'FAIL',
          url,
          detail: `The address answers at network level but no HTTP portal service is listening on port 80 (${code}).`,
        };
      }
      return {
        status: 'NOT_TESTED',
        url,
        detail: `Could not reach ${url} from the Agent (${code ?? err?.message ?? 'unknown error'}) — the page was NOT tested.`,
      };
    }
  }
}

export const defaultPageProbe: HotspotPageProbe = new HttpHotspotPageProbe();
