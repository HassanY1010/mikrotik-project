import { PlanSigningService } from '../../core/security/signing.service';
import { RouterOs7Adapter } from './adapters/routeros7.adapter';
import type { AdapterStageCommandInput } from './adapters/routeros-adapter.interface';
import type { AutoProvisionConfigDto } from './dto/auto-provisioning.dto';
import type {
  AutoProvisioningPlan,
  FullRouterDiscoveryReport,
  ResourceResolutionIssue,
  RouterCapabilities,
} from './interfaces/auto-provisioning.interface';
import { ConfigurationPlannerService } from './services/configuration-planner.service';
import { ProvisioningValidatorService } from './services/provisioning-validator.service';
import { RouterCapabilityService } from './services/router-capability.service';
import { RouterCompatibilityService } from './services/router-compatibility.service';

/**
 * Acceptance tests for Problem 2 — the smart auto-provisioning path must
 * REUSE functionally-compatible resources that carry DIFFERENT names (the
 * advanced flow creates `hs-pool-sudafi` / `dhcp-sudafi` / `hsp-sudafi` /
 * `hs-sudafi`; the smart flow looks for `HOTSPOT` / `Mikrotik`), while:
 *
 *   * ownership is proven by PROPERTIES (exact range, bridge+pool,
 *     hotspot-address/dns-name/html-directory, interface+profile+pool) —
 *     never by a name;
 *   * no resource is ever renamed, resized, rebound, deleted or rewritten;
 *   * more than one functional match is an explicit CONFLICT requiring a
 *     human choice — never a silent pick;
 *   * an unread collection is a DISCOVERY_UNKNOWN fail-closed block, kept
 *     strictly SEPARATE from CONFLICT (unknown ≠ conflict, conflict ≠ unknown);
 *   * reuse surfaces as a non-blocking INFO notice (`RESOURCE_REUSED`), so a
 *     cross-flow adoption is visible in the operator UI, never silent.
 */

const RANGE = '10.5.50.10-10.5.50.254';
const GATEWAY_IP = '10.5.50.1/24';
const GATEWAY_CLEAN = '10.5.50.1';
const DNS_NAME = 'login.sudafi.net';

/** Full per-collection read map — only the overridden key may deviate. */
const ALL_READS_OK: Record<string, 'OK' | 'FAILED' | 'NOT_READ'> = {
  dhcpClients: 'OK',
  ipAddresses: 'OK',
  routes: 'OK',
  pppoeClients: 'OK',
  activeHotspotSessions: 'OK',
  bridges: 'OK',
  bridgePorts: 'OK',
  pools: 'OK',
  dhcpServers: 'OK',
  dhcpNetworks: 'OK',
  natRules: 'OK',
  mangleRules: 'OK',
  filterRules: 'OK',
  hotspotServerProfiles: 'OK',
  hotspotServers: 'OK',
  hotspotUserProfiles: 'OK',
  hotspotUsers: 'OK',
};

function makeConfig(overrides: Partial<AutoProvisionConfigDto> = {}): AutoProvisionConfigDto {
  return {
    template: 'CLEAN_SETUP',
    wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
    lan: {
      bridgeName: 'bridge-hotspot',
      memberInterfaces: ['ether2', 'ether3'],
      gatewayIp: GATEWAY_IP,
      poolName: 'HOTSPOT',
      poolRange: RANGE,
    },
    wireless: { enabled: true, ssid: 'SudaFi-Hot', password: 'Password123', country: 'Sudan' },
    hotspot: {
      serverName: 'Mikrotik',
      serverProfileName: 'Mikrotik',
      dnsName: DNS_NAME,
      defaultRateLimit: '5M/10M',
    },
    queues: { enabled: true },
    system: { identity: 'SudaFi-Main', ntpEnabled: true },
    scheduler: { enableAutoBackupSchedule: true, autoBackupInterval: '12h' },
    securityPolicies: {
      antiTethering: true,
      clientIsolation: true,
      protectManagementAccess: true,
      protectWanAccess: true,
      forceRouterDns: true,
      enforceSingleDevice: true,
      blockUnauthenticatedBypass: true,
    },
    ...overrides,
  };
}

