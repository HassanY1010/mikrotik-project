import {
  captiveProbeUrl,
  containsLoginForm,
  evaluateCaptiveEvidence,
  isValidCaptiveRedirect,
  loginPageUrl,
  type CaptiveProbeExpectations,
  type CaptiveProbeRawEvidence,
} from '@mikrotik-saas/shared-types';

/**
 * Contract tests for the THREE independent captive-portal facts.
 *
 * These encode the remediation requirements:
 *   - a direct HTTP 200 for /login.html proves serving ONLY, never redirect;
 *   - a redirect alone never proves the login form rendered;
 *   - an arbitrary 302 (wrong host / wrong path) is never a pass;
 *   - FAIL / NOT_TESTED / transport errors stay distinguishable;
 *   - HTTPS failures are never used as evidence about HTTP interception.
 *
 * Everything here is pure logic — no router, no network, no hardware claim.
 */

const expectations: CaptiveProbeExpectations = { expectedHost: 'login.sudafi.net' };

const base: CaptiveProbeRawEvidence = {
  direct: { url: 'http://192.168.88.1/login.html', status: 200, body: '<form name="username"></form>' },
  redirect: { url: 'http://192.168.88.1/sudafi-captive-check-x.txt', status: 302, location: 'http://login.sudafi.net/login.html?x=1' },
  rendered: { url: 'http://login.sudafi.net/login.html', status: 200, body: '<form><input name="username"></form>' },
};

