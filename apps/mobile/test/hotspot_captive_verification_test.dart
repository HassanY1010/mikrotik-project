// =============================================================================
// CAPTIVE VERIFICATION — Dart mirror contract tests
// =============================================================================
// Dart mirror of apps/api/src/modules/portal/hotspot-captive-verification.spec.ts
// (packages/shared-types/src/hotspot-captive-verification.ts). The three facts
// must stay INDEPENDENT in every vantage point:
//   - a direct HTTP 200 for /login.html proves serving ONLY, never redirect;
//   - a redirect alone never proves the login form rendered;
//   - an arbitrary 302 (wrong host / wrong path) is never a pass;
//   - a redirect that cannot be judged (no dns-name) is NOT_TESTED, never a
//     pass and never a FAIL;
//   - FAIL / NOT_TESTED / transport errors stay distinguishable;
//   - HTTPS-style failures are never used as evidence about HTTP interception.
// =============================================================================

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/hotspot_captive_verification.dart';

void main() {
  const expectations = CaptiveProbeExpectations(expectedHost: 'login.sudafi.net');

  final base = CaptiveProbeRawEvidence(
    direct: const CaptiveHttpExchange(
      url: 'http://192.168.88.1/login.html',
      status: 200,
      body: '<form name="username"></form>',
    ),
    redirect: const CaptiveHttpExchange(
      url: 'http://192.168.88.1/sudafi-captive-check-x.txt',
      status: 302,
      location: 'http://login.sudafi.net/login.html?x=1',
    ),
    rendered: const CaptiveHttpExchange(
      url: 'http://login.sudafi.net/login.html',
      status: 200,
      body: '<form><input name="username"></form>',
    ),
  );

  group('evaluateCaptiveEvidence', () {
    test('all three proven → three independent PASSes', () {
      final evidence = evaluateCaptiveEvidence(base, expectations: expectations);
      expect(evidence.pageServedOverHttp.status, 'PASS');
      expect(evidence.captiveRedirect.status, 'PASS');
      expect(evidence.loginPageRendered.status, 'PASS');
    });

    test('direct 200 with NO interception → serving PASS but redirect FAIL (never conflated)', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: const CaptiveHttpExchange(url: 'http://192.168.88.1/x.txt', status: 200, body: 'plain file'),
          rendered: base.rendered,
        ),
        expectations: expectations,
      );
      expect(evidence.pageServedOverHttp.status, 'PASS');
      expect(evidence.captiveRedirect.status, 'FAIL');
      expect(evidence.captiveRedirect.detail, contains('لا يوجد اعتراض'));
      // …and the form check stays independent of both.
      expect(evidence.loginPageRendered.status, 'PASS');
    });

    test('redirect to the WRONG HOST is FAIL (an arbitrary 302 is never a pass)', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: const CaptiveHttpExchange(
            url: 'http://192.168.88.1/x.txt',
            status: 302,
            location: 'http://evil.example.net/login.html',
          ),
          rendered: base.rendered,
        ),
        expectations: expectations,
      );
      expect(evidence.captiveRedirect.status, 'FAIL');
      expect(evidence.captiveRedirect.detail, contains('البوابة المُهيّأة'));
      expect(evidence.pageServedOverHttp.status, 'PASS');
    });

    test('redirect to the right host but a NON-login path is FAIL', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: const CaptiveHttpExchange(
            url: 'http://192.168.88.1/x.txt',
            status: 302,
            location: 'http://login.sudafi.net/landing.html',
          ),
          rendered: base.rendered,
        ),
        expectations: expectations,
      );
      expect(evidence.captiveRedirect.status, 'FAIL');
      expect(evidence.captiveRedirect.detail, contains('لا يحتوي على مسار صفحة الدخول'));
    });

    test('redirect without a Location header is FAIL', () {
      final verdict = isValidCaptiveRedirect('', expectations);
      expect(verdict.valid, isFalse);
      expect(verdict.unknown, isFalse);
      expect(verdict.reason, contains('Location'));
    });

    test('redirect proven but no expected dns-name → NOT_TESTED (unknown, not a pass)', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: const CaptiveHttpExchange(
            url: 'http://192.168.88.1/x.txt',
            status: 302,
            location: 'http://somewhere/login.html',
          ),
          rendered: base.rendered,
        ),
        expectations: const CaptiveProbeExpectations(expectedHost: null),
      );
      expect(evidence.captiveRedirect.status, 'NOT_TESTED');
      expect(evidence.captiveRedirect.detail, contains('UNKNOWN'));
    });

    test('login page 200 WITHOUT a login form → rendering FAIL while serving stays PASS', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: base.redirect,
          rendered: const CaptiveHttpExchange(
            url: 'http://login.sudafi.net/login.html',
            status: 200,
            body: '<html><body>Welcome</body></html>',
          ),
        ),
        expectations: expectations,
      );
      expect(evidence.pageServedOverHttp.status, 'PASS');
      expect(evidence.loginPageRendered.status, 'FAIL');
      expect(evidence.loginPageRendered.detail, contains('لا يحتوي على نموذج تسجيل الدخول'));
    });

    test('login form rendered → rendering PASS', () {
      final evidence = evaluateCaptiveEvidence(base, expectations: expectations);
      expect(evidence.loginPageRendered.status, 'PASS');
      expect(containsLoginForm('<form action="/login"><input name="password"></form>'), isTrue);
      expect(containsLoginForm('<div>hello</div>'), isFalse);
      expect(containsLoginForm(null), isFalse);
    });

    test('redirect that is never followed does NOT prove rendering', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: base.direct,
          redirect: base.redirect,
          rendered: const CaptiveHttpExchange(
            url: 'http://login.sudafi.net/login.html',
            status: 302,
            location: 'http://login.sudafi.net/other',
          ),
        ),
        expectations: expectations,
      );
      expect(evidence.loginPageRendered.status, 'FAIL');
      expect(evidence.captiveRedirect.status, 'PASS');
    });

    test('direct serving FAIL (404) is independent of a working redirect', () {
      final evidence = evaluateCaptiveEvidence(
        CaptiveProbeRawEvidence(
          direct: const CaptiveHttpExchange(url: 'http://192.168.88.1/login.html', status: 404),
          redirect: base.redirect,
          rendered: base.rendered,
        ),
        expectations: expectations,
      );
      expect(evidence.pageServedOverHttp.status, 'FAIL');
      expect(evidence.captiveRedirect.status, 'PASS');
    });

    test('connection refused → serving FAIL, transport-unreachable → NOT_TESTED', () {
      final refused = evaluateCaptiveEvidence(
        const CaptiveProbeRawEvidence(
          direct: CaptiveHttpExchange(url: 'http://192.168.88.1/login.html', error: 'ECONNREFUSED', refused: true),
        ),
        expectations: expectations,
      );
      expect(refused.pageServedOverHttp.status, 'FAIL');

      final unreachable = evaluateCaptiveEvidence(
        const CaptiveProbeRawEvidence(
          direct: CaptiveHttpExchange(url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT'),
        ),
        expectations: expectations,
      );
      expect(unreachable.pageServedOverHttp.status, 'NOT_TESTED');
      expect(unreachable.pageServedOverHttp.detail, contains('لم يُجرَ'));
    });

    test('an unreachable probe degrades redirect/render to NOT_TESTED, never to a pass', () {
      final evidence = evaluateCaptiveEvidence(
        const CaptiveProbeRawEvidence(
          direct: CaptiveHttpExchange(url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT'),
          redirect: CaptiveHttpExchange(url: 'http://10.0.0.1/x.txt', error: 'ETIMEDOUT'),
          rendered: CaptiveHttpExchange(url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT'),
        ),
        expectations: expectations,
      );
      expect(evidence.pageServedOverHttp.status, 'NOT_TESTED');
      expect(evidence.captiveRedirect.status, 'NOT_TESTED');
      expect(evidence.loginPageRendered.status, 'NOT_TESTED');
      // The message must explicitly refuse to use HTTPS-style failures as proof.
      expect(evidence.captiveRedirect.detail, contains('HTTPS'));
    });

    test('missing evidence objects are NOT_TESTED, never a silent pass', () {
      final evidence = evaluateCaptiveEvidence(const CaptiveProbeRawEvidence(), expectations: expectations);
      expect(evidence.pageServedOverHttp.status, 'NOT_TESTED');
      expect(evidence.captiveRedirect.status, 'NOT_TESTED');
      expect(evidence.loginPageRendered.status, 'NOT_TESTED');
    });
  });

  group('probe URL builders', () {
    test('builds a plain-HTTP random path for the interception probe', () {
      expect(captiveProbeUrl('192.168.88.1', 'abc'), 'http://192.168.88.1/sudafi-captive-check-abc.txt');
      expect(captiveProbeUrl('http://192.168.88.1/', 'abc'), 'http://192.168.88.1/sudafi-captive-check-abc.txt');
    });

    test('builds the direct login URL', () {
      expect(loginPageUrl('192.168.88.1'), 'http://192.168.88.1/login.html');
      expect(loginPageUrl('192.168.88.1/'), 'http://192.168.88.1/login.html');
    });

    test('captiveProbeToken is a non-empty random token (no fixed probe path)', () {
      expect(captiveProbeToken(), isNotEmpty);
      expect(captiveProbeToken(), isNot(equals(captiveProbeToken())));
    });
  });
}