function makeDiscovery(overrides: Partial<FullRouterDiscoveryReport> = {}): FullRouterDiscoveryReport {
  const baseInterfaces = [
    { id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true },
    { id: '*2', name: 'ether2', type: 'ether', disabled: false, running: true },
    { id: '*3', name: 'ether3', type: 'ether', disabled: false, running: false },
    { id: '*4', name: 'ether4', type: 'ether', disabled: false, running: true },
    { id: '*5', name: 'wifi1', type: 'wifi', disabled: false, running: false },
  ];
  const resource = {
    uptime: '3h',
    version: '7.15.2 (stable)',
    cpuLoad: 3,
    freeMemory: 200 * 1024 * 1024,
    totalMemory: 512 * 1024 * 1024,
    freeHdd: 64 * 1024 * 1024,
    totalHdd: 128 * 1024 * 1024,
    boardName: 'hAP ax2',
    model: 'hAP ax2',
    architectureName: 'arm64',
    platform: 'MikroTik',
  };
  const capabilities = new RouterCapabilityService().detectCapabilities({
    resource,
    packages: [{ name: 'routeros', disabled: false }, { name: 'wifi-qcom', disabled: false }],
    interfaces: baseInterfaces,
    wirelessInterfaces: [],
    wifiInterfaces: [{ id: '*5', name: 'wifi1', defaultName: 'wifi1', ssid: 'SudaFi', disabled: false }],
    queueTypes: [{ id: '*q1', name: 'default-small', kind: 'pfifo' }],
  });

  return {
    device: {
      deviceId: 'dev-1',
      deviceName: 'Core Router',
      host: '192.168.50.1',
      boardName: 'hAP ax2',
      model: 'hAP ax2',
      version: '7.15.2',
      majorVersion: 7,
      minorVersion: 15,
      osFamily: 'ROS7',
      architecture: 'arm64',
      platform: 'MikroTik',
      identity: 'Core',
      uptime: '3h',
      cpuLoad: 3,
      freeMemoryBytes: 200 * 1024 * 1024,
      totalMemoryBytes: 512 * 1024 * 1024,
      freeHddBytes: 64 * 1024 * 1024,
      totalHddBytes: 128 * 1024 * 1024,
    },
    capabilities,
    interfacesAssessment: [],
    resource,
    routerboard: { model: 'hAP ax2', serialNumber: 'SN777' },
    packages: [{ name: 'routeros', disabled: false }, { name: 'wifi-qcom', disabled: false }],
    interfaces: baseInterfaces,
    bridges: [],
    bridgePorts: [],
    vlans: [],
    wirelessInterfaces: [],
    wifiInterfaces: [{ id: '*5', name: 'wifi1', defaultName: 'wifi1', ssid: 'SudaFi', disabled: false }],
    ipAddresses: [{ id: '*ip-mgmt', address: '192.168.50.1/24', interface: 'ether4', disabled: false }],
    pools: [],
    dhcpClients: [{ id: '*dc1', interface: 'ether1', disabled: false, status: 'bound' }],
    dhcpServers: [],
    dhcpNetworks: [],
    dnsConfig: { servers: ['1.1.1.1'], allowRemoteRequests: true },
    natRules: [],
    mangleRules: [],
    filterRules: [],
    routes: [{ id: '*rt1', dstAddress: '0.0.0.0/0', gateway: '10.99.0.1', active: true, disabled: false }],
    hotspotServers: [],
    hotspotServerProfiles: [],
    hotspotUserProfiles: [],
    hotspotUsers: [],
    queueTypes: [{ id: '*q1', name: 'default-small', kind: 'pfifo' }],
    schedulers: [],
    existingBackups: [],
    wanRoleAmbiguous: false,
    suggestedWanInterface: 'ether1',
    suggestedLanInterfaces: ['ether2', 'ether3'],
    managementInterface: 'ether4',
    discoveredAt: new Date().toISOString(),
    snapshotHash: 'hash-dev-1',
    ...overrides,
  } as unknown as FullRouterDiscoveryReport;
}

