import {
  resolveHotspotTarget,
  notTestedStage,
  pendingPublishVerification,
  isPortalFullyOperational,
  derivePublishOutcome,
  publishOutcomeLabel,
  NOT_TESTED_NO_FIELD_ACCESS,
  type RouterAttributes,
  type HotspotPublishVerification,
  type PublishVerificationStage,
} from '@mikrotik-saas/shared-types';

/**
 * Contract tests for the SINGLE SOURCE OF TRUTH used by the API, the LAN Agent
 * and the Flutter mirror before any captive-portal publish runs:
 * "which Hotspot Server + Profile pair will actually serve the login page?".
 *
 * These tests encode the seven mandatory publish states:
 *   1. no Hotspot server at all            -> NO_HOTSPOT_SERVER
 *   2. only a DISABLED server              -> NO_HOTSPOT_SERVER (disabled ignored)
 *   3. an active, bound server             -> ok ('bound-server')
 *   4. several servers (same / different)  -> serverAmbiguous note / AMBIGUOUS_SERVER
 *   5. profile not linked to any server    -> PROFILE_NOT_BOUND_TO_SERVER
 *   6. profile linked to ANOTHER server    -> PROFILE_NOT_BOUND_TO_SERVER (or ok when bound)
 *   7. read failure / wrong interface      -> ROUTER_READ_FAILED / INTERFACE_NOT_SERVED
 *
 * Rule under test: a Profile that merely EXISTS is never proof that Hotspot is
 * serving, and a failed read is never downgraded into a "pick anything" answer.
 */

const profile = (
  name: string,
  overrides: RouterAttributes = {},
): RouterAttributes => ({
  '.id': overrides['.id'] ?? `*p-${name}`,
  name,
  'html-directory': 'hotspot',
  'html-directory-override': '',
  ...overrides,
});

const server = (overrides: RouterAttributes = {}): RouterAttributes => ({
  '.id': '*s1',
  name: 'hs-sudafi',
  interface: 'bridge-local',
  profile: 'hsprof1',
  ...overrides,
});

const readOk = { profilesReadOk: true, serversReadOk: true };

