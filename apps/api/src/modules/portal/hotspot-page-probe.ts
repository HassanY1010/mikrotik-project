import { Logger } from '@nestjs/common';
import {
  captiveProbeUrl,
  evaluateCaptiveEvidence,
  loginPageUrl,
  type CaptiveHttpExchange,
  type CaptiveProbeEvidence,
  type CaptiveProbeExpectations,
  type PublishVerificationStage,
} from '@mikrotik-saas/shared-types';

/**
 * OPTIONAL, injectable HTTP probe of the captive portal.
 *
 * Purpose: publish results must distinguish THREE independent facts:
 *
 *   1. `pageServedOverHttp`  — the login file answers over HTTP at all.
 *   2. `captiveRedirect`     — an arbitrary unauthenticated plain-HTTP request
 *                              is intercepted and redirected to the CONFIGURED
 *                              portal (host + login path), not merely any 302.
 *   3. `loginPageRendered`   — the page behind the login URL really contains
 *                              the login form.
 *
 * Every judgement is delegated to `evaluateCaptiveEvidence` (shared with the
 * Agent and Flutter probes) so the three vantage points cannot disagree.
 *
 * LIMITATION (never hidden): this probe runs on the SaaS server. When the
 * router's Hotspot network is private, the SaaS server cannot reach it — the
 * stages then report NOT_TESTED with a reason. A SaaS-side PASS proves the
 * page answers from the SaaS vantage point only; it is never presented as
 * proof that a customer device sees the portal.
 *
 * The probe is NEVER allowed to fail a publish — it only labels stages
 * PASS / FAIL / NOT_TESTED. It is injected with @Optional(): with no probe
 * bound (unit tests, no reachability) the stages are NOT_TESTED with a reason
 * instead of being silently claimed as a pass.
 */

export const HOTSPOT_PAGE_PROBE = 'HOTSPOT_PAGE_PROBE';

export type PageProbeStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface HotspotPageProbeInput {
  /** Router/host address to probe (used when hotspotAddress is absent). */
  host: string;
  /** `hotspot-address` of the resolved profile — the address Hotspot serves on. */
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
  vantage: 'saas';
}

export interface HotspotPageProbe {
  probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult>;
}

/** Error codes that mean "the host is reachable but there is no portal service". */
const REACHABLE_NO_SERVICE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN']);

const MAX_REDIRECT_HOPS = 3;
const BODY_LIMIT = 65536;

function saasNote(detail: string): string {
  return `${detail} [فحص من خادم السaaS: لا يُثبت وصول جهاز داخل شبكة الراوتر المحلية.]`;
}

export class HttpHotspotPageProbe implements HotspotPageProbe {
  private readonly logger = new Logger(HttpHotspotPageProbe.name);

  private async exchange(url: string, timeoutMs: number): Promise<CaptiveHttpExchange> {
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const location = res.headers.get('location') ?? undefined;
      let body: string | undefined;
      if (res.status >= 200 && res.status < 300) {
        const text = await res.text();
        body = text.length > BODY_LIMIT ? text.slice(0, BODY_LIMIT) : text;
      }
      return { url, status: res.status, location, body };
    } catch (err: any) {
      const code: string | undefined = err?.cause?.code ?? err?.code;
      return {
        url,
        error: code ?? err?.message ?? 'خطأ غير معروف',
        refused: Boolean(code && REACHABLE_NO_SERVICE.has(code)),
      };
    }
  }

  /** Follows at most `MAX_REDIRECT_HOPS` hops and returns the final exchange. */
  private async follow(startUrl: string, timeoutMs: number): Promise<CaptiveHttpExchange> {
    let current = startUrl;
    let last = await this.exchange(current, timeoutMs);
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
      if (!last.status || last.status < 300 || last.status >= 400 || !last.location) break;
      try {
        current = new URL(last.location, current).toString();
      } catch {
        break;
      }
      last = await this.exchange(current, timeoutMs);
    }
    return last;
  }

  async probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult> {
    const target = String(input.hotspotAddress || input.host || '').trim();
    const timeoutMs = input.timeoutMs ?? 3000;

    if (!target) {
      const empty = { url: '', status: 'NOT_TESTED' as PageProbeStatus, detail: 'لا يوجد عنوان للاختبار.' };
      return {
        ...empty,
        evidence: evaluateCaptiveEvidence(
          { direct: null, redirect: null, rendered: null },
          { expectedHost: input.dnsName },
        ),
        vantage: 'saas',
      };
    }

    const directUrl = loginPageUrl(target);
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const redirectUrl = captiveProbeUrl(target, token);

    const direct = await this.exchange(directUrl, timeoutMs);
    const redirect = await this.exchange(redirectUrl, timeoutMs);
    const rendered = await this.follow(directUrl, timeoutMs);

    const expectations: CaptiveProbeExpectations = { expectedHost: input.dnsName };
    const evidence = evaluateCaptiveEvidence({ direct, redirect, rendered }, expectations);

    if (evidence.pageServedOverHttp.status === 'NOT_TESTED' && direct.error) {
      this.logger.debug(`Portal page probe not conclusive for ${directUrl}: ${direct.error}`);
    }

    return {
      status: evidence.pageServedOverHttp.status,
      url: directUrl,
      detail: saasNote(evidence.pageServedOverHttp.detail ?? ''),
      evidence: {
        pageServedOverHttp: {
          status: evidence.pageServedOverHttp.status,
          detail: saasNote(evidence.pageServedOverHttp.detail ?? ''),
        } satisfies PublishVerificationStage,
        captiveRedirect: evidence.captiveRedirect,
        loginPageRendered: evidence.loginPageRendered,
      },
      vantage: 'saas',
    };
  }
}
