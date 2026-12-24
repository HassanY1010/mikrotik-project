import { ConfigurationPlannerService } from './services/configuration-planner.service';
import { ProvisioningValidatorService } from './services/provisioning-validator.service';
import { RouterCompatibilityService } from './services/router-compatibility.service';
import { RouterCapabilityService } from './services/router-capability.service';
import { RouterDiscoveryEngineService } from './services/router-discovery-engine.service';
import { PlanSigningService } from '../../core/security/signing.service';
import type { AutoProvisionConfigDto } from './dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport } from './interfaces/auto-provisioning.interface';

/**
 * Incident 2026-12 — three false "تعارض صريح" blocks on a client router
 * carrying prior SudaFi canonical provisioning (IP Pool `HOTSPOT` 10.0.0.x,
 * DHCP Server `Mikrotik`@LAN, Hotspot Profile `Mikrotik`) stopped
 * auto-provisioning for a CLEAN_SETUP targeting 10.5.50.0/24.
 *
 * Root causes fixed (approved design):
 *  1. NAME COLLISION was conflated with RANGE OVERLAP for the IP Pool —
 *     now decided SEPARATELY: a real overlap blocks under every name, a
 *     merely TAKEN name yields a deterministic alternate `createName`.
 *  2. A same-name DHCP Server on a FOREIGN interface blocked the plan —
 *     now an independent server is created under a deterministic alternate
 *     name (`DHCP-HOTSPOT`, then `-2`, …) while the old server stays
 *     byte-for-byte untouched (never re-bound, renamed, modified, removed).
 *  3. The SNAPSHOT intake had NO kebab→camel normalization, so raw RouterOS
 *     attributes (`hotspot-address`, `dns-name`, `address-pool`) read as
 *     `undefined` in the typed decision functions → "غير محدد ≠ …" false
 *     conflicts and a dead REUSE path. Normalization now happens ONCE at
 *     the reception boundary; kebab and camel spellings must produce
 *     EQUIVALENT plans.
 *
 * Every scenario runs the REAL pipeline (snapshot → discovery engine →
 * configuration planner), never a hand-built report.
 */

const META = { id: 'dev-1', name: 'Core Router', host: '192.168.114.1' };

const RANGE = '10.5.50.10-10.5.50.254';
const GATEWAY_IP = '10.5.50.1/24';
const GATEWAY_CLEAN = '10.5.50.1';
const DNS_NAME = 'login.sudafi.net';

/** Every collection an adapter consults through `collectionRead`. */
const ALL_READS_OK: Record<string, 'OK'> = {
  systemResource: 'OK',
  interfaces: 'OK',
  bridges: 'OK',
  bridgePorts: 'OK',
  vlans: 'OK',
  ipAddresses: 'OK',
  routes: 'OK',
  dhcpClients: 'OK',
  pools: 'OK',
  dhcpServers: 'OK',
  dhcpNetworks: 'OK',
  natRules: 'OK',
  mangleRules: 'OK',
  filterRules: 'OK',
  hotspotServers: 'OK',
  hotspotServerProfiles: 'OK',
  hotspotUserProfiles: 'OK',
  hotspotUsers: 'OK',
  pppoeClients: 'OK',
  activeHotspotSessions: 'OK',
};

function makeEngine(): RouterDiscoveryEngineService {
  return new RouterDiscoveryEngineService({} as any, {} as any, new RouterCapabilityService());
}

/**
 * Snapshot shaped like a SUCCESSFUL discovery on the incident router: the
 * prior canonical provisioning (pool `HOTSPOT` 10.0.0.x, DHCP `Mikrotik` on
 * the LAN interface, profile `Mikrotik`) plus the new CLEAN_SETUP target.
 */
function baseSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resource: {
      uptime: '3h',
      version: '7.24.6 (stable)',
      cpuLoad: 3,
      freeMemory: 200 * 1024 * 1024,
      totalMemory: 512 * 1024 * 1024,
      freeHdd: 64 * 1024 * 1024,
      totalHdd: 128 * 1024 * 1024,
      boardName: 'hAP ax2',
      model: 'hAP ax2',
      architectureName: 'arm64',
      platform: 'MikroTik',
    },
    routerboard: { model: 'hAP ax2', serialNumber: 'SN777' },
    packages: [{ name: 'routeros', disabled: false }],
    interfaces: [
      { id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true },
      { id: '*2', name: 'ether2', type: 'ether', disabled: false, running: true },
      { id: '*3', name: 'ether3', type: 'ether', disabled: false, running: false },
      { id: '*4', name: 'ether4', type: 'ether', disabled: false, running: true },
      { id: '*5', name: 'wifi1', type: 'wifi', disabled: false, running: false },
    ],
    bridges: [],
    bridgePorts: [],
    wirelessInterfaces: [],
    wifiInterfaces: [
      { id: '*5', name: 'wifi1', defaultName: 'wifi1', ssid: 'SudaFi', disabled: false },
    ],
    ipAddresses: [{ id: '*ip-mgmt', address: '192.168.114.1/24', interface: 'ether4', disabled: false }],
    // The PRIOR canonical provisioning: same NAME, non-overlapping range.
    pools: [{ id: '*p1', name: 'HOTSPOT', ranges: '10.0.0.10-10.0.0.254' }],
    dhcpClients: [{ id: '*dc1', interface: 'ether1', disabled: false, status: 'bound' }],
    // The prior DHCP server: same NAME, on the FOREIGN LAN interface.
    dhcpServers: [
      { id: '*d1', name: 'Mikrotik', interface: 'LAN', addressPool: 'HOTSPOT', disabled: false },
    ],
    dhcpNetworks: [{ id: '*n1', address: '10.0.0.0/24', gateway: '10.0.0.1' }],
    dnsConfig: { servers: ['1.1.1.1'], allowRemoteRequests: true },
    natRules: [],
    mangleRules: [],
    filterRules: [],
    routes: [
      { id: '*rt1', dstAddress: '0.0.0.0/0', gateway: '10.99.0.1', active: true, disabled: false },
    ],
    hotspotServers: [],
    // The prior profile arrives with RAW RouterOS kebab-case attributes —
    // exactly what the mobile producer sends and the incident proved broken.
    hotspotServerProfiles: [
      {
        id: '*h1',
        name: 'Mikrotik',
        'hotspot-address': GATEWAY_CLEAN,
        'dns-name': DNS_NAME,
        'html-directory': 'hotspot',
        'login-by': 'mac,cookie,http-chap,http-pap,mac-cookie',
        'http-cookie-lifetime': '3d',
        'use-radius': 'no',
      },
    ],
    hotspotUserProfiles: [],
    // Proven-empty GLOBAL users list: no card points at any user profile.
    hotspotUsers: [],
    queueTypes: [{ id: '*q1', name: 'default-small', kind: 'pfifo' }],
    schedulers: [],
    existingBackups: [],
    activeHotspotSessionsCount: 0,
    collectionReads: { ...ALL_READS_OK },
    ...overrides,
  };
}

function reportFromSnapshot(overrides: Record<string, unknown>): FullRouterDiscoveryReport {
  return makeEngine().buildReportFromSnapshot(baseSnapshot(overrides) as never, META);
}