describe('resolveHotspotTarget — unified server/profile resolution', () => {
  describe('read failures (never swallowed, never a fallback)', () => {
    it('fails when the profile list could not be read', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profilesReadOk: false,
        profiles: [],
        servers: [server()],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('ROUTER_READ_FAILED');
      expect(res.message).toContain('لم يتم تغيير html-directory');
      expect(res.message).toContain('ناجح'); // "لن يُعلَّم النشر كناجح"
    });

    it('fails when the server list could not be read', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        serversReadOk: false,
        profiles: [profile('hsprof1')],
        servers: [],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('ROUTER_READ_FAILED');
    });

    it('fails when BOTH reads failed and names both lists', () => {
      const res = resolveHotspotTarget({
        profilesReadOk: false,
        serversReadOk: false,
        profiles: [],
        servers: [],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('ROUTER_READ_FAILED');
      expect(res.message).toContain('الخوادم وقائمة البروفايلات');
    });

    it('never uses read data when the read flag says it failed (stale rows are ignored)', () => {
      // Simulates a caller that caught a transport error AFTER receiving rows:
      // the flag wins, no matter how plausible the rows look.
      const res = resolveHotspotTarget({
        profilesReadOk: false,
        serversReadOk: false,
        profiles: [profile('hsprof1')],
        servers: [server()],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('ROUTER_READ_FAILED');
    });
  });

  describe('state 1: no Hotspot server at all', () => {
    it('refuses to publish when the router has zero servers (profile ≠ service)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_HOTSPOT_SERVER');
      expect(res.message).toContain('لا يوجد أي Hotspot Server');
      expect(res.message).toContain('Provisioning');
    });

    it('refuses when the requested profile exists but no server exists (no silent success)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [],
        requestedProfileName: 'hsprof1',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_HOTSPOT_SERVER');
    });
  });

  describe('state 2: server exists but is DISABLED', () => {
    it('ignores a disabled server and reports NO_HOTSPOT_SERVER', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ disabled: 'yes' })],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_HOTSPOT_SERVER');
      expect(res.message).toContain('معطّل');
    });

    it('treats an omitted disabled attribute as ENABLED (RouterOS omits false booleans)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server()],
      });

      expect(res.ok).toBe(true);
    });

    it('uses an enabled server when a disabled twin exists alongside it', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server(), server({ '.id': '*s2', disabled: 'yes' })],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.servers).toHaveLength(1);
      expect(res.serverAmbiguous).toBe(false);
      expect(res.primaryServer?.['.id']).toBe('*s1');
    });
  });

  describe('state 3: active server bound to an existing profile', () => {
    it('resolves the binding discovered from the enabled server (bound-server)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('default'), profile('hsprof1')],
        servers: [server({ profile: 'hsprof1' })],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.resolution).toBe('bound-server');
      expect(res.profileName).toBe('hsprof1');
      expect(res.htmlDirectory).toBe('hotspot');
      expect(res.serverInterface).toBe('bridge-local');
      expect(res.serverAmbiguous).toBe(false);
      expect(res.notes.join(' ')).toContain('اكتشاف');
    });

    it('honours an explicit requested profile that IS bound (requested)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('default'), profile('hsprof1')],
        servers: [server({ profile: 'hsprof1' })],
        requestedProfileName: 'hsprof1',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.resolution).toBe('requested');
      expect(res.profileName).toBe('hsprof1');
      expect(res.notes.join(' ')).toContain('صراحةً');
    });

    it('does NOT fall back to an arbitrary "first profile" when the binding is missing', () => {
      // Server references a profile name that does not exist on the router.
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('default'), profile('hsprof1')],
        servers: [server({ profile: 'ghost-profile' })],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_BOUND_HOTSPOT_SERVER');
    });

    it('ignores profiles without a name or without an .id (not targetable)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile(''), profile('hsprof1', { '.id': '' })],
        servers: [server({ profile: 'hsprof1' })],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_BOUND_HOTSPOT_SERVER');
    });
  });

  describe('state 4: multiple servers', () => {
    it('publishes safely when several servers share the ONE profile but REPORTS the ambiguity', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [
          server({ '.id': '*s1', interface: 'bridge-local' }),
          server({ '.id': '*s2', name: 'hs-second', interface: 'wlan2' }),
        ],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.serverAmbiguous).toBe(true);
      expect(res.primaryServer).toBeNull(); // no arbitrary "first record wins"
      expect(res.serverName).toBeNull();
      expect(res.serverInterface).toBeNull();
      expect(res.servers).toHaveLength(2);
      expect(res.notes.join(' ')).toContain('لم يتم اختيار خادم واحد عشوائياً');
      // Explicit diagnostic state: without a pinned clientInterface the
      // ambiguity is surfaced as a machine-readable code, never absorbed.
      expect(res.notes.join(' ')).toContain('REQUIRES_USER_SELECTION');
    });

    it('pinning clientInterface on an ambiguous server set resolves it explicitly', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [
          server({ '.id': '*s1', interface: 'bridge-local' }),
          server({ '.id': '*s2', name: 'hs-second', interface: 'wlan2' }),
        ],
        clientInterface: 'wlan2',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.serverAmbiguous).toBe(false);
      expect(res.serverInterface).toBe('wlan2');
      expect(res.notes.join(' ')).not.toContain('REQUIRES_USER_SELECTION');
    });

    it('refuses when enabled servers point at DIFFERENT profiles (AMBIGUOUS_SERVER)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1'), profile('hsprof2')],
        servers: [
          server({ '.id': '*s1', profile: 'hsprof1' }),
          server({ '.id': '*s2', name: 'hs-second', interface: 'wlan2', profile: 'hsprof2' }),
        ],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('AMBIGUOUS_SERVER');
      expect(res.candidates).toHaveLength(2);
      expect(res.candidates?.[0]).toEqual({
        server: 'hs-sudafi',
        interface: 'bridge-local',
        profile: 'hsprof1',
      });
    });

    it('disambiguates different profiles with an explicit requested profile', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1'), profile('hsprof2')],
        servers: [
          server({ '.id': '*s1', profile: 'hsprof1' }),
          server({ '.id': '*s2', name: 'hs-second', interface: 'wlan2', profile: 'hsprof2' }),
        ],
        requestedProfileName: 'hsprof2',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.profileName).toBe('hsprof2');
      expect(res.serverInterface).toBe('wlan2');
    });
  });

  describe('state 5: profile not linked to any server', () => {
    it('refuses an existing profile that no enabled server uses', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1'), profile('orphan')],
        servers: [server({ profile: 'hsprof1' })],
        requestedProfileName: 'orphan',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('PROFILE_NOT_BOUND_TO_SERVER');
      expect(res.message).toContain('وجود البروفايل وحده ليس دليلاً');
    });

    it('refuses discovery when enabled servers exist but none references a real profile', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ profile: 'missing-profile' })],
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_BOUND_HOTSPOT_SERVER');
    });
  });

  describe('state 6: profile bound to ANOTHER server / requested profile missing', () => {
    it('rejects a requested profile that does not exist instead of substituting one', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('default'), profile('hsprof1')],
        servers: [server({ profile: 'hsprof1' })],
        requestedProfileName: 'hsprof2',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('REQUESTED_PROFILE_NOT_FOUND');
      expect(res.message).toContain('hsprof2');
      expect(res.message).toContain('hsprof1'); // lists what IS available
      expect(res.message).toContain('اترك الحقل فارغاً');
    });

    it('trims whitespace around the requested profile name', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ profile: 'hsprof1' })],
        requestedProfileName: '  hsprof1  ',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.profileName).toBe('hsprof1');
    });
  });

  describe('state 7: wrong interface', () => {
    it('refuses when clientInterface matches no enabled server', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ interface: 'bridge-local' })],
        clientInterface: 'wlan1',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('INTERFACE_NOT_SERVED');
      expect(res.message).toContain('bridge-local');
      expect(res.candidates).toHaveLength(1);
    });

    it('selects the server on the requested interface', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [
          server({ '.id': '*s1', interface: 'bridge-local' }),
          server({ '.id': '*s2', name: 'hs-second', interface: 'wlan2' }),
        ],
        clientInterface: 'wlan2',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.serverInterface).toBe('wlan2');
      expect(res.serverAmbiguous).toBe(false);
    });

    it('ignores a disabled server on the requested interface (disabled is never a target)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ interface: 'wlan2', disabled: 'yes' })],
        clientInterface: 'wlan2',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('NO_HOTSPOT_SERVER');
    });

    it('ignores clientInterface when it is blank (discovery path)', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1')],
        servers: [server({ interface: 'bridge-local' })],
        clientInterface: '   ',
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.serverInterface).toBe('bridge-local');
    });
  });

  describe('target fields exposed to the publish path', () => {
    it('exposes the html-directory and override read from the resolved profile', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [
          profile('hsprof1', {
            'html-directory': 'custom-portal',
            'html-directory-override': 'legacy-dir',
          }),
        ],
        servers: [server()],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.profileId).toBe('*p-hsprof1');
      expect(res.htmlDirectory).toBe('custom-portal');
      expect(res.htmlDirectoryOverride).toBe('legacy-dir');
    });

    it('defaults an empty html-directory to "hotspot"', () => {
      const res = resolveHotspotTarget({
        ...readOk,
        profiles: [profile('hsprof1', { 'html-directory': '' })],
        servers: [server()],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.htmlDirectory).toBe('hotspot');
    });
  });
});

