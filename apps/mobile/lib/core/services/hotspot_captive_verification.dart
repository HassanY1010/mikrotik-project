// =============================================================================
// CAPTIVE PORTAL EVIDENCE (Flutter mirror — pure decision logic)
// =============================================================================
// Line-for-line mirror of
//   packages/shared-types/src/hotspot-captive-verification.ts
// used by the API probe (hotspot-page-probe.ts) and the Agent probe
// (page-probe.ts). Dart cannot import TypeScript, so this mirror is covered
// by apps/mobile/test/hotspot_captive_verification_test.dart.
//
// The old probe made ONE request (`GET /login.html`) and labelled a direct
// HTTP 200 as "the captive portal works". This module removes that
// conflation: three independent stages, an arbitrary 302 is NEVER a pass,
// and a redirect alone never proves the login form rendered.
// =============================================================================

import 'dart:math';

import 'hotspot_target_resolution.dart';

class CaptiveHttpExchange {
  const CaptiveHttpExchange({
    required this.url,
    this.status,
    this.location,
    this.body,
    this.error,
    this.refused = false,
  });

  final String url;
  final int? status;
  final String? location;
  final String? body;
  final String? error;
  final bool refused;
}

class CaptiveProbeRawEvidence {
  const CaptiveProbeRawEvidence({this.direct, this.redirect, this.rendered});

  /// Direct request of the configured login URL (no redirect following).
  final CaptiveHttpExchange? direct;

  /// Plain-HTTP request to a controlled random path, redirects NOT followed.
  final CaptiveHttpExchange? redirect;

  /// The login URL actually rendered (redirects followed by the transport).
  final CaptiveHttpExchange? rendered;
}

class CaptiveProbeExpectations {
  const CaptiveProbeExpectations({this.expectedHost, this.expectedLoginPath = 'login'});

  /// `dns-name` of the profile — the host an intercepted request must be
  /// redirected to. Absent ⇒ the redirect host cannot be proven and the stage
  /// degrades to NOT_TESTED instead of PASS.
  final String? expectedHost;
  final String expectedLoginPath;
}

class CaptiveProbeEvidence {
  const CaptiveProbeEvidence({
    required this.pageServedOverHttp,
    required this.captiveRedirect,
    required this.loginPageRendered,
  });

  final PublishVerificationStage pageServedOverHttp;
  final PublishVerificationStage captiveRedirect;
  final PublishVerificationStage loginPageRendered;
}

PublishVerificationStage _pass(String detail) => PublishVerificationStage(PublishVerificationStage.pass, detail);
PublishVerificationStage _fail(String detail) => PublishVerificationStage(PublishVerificationStage.fail, detail);
PublishVerificationStage _notTested(String detail) =>
    PublishVerificationStage(PublishVerificationStage.notTested, detail);

String _hostOf(String url) {
  final uri = Uri.tryParse(url);
  return (uri != null && uri.host.isNotEmpty) ? uri.host.toLowerCase() : '';
}

/// Lowercases a configured host and strips any port so it can be compared
/// with `Uri.host` of the redirect destination (`127.0.0.1:8080` and
/// `127.0.0.1` are the same host — RouterOS `dns-name` never carries a port).
String _normalizeHost(String host) {
  final raw = host.trim().toLowerCase();
  if (raw.isEmpty) return '';
  final uri = Uri.tryParse('http://$raw');
  return (uri != null && uri.host.isNotEmpty) ? uri.host.toLowerCase() : raw;
}

String _pathOf(String url) {
  final uri = Uri.tryParse(url);
  return (uri != null && uri.path.isNotEmpty) ? uri.path.toLowerCase() : '';
}

/// True when a response body really contains a login form (not just HTML).
bool containsLoginForm(String? body) {
  final text = body ?? '';
  if (!RegExp('<form', caseSensitive: false).hasMatch(text)) return false;
  return RegExp('name=["\'](username|login|user)["\']', caseSensitive: false).hasMatch(text) ||
      RegExp('name=["\']password["\']', caseSensitive: false).hasMatch(text) ||
      RegExp('link-login-only', caseSensitive: false).hasMatch(text);
}

class RedirectVerdict {
  const RedirectVerdict({required this.valid, required this.reason, this.unknown = false});

  final bool valid;
  final String reason;

