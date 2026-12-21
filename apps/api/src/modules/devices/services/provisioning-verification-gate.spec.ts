import {
  buildOutcome,
  collectionsForExpectations,
  evaluatePlanVerification,
  isPublicIpv4,
  liveDefaultRouteCheck,
  liveDefaultRouteGateway,
  resolveInternetProbeTarget,
  type PingOutcome,
  type PlanCheck,
  type PlanExpectation,
} from './provisioning-verification';

/**
 * Acceptance tests for Problem 1 — the unified success / verification gate.
 *
 * Invariants proven here:
 *   1. A required ping that is UNKNOWN (not proven) may NEVER be declared as
 *      a full success: it blocks VERIFIED_READY and downgrades the verdict to
 *      PARTIALLY_VERIFIED with an explicit blocking reason.
 *   2. UNKNOWN is never a proven success and never a proven network failure.
 *   3. A connectivity plan always carries a DEFAULT_ROUTE proof derived from
 *      the LIVE route table (no assumed `/ip/route/add`, no cosmetic target).
 *   4. `success:false` can never be paired with `VERIFIED_READY` — the
 *      shared engine and the API LOCAL gate consume the same rules.
 */

const VERIFIED_PING: PingOutcome = {
  state: 'VERIFIED',
  packetsReceived: 3,
  packetsSent: 3,
  detail: 'استجاب 3 حزم',
};

const UNKNOWN_PING: PingOutcome = {
  state: 'UNKNOWN',
  packetsReceived: 0,
  packetsSent: 0,
  detail: 'لا يحتوي الخطة على هدف IPv4 صالح ولا يوجد مسار افتراضي نشط',
};

const FAILED_PING: PingOutcome = {
  state: 'FAILED',
  packetsReceived: 0,
  packetsSent: 3,
  detail: 'لم تصل أي استجابة',
};

const mkCheck = (state: PlanCheck['state'], required = true): PlanCheck => ({
  key: `CHECK:${state}:${Math.random()}`,
  label: `إعداد ${state}`,
  state,
  detail: `تفاصيل ${state}`,
  required,
});

const dhcpExpectation = (): PlanExpectation => ({
  key: 'DHCP_CLIENT:ether1',
  label: 'عميل DHCP على ether1',
  collection: '/ip/dhcp-client',
  absent: false,
  singleton: false,
  identity: { interface: 'ether1' },
  desired: { interface: 'ether1' },
  identifiable: true,
});

const activeDefaultRouteRow = (gateway = '192.168.1.1'): Record<string, string> => ({
  'dst-address': '0.0.0.0/0',
  gateway,
  disabled: 'no',
  active: 'yes',
  status: 'active',
});

