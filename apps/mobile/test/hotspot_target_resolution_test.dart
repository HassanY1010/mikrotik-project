// =============================================================================
// UNIFIED HOTSPOT TARGET RESOLUTION — Flutter mirror contract tests
// =============================================================================
// Mirrors apps/api/src/modules/portal/hotspot-target-resolution.spec.ts so the
// Dart path (mikrotik_discovery_service.dart) refuses to publish under exactly
// the same conditions as the API and the LAN Agent.
//
// Mandatory publish states covered here:
//   1. no Hotspot server              -> NO_HOTSPOT_SERVER
//   2. only a DISABLED server         -> NO_HOTSPOT_SERVER
//   3. active server bound to profile -> ok ('bound-server')
//   4. multiple servers               -> serverAmbiguous note / AMBIGUOUS_SERVER
//   5. profile not linked to a server -> PROFILE_NOT_BOUND_TO_SERVER
//   6. profile linked to another one  -> PROFILE_NOT_BOUND_TO_SERVER
//   7. read failure / wrong interface -> ROUTER_READ_FAILED / INTERFACE_NOT_SERVED
//
// Plus the staged verification contract: a publish whose only proven step is
// "files uploaded" is NEVER reported as a working portal (no false success).
// =============================================================================

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/hotspot_target_resolution.dart';

RouterAttributes profile(String name, [Map<String, String?> overrides = const {}]) =>
    <String, String?>{
      '.id': overrides['.id'] ?? '*p-$name',
      'name': name,
      'html-directory': 'hotspot',
      'html-directory-override': '',
      ...overrides,
    };

RouterAttributes server([Map<String, String?> overrides = const {}]) =>
    <String, String?>{
      '.id': '*s1',
      'name': 'hs-sudafi',
      'interface': 'bridge-local',
      'profile': 'hsprof1',
      ...overrides,
    };