  /// True when the destination CANNOT be judged from the available evidence
  /// (e.g. no configured `dns-name`): the caller must report NOT_TESTED,
  /// never PASS and never FAIL.
  final bool unknown;
}

/// A redirect counts only when it points at the CONFIGURED portal: same host
/// as [expectedHost] (when known) and a login path. Anything else is a wrong
/// destination — never a pass. [RedirectVerdict.unknown] means the evidence
/// is insufficient to judge either way.
RedirectVerdict isValidCaptiveRedirect(String? location, CaptiveProbeExpectations expectations) {
  final target = (location ?? '').trim();
  if (target.isEmpty) {
    return const RedirectVerdict(valid: false, reason: 'استجابة توجيه بدون ترويسة Location.');
  }

  final locationHost = _hostOf(target);
  final locationPath = _pathOf(target);
  final expectedLoginPath = expectations.expectedLoginPath.toLowerCase();
  final expectedHost = _normalizeHost(expectations.expectedHost ?? '');

  if (locationHost.isEmpty) {
    return RedirectVerdict(valid: false, reason: 'موقع التوجيه ($target) ليس رابطاً صالحاً.');
  }
  if (!locationPath.contains(expectedLoginPath)) {
    return RedirectVerdict(
      valid: false,
      reason: 'التوجيه يشير إلى ($target) ولا يحتوي على مسار صفحة الدخول ($expectedLoginPath).',
    );
  }
  if (expectedHost.isEmpty) {
    return RedirectVerdict(
      valid: false,
      unknown: true,
      reason:
          'UNKNOWN: يوجد اعتراض إلى ($target) لكن لا يوجد dns-name متوقع للمطابقة — لا يمكن إثبات أن الوجهة هي بوابة التطبيق.',
    );
  }
  if (locationHost != expectedHost) {
    return RedirectVerdict(
      valid: false,
      reason: 'التوجيه يذهب إلى ($locationHost) بينما البوابة المُهيّأة هي ($expectedHost).',
    );
  }
  return const RedirectVerdict(valid: true, reason: 'التوجيه يطابق البوابة ومسار صفحة الدخول.');
}