describe('Problem 1 — unified verification gate (shared engine)', () => {
  describe('buildOutcome: a required ping must be PROVEN, never assumed', () => {
    it('ping UNKNOWN + every setting VERIFIED → NOT VERIFIED_READY (PARTIALLY_VERIFIED with an explicit ping reason)', () => {
      const outcome = buildOutcome([mkCheck('VERIFIED'), mkCheck('VERIFIED')], UNKNOWN_PING, true);

      expect(outcome.pingBlockingUnknown).toBe(true);
      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(outcome.blockingLabels.join(' ')).toContain('تعذر إثبات الاتصال الخارجي (Ping)');
      expect(outcome.diagnosticsMessage).toContain('تعذر إعلان نجاح كامل');
      // UNKNOWN is never a proven network failure either.
      expect(outcome.pingBlockingFailure).toBe(false);
    });

    it('ping VERIFIED + every setting VERIFIED → VERIFIED_READY (the gate still allows honest success)', () => {
      const outcome = buildOutcome([mkCheck('VERIFIED'), mkCheck('VERIFIED')], VERIFIED_PING, true);

      expect(outcome.canDeclareFullSuccess).toBe(true);
      expect(outcome.overallStatus).toBe('VERIFIED_READY');
      expect(outcome.blockingLabels).toHaveLength(0);
    });

    it('ping FAILED + every setting VERIFIED → PARTIALLY_VERIFIED with the failure label (never ready)', () => {
      const outcome = buildOutcome([mkCheck('VERIFIED')], FAILED_PING, true);

      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(outcome.pingBlockingFailure).toBe(true);
      expect(outcome.pingBlockingUnknown).toBe(false);
      expect(outcome.blockingLabels.join(' ')).toContain('Ping) فشل');
    });

    it('ping UNKNOWN on a plan that does NOT provision connectivity is not blocking (ping not required)', () => {
      const outcome = buildOutcome([mkCheck('VERIFIED')], UNKNOWN_PING, false);

      expect(outcome.pingBlockingUnknown).toBe(false);
      expect(outcome.canDeclareFullSuccess).toBe(true);
      expect(outcome.overallStatus).toBe('VERIFIED_READY');
    });

    it('an UNKNOWN required setting is never proven success — VERIFIED ping does not rescue it', () => {
      const outcome = buildOutcome([mkCheck('VERIFIED'), mkCheck('UNKNOWN')], VERIFIED_PING, true);

      expect(outcome.hasUnknownRequired).toBe(true);
      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(outcome.blockingLabels.join(' ')).toContain('لم يتم التحقق');
    });

    it('a FAILED required setting with nothing proven → VERIFICATION_FAILED (UNKNOWN ping does not turn failure into partial)', () => {
      const outcome = buildOutcome([mkCheck('FAILED')], UNKNOWN_PING, true);

      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).toBe('VERIFICATION_FAILED');
    });

    it('invariant: VERIFIED_READY is emitted only together with canDeclareFullSuccess', () => {
      const pings: PingOutcome[] = [VERIFIED_PING, UNKNOWN_PING, FAILED_PING];
      const states: Array<PlanCheck['state']>[] = [
        ['VERIFIED'],
        ['UNKNOWN'],
        ['FAILED'],
        ['VERIFIED', 'UNKNOWN'],
        ['VERIFIED', 'FAILED'],
      ];
      for (const ping of pings) {
        for (const required of [true, false]) {
          for (const state of states) {
            const outcome = buildOutcome(state.map((s) => mkCheck(s)), ping, required);
            if (outcome.overallStatus === 'VERIFIED_READY') {
              expect(outcome.canDeclareFullSuccess).toBe(true);
            }
            // UNKNOWN never proves success and never proves failure.
            if (ping.state === 'UNKNOWN' && required) {
              expect(outcome.canDeclareFullSuccess).toBe(false);
              expect(outcome.pingBlockingFailure).toBe(false);
            }
          }
        }
      }
    });
  });

  describe('DEFAULT_ROUTE proof is derived from the LIVE route table', () => {
    it('liveDefaultRouteGateway reads the first active, enabled 0.0.0.0/0 gateway', () => {
      expect(liveDefaultRouteGateway([activeDefaultRouteRow('192.168.1.1')])).toBe('192.168.1.1');
      // `%iface` suffix and ECMP comma lists are normalized.
      expect(liveDefaultRouteGateway([activeDefaultRouteRow('10.0.0.1%ether1')])).toBe('10.0.0.1');
      expect(liveDefaultRouteGateway([activeDefaultRouteRow('10.0.0.1,10.0.0.2')])).toBe('10.0.0.1');
      expect(liveDefaultRouteGateway([])).toBeNull();
      expect(liveDefaultRouteGateway(undefined)).toBeNull();
    });

    it('liveDefaultRouteGateway never trusts disabled or inactive rows', () => {
      expect(
        liveDefaultRouteGateway([{ ...activeDefaultRouteRow(), disabled: 'yes' }]),
      ).toBeNull();
      expect(
        liveDefaultRouteGateway([{ ...activeDefaultRouteRow(), active: 'no' }]),
      ).toBeNull();
      expect(
        liveDefaultRouteGateway([{ ...activeDefaultRouteRow(), status: 'inactive' }]),
      ).toBeNull();
      // Non-default destinations never count.
      expect(
        liveDefaultRouteGateway([{ ...activeDefaultRouteRow(), 'dst-address': '10.0.0.0/24' }]),
      ).toBeNull();
    });

    it('liveDefaultRouteCheck: live active route → VERIFIED; proven absence → FAILED; unread/unknown → UNKNOWN', () => {
      const verified = liveDefaultRouteCheck([activeDefaultRouteRow('192.168.1.1')], undefined);
      expect(verified.state).toBe('VERIFIED');
      expect(verified.required).toBe(true);
      expect(verified.detail).toContain('192.168.1.1');

      const failed = liveDefaultRouteCheck([], undefined);
      expect(failed.state).toBe('FAILED');
      expect(failed.required).toBe(true);

      const unread = liveDefaultRouteCheck(undefined, undefined);
      expect(unread.state).toBe('UNKNOWN');

      const readError = liveDefaultRouteCheck(undefined, 'timeout');
      expect(readError.state).toBe('UNKNOWN');
      expect(readError.detail).toContain('timeout');
    });

    it('evaluatePlanVerification synthesizes a DEFAULT_ROUTE check for DHCP plans without an explicit route expectation', () => {
      const expectations = [dhcpExpectation()];
      const outcome = evaluatePlanVerification({
        expectations,
        liveRows: {
          '/ip/dhcp-client': [{ interface: 'ether1' }],
          '/ip/route': [activeDefaultRouteRow('192.168.1.1')],
        },
        readErrors: {},
        ping: VERIFIED_PING,
      });

      const routeChecks = outcome.checks.filter((c) => c.key === 'DEFAULT_ROUTE');
      expect(routeChecks).toHaveLength(1);
      expect(routeChecks[0].state).toBe('VERIFIED');
      // A fully proven DHCP plan with a proven ping may declare success.
      expect(outcome.canDeclareFullSuccess).toBe(true);
      expect(outcome.overallStatus).toBe('VERIFIED_READY');
    });

    it('DHCP plan with NO live default route → DEFAULT_ROUTE FAILED → not ready (no assumed route)', () => {
      const outcome = evaluatePlanVerification({
        expectations: [dhcpExpectation()],
        liveRows: {
          '/ip/dhcp-client': [{ interface: 'ether1' }],
          '/ip/route': [],
        },
        readErrors: {},
        ping: VERIFIED_PING,
      });

      const routeCheck = outcome.checks.find((c) => c.key === 'DEFAULT_ROUTE');
      expect(routeCheck?.state).toBe('FAILED');
      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).not.toBe('VERIFIED_READY');
    });

    it('DHCP plan whose route table could not be read → DEFAULT_ROUTE UNKNOWN (fail-closed, not failure)', () => {
      const outcome = evaluatePlanVerification({
        expectations: [dhcpExpectation()],
        liveRows: { '/ip/dhcp-client': [{ interface: 'ether1' }] },
        readErrors: { '/ip/route': 'connection lost' },
        ping: UNKNOWN_PING,
      });

      const routeCheck = outcome.checks.find((c) => c.key === 'DEFAULT_ROUTE');
      expect(routeCheck?.state).toBe('UNKNOWN');
      expect(outcome.canDeclareFullSuccess).toBe(false);
      expect(outcome.overallStatus).toBe('PARTIALLY_VERIFIED');
      // The ping UNKNOWN is surfaced, not swallowed.
      expect(outcome.blockingLabels.join(' ')).toContain('تعذر إثبات الاتصال الخارجي (Ping)');
    });

    it('an explicit DEFAULT_ROUTE expectation is never duplicated by the synthesized check', () => {
      const explicit: PlanExpectation = {
        key: 'DEFAULT_ROUTE',
        label: 'المسار الافتراضي',
        collection: '/ip/route',
        absent: false,
        singleton: false,
        identity: { 'dst-address': '0.0.0.0/0' },
        desired: { 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1' },
        identifiable: true,
      };
      const outcome = evaluatePlanVerification({
        expectations: [dhcpExpectation(), explicit],
        liveRows: {
          '/ip/dhcp-client': [{ interface: 'ether1' }],
          '/ip/route': [activeDefaultRouteRow('192.168.1.1')],
        },
        readErrors: {},
        ping: VERIFIED_PING,
      });

      expect(outcome.checks.filter((c) => c.key === 'DEFAULT_ROUTE')).toHaveLength(1);
    });

    it('collectionsForExpectations always reads /ip/route for connectivity plans (proof source), never for offline plans', () => {
      expect(collectionsForExpectations([dhcpExpectation()])).toContain('/ip/route');

      const offlinePlan: PlanExpectation = {
        key: 'POOL:hotspot',
        label: 'Pool',
        collection: '/ip/pool',
        absent: false,
        singleton: false,
        identity: { name: 'HOTSPOT' },
        desired: { name: 'HOTSPOT' },
        identifiable: true,
      };
      expect(collectionsForExpectations([offlinePlan])).not.toContain('/ip/route');
    });
  });
});