describe('evaluateCaptiveEvidence', () => {
  it('all three proven → three independent PASSes', () => {
    const evidence = evaluateCaptiveEvidence(base, expectations);
    expect(evidence.pageServedOverHttp.status).toBe('PASS');
    expect(evidence.captiveRedirect.status).toBe('PASS');
    expect(evidence.loginPageRendered.status).toBe('PASS');
  });

  it('direct 200 with NO interception → serving PASS but redirect FAIL (never conflated)', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, redirect: { url: 'http://192.168.88.1/x.txt', status: 200, body: 'plain file' } },
      expectations,
    );
    expect(evidence.pageServedOverHttp.status).toBe('PASS');
    expect(evidence.captiveRedirect.status).toBe('FAIL');
    expect(evidence.captiveRedirect.detail).toContain('لا يوجد اعتراض');
    // …and the form check stays independent of both.
    expect(evidence.loginPageRendered.status).toBe('PASS');
  });

  it('redirect to the WRONG HOST is FAIL (an arbitrary 302 is never a pass)', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, redirect: { url: 'http://192.168.88.1/x.txt', status: 302, location: 'http://evil.example.net/login.html' } },
      expectations,
    );
    expect(evidence.captiveRedirect.status).toBe('FAIL');
    expect(evidence.captiveRedirect.detail).toContain('البوابة المُهيّأة');
    expect(evidence.pageServedOverHttp.status).toBe('PASS');
  });

  it('redirect to the right host but a NON-login path is FAIL', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, redirect: { url: 'http://192.168.88.1/x.txt', status: 302, location: 'http://login.sudafi.net/landing.html' } },
      expectations,
    );
    expect(evidence.captiveRedirect.status).toBe('FAIL');
    expect(evidence.captiveRedirect.detail).toContain('لا يحتوي على مسار صفحة الدخول');
  });

  it('redirect without a Location header is FAIL', () => {
    const verdict = isValidCaptiveRedirect('', expectations);
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toContain('Location');
  });

  it('redirect proven but no expected dns-name → NOT_TESTED (unknown, not a pass)', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, redirect: { url: 'http://192.168.88.1/x.txt', status: 302, location: 'http://somewhere/login.html' } },
      { expectedHost: null },
    );
    expect(evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(evidence.captiveRedirect.detail).toContain('UNKNOWN');
  });

  it('login page 200 WITHOUT a login form → rendering FAIL while serving stays PASS', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, rendered: { url: 'http://login.sudafi.net/login.html', status: 200, body: '<html><body>Welcome</body></html>' } },
      expectations,
    );
    expect(evidence.pageServedOverHttp.status).toBe('PASS');
    expect(evidence.loginPageRendered.status).toBe('FAIL');
    expect(evidence.loginPageRendered.detail).toContain('لا يحتوي على نموذج تسجيل الدخول');
  });

  it('login form rendered → rendering PASS', () => {
    const evidence = evaluateCaptiveEvidence(base, expectations);
    expect(evidence.loginPageRendered.status).toBe('PASS');
    expect(containsLoginForm('<form action="/login"><input name="password"></form>')).toBe(true);
    expect(containsLoginForm('<div>hello</div>')).toBe(false);
    expect(containsLoginForm(null)).toBe(false);
  });

  it('redirect that is never followed does NOT prove rendering', () => {
    const evidence = evaluateCaptiveEvidence(
      {
        ...base,
        rendered: { url: 'http://login.sudafi.net/login.html', status: 302, location: 'http://login.sudafi.net/other' },
      },
      expectations,
    );
    expect(evidence.loginPageRendered.status).toBe('FAIL');
    expect(evidence.captiveRedirect.status).toBe('PASS');
  });

  it('direct serving FAIL (404) is independent of a working redirect', () => {
    const evidence = evaluateCaptiveEvidence(
      { ...base, direct: { url: 'http://192.168.88.1/login.html', status: 404 } },
      expectations,
    );
    expect(evidence.pageServedOverHttp.status).toBe('FAIL');
    expect(evidence.captiveRedirect.status).toBe('PASS');
  });

  it('connection refused → serving FAIL, transport-unreachable → NOT_TESTED', () => {
    const refused = evaluateCaptiveEvidence(
      { direct: { url: 'http://192.168.88.1/login.html', error: 'ECONNREFUSED', refused: true }, redirect: null, rendered: null },
      expectations,
    );
    expect(refused.pageServedOverHttp.status).toBe('FAIL');

    const unreachable = evaluateCaptiveEvidence(
      { direct: { url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT' }, redirect: null, rendered: null },
      expectations,
    );
    expect(unreachable.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(unreachable.pageServedOverHttp.detail).toContain('لم يُجرَ');
  });

  it('an unreachable probe degrades redirect/render to NOT_TESTED, never to a pass', () => {
    const evidence = evaluateCaptiveEvidence(
      {
        direct: { url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT' },
        redirect: { url: 'http://10.0.0.1/x.txt', error: 'ETIMEDOUT' },
        rendered: { url: 'http://10.0.0.1/login.html', error: 'ETIMEDOUT' },
      },
      expectations,
    );
    expect(evidence.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(evidence.loginPageRendered.status).toBe('NOT_TESTED');
    // The message must explicitly refuse to use HTTPS-style failures as proof.
    expect(evidence.captiveRedirect.detail).toContain('HTTPS');
  });

  it('missing evidence objects are NOT_TESTED, never a silent pass', () => {
    const evidence = evaluateCaptiveEvidence({ direct: null, redirect: null, rendered: null }, expectations);
    expect(evidence.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(evidence.captiveRedirect.status).toBe('NOT_TESTED');
    expect(evidence.loginPageRendered.status).toBe('NOT_TESTED');
  });
});

describe('probe URL builders', () => {
  it('builds a plain-HTTP random path for the interception probe', () => {
    expect(captiveProbeUrl('192.168.88.1', 'abc')).toBe('http://192.168.88.1/sudafi-captive-check-abc.txt');
    expect(captiveProbeUrl('http://192.168.88.1/', 'abc')).toBe('http://192.168.88.1/sudafi-captive-check-abc.txt');
  });

  it('builds the direct login URL', () => {
    expect(loginPageUrl('192.168.88.1')).toBe('http://192.168.88.1/login.html');
    expect(loginPageUrl('192.168.88.1/')).toBe('http://192.168.88.1/login.html');
  });
});
