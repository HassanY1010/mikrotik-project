// =============================================================================
// CAPTIVE PORTAL EVIDENCE (pure decision logic shared by every probe)
// =============================================================================
// The old probe made ONE request (`GET /login.html`) and labelled a direct
// HTTP 200 as "the captive portal works". That is exactly the conflation this
// module removes:
//
//   pageServedOverHttp  → can the login file be served at all?
//   captiveRedirect     → is an arbitrary unauthenticated HTTP request
//                         intercepted and redirected to the CONFIGURED portal?
//   loginPageRendered   → does the page behind the login URL really contain
//                         the login form?
//
// Each is evaluated independently and an arbitrary 302 is NEVER a pass.
// The transports (fetch in the API/Agent, dart:io in Flutter) only gather raw
// evidence; every judgement happens here so all three paths agree.
// =============================================================================

import type { PublishVerificationStage } from './hotspot-target-resolution';

export interface CaptiveHttpExchange {
  /** Final URL actually requested by the transport. */
  url: string;
  /** HTTP status when a response was received. */
  status?: number;
  /** `Location` header for a 3xx response (when present). */
  location?: string;
  /** Response body when one was read (truncated by the transport). */
  body?: string;
  /** Transport-level failure (timeout, refused, DNS, TLS…). */
  error?: string;
  /** True when the failure was a connection refusal (no HTTP service). */
  refused?: boolean;
}

export interface CaptiveProbeRawEvidence {
  /** Direct request of the configured login URL (no redirect following). */
  direct: CaptiveHttpExchange | null;
  /** Plain-HTTP request to a controlled random path, redirects NOT followed. */
  redirect: CaptiveHttpExchange | null;
  /** The login URL actually rendered (redirects followed by the transport). */
  rendered: CaptiveHttpExchange | null;
}

export interface CaptiveProbeExpectations {
  /**
   * `dns-name` of the profile (e.g. `login.sudafi.net`) — the host an
   * intercepted request must be redirected to. Absent ⇒ the redirect host
   * cannot be proven and the stage degrades to NOT_TESTED instead of PASS.
   */
  expectedHost?: string | null;
  /** Login path expected inside the redirect target (default: `login`). */
  expectedLoginPath?: string;
}

export interface CaptiveProbeEvidence {
  pageServedOverHttp: PublishVerificationStage;
  captiveRedirect: PublishVerificationStage;
  loginPageRendered: PublishVerificationStage;
}

function pass(detail: string): PublishVerificationStage {
  return { status: 'PASS', detail };
}
function fail(detail: string): PublishVerificationStage {
  return { status: 'FAIL', detail };
}
function notTested(detail: string): PublishVerificationStage {
  return { status: 'NOT_TESTED', detail };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Lowercases a configured host and strips any port so it can be compared
 * with `URL.hostname` of the redirect destination (`127.0.0.1:8080` and
 * `127.0.0.1` are the same host — RouterOS `dns-name` never carries a port).
 */
function normalizeHost(host: string): string {
  const raw = String(host ?? '').trim().toLowerCase();
  if (!raw) return '';
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return raw;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return '';
  }
}