/** Attaches an EXPLICIT read-state map (only keys consulted by adapters matter). */
function withReads(
  report: FullRouterDiscoveryReport,
  overrides: Record<string, 'OK' | 'FAILED' | 'NOT_READ'>,
): FullRouterDiscoveryReport {
  const collectionReads: Record<string, 'OK' | 'FAILED' | 'NOT_READ'> = {
    ...ALL_READS_OK,
    ...overrides,
  };
  const failed = Object.entries(collectionReads)
    .filter(([, state]) => state !== 'OK')
    .map(([key]) => key);
  return {
    ...report,
    discoveryCompleteness: {
      isComplete: failed.length === 0,
      failedCoreQueries: failed,
      failedOptionalQueries: [],
      warnings: failed.map((key) => `query "${key}" failed`),
      collectionReads,
    },
  };
}

function adapterInput(
  discovery: FullRouterDiscoveryReport,
  issues: ResourceResolutionIssue[],
  notices: string[],
): AdapterStageCommandInput {
  return {
    config: makeConfig(),
    discovery,
    capabilities: {} as RouterCapabilities,
    startOrder: 1,
    resolutionIssues: issues,
    resourceNotices: notices,
  };
}

const joined = (cmds: Array<{ executionWords: string[] }>): string[] =>
  cmds.map((c) => c.executionWords.join(' '));

