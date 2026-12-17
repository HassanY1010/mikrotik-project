import { ConfigurationPlannerService } from './services/configuration-planner.service';
import { ProvisioningValidatorService } from './services/provisioning-validator.service';
import { RouterCompatibilityService } from './services/router-compatibility.service';
import { RouterCapabilityService } from './services/router-capability.service';
import { RouterDiscoveryEngineService } from './services/router-discovery-engine.service';
import { PlanSigningService } from '../../core/security/signing.service';
import type { AutoProvisionConfigDto } from './dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport } from './interfaces/auto-provisioning.interface';

/**
 * R1 / R2 / R3 — client-snapshot payload trust.
 *
 * The mobile client posts a SNAPSHOT (not a live read), so every claim it
 * carries is untrusted until the payload backs it up:
 *
 *  R1  `hotspotServers` rows must be COMPLETE (name + interface) before they
 *      may prove "no server runs on the intended interface". A name-only
 *      legacy row can neither scope a conflict to that interface nor be
 *      removed (no id), so an 'OK' claim without usable rows is downgraded to
 *      FAILED — blocking BOTH a blind `/ip/hotspot/add` and a blind removal.
 *  R2  the server-profile rows travel under `hotspotServerProfiles`; older
 *      clients still send `hotspotProfiles`. One explicit precedence (new key
 *      wins as a whole, never a merge) and the rows must actually reach the
 *      engine, or "the router has no profile" would be fabricated absence.
 *  R3  `/ip/hotspot/user/profile/remove` may only run after a proven read of
 *      the GLOBAL Hotspot users: zero active sessions says nothing about a
 *      static card that keeps `profile=<name>` while offline.
 *
 * Every scenario below runs the REAL pipeline (snapshot -> discovery engine
 * -> configuration planner), never a hand-built report.
 */

const META = { id: 'dev-1', name: 'Core Router', host: '192.168.50.1' };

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
 * Snapshot whose shape mirrors a SUCCESSFUL discovery (the real client always
 * carries every tracked collection — an 'OK' claim with a missing field is
 * exactly the contradiction the payload-trust gates below reject).
 */
function baseSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resource: {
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
    ipAddresses: [{ id: '*ip-mgmt', address: '192.168.50.1/24', interface: 'ether4', disabled: false }],
    pools: [],
    dhcpClients: [{ id: '*dc1', interface: 'ether1', disabled: false, status: 'bound' }],
    dhcpServers: [],
    dhcpNetworks: [],
    dnsConfig: { servers: ['1.1.1.1'], allowRemoteRequests: true },
    natRules: [],
    mangleRules: [],
    filterRules: [],
    routes: [
      { id: '*rt1', dstAddress: '0.0.0.0/0', gateway: '10.99.0.1', active: true, disabled: false },
    ],
    hotspotServers: [],
    hotspotServerProfiles: [],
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

function makeConfigDto(overrides: Partial<AutoProvisionConfigDto> = {}): AutoProvisionConfigDto {
  return {
    template: 'CLEAN_SETUP',
    wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
    lan: {
      bridgeName: 'bridge-hotspot',
      memberInterfaces: ['ether2', 'ether3'],
      gatewayIp: '10.10.20.1/24',
    },
    wireless: { enabled: true, ssid: 'SudaFi-Hot', password: 'Password123', country: 'Sudan' },
    hotspot: { serverName: 'hs-main', dnsName: 'login.sudafi.sd', defaultRateLimit: '5M/10M' },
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

function buildSmartPlan(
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

function plannedSpecs(plan: SmartPlan) {
  return plan.stages.flatMap((stage) => stage.commands);
}

describe('R1: hotspotServers payload trust (snapshot -> engine -> smart plan)', () => {
  it('a COMPLETE foreign server on the intended bridge is removed (proven id + proven idle) and ours is then added', () => {
    const plan = buildSmartPlan({
      hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'bridge-hotspot', profile: 'default' }],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove') && c.includes('=.id=*77'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add') && c.includes('=name=hs-main'))).toBe(true);
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);
  });

  it('a COMPLETE foreign server on ANOTHER interface is never touched and never blocks our add', () => {
    const plan = buildSmartPlan({
      hotspotServers: [{ id: '*88', name: 'hs-site2', interface: 'ether2', profile: 'default' }],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add') && c.includes('=name=hs-main'))).toBe(true);
    expect(plan.canProceed).toBe(true);
  });

  it('a server WITHOUT a valid RouterOS id is never removed — the survivor conflicts instead', () => {
    const plan = buildSmartPlan({
      hotspotServers: [{ name: 'hs-old', interface: 'bridge-hotspot', profile: 'default' }],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    const conflict = plan.resolutionIssues?.find(
      (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
    );
    expect(conflict).toBeDefined();
    expect(plan.canProceed).toBe(false);
  });

  it('a server WITHOUT an interface can never be scoped to the intended bridge: no add, no removal, unknown state', () => {
    const report = reportFromSnapshot({ hotspotServers: [{ id: '*77', name: 'hs-old' }] });

    // The 'OK' claim is not backed by a usable payload -> downgraded.
    expect(report.discoveryCompleteness?.collectionReads?.hotspotServers).toBe('FAILED');
    expect(report.discoveryCompleteness?.warnings?.some((w) => w.includes('hotspotServers'))).toBe(true);
    // Rows stay VISIBLE (the operator can see what arrived) but prove nothing.
    expect(report.hotspotServers.map((s) => s.name)).toEqual(['hs-old']);

    const plan = buildSmartPlan({ hotspotServers: [{ id: '*77', name: 'hs-old' }] });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('a LEGACY name-only snapshot (string rows) is never treated as proof of absence', () => {
    const report = reportFromSnapshot({ hotspotServers: ['hs-old'] });
    expect(report.discoveryCompleteness?.collectionReads?.hotspotServers).toBe('FAILED');

    const plan = buildSmartPlan({ hotspotServers: ['hs-old'] });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('a snapshot WITHOUT the hotspotServers field never proves the router has no server (no duplicate add)', () => {
    const report = reportFromSnapshot({ hotspotServers: undefined });
    expect(report.discoveryCompleteness?.collectionReads?.hotspotServers).toBe('FAILED');

    const plan = buildSmartPlan({ hotspotServers: undefined });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('an explicit FAILED servers read survives the payload gates — never silently upgraded to OK', () => {
    const report = reportFromSnapshot({
      hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'bridge-hotspot' }],
      collectionReads: { ...ALL_READS_OK, hotspotServers: 'FAILED' },
    });

    expect(report.discoveryCompleteness?.collectionReads?.hotspotServers).toBe('FAILED');

    const plan = buildSmartPlan({
      hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'bridge-hotspot' }],
      collectionReads: { ...ALL_READS_OK, hotspotServers: 'FAILED' },
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(plan.canProceed).toBe(false);
  });
});

describe('R2: hotspotServerProfiles key alias + reference trust', () => {
  it('the LEGACY key `hotspotProfiles` still reaches the engine as a proven read', () => {
    const report = reportFromSnapshot({
      hotspotServers: undefined,
      hotspotServerProfiles: undefined,
      hotspotProfiles: [{ id: '*bb2', name: 'hsp-old' }],
    });

    expect(report.discoveryCompleteness?.collectionReads?.hotspotServerProfiles).toBe('OK');
    expect(report.hotspotServerProfiles.map((p) => p.name)).toEqual(['hsp-old']);
  });

  it('the NEW key `hotspotServerProfiles` is read as-is', () => {
    const report = reportFromSnapshot({
      hotspotServerProfiles: [{ id: '*bb2', name: 'hsp-old' }],
      hotspotProfiles: undefined,
    });

    expect(report.discoveryCompleteness?.collectionReads?.hotspotServerProfiles).toBe('OK');
    expect(report.hotspotServerProfiles.map((p) => p.name)).toEqual(['hsp-old']);
  });

  it('when BOTH keys carry rows the NEW key wins as a whole — the lists are never merged', () => {
    const report = reportFromSnapshot({
      hotspotServerProfiles: [{ id: '*1', name: 'hsp-new' }],
      hotspotProfiles: [{ id: '*2', name: 'hsp-legacy' }],
    });

    expect(report.hotspotServerProfiles.map((p) => p.name)).toEqual(['hsp-new']);
    expect(report.hotspotServerProfiles.some((p) => p.name === 'hsp-legacy')).toBe(false);
  });

  it("an 'OK' profile claim with NO rows under either key is downgraded — fabricated absence is impossible", () => {
    const report = reportFromSnapshot({
      hotspotServerProfiles: undefined,
      hotspotProfiles: undefined,
    });

    expect(report.discoveryCompleteness?.collectionReads?.hotspotServerProfiles).toBe('FAILED');
  });

  it('an explicit FAILED profiles read survives — no profile add, no profile removal', () => {
    const plan = buildSmartPlan({
      hotspotServerProfiles: undefined,
      collectionReads: { ...ALL_READS_OK, hotspotServerProfiles: 'FAILED' },
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServerProfiles',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('a server-profile referenced by a KEPT server is never removed; the unreferenced one still is', () => {
    const plan = buildSmartPlan({
      hotspotServers: [{ id: '*88', name: 'hs-site2', interface: 'ether2', profile: 'hsp-site2' }],
      hotspotServerProfiles: [
        { id: '*aa1', name: 'hsp-site2' },
        { id: '*bb2', name: 'hsp-old' },
      ],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/remove') && c.includes('.id=*aa1'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/remove') && c.includes('.id=*bb2'))).toBe(true);
    expect(plan.canProceed).toBe(true);
  });

  it('a KEPT server without a `profile` field withholds every profile removal (unknown reference, fail-closed)', () => {
    const plan = buildSmartPlan({
      // No id -> never removable -> this server SURVIVES the plan and is kept.
      hotspotServers: [{ name: 'hs-old', interface: 'bridge-hotspot' }],
      hotspotServerProfiles: [{ id: '*bb2', name: 'hsp-old' }],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServerProfiles',
      ),
    ).toBe(true);
    // The unknown reference is a hard block: nothing may run on a guess.
    expect(plan.canProceed).toBe(false);
    // ...and the blind server add is withheld too (the survivor conflicts).
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
  });

  it('rollback contract: creations stay rollback-able while destructive commands are irreversible and never retried', () => {
    const plan = buildSmartPlan({
      hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'bridge-hotspot', profile: 'default' }],
      hotspotServerProfiles: [{ id: '*bb2', name: 'hsp-old' }],
    });

    const removal = plannedSpecs(plan).find((c) => c.executionWords[0] === '/ip/hotspot/remove');
    expect(removal).toBeDefined();
    // The executor only ever pushes a rollback for `/add` (or an explicit
    // `rollbackWords`): a removed server cannot be restored, so the removal is
    // irreversible -> never safe to retry, hence it may only be planned after
    // a proven read (proven id + proven idle + proven interface).
    expect(removal?.safeToRetry).toBe(false);
    expect(removal?.rollbackWords ?? []).toHaveLength(0);
    expect(removal?.executionWords[0].endsWith('/add')).toBe(false);

    const add = plannedSpecs(plan).find(
      (c) => c.executionWords[0] === '/ip/hotspot/add' && c.executionWords[1] === '=name=hs-main',
    );
    expect(add).toBeDefined();
    // `/add` commands receive the automatic rollback `/ip/hotspot/remove
    // =.id=<returnedId>` (command-executor: `cmdPath.endsWith('/add')`), and
    // they are never blindly retried — idempotency comes from the existence
    // check above, not from a retry.
    expect(add?.executionWords[0].endsWith('/add')).toBe(true);
    expect(add?.safeToRetry).toBe(false);
    expect(add?.createdResourceType).toBe('hotspot-server');
  });
});

describe('R3: user-profile cleanup requires a proven GLOBAL users read', () => {
  const userProfiles = [{ id: '*cc1', name: 'old-cards' }];

  it('a user still referencing the profile withholds the removal — but the plan itself proceeds', () => {
    const plan = buildSmartPlan({
      hotspotUserProfiles: userProfiles,
      hotspotUsers: [{ id: '*u1', name: 'card-1', profile: 'old-cards' }],
    });
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/user/profile/remove'))).toBe(false);
    // Optional cleanup only: withholding it must never block the requested work.
    expect(plan.canProceed).toBe(true);
  });

  it('a user WITHOUT a profile field withholds the removal (its target profile is unknown)', () => {
    const plan = buildSmartPlan({
      hotspotUserProfiles: userProfiles,
      hotspotUsers: [{ id: '*u1', name: 'card-1' }],
    });

    expect(plannedCommands(plan).some((c) => c.includes('/ip/hotspot/user/profile/remove'))).toBe(false);
    expect(plan.canProceed).toBe(true);
  });

  it('a FAILED (or missing) users read withholds the removal — "unread" is never "unreferenced"', () => {
    const failed = buildSmartPlan({
      hotspotUserProfiles: userProfiles,
      hotspotUsers: [],
      collectionReads: { ...ALL_READS_OK, hotspotUsers: 'FAILED' },
    });
    expect(
      plannedCommands(failed).some((c) => c.includes('/ip/hotspot/user/profile/remove')),
    ).toBe(false);
    expect(failed.canProceed).toBe(true);

    const missing = buildSmartPlan({
      hotspotUserProfiles: userProfiles,
      hotspotUsers: undefined,
    });
    expect(
      plannedCommands(missing).some((c) => c.includes('/ip/hotspot/user/profile/remove')),
    ).toBe(false);
    expect(missing.canProceed).toBe(true);
  });

  it('a proven-empty users read still authorises the scoped cleanup (no regression)', () => {
    const plan = buildSmartPlan({
      hotspotUserProfiles: userProfiles,
      hotspotUsers: [],
    });
    const cmds = plannedCommands(plan);

    expect(
      cmds.some((c) => c.includes('/ip/hotspot/user/profile/remove') && c.includes('.id=*cc1')),
    ).toBe(true);
    expect(plan.canProceed).toBe(true);
  });

  it('the users read state is reported as OK only when the rows actually travelled', () => {
    const carried = reportFromSnapshot({ hotspotUsers: [] });
    expect(carried.discoveryCompleteness?.collectionReads?.hotspotUsers).toBe('OK');
    expect(carried.hotspotUsers).toEqual([]);

    const absent = reportFromSnapshot({ hotspotUsers: undefined });
    expect(absent.discoveryCompleteness?.collectionReads?.hotspotUsers).toBe('FAILED');
    expect(absent.hotspotUsers).toBeUndefined();
  });
});