describe('Internet test destination (وجهة اختبار الإنترنت) — explicit only, never defaulted', () => {
  it('no supplied destination → null target with an explicit UNKNOWN reason and NO default IP anywhere', () => {
    for (const raw of [undefined, null, '', '   ']) {
      const resolved = resolveInternetProbeTarget(raw);
      expect(resolved.target).toBeNull();
      expect(resolved.reason).toBeTruthy();
      expect(resolved.reason).toContain('UNKNOWN');
      // لا قيمة افتراضية: السبب نصّ صريح ولا يخفي عنواناً تلقائياً.
      expect(resolved.reason).not.toMatch(/\d{1,3}(\.\d{1,3}){3}/);
    }
  });

  it('private / loopback / link-local / CGNAT / TEST-NET / multicast addresses are rejected as internet proof', () => {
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
    for (const bad of rejected) {
      const resolved = resolveInternetProbeTarget(bad);
      expect(resolved.target).toBeNull();
      expect(resolved.reason).toBeTruthy();
    }
  });

  it('domains are rejected — DNS health must never mix into the internet verdict', () => {
    for (const domain of ['example.com', 'dns.google', 'cloudflare.com', '8.8.8.8.example.com']) {
      const resolved = resolveInternetProbeTarget(domain);
      expect(resolved.target).toBeNull();
      expect(resolved.reason).toContain('IPv4');
    }
  });

  it('an explicit PUBLIC IPv4 is accepted as the probe target', () => {
    for (const ok of ['9.9.9.9', '208.67.222.222', '142.250.185.14', '4.2.2.1']) {
      const resolved = resolveInternetProbeTarget(`  ${ok}  `);
      expect(resolved.target).toBe(ok);
      expect(resolved.reason).toBeNull();
    }
  });

  it('isPublicIpv4 accepts only globally routable unicast space', () => {
    expect(isPublicIpv4('9.9.9.9')).toBe(true);
    expect(isPublicIpv4('142.250.185.14')).toBe(true);
    expect(isPublicIpv4('192.168.0.10')).toBe(false);
    expect(isPublicIpv4('10.0.0.1')).toBe(false);
    expect(isPublicIpv4('100.64.9.9')).toBe(false);
    expect(isPublicIpv4('127.0.0.1')).toBe(false);
    expect(isPublicIpv4('203.0.113.1')).toBe(false);
    expect(isPublicIpv4('224.0.0.1')).toBe(false);
  });
});