describe('staged publish verification (no false success)', () => {
  const pass = (detail = 'ok'): PublishVerificationStage => ({ status: 'PASS', detail });
  const allPass = (): HotspotPublishVerification => ({
    filesUploaded: pass(),
    filesVerifiedBySize: pass(),
    filesVerifiedByContent: pass(),
    profileBoundToServer: pass(),
    htmlDirectorySwitch: pass(),
    networkPreconditions: pass(),
    pageServedOverHttp: pass(),
    captiveRedirect: pass(),
    loginPageRendered: pass(),
    authentication: pass(),
  });

  it('notTestedStage labels a stage NOT_TESTED with a reason', () => {
    const s = notTestedStage('لا يوجد اتصال');
    expect(s.status).toBe('NOT_TESTED');
    expect(s.detail).toContain('لا يوجد اتصال');
  });

  it('the default NOT_TESTED reason states that no field test ran', () => {
    expect(NOT_TESTED_NO_FIELD_ACCESS).toContain('لم يُجرَ اختبار ميداني');
    expect(notTestedStage().detail).toBe(NOT_TESTED_NO_FIELD_ACCESS);
  });

  it('pendingPublishVerification marks EVERY stage NOT_TESTED (PENDING/LOCAL_DEPLOY_REQUIRED)', () => {
    const v = pendingPublishVerification('النشر لم يصل إلى الراوتر بعد');

    expect(Object.values(v)).toHaveLength(10);
    for (const stage of Object.values(v)) {
      expect(stage.status).toBe('NOT_TESTED');
      expect(stage.detail).toContain('النشر لم يصل إلى الراوتر');
    }
    expect(isPortalFullyOperational(v)).toBe(false);
  });

  it('isPortalFullyOperational is false while ANY stage is unproven', () => {
    const v = allPass();
    expect(isPortalFullyOperational(v)).toBe(true);

    v.pageServedOverHttp = notTestedStage();
    expect(isPortalFullyOperational(v)).toBe(false);

    v.pageServedOverHttp = pass();
    v.authentication = { status: 'FAIL', detail: 'CHAP rejected' };
    expect(isPortalFullyOperational(v)).toBe(false);

    v.authentication = pass();
    v.filesVerifiedByContent = { status: 'FAIL', detail: 'mismatch' };
    expect(isPortalFullyOperational(v)).toBe(false);
  });

  it('a content/HTTP/auth stage that was never exercised can never read as success', () => {
    const v = pendingPublishVerification('لا يوجد اتصال بالراوتر');
    v.filesUploaded = pass('uploaded');
    v.filesVerifiedBySize = pass('sizes match');
    v.profileBoundToServer = pass('bound');
    v.htmlDirectorySwitch = pass('switched');

    // Exactly the historical FALSE-SUCCESS shape: upload + switch proven,
    // page and auth unproven. It must NOT be "fully operational".
    expect(isPortalFullyOperational(v)).toBe(false);
    expect(v.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(v.authentication.status).toBe('NOT_TESTED');
    expect(derivePublishOutcome(v, 'COMPLETED')).toBe('PARTIALLY_VERIFIED');
  });

  it('a LEGACY 7-stage response (no new stages) can never read as fully operational', () => {
    // Backward compatibility means "still parseable", NOT "still claimable":
    // an older payload without networkPreconditions/captiveRedirect/
    // loginPageRendered is missing evidence, so it must not be a pass.
    const legacy: HotspotPublishVerification = {
      filesUploaded: pass(),
      filesVerifiedBySize: pass(),
      filesVerifiedByContent: pass(),
      profileBoundToServer: pass(),
      htmlDirectorySwitch: pass(),
      pageServedOverHttp: pass(),
      authentication: pass(),
    };

    expect(isPortalFullyOperational(legacy)).toBe(false);
    expect(derivePublishOutcome(legacy, 'COMPLETED')).toBe('PARTIALLY_VERIFIED');
    expect(pendingPublishVerification('x').networkPreconditions?.status).toBe('NOT_TESTED');
    expect(pendingPublishVerification('x').captiveRedirect?.status).toBe('NOT_TESTED');
    expect(pendingPublishVerification('x').loginPageRendered?.status).toBe('NOT_TESTED');
  });

  describe('derivePublishOutcome (the only states a UI may show)', () => {
    it('PENDING status wins — a queued command is never a success', () => {
      expect(derivePublishOutcome(allPass(), 'PENDING')).toBe('PENDING');
      expect(derivePublishOutcome(undefined, 'PENDING')).toBe('PENDING');
    });

    it('no verification at all is PENDING, never success', () => {
      expect(derivePublishOutcome(null, 'COMPLETED')).toBe('PENDING');
      expect(derivePublishOutcome(undefined, undefined)).toBe('PENDING');
    });

    it('FAILED status is FAILED', () => {
      expect(derivePublishOutcome(allPass(), 'FAILED')).toBe('FAILED');
    });

    it('upload-only evidence is PARTIALLY_VERIFIED, not FULLY_VERIFIED', () => {
      const v = pendingPublishVerification('x');
      v.filesUploaded = pass('uploaded');
      expect(derivePublishOutcome(v, 'COMPLETED')).toBe('PARTIALLY_VERIFIED');
    });

    it('every stage PASS is FULLY_VERIFIED', () => {
      expect(derivePublishOutcome(allPass(), 'COMPLETED')).toBe('FULLY_VERIFIED');
    });

    it('a hard upload/switch failure is FAILED', () => {
      const v = allPass();
      v.filesVerifiedBySize = { status: 'FAIL', detail: 'size mismatch' };
      expect(derivePublishOutcome(v, 'COMPLETED')).toBe('FAILED');
    });

    it('nothing proven yet is PENDING', () => {
      expect(derivePublishOutcome(pendingPublishVerification('x'), 'COMPLETED')).toBe('PENDING');
    });

    it('labels are honest Arabic claims', () => {
      expect(publishOutcomeLabel('FULLY_VERIFIED')).toContain('التحقق الكامل');
      expect(publishOutcomeLabel('PARTIALLY_VERIFIED')).toContain('لم يُثبت عمل البوابة');
      expect(publishOutcomeLabel('PENDING')).toContain('لم يُنفَّذ');
      expect(publishOutcomeLabel('FAILED')).toContain('فشل');
    });
  });
});