describe('Problem 2 — smart path reuses functionally-compatible resources under different names', () => {
  const adapter = new RouterOs7Adapter();

  function runDhcp(discovery: FullRouterDiscoveryReport) {
    const issues: ResourceResolutionIssue[] = [];
    const notices: string[] = [];
    const cmds = adapter.buildDhcpCommands(adapterInput(discovery, issues, notices));
    return { cmds, issues, notices, text: joined(cmds) };
  }

  function runHotspot(discovery: FullRouterDiscoveryReport) {
    const issues: ResourceResolutionIssue[] = [];
    const notices: string[] = [];
    const cmds = adapter.buildHotspotCommands(adapterInput(discovery, issues, notices));
    return { cmds, issues, notices, text: joined(cmds) };
  }

  const hasIssue = (issues: ResourceResolutionIssue[], kind: string, collection: string) =>
    issues.some((i) => i.kind === kind && i.collection === collection);

  // --------------------------------------------------------------------
  // IP Pool — the RANGE decides reuse, never the name.
  // --------------------------------------------------------------------
  describe('IP Pool: exact-range property match (advanced `hs-pool-sudafi` ≠ smart `HOTSPOT`)', () => {
    it('reuses the differently-named pool under its REAL name: no add/set/remove, a reuse notice, and DHCP references the real name', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({ pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }] }),
      );

      expect(text.join('\n')).not.toContain('/ip/pool/add');
      expect(text.join('\n')).not.toContain('/ip/pool/set');
      expect(text.join('\n')).not.toContain('/ip/pool/remove');
      expect(notices.some((n) => n.includes('إعادة استخدام IP Pool') && n.includes('hs-pool-sudafi'))).toBe(true);
      expect(issues).toHaveLength(0);
      // The DHCP server is planned against the pool that ACTUALLY exists.
      expect(text.join('\n')).toContain('=address-pool=hs-pool-sudafi');
    });

    it('TWO pools carrying the exact range → explicit CONFLICT (never a silent pick), no creation, no notice', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({
          pools: [
            { id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE },
            { id: '*p2', name: 'dup-pool', ranges: RANGE },
          ],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'pools')).toBe(true);
      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'pools')).toBe(false);
      expect(notices).toHaveLength(0);
      expect(text.join('\n')).not.toContain('/ip/pool/add');
      // The dependent DHCP server add is withheld while the pool is blocked.
      expect(text.join('\n')).not.toContain('/ip/dhcp-server/add');
    });

    it('unread pool list → DISCOVERY_UNKNOWN (fail-closed), never CONFLICT, never an add', () => {
      const { issues, notices, text } = runDhcp(withReads(makeDiscovery(), { pools: 'FAILED' }));

      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'pools')).toBe(true);
      expect(hasIssue(issues, 'CONFLICT', 'pools')).toBe(false);
      expect(notices).toHaveLength(0);
      expect(text.join('\n')).not.toContain('/ip/pool/add');
      expect(text.join('\n')).not.toContain('/ip/dhcp-server/add');
    });

    it('proven absent → creation under the DESIRED name still works (no regression)', () => {
      const { issues, notices, text } = runDhcp(makeDiscovery());

      expect(issues).toHaveLength(0);
      expect(notices).toHaveLength(0);
      expect(text.join('\n')).toContain('/ip/pool/add');
      expect(text.join('\n')).toContain('=name=HOTSPOT');
      expect(text.join('\n')).toContain('=address-pool=HOTSPOT');
    });

    it('desired NAME exists with a DIFFERENT, NON-overlapping range → NOT a conflict: create under a deterministic alternate name, old pool untouched (no resize/rename/delete)', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({
          pools: [{ id: '*p9', name: 'HOTSPOT', ranges: '192.168.50.50-192.168.50.200' }],
        }),
      );

      // Name collision alone must never block: the ranges do not overlap.
      expect(hasIssue(issues, 'CONFLICT', 'pools')).toBe(false);
      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'pools')).toBe(false);
      const all = text.join('\n');
      // The existing pool is NEVER resized, renamed or deleted…
      expect(all).not.toContain('/ip/pool/set');
      expect(all).not.toContain('/ip/pool/remove');
      expect(all).not.toContain('/ip/pool/add =name=HOTSPOT ');
      // …a NEW pool is created under a deterministic available name and the
      // DHCP server references that new pool.
      expect(all).toContain('/ip/pool/add');
      expect(all).toContain('=name=HOTSPOT-10.5.50');
      expect(all).toContain('=ranges=10.5.50.10-10.5.50.254');
      expect(all).toContain('=address-pool=HOTSPOT-10.5.50');
      // The operator is told WHY and that the current pool stays as-is.
      expect(notices.some((n) => n.includes('HOTSPOT-10.5.50') && n.includes('192.168.50.50-192.168.50.200'))).toBe(
        true,
      );
    });

    it('REAL overlap (even under a DIFFERENT name) → CONFLICT, no creation under any name', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({
          pools: [{ id: '*p9', name: 'someone-elses', ranges: '10.5.50.100-10.5.50.200' }],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'pools')).toBe(true);
      expect(notices).toHaveLength(0);
      const all = text.join('\n');
      expect(all).not.toContain('/ip/pool/add');
      expect(all).not.toContain('/ip/pool/set');
      expect(all).not.toContain('/ip/pool/remove');
      // Dependent DHCP server add is withheld while the pool is blocked.
      expect(all).not.toContain('/ip/dhcp-server/add');
    });

    it('REAL overlap under the SAME name → CONFLICT too (overlap is never excused by the name)', () => {
      const { issues, text } = runDhcp(
        makeDiscovery({
          pools: [{ id: '*p9', name: 'HOTSPOT', ranges: '10.5.50.100-10.5.50.200' }],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'pools')).toBe(true);
      const all = text.join('\n');
      expect(all).not.toContain('/ip/pool/add');
      expect(all).not.toContain('/ip/pool/set');
      expect(all).not.toContain('/ip/pool/remove');
    });
  });

  // --------------------------------------------------------------------
  // DHCP Server — ownership is bridge + address-pool, not the name.
  // --------------------------------------------------------------------
  describe('DHCP Server: functional match on target bridge + resolved pool', () => {
    it('reuses a differently-named server (`dhcp-sudafi`): no add, no remove, reuse notice', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({
          pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }],
          dhcpServers: [
            { id: '*d1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi' },
          ],
        }),
      );

      const all = text.join('\n');
      expect(all).not.toContain('/ip/dhcp-server/add');
      expect(all).not.toContain('/ip/dhcp-server/remove');
      expect(notices.some((n) => n.includes('إعادة استخدام خادم DHCP') && n.includes('dhcp-sudafi'))).toBe(true);
      expect(issues).toHaveLength(0);
    });

    it('TWO functional servers → explicit CONFLICT; neither is removed, none is picked', () => {
      const { issues, notices, text } = runDhcp(
        makeDiscovery({
          pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }],
          dhcpServers: [
            { id: '*d1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi' },
            { id: '*d2', name: 'dhcp-other', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi' },
          ],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'dhcpServers')).toBe(true);
      // The pool may still be legitimately reused (its own notice stands) —
      // but no DHCP SERVER may be declared adopted while it is in conflict.
      expect(notices.some((n) => n.includes('خادم DHCP'))).toBe(false);
      const all = text.join('\n');
      expect(all).not.toContain('/ip/dhcp-server/add');
      expect(all).not.toContain('/ip/dhcp-server/remove');
    });

    it('unread server list → DISCOVERY_UNKNOWN, never CONFLICT, never an add', () => {
      const { issues, text } = runDhcp(
        withReads(
          makeDiscovery({ pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }] }),
          { dhcpServers: 'FAILED' },
        ),
      );

      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'dhcpServers')).toBe(true);
      expect(hasIssue(issues, 'CONFLICT', 'dhcpServers')).toBe(false);
      expect(text.join('\n')).not.toContain('/ip/dhcp-server/add');
    });
  });

  // --------------------------------------------------------------------
  // Hotspot Server Profile — property match on hotspot-address / dns-name /
  // html-directory (an absent htmlDirectory is tolerated, never invented).
  // --------------------------------------------------------------------
  describe('Hotspot Server Profile: functional match regardless of name', () => {
    it('reuses a compatible differently-named profile (`hsp-sudafi`): no add/set/remove + reuse notice', () => {
      const { issues, notices, text } = runHotspot(
        makeDiscovery({
          hotspotServerProfiles: [
            { id: '*hp1', name: 'hsp-sudafi', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
          ],
        }),
      );

      const all = text.join('\n');
      expect(all).not.toContain('/ip/hotspot/profile/add');
      expect(all).not.toContain('/ip/hotspot/profile/set');
      expect(all).not.toContain('/ip/hotspot/profile/remove');
      expect(
        notices.some((n) => n.includes('إعادة استخدام بروفايل الهوتسبوت') && n.includes('hsp-sudafi')),
      ).toBe(true);
      expect(issues).toHaveLength(0);
    });

    it('our own compatible profile (`Mikrotik`) → silent reuse, no notice, no command', () => {
      const { issues, notices, text } = runHotspot(
        makeDiscovery({
          hotspotServerProfiles: [
            { id: '*hp1', name: 'Mikrotik', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
          ],
        }),
      );

      expect(notices).toHaveLength(0);
      expect(issues).toHaveLength(0);
      expect(text.join('\n')).not.toContain('/ip/hotspot/profile/add');
    });

    it('TWO compatible profiles → AMBIGUOUS → explicit CONFLICT, no silent pick, no add', () => {
      const { issues, notices, text } = runHotspot(
        makeDiscovery({
          hotspotServerProfiles: [
            { id: '*hp1', name: 'hsp-sudafi', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
            { id: '*hp2', name: 'hsp-alt', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
          ],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'hotspotServerProfiles')).toBe(true);
      expect(notices).toHaveLength(0);
      expect(text.join('\n')).not.toContain('/ip/hotspot/profile/add');
    });

    it('our name with DIFFERENT properties and no compatible alternative → explicit CONFLICT (never a silent rewrite)', () => {
      const { issues, text } = runHotspot(
        makeDiscovery({
          hotspotServerProfiles: [
            { id: '*hp1', name: 'Mikrotik', hotspotAddress: GATEWAY_CLEAN, dnsName: 'old.example.net' },
          ],
        }),
      );

      expect(hasIssue(issues, 'CONFLICT', 'hotspotServerProfiles')).toBe(true);
      const all = text.join('\n');
      expect(all).not.toContain('/ip/hotspot/profile/add');
      expect(all).not.toContain('/ip/hotspot/profile/set');
    });

    it('unread profile list → DISCOVERY_UNKNOWN, never CONFLICT, never an add', () => {
      const { issues, text } = runHotspot(withReads(makeDiscovery(), { hotspotServerProfiles: 'FAILED' }));

      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'hotspotServerProfiles')).toBe(true);
      expect(hasIssue(issues, 'CONFLICT', 'hotspotServerProfiles')).toBe(false);
      expect(text.join('\n')).not.toContain('/ip/hotspot/profile/add');
    });
  });

  // --------------------------------------------------------------------
  // Hotspot Server — identity is interface + profile + pool, not the name.
  // --------------------------------------------------------------------
  describe('Hotspot Server: functional match on interface + profile + pool', () => {
    const crossNameDiscovery = () =>
      makeDiscovery({
        pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }],
        hotspotServerProfiles: [
          { id: '*hp1', name: 'hsp-sudafi', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
        ],
        hotspotServers: [
          {
            id: '*hs1',
            name: 'hs-sudafi',
            interface: 'bridge-hotspot',
            profile: 'hsp-sudafi',
            addressPool: 'hs-pool-sudafi',
          },
        ],
      });

    it('reuses the differently-named server: no second server on the interface, no delete, reuse notice', () => {
      const { issues, notices, text } = runHotspot(crossNameDiscovery());

      const all = text.join('\n');
      expect(all).not.toContain('/ip/hotspot/add');
      expect(all).not.toContain('/ip/hotspot/remove');
      expect(all).not.toContain('/ip/hotspot/profile/add');
      expect(all).not.toContain('/ip/hotspot/profile/remove');
      expect(notices.some((n) => n.includes('إعادة استخدام خادم الهوتسبوت') && n.includes('hs-sudafi'))).toBe(true);
      expect(issues).toHaveLength(0);
    });

    it('TWO functionally identical servers → explicit CONFLICT (operator must choose), no removal', () => {
      const discovery = crossNameDiscovery();
      discovery.hotspotServers = [
        ...discovery.hotspotServers,
        {
          id: '*hs2',
          name: 'hs-sudafi-2',
          interface: 'bridge-hotspot',
          profile: 'hsp-sudafi',
          addressPool: 'hs-pool-sudafi',
        },
      ];
      const { issues, notices, text } = runHotspot(discovery);

      expect(hasIssue(issues, 'CONFLICT', 'hotspotServers')).toBe(true);
      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'hotspotServers')).toBe(false);
      // The profile/pool reuse notices may stand, but no HOTSPOT SERVER may
      // be declared adopted while two candidates compete for the interface.
      expect(notices.some((n) => n.includes('خادم الهوتسبوت'))).toBe(false);
      const all = text.join('\n');
      expect(all).not.toContain('/ip/hotspot/add');
      expect(all).not.toContain('/ip/hotspot/remove');
    });

    it('unread server list → DISCOVERY_UNKNOWN (fail-closed), never CONFLICT, never an add', () => {
      const { issues, text } = runHotspot(
        withReads(crossNameDiscovery(), { hotspotServers: 'FAILED' }),
      );

      expect(hasIssue(issues, 'DISCOVERY_UNKNOWN', 'hotspotServers')).toBe(true);
      expect(hasIssue(issues, 'CONFLICT', 'hotspotServers')).toBe(false);
      expect(text.join('\n')).not.toContain('/ip/hotspot/add');
    });

    it('proven absence → creation references the REUSED profile and pool real names (no phantom names)', () => {
      const { issues, text } = runHotspot(
        makeDiscovery({
          pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }],
          hotspotServerProfiles: [
            { id: '*hp1', name: 'hsp-sudafi', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
          ],
        }),
      );

      expect(issues).toHaveLength(0);
      const add = text.find((t) => t.startsWith('/ip/hotspot/add'));
      expect(add).toBeDefined();
      // The add must reference resources that EXIST on the router.
      expect(add).toContain('=address-pool=hs-pool-sudafi');
      expect(add).toContain('=profile=hsp-sudafi');
    });
  });

  // --------------------------------------------------------------------
  // Vocabulary separation — the two failure classes never substitute.
  // --------------------------------------------------------------------
  it('DISCOVERY_UNKNOWN and CONFLICT never appear for the same collection, and unknown reads never yield a reuse notice', () => {
    const unknown = runDhcp(withReads(makeDiscovery(), { dhcpServers: 'FAILED' }));
    expect(unknown.issues.every((i) => i.kind === 'DISCOVERY_UNKNOWN')).toBe(true);
    expect(unknown.notices).toHaveLength(0);

    const conflict = runDhcp(
      makeDiscovery({
        pools: [
          { id: '*p1', name: 'a-pool', ranges: RANGE },
          { id: '*p2', name: 'b-pool', ranges: RANGE },
        ],
      }),
    );
    expect(conflict.issues.every((i) => i.kind === 'CONFLICT')).toBe(true);
    expect(conflict.notices).toHaveLength(0);
  });
});