/** True when a response body really contains a login form (not just HTML). */
export function containsLoginForm(body: string | undefined | null): boolean {
  const text = String(body ?? '');
  if (!/<form/i.test(text)) return false;
  return (
    /name=["'](username|login|user)["']/i.test(text) ||
    /name=["']password["']/i.test(text) ||
    /link-login-only/i.test(text)
  );
}

/**
 * A redirect counts only when it points at the CONFIGURED portal: same host
 * as `expectedHost` (when known) and a login path. Anything else is a wrong
 * destination — never a pass. `unknown: true` means the destination CANNOT be
 * judged from the available evidence (e.g. no configured `dns-name`): the
 * caller must report NOT_TESTED, never PASS and never FAIL.
 */
export function isValidCaptiveRedirect(
  location: string | undefined | null,
  expectations: CaptiveProbeExpectations,
): { valid: boolean; reason: string; unknown?: boolean } {
  const target = String(location ?? '').trim();
  if (!target) return { valid: false, reason: 'استجابة توجيه بدون ترويسة Location.' };

  const locationHost = hostOf(target);
  const locationPath = pathOf(target);
  const expectedLoginPath = (expectations.expectedLoginPath ?? 'login').toLowerCase();
  const expectedHost = normalizeHost(expectations.expectedHost ?? '');

  if (!locationHost) return { valid: false, reason: `موقع التوجيه (${target}) ليس رابطاً صالحاً.` };
  if (!locationPath.includes(expectedLoginPath)) {
    return {
      valid: false,
      reason: `التوجيه يشير إلى (${target}) ولا يحتوي على مسار صفحة الدخول (${expectedLoginPath}).`,
    };
  }
  if (!expectedHost) {
    return {
      valid: false,
      unknown: true,
      reason: `UNKNOWN: يوجد اعتراض إلى (${target}) لكن لا يوجد dns-name متوقع للمطابقة — لا يمكن إثبات أن الوجهة هي بوابة التطبيق.`,
    };
  }
  if (locationHost !== expectedHost) {
    return {
      valid: false,
      reason: `التوجيه يذهب إلى (${locationHost}) بينما البوابة المُهيّأة هي (${expectedHost}).`,
    };
  }
  return { valid: true, reason: `التوجيه يطابق البوابة (${expectedHost}) ومسار صفحة الدخول.` };
}

function servingFailure(exchange: CaptiveHttpExchange | null, url: string): PublishVerificationStage {
  if (!exchange) return notTested(`لم يُجرَ الطلب إلى ${url} (لا يوجد دليل).`);
  if (exchange.error) {
    return exchange.refused
      ? fail(`لا توجد خدمة HTTP على المنفذ 80 لـ ${url} (${exchange.error}).`)
      : notTested(`تعذر الوصول إلى ${url} من موقع التنفيذ (${exchange.error}) — لم يُجرَ اختبار تقديم الصفحة.`);
  }
  const status = exchange.status ?? 0;
  if (status >= 400) {
    return fail(`استجابة HTTP ${status} من ${url} — الصفحة لا تُقدَّم.`);
  }
  return notTested(`استجابة غير حاسمة (${status}) من ${url}.`);
}

/**
 * Derives the three independent stages from raw transport evidence.
 * Never throws; every branch ends in an explicit PASS / FAIL / NOT_TESTED.
 */
export function evaluateCaptiveEvidence(
  raw: CaptiveProbeRawEvidence,
  expectations: CaptiveProbeExpectations = {},
): CaptiveProbeEvidence {
  // --- A. Direct serving -------------------------------------------------
  let pageServedOverHttp: PublishVerificationStage;
  const direct = raw.direct;
  if (!direct) {
    pageServedOverHttp = notTested('لم يُجرَ الطلب المباشر إلى صفحة الدخول.');
  } else if (direct.error) {
    pageServedOverHttp = servingFailure(direct, direct.url);
  } else {
    const status = direct.status ?? 0;
    if (status >= 200 && status < 300) {
      pageServedOverHttp = pass(
        `استجابة HTTP ${status} مباشرة لـ ${direct.url} (${direct.body?.length ?? 0} بايت) — الملف يُقدَّم. هذا لا يثبت اعتراض البوابة.`,
      );
    } else if (status >= 400) {
      pageServedOverHttp = fail(`استجابة HTTP ${status} من ${direct.url} — الصفحة لا تُقدَّم.`);
    } else if (status >= 300) {
      pageServedOverHttp = notTested(
        `الطلب المباشر إلى ${direct.url} أعاد توجيه ${status} إلى (${direct.location ?? 'بدون موقع'}) — حُوِّل إلى فحص الاعتراض والعرض.`,
      );
    } else {
      pageServedOverHttp = notTested(`استجابة غير حاسمة (${status}) من ${direct.url}.`);
    }
  }

  // --- B. Captive redirect ----------------------------------------------
  let captiveRedirect: PublishVerificationStage;
  const redirect = raw.redirect;
  if (!redirect) {
    captiveRedirect = notTested('لم يُجرَ طلب اعتراض (HTTP عشوائي بلا متابعة التوجيه).');
  } else if (redirect.error) {
    captiveRedirect = notTested(
      `تعذر الوصول إلى ${redirect.url} من موقع التنفيذ (${redirect.error}) — لم يُجرَ اختبار الاعتراض. ` +
        'ملاحظة: فشل HTTPS لا يُستخدم أبداً كدليل على فشل اعتراض HTTP.',
    );
  } else {
    const status = redirect.status ?? 0;
    if (status >= 300 && status < 400) {
      const verdict = isValidCaptiveRedirect(redirect.location, expectations);
      // `unknown` = the destination cannot be judged with the configured
      // expectations (no dns-name): NOT_TESTED, never PASS and never FAIL.
      captiveRedirect = verdict.valid
        ? pass(`اعتراض نشط: HTTP ${status} مع ${redirect.location} — ${verdict.reason}`)
        : verdict.unknown
          ? notTested(verdict.reason)
          : fail(`اعتراض بوجهة خاطئة: HTTP ${status} — ${verdict.reason}`);
    } else if (status >= 200 && status < 300) {
      captiveRedirect = fail(
        `HTTP ${status} مباشر من ${redirect.url} بلا توجيه — لا يوجد اعتراض للبوابة على الطلبات غير المصادق عليها.`,
      );
    } else if (status >= 400) {
      captiveRedirect = fail(
        `HTTP ${status} من ${redirect.url} بلا توجيه — البوابة لم تعترض الطلب (لا يوجد توجيه إلى صفحة الدخول).`,
      );
    } else {
      captiveRedirect = notTested(`استجابة غير حاسمة (${status}) من ${redirect.url}.`);
    }
  }

  // --- C. Login form rendering ------------------------------------------
  let loginPageRendered: PublishVerificationStage;
  const rendered = raw.rendered;
  if (!rendered) {
    loginPageRendered = notTested('لم يُجرَ طلب عرض صفحة تسجيل الدخول.');
  } else if (rendered.error) {
    loginPageRendered = notTested(
      `تعذر الوصول إلى ${rendered.url} (${rendered.error}) — لم يُجرَ اختبار عرض النموذج.`,
    );
  } else {
    const status = rendered.status ?? 0;
    if (status >= 200 && status < 300) {
      loginPageRendered = containsLoginForm(rendered.body)
        ? pass(`صفحة الدخول (${rendered.url}) تُعرض نموذج تسجيل الدخول (${rendered.body?.length ?? 0} بايت).`)
        : fail(
            `صفحة الدخول (${rendered.url}) استجبت ${status} لكن المحتوى لا يحتوي على نموذج تسجيل الدخول (${rendered.body?.length ?? 0} بايت).`,
          );
    } else if (status >= 300 && status < 400) {
      loginPageRendered = fail(
        `صفحة الدخول (${rendered.url}) لا تُعرض بعد بل تعيد توجيه ${status} إلى (${rendered.location ?? 'بدون موقع'}) — النموذج لم يُعرض.`,
      );
    } else {
      loginPageRendered = fail(`استجابة HTTP ${status} من ${rendered.url} — لا يوجد نموذج دخول.`);
    }
  }

  return { pageServedOverHttp, captiveRedirect, loginPageRendered };
}

/** Builds a transport-agnostic probe URL for a controlled random path. */
export function captiveProbeUrl(host: string, token: string): string {
  const normalized = String(host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return `http://${normalized}/sudafi-captive-check-${token}.txt`;
}

/** Builds the direct login URL for a host. */
export function loginPageUrl(host: string): string {
  const normalized = String(host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return `http://${normalized}/login.html`;
}