/// Derives the three independent stages from raw transport evidence.
/// Never throws; every branch ends in an explicit PASS / FAIL / NOT_TESTED.
CaptiveProbeEvidence evaluateCaptiveEvidence(
  CaptiveProbeRawEvidence raw, {
  CaptiveProbeExpectations expectations = const CaptiveProbeExpectations(),
}) {
  // --- A. Direct serving -------------------------------------------------
  late PublishVerificationStage pageServedOverHttp;
  final direct = raw.direct;
  if (direct == null) {
    pageServedOverHttp = _notTested('لم يُجرَ الطلب المباشر إلى صفحة الدخول.');
  } else if (direct.error != null) {
    pageServedOverHttp = direct.refused
        ? _fail('لا توجد خدمة HTTP على المنفذ 80 لـ ${direct.url} (${direct.error}).')
        : _notTested('تعذر الوصول إلى ${direct.url} من موقع التنفيذ (${direct.error}) — لم يُجرَ اختبار تقديم الصفحة.');
  } else {
    final status = direct.status ?? 0;
    if (status >= 200 && status < 300) {
      pageServedOverHttp = _pass(
        'استجابة HTTP $status مباشرة لـ ${direct.url} (${direct.body?.length ?? 0} بايت) — الملف يُقدَّم. هذا لا يثبت اعتراض البوابة.',
      );
    } else if (status >= 400) {
      pageServedOverHttp = _fail('استجابة HTTP $status من ${direct.url} — الصفحة لا تُقدَّم.');
    } else if (status >= 300) {
      pageServedOverHttp = _notTested(
        'الطلب المباشر إلى ${direct.url} أعاد توجيه $status إلى (${direct.location ?? 'بدون موقع'}) — حُوِّل إلى فحص الاعتراض والعرض.',
      );
    } else {
      pageServedOverHttp = _notTested('استجابة غير حاسمة ($status) من ${direct.url}.');
    }
  }

  // --- B. Captive redirect ----------------------------------------------
  late PublishVerificationStage captiveRedirect;
  final redirect = raw.redirect;
  if (redirect == null) {
    captiveRedirect = _notTested('لم يُجرَ طلب اعتراض (HTTP عشوائي بلا متابعة التوجيه).');
  } else if (redirect.error != null) {
    captiveRedirect = _notTested(
      'تعذر الوصول إلى ${redirect.url} من موقع التنفيذ (${redirect.error}) — لم يُجرَ اختبار الاعتراض. '
      'ملاحظة: فشل HTTPS لا يُستخدم أبداً كدليل على فشل اعتراض HTTP.',
    );
  } else {
    final status = redirect.status ?? 0;
    if (status >= 300 && status < 400) {
      final verdict = isValidCaptiveRedirect(redirect.location, expectations);
      // `unknown` = the destination cannot be judged with the configured
      // expectations (no dns-name): NOT_TESTED, never PASS and never FAIL.
      captiveRedirect = verdict.valid
          ? _pass('اعتراض نشط: HTTP $status مع ${redirect.location} — ${verdict.reason}')
          : verdict.unknown
              ? _notTested(verdict.reason)
              : _fail('اعتراض بوجهة خاطئة: HTTP $status — ${verdict.reason}');
    } else if (status >= 200 && status < 300) {
      captiveRedirect = _fail(
        'HTTP $status مباشر من ${redirect.url} بلا توجيه — لا يوجد اعتراض للبوابة على الطلبات غير المصادق عليها.',
      );
    } else if (status >= 400) {
      captiveRedirect = _fail(
        'HTTP $status من ${redirect.url} بلا توجيه — البوابة لم تعترض الطلب (لا يوجد توجيه إلى صفحة الدخول).',
      );
    } else {
      captiveRedirect = _notTested('استجابة غير حاسمة ($status) من ${redirect.url}.');
    }
  }

  // --- C. Login form rendering ------------------------------------------
  late PublishVerificationStage loginPageRendered;
  final rendered = raw.rendered;
  if (rendered == null) {
    loginPageRendered = _notTested('لم يُجرَ طلب عرض صفحة تسجيل الدخول.');
  } else if (rendered.error != null) {
    loginPageRendered = _notTested(
      'تعذر الوصول إلى ${rendered.url} (${rendered.error}) — لم يُجرَ اختبار عرض النموذج.',
    );
  } else {
    final status = rendered.status ?? 0;
    if (status >= 200 && status < 300) {
      loginPageRendered = containsLoginForm(rendered.body)
          ? _pass('صفحة الدخول (${rendered.url}) تُعرض نموذج تسجيل الدخول (${rendered.body?.length ?? 0} بايت).')
          : _fail(
              'صفحة الدخول (${rendered.url}) استجبت $status لكن المحتوى لا يحتوي على نموذج تسجيل الدخول (${rendered.body?.length ?? 0} بايت).',
            );
    } else if (status >= 300 && status < 400) {
      loginPageRendered = _fail(
        'صفحة الدخول (${rendered.url}) لا تُعرض بعد بل تعيد توجيه $status إلى (${rendered.location ?? 'بدون موقع'}) — النموذج لم يُعرض.',
      );
    } else {
      loginPageRendered = _fail('استجابة HTTP $status من ${rendered.url} — لا يوجد نموذج دخول.');
    }
  }

  return CaptiveProbeEvidence(
    pageServedOverHttp: pageServedOverHttp,
    captiveRedirect: captiveRedirect,
    loginPageRendered: loginPageRendered,
  );
}

/// Builds a transport-agnostic probe URL for a controlled random path.
String captiveProbeUrl(String host, String token) {
  final normalized = host.trim().replaceFirst(RegExp(r'^https?://', caseSensitive: false), '').replaceAll(RegExp(r'/+$'), '');
  return 'http://$normalized/sudafi-captive-check-$token.txt';
}

/// Builds the direct login URL for a host.
String loginPageUrl(String host) {
  final normalized = host.trim().replaceFirst(RegExp(r'^https?://', caseSensitive: false), '').replaceAll(RegExp(r'/+$'), '');
  return 'http://$normalized/login.html';
}

/// Random token for a probe run (never reused across hops).
String captiveProbeToken() {
  final random = Random();
  final millis = DateTime.now().millisecondsSinceEpoch.toRadixString(36);
  final suffix = List.generate(6, (_) => 'abcdefghijklmnopqrstuvwxyz0123456789'[random.nextInt(36)]).join();
  return '$millis-$suffix';
}
