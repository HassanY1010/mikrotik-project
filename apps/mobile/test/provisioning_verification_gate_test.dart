/// Problem 1 — Dart success-gate acceptance suite.
///
/// The single shared definition of the provisioning verdict lives in
/// `PlanVerificationOutcome`: `VERIFIED_READY` may only be declared when every
/// REQUIRED check is proven on a live read AND — when the plan provisions
/// connectivity — the ping was actually PROVEN. This suite pins the gate:
///
///  * `success` (overallStatus == VERIFIED_READY) ⇔ `canDeclareFullSuccess`
///  * ping UNKNOWN blocks full success exactly like the API's shared gate
///    (never a proven success, never silently a proven failure either)
///  * failure reasons are specific and keep `diagnosticsMessage` visible
///  * the default route / ping target derive from the LIVE route table —
///    never from a cosmetic hard-coded `8.8.8.8`
///
/// Pure unit tests: no sockets, no router, no device.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/router_provisioning_models.dart';
import 'package:mobile/core/services/provisioning_verification.dart';

ProvisionCheckModel _check(
  String key,
  String state, {
  bool required = true,
  String label = '',
  String detail = '',
}) =>
    ProvisionCheckModel(
      key: key,
      label: label.isEmpty ? key : label,
      state: state,
      detail: detail,
      required: required,
    );

PlanVerificationOutcome _outcome({
  List<ProvisionCheckModel>? checks,
  ProvisionPingOutcome? ping,
  bool pingRequired = true,
  ProvisionPingOutcome? gatewayPing,
}) =>
    PlanVerificationOutcome(
      checks: checks ??
          const [
            ProvisionCheckModel(key: 'BRIDGE:bridge-hotspot', label: 'الجسر', state: 'VERIFIED'),
            ProvisionCheckModel(key: 'DEFAULT_ROUTE', label: 'المسار الافتراضي', state: 'VERIFIED'),
          ],
      ping: ping ?? const ProvisionPingOutcome(state: 'VERIFIED', packetsReceived: 3, packetsSent: 3),
      pingRequired: pingRequired,
      gatewayPing: gatewayPing ?? PlanVerificationOutcome.unknownGatewayPing,
    );

