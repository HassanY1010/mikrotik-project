import { Logger } from '@nestjs/common';

/**
 * OPTIONAL, injectable HTTP probe of the captive portal login page.
 *
 * Purpose: publish results must distinguish "files were uploaded" from "the
 * login page actually answers over HTTP". This probe is the only stage that
 * can prove the latter, and it is deliberately NEVER allowed to fail a
 * publish — it only labels the stage PASS / FAIL / NOT_TESTED.
 *
 * It is injected with @Optional(): when no probe is bound (unit tests, or a
 * deployment without network reachability) the stage is reported as
 * NOT_TESTED with a reason instead of being silently claimed as a pass.
 */

export const HOTSPOT_PAGE_PROBE = 'HOTSPOT_PAGE_PROBE';

export type PageProbeStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface HotspotPageProbeInput {
  /** Router/host address to probe (used when hotspotAddress is absent). */
  host: string;
  /** `hotspot-address` of the resolved profile — the address Hotspot serves on. */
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

/** Error codes that mean "the host is reachable but there is no portal service". */
const REACHABLE_NO_SERVICE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN']);

export class HttpHotspotPageProbe implements HotspotPageProbe {
  private readonly logger = new Logger(HttpHotspotPageProbe.name);

  async probe(input: HotspotPageProbeInput): Promise<HotspotPageProbeResult> {
    const target = String(input.hotspotAddress || input.host || '').trim();
    const url = `http://${target}/login.html`;
    const timeoutMs = input.timeoutMs ?? 3000;

    if (!target) {
      return { status: 'NOT_TESTED', url, detail: 'لا يوجد عنوان للاختبار.' };
    }

    try {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location') ?? '';
        if (/login/i.test(location)) {
          return {
            status: 'PASS',
            url,
            detail: `الراوتر حوّل الطلب إلى (${location}) — خدمة Hotspot اعتراضية نشطة وصفحة الدخول تُقدَّم.`,
          };
        }
        return {
          status: 'FAIL',
          url,
          detail: `استجابة توجيه ${res.status} إلى (${location || 'بدون موقع'}) لا تشير إلى صفحة تسجيل الدخول.`,
        };
      }

      if (res.ok) {
        const body = await res.text();
        if (/link-login-only|<form/i.test(body)) {
          return {
            status: 'PASS',
            url,
            detail: `استجابة HTTP ${res.status} تحتوي على نموذج تسجيل الدخول (${body.length} بايت).`,
          };
        }
        return {
          status: 'FAIL',
          url,
          detail: `استجابة HTTP ${res.status} لكن المحتوى ليس صفحة دخول Hotspot (${body.length} بايت).`,
        };
      }

      return { status: 'FAIL', url, detail: `استجابة HTTP ${res.status} من الراوتر.` };
    } catch (err: any) {
      const code: string | undefined = err?.cause?.code ?? err?.code;
      if (code && REACHABLE_NO_SERVICE.has(code)) {
        return {
          status: 'FAIL',
          url,
          detail: `العنوان يستجيب على مستوى الشبكة لكن لا توجد خدمة HTTP للصفحة على المنفذ 80 (${code}).`,
        };
      }
      this.logger.debug(`Portal page probe not conclusive for ${url}: ${code ?? err?.message}`);
      return {
        status: 'NOT_TESTED',
        url,
        detail: `تعذر الوصول إلى ${url} من موقع التنفيذ (${code ?? err?.message ?? 'خطأ غير معروف'}) — لم يُجرَ اختبار تقديم الصفحة.`,
      };
    }
  }
}