describe('Problem 2 — planner surfacing: RESOURCE_REUSED notices vs fail-closed blocks', () => {
  let planner: ConfigurationPlannerService;

  beforeEach(() => {
    planner = new ConfigurationPlannerService(
      new RouterCompatibilityService(),
      new ProvisioningValidatorService(),
      new PlanSigningService(),
    );
  });

  const planWords = (plan: AutoProvisioningPlan): string[] =>
    plan.stages.flatMap((stage) => stage.commands.map((cmd) => cmd.executionWords[0]));

  const crossNameDiscovery = () =>
    makeDiscovery({
      pools: [{ id: '*p1', name: 'hs-pool-sudafi', ranges: RANGE }],
      dhcpServers: [
        { id: '*d1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi' },
      ],
      hotspotServerProfiles: [
        { id: '*hp1', name: 'hsp-sudafi', hotspotAddress: GATEWAY_CLEAN, dnsName: DNS_NAME },
      ],
      hotspotServers: [
        {
          id: '*hs1',
          name: 'hs-sudafi',
          interface: 'bridge-hotspot',
          profile: 'hsp-sudafi',
          addressPool: 'hs-pool-sudafi',
        },
      ],
    });

  it('full cross-name reuse → plan PROCEEDS with one non-blocking INFO notice per adopted resource (no add/remove of any of them)', () => {
    const plan = planner.buildPlan(makeConfig(), crossNameDiscovery(), 'tenant-x');

    expect(plan.canProceed).toBe(true);
    expect(plan.blockedReasons).toHaveLength(0);
    expect(plan.resolutionIssues ?? []).toHaveLength(0);

    const reused = plan.warnings.filter((w) => w.code === 'RESOURCE_REUSED');
    expect(reused.length).toBeGreaterThanOrEqual(4);
    expect(reused.every((w) => w.severity === 'INFO')).toBe(true);
    const joined = reused.map((w) => w.message).join('\n');
    expect(joined).toContain('hs-pool-sudafi');
    expect(joined).toContain('dhcp-sudafi');
    expect(joined).toContain('hsp-sudafi');
    expect(joined).toContain('hs-sudafi');

    // Never a conflict, never an unknown block for a fully-read router.
    expect(plan.warnings.some((w) => w.code === 'RESOURCE_CONFLICT')).toBe(false);
    expect(plan.warnings.some((w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE')).toBe(false);

    // The plan never creates or removes the resources it adopted.
    const words = planWords(plan);
    for (const cmd of [
      '/ip/pool/add',
      '/ip/pool/remove',
      '/ip/dhcp-server/add',
      '/ip/dhcp-server/remove',
      '/ip/hotspot/profile/add',
      '/ip/hotspot/profile/remove',
      '/ip/hotspot/add',
      '/ip/hotspot/remove',
    ]) {
      expect(words).not.toContain(cmd);
    }
  });

  it('unread collection → DISCOVERY_UNKNOWN_RESOURCE CRITICAL hard block, zero reuse notices, zero conflicts', () => {
    const plan = planner.buildPlan(
      makeConfig(),
      withReads(makeDiscovery(), { pools: 'FAILED' }),
      'tenant-x',
    );

    expect(plan.canProceed).toBe(false);
    expect(
      plan.warnings.some((w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE' && w.severity === 'CRITICAL'),
    ).toBe(true);
    expect(plan.warnings.some((w) => w.code === 'RESOURCE_CONFLICT')).toBe(false);
    expect(plan.warnings.some((w) => w.code === 'RESOURCE_REUSED')).toBe(false);
    expect(planWords(plan)).not.toContain('/ip/pool/add');
  });

  it('duplicate-range pools → RESOURCE_CONFLICT CRITICAL hard block, zero unknown-discovery warnings', () => {
    const plan = planner.buildPlan(
      makeConfig(),
      makeDiscovery({
        pools: [
          { id: '*p1', name: 'a-pool', ranges: RANGE },
          { id: '*p2', name: 'b-pool', ranges: RANGE },
        ],
      }),
      'tenant-x',
    );

    expect(plan.canProceed).toBe(false);
    expect(plan.warnings.some((w) => w.code === 'RESOURCE_CONFLICT' && w.severity === 'CRITICAL')).toBe(true);
    expect(plan.warnings.some((w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE')).toBe(false);
    expect(planWords(plan)).not.toContain('/ip/pool/add');
  });
});