void main() {
  group('Problem 1 — success gate (VERIFIED_READY ⇔ canDeclareFullSuccess)', () {
    test('proven checks + proven ping → VERIFIED_READY and full success', () {
      final outcome = _outcome();

      expect(outcome.canDeclareFullSuccess, isTrue);
      expect(outcome.overallStatus, 'VERIFIED_READY');

      final model = outcome.toVerificationModel();
      expect(model.overallStatus, 'VERIFIED_READY');
      expect(model.internetReachable, isTrue);
    });

    test('ping UNKNOWN (ping required) blocks full success with a specific reason', () {
      final outcome = _outcome(
        ping: ProvisionPingOutcome.unknown('لا يوجد هدف ping مشتق من المسار الافتراضي الحيّ'),
      );

      expect(outcome.pingBlockingUnknown, isTrue);
      expect(outcome.canDeclareFullSuccess, isFalse);
      expect(outcome.overallStatus, isNot('VERIFIED_READY'));
      expect(outcome.overallStatus, 'PARTIALLY_VERIFIED');

      // The reason names the ping gap AND keeps the diagnostics visible.
      expect(outcome.blockingLabels.join('\n'), contains('تعذر إثبات الاتصال الخارجي (Ping)'));
      expect(outcome.diagnosticsMessage, contains('تعذر إعلان نجاح كامل'));
      expect(outcome.diagnosticsMessage, contains('تعذر إثبات الاتصال الخارجي (Ping)'));

      final model = outcome.toVerificationModel();
      expect(model.overallStatus, isNot('VERIFIED_READY'));
      expect(model.internetReachable, isFalse);
    });

    test('ping FAILED (ping required) blocks full success and is never masked', () {
      final outcome = _outcome(
        ping: const ProvisionPingOutcome(state: 'FAILED', packetsReceived: 0, packetsSent: 3),
      );

      expect(outcome.pingBlockingFailure, isTrue);
      expect(outcome.canDeclareFullSuccess, isFalse);
      expect(outcome.overallStatus, isNot('VERIFIED_READY'));
      expect(outcome.blockingLabels.join('\n'), contains('فشل'));
      expect(outcome.diagnosticsMessage, contains('تعذر إعلان نجاح كامل'));
    });

    test('a REQUIRED check still UNKNOWN blocks full success', () {
      final outcome = _outcome(
        checks: const [
          ProvisionCheckModel(key: 'BRIDGE:bridge-hotspot', label: 'الجسر', state: 'VERIFIED'),
          ProvisionCheckModel(
            key: 'DEFAULT_ROUTE',
            label: 'المسار الافتراضي',
            state: 'UNKNOWN',
            detail: 'تعذر قراءة /ip/route',
          ),
        ],
      );

      expect(outcome.hasUnknownRequired, isTrue);
      expect(outcome.canDeclareFullSuccess, isFalse);
      expect(outcome.overallStatus, isNot('VERIFIED_READY'));
      expect(outcome.blockingLabels.join('\n'), contains('المسار الافتراضي'));
      expect(outcome.blockingLabels.join('\n'), contains('لم يتم التحقق'));
    });

    test('an OPTIONAL unknown/failed check never blocks a proven plan', () {
      final outcome = _outcome(
        checks: const [
          ProvisionCheckModel(key: 'BRIDGE:bridge-hotspot', label: 'الجسر', state: 'VERIFIED'),
          ProvisionCheckModel(key: 'NTP', label: 'NTP', state: 'UNKNOWN', required: false),
        ],
      );

      expect(outcome.canDeclareFullSuccess, isTrue);
      expect(outcome.overallStatus, 'VERIFIED_READY');
    });

    test('ping not required (no connectivity plan): an UNKNOWN ping never fabricates proof', () {
      final outcome = _outcome(
        ping: ProvisionPingOutcome.unknown('الخطة لا تشمل اتصالاً — لا يُطلب ping'),
        pingRequired: false,
      );

      expect(outcome.pingBlockingUnknown, isFalse);
      expect(outcome.canDeclareFullSuccess, isTrue);
      expect(outcome.overallStatus, 'VERIFIED_READY');
      // …but the model still reports the ping honestly (never claimed proven).
      expect(outcome.toVerificationModel().internetReachable, isFalse);
    });

    test('invariant sweep: VERIFIED_READY ⇔ canDeclareFullSuccess, and the model never lies', () {
      const states = ['VERIFIED', 'FAILED', 'UNKNOWN'];
      const pingStates = ['VERIFIED', 'FAILED', 'UNKNOWN'];
      final checkStates = <String, String>{};
      var combos = 0;

      for (final a in states) {
        for (final b in states) {
          checkStates
            ..['BRIDGE:bridge-hotspot'] = a
            ..['DEFAULT_ROUTE'] = b;
          for (final pingState in pingStates) {
            for (final pingRequired in [true, false]) {
              final outcome = PlanVerificationOutcome(
                checks: [
                  _check('BRIDGE:bridge-hotspot', checkStates['BRIDGE:bridge-hotspot']!),
                  _check('DEFAULT_ROUTE', checkStates['DEFAULT_ROUTE']!),
                ],
                ping: ProvisionPingOutcome(
                  state: pingState,
                  packetsReceived: pingState == 'VERIFIED' ? 3 : 0,
                  packetsSent: 3,
                ),
                pingRequired: pingRequired,
              );
              combos++;

              // The prohibited combination can never be produced by the gate.
              if (outcome.overallStatus == 'VERIFIED_READY') {
                expect(outcome.canDeclareFullSuccess, isTrue);
              } else {
                expect(outcome.canDeclareFullSuccess, isFalse);
              }
              if (!outcome.canDeclareFullSuccess) {
                expect(outcome.overallStatus, isNot('VERIFIED_READY'));
                expect(outcome.blockingLabels, isNotEmpty);
                expect(outcome.diagnosticsMessage, contains('تعذر إعلان نجاح كامل'));
              }

              // The verification model reports exactly the same verdict.
              final model = outcome.toVerificationModel();
              expect(model.overallStatus, outcome.overallStatus);
              if (model.overallStatus == 'VERIFIED_READY') {
                expect(outcome.canDeclareFullSuccess, isTrue);
              }
            }
          }
        }
      }

      expect(combos, 54);
    });

    test('security policies are never fabricated: no proven checks → false', () {
      final outcome = _outcome(
        checks: const [
          ProvisionCheckModel(key: 'BRIDGE:bridge-hotspot', label: 'الجسر', state: 'VERIFIED'),
        ],
      );

      expect(outcome.toVerificationModel().securityPoliciesVerified, isFalse);
    });
  });

  group('Problem 1 — default-route proof & ping target (live state, no cosmetic 8.8.8.8)', () {
    test('liveDefaultRouteGateway: picks an ACTIVE default route, skips disabled/inactive', () {
      expect(
        liveDefaultRouteGateway([
          {'dst-address': '10.0.0.0/24', 'gateway': '192.168.1.1'},
          {'dst-address': '0.0.0.0/0', 'disabled': 'yes', 'gateway': '192.168.1.1'},
          {'dst-address': '0.0.0.0/0', 'active': 'no', 'gateway': '192.168.1.2'},
          {'dst-address': '0.0.0.0/0', 'active': 'yes', 'gateway': '192.168.1.3%ether1'},
        ]),
        '192.168.1.3',
      );
      expect(liveDefaultRouteGateway(const []), isNull);
      expect(liveDefaultRouteGateway(null), isNull);
      expect(
        liveDefaultRouteGateway([
          {'dst-address': '0.0.0.0/0', 'disabled': 'yes', 'gateway': '192.168.1.1'},
        ]),
        isNull,
      );
    });

    test('liveDefaultRouteCheck: verdict comes ONLY from the live route table', () {
      // Unreadable route table → UNKNOWN (not a proven failure, not a proof).
      final unreadable = liveDefaultRouteCheck(null, 'ETIMEDOUT reading routes');
      expect(unreadable.state, 'UNKNOWN');
      expect(unreadable.detail, contains('/ip/route'));
      expect(unreadable.required, isTrue);

      // Never read → UNKNOWN, fail-closed.
      expect(liveDefaultRouteCheck(null, null).state, 'UNKNOWN');

      // Read OK + active default route → VERIFIED with the real gateway.
      final proven = liveDefaultRouteCheck([
        {'dst-address': '0.0.0.0/0', 'active': 'yes', 'gateway': '192.168.1.1'},
      ], null);
      expect(proven.state, 'VERIFIED');
      expect(proven.detail, contains('192.168.1.1'));

      // Read OK + no active default route → FAILED with a specific reason.
      final missing = liveDefaultRouteCheck(const [], null);
      expect(missing.state, 'FAILED');
      expect(missing.detail, contains('0.0.0.0/0'));
    });

    test('collectionsForExpectations always reads /ip/route for connectivity plans', () {
      const dhcpPlan = [
        PlanExpectation(
          key: 'DHCP_CLIENT:ether1',
          label: 'عميل DHCP',
          collection: '/ip/dhcp-client',
          identity: {'interface': 'ether1'},
          desired: {'interface': 'ether1'},
        ),
      ];
      expect(collectionsForExpectations(dhcpPlan), contains('/ip/route'));

      const hotspotOnlyPlan = [
        PlanExpectation(
          key: 'POOL:hs-pool',
          label: 'Pool',
          collection: '/ip/pool',
          identity: {'name': 'hs-pool'},
          desired: {'name': 'hs-pool'},
        ),
      ];
      expect(collectionsForExpectations(hotspotOnlyPlan), isNot(contains('/ip/route')));
    });

    test('ping target: plan target → live default-route gateway → null (explained UNKNOWN)', () {
      // 1) Plan-derived target wins (explicit DEFAULT_ROUTE gateway).
      final planTarget = [
        const PlanExpectation(
          key: 'DEFAULT_ROUTE',
          label: 'المسار الافتراضي',
          collection: '/ip/route',
          desired: {'gateway': '10.0.0.1%ether1'},
        ),
      ];
      expect(derivePingTarget(planTarget), '10.0.0.1');

      // 2) No plan target → the LIVE default-route gateway is used.
      final noTargetPlan = [
        const PlanExpectation(
          key: 'DHCP_CLIENT:ether1',
          label: 'عميل DHCP',
          collection: '/ip/dhcp-client',
          identity: {'interface': 'ether1'},
          desired: {'interface': 'ether1'},
        ),
      ];
      final target = derivePingTarget(noTargetPlan) ??
          liveDefaultRouteGateway([
            {'dst-address': '0.0.0.0/0', 'active': 'yes', 'gateway': '192.168.1.1'},
          ]);
      expect(target, '192.168.1.1');

      // 3) Nothing derivable → null (the caller must report an EXPLAINED
      //    UNKNOWN ping; a cosmetic public IP such as 8.8.8.8 is never
      //    substituted to fake a connectivity proof).
      final nothing = derivePingTarget(noTargetPlan) ??
          liveDefaultRouteGateway([
            {'dst-address': '0.0.0.0/0', 'disabled': 'yes', 'gateway': '192.168.1.1'},
          ]);
      expect(nothing, isNull);
    });

    test('the bridge (subscriber) address is never used as a ping target', () {
      final plan = [
        const PlanExpectation(
          key: 'BRIDGE:bridge-hotspot',
          label: 'الجسر',
          collection: '/interface/bridge',
          desired: {'name': 'bridge-hotspot'},
        ),
        const PlanExpectation(
          key: 'IP_ADDRESS:lan',
          label: 'عنوان LAN',
          collection: '/ip/address',
          desired: {'interface': 'bridge-hotspot', 'address': '10.5.50.1/24'},
        ),
      ];
      expect(derivePingTarget(plan), isNull);
    });
  });

  group('Internet test destination (وجهة اختبار الإنترنت) — explicit only, never defaulted', () {
    test('no supplied destination → null target with an explained UNKNOWN reason and NO default IP', () {
      for (final raw in [null, '', '   ']) {
        final resolved = InternetProbeTarget.resolve(raw);
        expect(resolved.target, isNull);
        expect(resolved.error, isNotNull);
        expect(resolved.error, contains('UNKNOWN'));
        // لا قيمة افتراضية: السبب نصّ صريح ولا يخفي عنواناً تلقائياً.
        expect(RegExp(r'\d{1,3}(\.\d{1,3}){3}').hasMatch(resolved.error!), isFalse);
      }
    });

    test('private / loopback / link-local / CGNAT / TEST-NET / multicast are rejected as internet proof', () {
      const rejected = [
        '192.168.1.1',
        '10.1.2.3',
        '172.16.0.1',
        '172.31.255.254',
        '127.0.0.1',
        '169.254.1.1',
        '100.64.0.1',
        '100.127.255.254',
        '0.0.0.0',
        '224.0.0.1',
        '240.0.0.1',
        '192.0.2.1',
        '198.51.100.9',
        '203.0.113.7',
        '198.18.0.1',
        '255.255.255.255',
        '999.1.1.1',
        '1.2.3',
        'a.b.c.d',
      ];
      for (final bad in rejected) {
        final resolved = InternetProbeTarget.resolve(bad);
        expect(resolved.target, isNull, reason: '$bad يجب أن يُرفض');
        expect(resolved.error, isNotNull, reason: '$bad يجب أن يحمل سبب رفض');
      }
    });

    test('domains are rejected — DNS health must never mix into the internet verdict', () {
      for (final domain in ['example.com', 'dns.google', 'cloudflare.com', '8.8.8.8.example.com']) {
        final resolved = InternetProbeTarget.resolve(domain);
        expect(resolved.target, isNull);
        expect(resolved.error, contains('IPv4'));
      }
    });

    test('an explicit PUBLIC IPv4 is accepted as the probe target', () {
      for (final ok in ['9.9.9.9', '208.67.222.222', '142.250.185.14', '4.2.2.1']) {
        final resolved = InternetProbeTarget.resolve('  $ok  ');
        expect(resolved.target, ok);
        expect(resolved.error, isNull);
      }
    });

    test('isPublicIpv4 accepts only globally routable unicast space', () {
      expect(isPublicIpv4('9.9.9.9'), isTrue);
      expect(isPublicIpv4('142.250.185.14'), isTrue);
      expect(isPublicIpv4('192.168.0.10'), isFalse);
      expect(isPublicIpv4('10.0.0.1'), isFalse);
      expect(isPublicIpv4('100.64.9.9'), isFalse);
      expect(isPublicIpv4('127.0.0.1'), isFalse);
      expect(isPublicIpv4('203.0.113.1'), isFalse);
      expect(isPublicIpv4('224.0.0.1'), isFalse);
    });
  });

  group('GATEWAY_REACHABLE vs INTERNET_REACHABLE — strictly separate verdicts', () {
    const gatewayOk = ProvisionPingOutcome(
      state: 'VERIFIED',
      packetsReceived: 3,
      packetsSent: 3,
      detail: 'بوابة المسار الافتراضي 192.168.1.1 تستجيب',
    );
    const gatewayDown = ProvisionPingOutcome(
      state: 'FAILED',
      packetsReceived: 0,
      packetsSent: 3,
      detail: 'بوابة المسار الافتراضي 192.168.1.1 لا تستجيب',
    );
    const externalUnknown = ProvisionPingOutcome(
      state: 'UNKNOWN',
      detail: 'لم يُحدد هدف فحص خارجي صريح (وجهة اختبار الإنترنت)',
    );

    test('req 6: reachable gateway + FAILED external probe → NEVER a false success', () {
      final outcome = _outcome(
        ping: const ProvisionPingOutcome(state: 'FAILED', packetsReceived: 0, packetsSent: 3),
        gatewayPing: gatewayOk,
      );

      expect(outcome.gatewayPing.state, 'VERIFIED');
      expect(outcome.pingBlockingFailure, isTrue);
      expect(outcome.canDeclareFullSuccess, isFalse);
      expect(outcome.overallStatus, isNot('VERIFIED_READY'));
      expect(outcome.diagnosticsMessage, contains('تعذر إعلان نجاح كامل'));
      // البوابة السليمة لا تُذكَّر كسبب للفشل ولا كإثبات نجاح.
      expect(outcome.blockingLabels.join('\n'), isNot(contains('البوابة')));
      expect(outcome.diagnosticsMessage, isNot(contains('تمت قراءة الحالة الفعلية')));

      final model = outcome.toVerificationModel();
      expect(model.internetReachable, isFalse);
      expect(model.gatewayReachable, isTrue);
    });

    test('reachable gateway + UNKNOWN external probe (no destination) → NOT VERIFIED_READY', () {
      final outcome = _outcome(ping: externalUnknown, gatewayPing: gatewayOk);

      expect(outcome.pingBlockingUnknown, isTrue);
      expect(outcome.pingBlockingFailure, isFalse);
      expect(outcome.canDeclareFullSuccess, isFalse);
      expect(outcome.overallStatus, 'PARTIALLY_VERIFIED');
      expect(outcome.diagnosticsMessage, contains('تعذر إعلان نجاح كامل'));
      // البوابة السليمة لا تحوّل غياب الإثبات إلى نجاح.
      expect(outcome.diagnosticsMessage, isNot(contains('تمت قراءة الحالة الفعلية')));
    });

    test('req 7: FAILED gateway never blocks a proven external probe — gateway-only note', () {
      final outcome = _outcome(gatewayPing: gatewayDown);

      expect(outcome.ping.state, 'VERIFIED');
      expect(outcome.canDeclareFullSuccess, isTrue);
      expect(outcome.overallStatus, 'VERIFIED_READY');
      expect(outcome.pingBlockingFailure, isFalse);
      expect(outcome.pingBlockingUnknown, isFalse);
      // ملاحظة البوابة صريحة: نتيجة فحص بوابة فقط وليست دليلاً على انقطاع الإنترنت.
      expect(outcome.diagnosticsMessage, contains('GATEWAY_REACHABLE'));
      expect(outcome.diagnosticsMessage, contains('وليست دليلاً على انقطاع الإنترنت'));
      expect(outcome.diagnosticsMessage, isNot(contains('تعذر إعلان نجاح كامل')));
      expect(outcome.diagnosticsMessage, contains('إثبات الإنترنت بالفحص الخارجي'));

      final model = outcome.toVerificationModel();
      expect(model.internetReachable, isTrue);
      expect(model.gatewayReachable, isFalse);
      expect(model.gatewayPingStatus, 'FAILED');
    });

    test('invariant: the gateway outcome never changes the verdict — only the external probe decides', () {
      const gateways = [gatewayOk, gatewayDown, PlanVerificationOutcome.unknownGatewayPing];
      const externals = [
        ProvisionPingOutcome(state: 'VERIFIED', packetsReceived: 3, packetsSent: 3),
        ProvisionPingOutcome(state: 'FAILED', packetsReceived: 0, packetsSent: 3),
        externalUnknown,
      ];
      for (final gw in gateways) {
        for (final ext in externals) {
          final withGw = _outcome(ping: ext, gatewayPing: gw);
          final withoutGw = _outcome(ping: ext);
          expect(withGw.canDeclareFullSuccess, withoutGw.canDeclareFullSuccess);
          expect(withGw.overallStatus, withoutGw.overallStatus);
          expect(withGw.pingBlockingFailure, withoutGw.pingBlockingFailure);
          expect(withGw.pingBlockingUnknown, withoutGw.pingBlockingUnknown);
          // بوابة سليمة + إثبات إنترنت غير مثبت ⇒ لا نجاح إطلاقاً.
          if (gw.state == 'VERIFIED' && ext.state != 'VERIFIED') {
            expect(withGw.canDeclareFullSuccess, isFalse);
          }
        }
      }
    });
  });
}