void main() {
  group('resolveHotspotTarget — unified server/profile resolution', () {
    group('read failures (never swallowed, never a fallback)', () {
      test('fails when the profile list could not be read', () {
        final res = resolveHotspotTarget(
          profilesReadOk: false,
          serversReadOk: true,
          profiles: const [],
          servers: [server()],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.routerReadFailed);
        expect(res.failure!.message, contains('لم يتم تغيير html-directory'));
        expect(res.failure!.message, contains('ناجح'));
      });

      test('fails when the server list could not be read', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: false,
          profiles: [profile('hsprof1')],
          servers: const [],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.routerReadFailed);
      });

      test('stale rows are ignored when a read flag says it failed', () {
        final res = resolveHotspotTarget(
          profilesReadOk: false,
          serversReadOk: false,
          profiles: [profile('hsprof1')],
          servers: [server()],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.routerReadFailed);
        expect(res.failure!.message, contains('الخوادم وقائمة البروفايلات'));
      });
    });

    group('state 1: no Hotspot server at all', () {
      test('refuses to publish (profile ≠ service)', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: const [],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noHotspotServer);
        expect(res.failure!.message, contains('لا يوجد أي Hotspot Server'));
        expect(res.failure!.message, contains('Provisioning'));
      });

      test('refuses an explicitly requested profile when no server exists', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: const [],
          requestedProfileName: 'hsprof1',
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noHotspotServer);
      });
    });

    group('state 2: server exists but is DISABLED', () {
      test('ignores a disabled server and reports NO_HOTSPOT_SERVER', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'disabled': 'yes'})],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noHotspotServer);
        expect(res.failure!.message, contains('معطّل'));
      });

      test('an omitted disabled attribute means ENABLED (RouterOS omits false)', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server()],
        );

        expect(res.ok, isTrue);
      });

      test('uses the enabled server when a disabled twin exists', () {
        final twin = server({
          '.id': '*s2',
          'disabled': 'yes',
        });
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server(), twin],
        );

        expect(res.ok, isTrue);
        expect(res.target!.servers, hasLength(1));
        expect(res.target!.serverAmbiguous, isFalse);
        expect(res.target!.primaryServer!['.id'], '*s1');
      });
    });

    group('state 3: active server bound to an existing profile', () {
      test('resolves the binding discovered from the enabled server', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('default'), profile('hsprof1')],
          servers: [server({'profile': 'hsprof1'})],
        );

        expect(res.ok, isTrue);
        final t = res.target!;
        expect(t.resolution, 'bound-server');
        expect(t.profileName, 'hsprof1');
        expect(t.htmlDirectory, 'hotspot');
        expect(t.serverInterface, 'bridge-local');
        expect(t.serverAmbiguous, isFalse);
        expect(t.notes.join(' '), contains('اكتشاف'));
      });

      test('honours an explicit requested profile that IS bound', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('default'), profile('hsprof1')],
          servers: [server({'profile': 'hsprof1'})],
          requestedProfileName: 'hsprof1',
        );

        expect(res.ok, isTrue);
        expect(res.target!.resolution, 'requested');
        expect(res.target!.notes.join(' '), contains('صراحةً'));
      });

      test('never falls back to an arbitrary "first profile" when the binding is missing', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('default'), profile('hsprof1')],
          servers: [server({'profile': 'ghost-profile'})],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noBoundHotspotServer);
      });

      test('ignores profiles without a name or without an .id', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [
            profile(''),
            profile('hsprof1', {'.id': ''}),
          ],
          servers: [server({'profile': 'hsprof1'})],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noBoundHotspotServer);
      });
    });

    group('state 4: multiple servers', () {
      test('publishes safely when several servers share the ONE profile but REPORTS it', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [
            server({'.id': '*s1'}),
            server({
              '.id': '*s2',
              'name': 'hs-second',
              'interface': 'wlan2',
            }),
          ],
        );

        expect(res.ok, isTrue);
        final t = res.target!;
        expect(t.serverAmbiguous, isTrue);
        expect(t.primaryServer, isNull); // no arbitrary "first record wins"
        expect(t.serverName, isNull);
        expect(t.serverInterface, isNull);
        expect(t.servers, hasLength(2));
        expect(t.notes.join(' '), contains('لم يتم اختيار خادم واحد عشوائياً'));
      });

      test('refuses when enabled servers point at DIFFERENT profiles', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1'), profile('hsprof2')],
          servers: [
            server({'.id': '*s1', 'profile': 'hsprof1'}),
            server({
              '.id': '*s2',
              'name': 'hs-second',
              'interface': 'wlan2',
              'profile': 'hsprof2',
            }),
          ],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.ambiguousServer);
        expect(res.failure!.candidates, hasLength(2));
        expect(res.failure!.candidates.first, {
          'server': 'hs-sudafi',
          'interface': 'bridge-local',
          'profile': 'hsprof1',
        });
      });

      test('disambiguates different profiles with an explicit requested profile', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1'), profile('hsprof2')],
          servers: [
            server({'.id': '*s1', 'profile': 'hsprof1'}),
            server({
              '.id': '*s2',
              'name': 'hs-second',
              'interface': 'wlan2',
              'profile': 'hsprof2',
            }),
          ],
          requestedProfileName: 'hsprof2',
        );

        expect(res.ok, isTrue);
        expect(res.target!.profileName, 'hsprof2');
        expect(res.target!.serverInterface, 'wlan2');
      });
    });

    group('state 5: profile not linked to any server', () {
      test('refuses an existing profile that no enabled server uses', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1'), profile('orphan')],
          servers: [server({'profile': 'hsprof1'})],
          requestedProfileName: 'orphan',
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.profileNotBoundToServer);
        expect(res.failure!.message, contains('وجود البروفايل وحده ليس دليلاً'));
      });

      test('refuses discovery when no enabled server references a real profile', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'profile': 'missing-profile'})],
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noBoundHotspotServer);
      });
    });

    group('state 6: requested profile missing / bound elsewhere', () {
      test('rejects a requested profile that does not exist instead of substituting one', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('default'), profile('hsprof1')],
          servers: [server({'profile': 'hsprof1'})],
          requestedProfileName: 'hsprof2',
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.requestedProfileNotFound);
        expect(res.failure!.message, contains('hsprof2'));
        expect(res.failure!.message, contains('hsprof1'));
        expect(res.failure!.message, contains('اترك الحقل فارغاً'));
      });

      test('trims whitespace around the requested profile name', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'profile': 'hsprof1'})],
          requestedProfileName: '  hsprof1  ',
        );

        expect(res.ok, isTrue);
        expect(res.target!.profileName, 'hsprof1');
      });
    });

    group('state 7: wrong interface', () {
      test('refuses when clientInterface matches no enabled server', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'interface': 'bridge-local'})],
          clientInterface: 'wlan1',
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.interfaceNotServed);
        expect(res.failure!.message, contains('bridge-local'));
        expect(res.failure!.candidates, hasLength(1));
      });

      test('selects the server on the requested interface', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [
            server({'.id': '*s1', 'interface': 'bridge-local'}),
            server({
              '.id': '*s2',
              'name': 'hs-second',
              'interface': 'wlan2',
            }),
          ],
          clientInterface: 'wlan2',
        );

        expect(res.ok, isTrue);
        expect(res.target!.serverInterface, 'wlan2');
        expect(res.target!.serverAmbiguous, isFalse);
      });

      test('a disabled server on the requested interface is never a target', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'interface': 'wlan2', 'disabled': 'yes'})],
          clientInterface: 'wlan2',
        );

        expect(res.ok, isFalse);
        expect(res.failure!.code, HotspotResolutionCodes.noHotspotServer);
      });

      test('a blank clientInterface keeps the discovery path', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1')],
          servers: [server({'interface': 'bridge-local'})],
          clientInterface: '   ',
        );

        expect(res.ok, isTrue);
        expect(res.target!.serverInterface, 'bridge-local');
      });
    });

    group('target fields exposed to the publish path', () {
      test('exposes html-directory and override read from the resolved profile', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [
            profile('hsprof1', {
              'html-directory': 'custom-portal',
              'html-directory-override': 'legacy-dir',
            }),
          ],
          servers: [server()],
        );

        expect(res.ok, isTrue);
        final t = res.target!;
        expect(t.profileId, '*p-hsprof1');
        expect(t.htmlDirectory, 'custom-portal');
        expect(t.htmlDirectoryOverride, 'legacy-dir');
      });

      test('defaults an empty html-directory to "hotspot"', () {
        final res = resolveHotspotTarget(
          profilesReadOk: true,
          serversReadOk: true,
          profiles: [profile('hsprof1', {'html-directory': ''})],
          servers: [server()],
        );

        expect(res.ok, isTrue);
        expect(res.target!.htmlDirectory, 'hotspot');
      });
    });
  });

  group('staged publish verification (no false success)', () {
    PublishVerificationStage pass([String detail = 'ok']) =>
        PublishVerificationStage(PublishVerificationStage.pass, detail);

    HotspotPublishVerification allPass() => HotspotPublishVerification(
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
        );

    test('notTestedStage labels a stage NOT_TESTED with a reason', () {
      final s = notTestedStage('لا يوجد اتصال');
      expect(s.status, PublishVerificationStage.notTested);
      expect(s.detail, contains('لا يوجد اتصال'));
    });

    test('the default NOT_TESTED reason states that no field test ran', () {
      expect(notTestedNoFieldAccess, contains('لم يُجرَ اختبار ميداني'));
    });

    test('fullyOperational requires EVERY stage proven', () {
      final v = allPass();
      expect(v.fullyOperational, isTrue);

      final withUnprovenHttp = HotspotPublishVerification(
        filesUploaded: pass(),
        filesVerifiedBySize: pass(),
        filesVerifiedByContent: pass(),
        profileBoundToServer: pass(),
        htmlDirectorySwitch: pass(),
        pageServedOverHttp: notTestedStage('لا يوجد اتصال'),
        authentication: pass(),
      );
      expect(withUnprovenHttp.fullyOperational, isFalse);

      final withFailedAuth = HotspotPublishVerification(
        filesUploaded: pass(),
        filesVerifiedBySize: pass(),
        filesVerifiedByContent: pass(),
        profileBoundToServer: pass(),
        htmlDirectorySwitch: pass(),
        pageServedOverHttp: pass(),
        authentication: PublishVerificationStage(
            PublishVerificationStage.fail, 'CHAP rejected'),
      );
      expect(withFailedAuth.fullyOperational, isFalse);
    });

    test('upload + switch proven but page/auth unproven is NEVER a working portal', () {
      // The historical false-success shape, mirrored from the API/Agent suites.
      final v = HotspotPublishVerification(
        filesUploaded: pass('uploaded'),
        filesVerifiedBySize: pass('sizes match'),
        filesVerifiedByContent: notTestedStage('لا يوجد اتصال'),
        profileBoundToServer: pass('bound'),
        htmlDirectorySwitch: pass('switched'),
        pageServedOverHttp: notTestedStage('لا يوجد اتصال'),
        authentication: notTestedStage('لا يوجد اتصال'),
      );

      expect(v.fullyOperational, isFalse);
      expect(v.pageServedOverHttp.status, PublishVerificationStage.notTested);
      expect(v.authentication.status, PublishVerificationStage.notTested);
    });

    test('toJson reports every stage plus the fullyOperational flag', () {
      final json = allPass().toJson();
      expect(json['fullyOperational'], isTrue);
      expect(
        (json as Map).keys.toSet(),
        containsAll([
          'filesUploaded',
          'filesVerifiedBySize',
          'filesVerifiedByContent',
          'profileBoundToServer',
          'htmlDirectorySwitch',
          'networkPreconditions',
          'pageServedOverHttp',
          'captiveRedirect',
          'loginPageRendered',
          'authentication',
        ]),
      );
      expect(json.length, 11); // 10 stages + the flag — nothing hidden
    });

    test('a LEGACY 7-stage payload (no new stages) can never read as fully operational', () {
      // Backward compatibility means "still parseable", NOT "still
      // claimable": a payload without the three independent stages is
      // missing evidence, so fromJson must default them to NOT_TESTED.
      final legacy = HotspotPublishVerification.fromJson(const {
        'filesUploaded': {'status': 'PASS'},
        'filesVerifiedBySize': {'status': 'PASS'},
        'filesVerifiedByContent': {'status': 'PASS'},
        'profileBoundToServer': {'status': 'PASS'},
        'htmlDirectorySwitch': {'status': 'PASS'},
        'pageServedOverHttp': {'status': 'PASS'},
        'authentication': {'status': 'PASS'},
      });

      expect(legacy.networkPreconditions.status, PublishVerificationStage.notTested);
      expect(legacy.captiveRedirect.status, PublishVerificationStage.notTested);
      expect(legacy.loginPageRendered.status, PublishVerificationStage.notTested);
      expect(legacy.fullyOperational, isFalse);
    });
  });
}