describe('GATEWAY_REACHABLE vs INTERNET_REACHABLE — strictly separate verdicts (buildOutcome)', () => {
  const gatewayOk: PingOutcome = {
    state: 'VERIFIED',
    packetsReceived: 3,
    packetsSent: 3,
    detail: 'بوابة المسار الافتراضي 192.168.1.1 تستجيب',
  };
  const gatewayDown: PingOutcome = {
    state: 'FAILED',
    packetsReceived: 0,
    packetsSent: 3,
    detail: 'بوابة المسار الافتراضي 192.168.1.1 لا تستجيب',
  };
  const externalUnknown: PingOutcome = {
    state: 'UNKNOWN',
    packetsReceived: 0,
    packetsSent: 0,
    detail: 'لم يُحدد هدف فحص خارجي صريح (وجهة اختبار الإنترنت)',
  };

  it('req 6: reachable gateway + FAILED external probe → NEVER a false success', () => {
    const outcome = buildOutcome([mkCheck('VERIFIED')], FAILED_PING, true, gatewayOk);

    expect(outcome.gatewayPing.state).toBe('VERIFIED');
    expect(outcome.pingBlockingFailure).toBe(true);
    expect(outcome.canDeclareFullSuccess).toBe(false);
    expect(outcome.overallStatus).not.toBe('VERIFIED_READY');
    expect(outcome.diagnosticsMessage).toContain('تعذر إعلان نجاح كامل');
    // البوابة السليمة لا تُذكَّر إطلاقاً كسبب للفشل ولا كإثبات نجاح.
    expect(outcome.blockingLabels.join(' ')).not.toContain('البوابة');
    expect(outcome.diagnosticsMessage).not.toContain('تمت قراءة الحالة الفعلية');
  });

  it('reachable gateway + UNKNOWN external probe (no destination) → NOT VERIFIED_READY', () => {
    const outcome = buildOutcome([mkCheck('VERIFIED')], externalUnknown, true, gatewayOk);

    expect(outcome.pingBlockingUnknown).toBe(true);
    expect(outcome.pingBlockingFailure).toBe(false);
    expect(outcome.canDeclareFullSuccess).toBe(false);
    expect(outcome.overallStatus).toBe('PARTIALLY_VERIFIED');
    expect(outcome.diagnosticsMessage).toContain('تعذر إعلان نجاح كامل');
    // البوابة السليمة لا تحوّل غياب الإثبات إلى نجاح.
    expect(outcome.diagnosticsMessage).not.toContain('تمت قراءة الحالة الفعلية');
  });

  it('req 7: FAILED gateway never blocks a proven external probe — gateway-only note, no connection-failure wording', () => {
    const outcome = buildOutcome([mkCheck('VERIFIED')], VERIFIED_PING, true, gatewayDown);

    expect(outcome.ping.state).toBe('VERIFIED');
    expect(outcome.canDeclareFullSuccess).toBe(true);
    expect(outcome.overallStatus).toBe('VERIFIED_READY');
    expect(outcome.blockingLabels).toHaveLength(0);
    expect(outcome.pingBlockingFailure).toBe(false);
    expect(outcome.pingBlockingUnknown).toBe(false);
    // ملاحظة البوابة صريحة: نتيجة فحص بوابة فقط وليست دليلاً على انقطاع الإنترنت.
    expect(outcome.diagnosticsMessage).toContain('GATEWAY_REACHABLE');
    expect(outcome.diagnosticsMessage).toContain('وليست دليلاً على انقطاع الإنترنت');
    expect(outcome.diagnosticsMessage).not.toContain('تعذر إعلان نجاح كامل');
    expect(outcome.diagnosticsMessage).toContain('إثبات الإنترنت بالفحص الخارجي');
  });

  it('invariant: the gateway outcome never changes the verdict — only the external probe decides', () => {
    const gateways: PingOutcome[] = [VERIFIED_PING, FAILED_PING, UNKNOWN_PING];
    const externals: PingOutcome[] = [VERIFIED_PING, FAILED_PING, externalUnknown];
    for (const gw of gateways) {
      for (const ext of externals) {
        const withGw = buildOutcome([mkCheck('VERIFIED')], ext, true, gw);
        const withoutGw = buildOutcome([mkCheck('VERIFIED')], ext, true);
        expect(withGw.canDeclareFullSuccess).toBe(withoutGw.canDeclareFullSuccess);
        expect(withGw.overallStatus).toBe(withoutGw.overallStatus);
        expect(withGw.pingBlockingFailure).toBe(withoutGw.pingBlockingFailure);
        expect(withGw.pingBlockingUnknown).toBe(withoutGw.pingBlockingUnknown);
        // بوابة سليمة + إثبات إنترنت غير مثبت ⇒ لا نجاح إطلاقاً.
        if (gw.state === 'VERIFIED' && ext.state !== 'VERIFIED') {
          expect(withGw.canDeclareFullSuccess).toBe(false);
        }
      }
    }
  });
});