/** The incident configuration: CLEAN_SETUP targeting the new 10.5.50.0/24. */
function makeConfigDto(overrides: Partial<AutoProvisionConfigDto> = {}): AutoProvisionConfigDto {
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

type SmartPlan = ReturnType<ConfigurationPlannerService['buildPlan']>;

function buildPlan(
  overrides: Record<string, unknown>,
  config: AutoProvisionConfigDto = makeConfigDto(),
): SmartPlan {
  const planner = new ConfigurationPlannerService(
    new RouterCompatibilityService(),
    new ProvisioningValidatorService(),
    new PlanSigningService(),
  );
  return planner.buildPlan(config, reportFromSnapshot(overrides), 'tenant-x');
}

/** Every planned command, joined (args included) for comment-level asserts. */
function plannedCommands(plan: SmartPlan): string[] {
  return plan.stages.flatMap((stage) => stage.commands.map((cmd) => cmd.executionWords.join(' ')));
}

function plannedCommandHeads(plan: SmartPlan): string[] {
  return plan.stages.flatMap((stage) => stage.commands.map((cmd) => cmd.executionWords[0]));
}

const conflictOn = (plan: SmartPlan, collection: string) =>
  (plan.resolutionIssues ?? []).some((i) => i.kind === 'CONFLICT' && i.collection === collection);
const unknownOn = (plan: SmartPlan, collection: string) =>
  (plan.resolutionIssues ?? []).some((i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === collection);

/** No plan may ever `set` or `remove` an EXISTING (old) resource. */
function expectNoUnauthorizedMutation(cmds: string[]) {
  expect(cmds.some((c) => c.startsWith('/ip/pool/set') || c.startsWith('/ip/pool/remove'))).toBe(false);
  expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/set'))).toBe(false);
  expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/set'))).toBe(false);
}

describe('Incident 2026-12 — name collision vs range overlap, separated', () => {
  // --------------------------------------------------------------------
  // IP Pool — overlap blocks under every name; a taken name does not.
  // --------------------------------------------------------------------
  describe('IP Pool', () => {
    it('S1: same name + NON-overlapping range → creates a deterministic alternate pool, old pool byte-for-byte untouched', () => {
      const plan = buildPlan({});
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'pools')).toBe(false);
      expect(unknownOn(plan, 'pools')).toBe(false);
      expect(plan.canProceed).toBe(true);

      // Deterministic alternate derived from the desired range (10.5.50.x).
      expect(cmds).toContain(`/ip/pool/add =name=HOTSPOT-10.5.50 =ranges=${RANGE} =comment=SudaFi Hotspot Pool`);
      // The old pool is never resized, renamed or removed.
      expect(cmds.some((c) => c.startsWith('/ip/pool/set') || c.startsWith('/ip/pool/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*p1'))).toBe(false);
      // Both stages reference the EFFECTIVE (created) pool name.
      expect(cmds.find((c) => c.startsWith('/ip/dhcp-server/add'))).toContain('=address-pool=HOTSPOT-10.5.50');
      expect(cmds.find((c) => c.startsWith('/ip/hotspot/add'))).toContain('=address-pool=HOTSPOT-10.5.50');
      // The operator is told why.
      expect(
        plan.warnings.some(
          (w) =>
            w.code === 'RESOURCE_REUSED' &&
            w.message.includes('HOTSPOT-10.5.50') &&
            w.message.includes('10.0.0.10-10.0.0.254'),
        ),
      ).toBe(true);
    });

    it('S2: the derived alternate name is already taken → deterministic fallback (-2), never a duplicate name', () => {
      const plan = buildPlan({
        pools: [
          { id: '*p1', name: 'HOTSPOT', ranges: '10.0.0.10-10.0.0.254' },
          { id: '*p2', name: 'HOTSPOT-10.5.50', ranges: '172.16.0.10-172.16.0.100' },
        ],
      });
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'pools')).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/pool/add') && c.includes('=name=HOTSPOT-10.5.50-2'))).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/pool/set') || c.startsWith('/ip/pool/remove'))).toBe(false);
      expect(cmds.find((c) => c.startsWith('/ip/dhcp-server/add'))).toContain('=address-pool=HOTSPOT-10.5.50-2');
    });

    it('S3: planning twice against the same snapshot yields IDENTICAL commands (deterministic naming, no duplicates)', () => {
      const first = buildPlan({});
      const second = buildPlan({});

      expect(plannedCommands(second)).toEqual(plannedCommands(first));
      expect(plannedCommandHeads(first).filter((h) => h === '/ip/pool/add')).toHaveLength(1);
      expect(plannedCommandHeads(first).filter((h) => h === '/ip/dhcp-server/add')).toHaveLength(1);
    });

    it('S4: a REAL overlap blocks under a DIFFERENT name — creation never sneaks past via renaming', () => {
      const plan = buildPlan({
        pools: [{ id: '*p1', name: 'someone-elses', ranges: '10.5.50.100-10.5.50.200' }],
      });
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'pools')).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/pool/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
      expect(plan.canProceed).toBe(false);
      expectNoUnauthorizedMutation(cmds);
    });

    it('S5: a REAL overlap blocks under the SAME name too (overlap is never excused by the name)', () => {
      const plan = buildPlan({
        pools: [{ id: '*p1', name: 'HOTSPOT', ranges: '10.5.50.100-10.5.50.200' }],
      });
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'pools')).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/pool/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/pool/set') || c.startsWith('/ip/pool/remove'))).toBe(false);
      expect(plan.canProceed).toBe(false);
    });

    it('S6: re-run after creation reuses the created pool — no second pool, no mutation of the old one', () => {
      const plan = buildPlan({
        pools: [
          { id: '*p1', name: 'HOTSPOT', ranges: '10.0.0.10-10.0.0.254' },
          { id: '*p2', name: 'HOTSPOT-10.5.50', ranges: RANGE },
        ],
        dhcpServers: [
          { id: '*d1', name: 'Mikrotik', interface: 'LAN', addressPool: 'HOTSPOT', disabled: false },
          {
            id: '*d2',
            name: 'DHCP-HOTSPOT',
            interface: 'bridge-hotspot',
            addressPool: 'HOTSPOT-10.5.50',
            disabled: false,
          },
        ],
        hotspotServers: [
          {
            id: '*h1s',
            name: 'Mikrotik',
            interface: 'bridge-hotspot',
            profile: 'Mikrotik',
            addressPool: 'HOTSPOT-10.5.50',
            disabled: false,
          },
        ],
      });
      const cmds = plannedCommands(plan);

      expect(plan.canProceed).toBe(true);
      expect(plan.resolutionIssues ?? []).toHaveLength(0);
      // Exact-range match → REUSE of the created pool, no duplicate add.
      expect(cmds.some((c) => c.startsWith('/ip/pool/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
      expectNoUnauthorizedMutation(cmds);
      // The ORIGINAL resources are still never touched.
      expect(cmds.some((c) => c.includes('=.id=*p1') || c.includes('=.id=*d1'))).toBe(false);
    });
  });

  // --------------------------------------------------------------------
  // DHCP Server — foreign same-name never blocks; target-segment clash does.
  // --------------------------------------------------------------------
  describe('DHCP Server', () => {
    it('S7: same name on a FOREIGN interface → independent server under DHCP-HOTSPOT, old server byte-for-byte untouched', () => {
      const plan = buildPlan({});
      const cmds = plannedCommands(plan);
      const add = cmds.find((c) => c.startsWith('/ip/dhcp-server/add'));

      expect(conflictOn(plan, 'dhcpServers')).toBe(false);
      expect(plan.canProceed).toBe(true);
      // Deterministic alternate name, created on the TARGET bridge.
      expect(add).toBeDefined();
      expect(add).toContain('=name=DHCP-HOTSPOT');
      expect(add).toContain('=interface=bridge-hotspot');
      expect(add).toContain('=address-pool=HOTSPOT-10.5.50');
      // Old DHCP: never re-bound, never renamed, never removed, never read
      // into a `set` — no command may reference its id.
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/set'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*d1'))).toBe(false);
      // The operator sees why the alternate name was chosen.
      expect(
        plan.warnings.some(
          (w) =>
            w.code === 'RESOURCE_REUSED' &&
            w.message.includes('DHCP-HOTSPOT') &&
            w.message.includes('LAN'),
        ),
      ).toBe(true);
    });

    it('S8: alternate name already taken by another foreign server → deterministic fallback (DHCP-HOTSPOT-2)', () => {
      const plan = buildPlan({
        dhcpServers: [
          { id: '*d1', name: 'Mikrotik', interface: 'LAN', addressPool: 'HOTSPOT', disabled: false },
          { id: '*d3', name: 'DHCP-HOTSPOT', interface: 'ether9', addressPool: 'OLD', disabled: false },
        ],
      });
      const cmds = plannedCommands(plan);
      const add = cmds.find((c) => c.startsWith('/ip/dhcp-server/add'));

      expect(conflictOn(plan, 'dhcpServers')).toBe(false);
      expect(add).toContain('=name=DHCP-HOTSPOT-2');
      // Neither foreign server is touched.
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*d1') || c.includes('=.id=*d3'))).toBe(false);
    });

    it('S9: same name ON the target bridge with a different pool → REAL conflict, no second server, old server untouched', () => {
      const plan = buildPlan({
        dhcpServers: [
          {
            id: '*d1',
            name: 'Mikrotik',
            interface: 'bridge-hotspot',
            addressPool: 'HOTSPOT',
            disabled: false,
          },
        ],
      });
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'dhcpServers')).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/set'))).toBe(false);
      // Cleanup must NOT remove it either (same name as the desired server).
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*d1'))).toBe(false);
      expect(plan.canProceed).toBe(false);
    });

    it('S10: a foreign DHCP server on a MEMBER port of the target segment → conflict (never two servers on one segment)', () => {
      const plan = buildPlan({
        dhcpServers: [
          { id: '*d1', name: 'Mikrotik', interface: 'ether2', addressPool: 'HOTSPOT', disabled: false },
        ],
      });
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'dhcpServers')).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
      expect(plan.canProceed).toBe(false);
    });
  });

  // --------------------------------------------------------------------
  // Snapshot intake — kebab-case RouterOS rows == camelCase contract rows.
  // --------------------------------------------------------------------
  describe('kebab/camel data contract at the snapshot boundary', () => {
    it('S11: a matching profile sent with RAW kebab attributes → REUSE (no false conflict, no profile add)', () => {
      const plan = buildPlan({}); // base snapshot carries kebab profile rows
      const cmds = plannedCommands(plan);

      expect(conflictOn(plan, 'hotspotServerProfiles')).toBe(false);
      expect(unknownOn(plan, 'hotspotServerProfiles')).toBe(false);
      expect(plan.canProceed).toBe(true);
      // The matching profile is REUSED, never duplicated and never rewritten.
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/set'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/remove'))).toBe(false);
      // The incident's signature "غير محدد ≠ …" must never appear.
      expect(JSON.stringify(plan.resolutionIssues ?? [])).not.toContain('غير محدد');
      // The hotspot server references the EXISTING profile.
      expect(cmds.find((c) => c.startsWith('/ip/hotspot/add'))).toContain('=profile=Mikrotik');
    });

    it('S12: kebab-case snapshot rows produce a plan EQUIVALENT to the camelCase spelling (same commands, same issues)', () => {
      const kebab = buildPlan({});
      const camel = buildPlan({
        hotspotServerProfiles: [
          {
            id: '*h1',
            name: 'Mikrotik',
            hotspotAddress: GATEWAY_CLEAN,
            dnsName: DNS_NAME,
            htmlDirectory: 'hotspot',
            loginBy: 'mac,cookie,http-chap,http-pap,mac-cookie',
            httpCookieLifetime: '3d',
            useRadius: false,
          },
        ],
        dhcpServers: [
          { id: '*d1', name: 'Mikrotik', interface: 'LAN', addressPool: 'HOTSPOT', disabled: false },
        ],
      });

      expect(plannedCommands(camel)).toEqual(plannedCommands(kebab));
      expect(camel.resolutionIssues ?? []).toEqual(kebab.resolutionIssues ?? []);
      expect(camel.canProceed).toBe(kebab.canProceed);
    });

    it('S13: a kebab `address-pool` on a DHCP server is READ as the typed field (functional reuse proven, no false conflict)', () => {
      // Exact-range pool exists under `HOTSPOT`; the target-bridge server
      // carries its pool reference as RAW `address-pool` — the functional
      // match (interface + pool) must be recognized.
      const kebabRow = {
        id: '*d1',
        name: 'Mikrotik',
        interface: 'bridge-hotspot',
        'address-pool': 'HOTSPOT',
        disabled: false,
      };
      const camelRow = {
        id: '*d1',
        name: 'Mikrotik',
        interface: 'bridge-hotspot',
        addressPool: 'HOTSPOT',
        disabled: false,
      };
      const pool = { id: '*p1', name: 'HOTSPOT', ranges: RANGE };

      const kebab = buildPlan({ pools: [pool], dhcpServers: [kebabRow] });
      const camel = buildPlan({ pools: [pool], dhcpServers: [camelRow] });
      const kebabCmds = plannedCommands(kebab);

      // Functional reuse: no second server, no conflict, no mutation.
      expect(kebabCmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
      expect(conflictOn(kebab, 'dhcpServers')).toBe(false);
      expect(kebab.canProceed).toBe(true);
      expectNoUnauthorizedMutation(kebabCmds);
      // Both spellings decide identically.
      expect(plannedCommands(camel)).toEqual(kebabCmds);
      expect(camel.resolutionIssues ?? []).toEqual(kebab.resolutionIssues ?? []);
    });

    it('S14: missing decision-critical profile fields → DISCOVERY_UNKNOWN (fail-closed), NEVER a false CONFLICT, nothing planned for it', () => {
      const plan = buildPlan({
        hotspotServerProfiles: [
          { id: '*h1', name: 'Mikrotik', 'hotspot-address': GATEWAY_CLEAN }, // dns-name absent
        ],
      });
      const cmds = plannedCommands(plan);

      expect(unknownOn(plan, 'hotspotServerProfiles')).toBe(true);
      expect(conflictOn(plan, 'hotspotServerProfiles')).toBe(false);
      expect(JSON.stringify(plan.resolutionIssues ?? [])).not.toContain('غير محدد');
      // Fail-closed: no add, no set, no remove for the unprovable profile.
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/set'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*h1'))).toBe(false);
      expect(plan.canProceed).toBe(false);
    });

    it('S15: an unknown-ownership profile is never modified or deleted — matching profiles are reused, in-use profiles are left alone', () => {
      // Matching profile under the desired name + an UNRELATED old profile
      // still referenced by a kept foreign server: the plan must not `set`
      // any profile, must REUSE the matching one, and must not remove the
      // in-use old one.
      const plan = buildPlan({
        hotspotServerProfiles: [
          {
            id: '*h1',
            name: 'Mikrotik',
            'hotspot-address': GATEWAY_CLEAN,
            'dns-name': DNS_NAME,
            'html-directory': 'hotspot',
          },
          {
            id: '*h2',
            name: 'old-hsp',
            'hotspot-address': '10.0.0.1',
            'dns-name': 'old.example.com',
            'html-directory': 'hotspot-old',
          },
        ],
        hotspotServers: [
          {
            id: '*hs2',
            name: 'old-hs',
            interface: 'ether9',
            profile: 'old-hsp',
            addressPool: 'OLD',
            disabled: false,
          },
        ],
      });
      const cmds = plannedCommands(plan);

      // Never a `set` on any profile, regardless of ownership proof.
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/set'))).toBe(false);
      // The MATCHING profile (unknown ownership, proven compatible) is
      // REUSED — never removed, never rewritten, never duplicated.
      expect(cmds.some((c) => c.includes('=.id=*h1'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
      // The in-use old profile is NEVER removed (a kept server references it).
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*h2'))).toBe(false);
      // The foreign server itself is never touched either.
      expect(cmds.some((c) => c.includes('=.id=*hs2'))).toBe(false);
      expect(conflictOn(plan, 'hotspotServerProfiles')).toBe(false);
      expect(unknownOn(plan, 'hotspotServerProfiles')).toBe(false);
      expect(plan.canProceed).toBe(true);
    });
  });

  // --------------------------------------------------------------------
  // The full incident: all three collisions at once.
  // --------------------------------------------------------------------
  describe('full incident reconstruction', () => {
    it('S16: pool + DHCP + profile name collisions together → plan PROCEEDS with alternates/reuse, zero conflicts, zero mutations of old resources', () => {
      const plan = buildPlan({});
      const cmds = plannedCommands(plan);

      expect(plan.canProceed).toBe(true);
      expect(plan.resolutionIssues ?? []).toHaveLength(0);
      expect(plan.blockedReasons).toHaveLength(0);

      // New resources created under deterministic alternate names…
      expect(cmds.some((c) => c.startsWith('/ip/pool/add') && c.includes('=name=HOTSPOT-10.5.50'))).toBe(true);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add') && c.includes('=name=DHCP-HOTSPOT'))).toBe(true);
      // …the matching profile is REUSED, not duplicated…
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
      // …and NOTHING old is mutated or removed.
      expectNoUnauthorizedMutation(cmds);
      expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
      expect(cmds.some((c) => c.includes('=.id=*p1') || c.includes('=.id=*d1') || c.includes('=.id=*h1'))).toBe(
        false,
      );
      // The plan is stable across re-planning (no duplicate resources).
      const rerun = buildPlan({});
      expect(plannedCommands(rerun)).toEqual(cmds);
    });
  });
});
