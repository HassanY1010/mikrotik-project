import { PlanSigningService } from '../../../core/security/signing.service';
import { RouterProvisioningService } from './router-provisioning.service';
import type { ProvisionPreviewDto } from '../dto/provision-preview.dto';
import { ConfigurationPlannerService } from '../../mikrotik-provisioning/services/configuration-planner.service';
import { ProvisioningValidatorService } from '../../mikrotik-provisioning/services/provisioning-validator.service';
import { RouterCompatibilityService } from '../../mikrotik-provisioning/services/router-compatibility.service';
import { RouterCapabilityService } from '../../mikrotik-provisioning/services/router-capability.service';
import type { AutoProvisionConfigDto } from '../../mikrotik-provisioning/dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport } from '../../mikrotik-provisioning/interfaces/auto-provisioning.interface';
import { contractFor, splitAttributeWord, lintRouterosCliCommand, lintRouterosWords } from '@mikrotik-saas/shared-types';
import { StrictRouterosSimulator } from '../../../testing/strict-routeros-simulator';

/**
 * REGRESSION SUITE A–G — RouterOS parameter compatibility defect family
 * (incident 2026-12-21: `unknown parameter comment` on /ip/hotspot/profile).
 *
 * A  Advanced path: incident replay — profile/server commands carry NO
 *    ownership comment, keep ALL business parameters, and are ACCEPTED by the
 *    strict simulator.
 * B  Smart path: the same property for the auto-provisioning planner
 *    (profile / server / user-profile).
 * C  No blanket removal: resources proven to ACCEPT comment keep it on both
 *    paths and the strict simulator accepts them.
 * D  Defect mechanism: the strict simulator REJECTS the original incident
 *    command with `unknown parameter comment`, performs NO mutation, and a
 *    subsequent print proves the resource does not exist (a rejected command
 *    can never half-apply or be mistaken for a created resource).
 * E  Create-vs-update separation: `add` and `set` are validated against
 *    DIFFERENT property tables; `set` requires `.id` (except singletons),
 *    duplicates fail, unknown properties fail.
 * F  Partial execution safety: a failed creation leaves the pre-existing
 *    state byte-identical (no partial write, no retro-marking) — the DB
 *    evidence half of this rule lives in `hotspot-ownership-evidence.spec.ts`.
 * G  Cross-path parity: BOTH planners' FULL command sets run through the
 *    strict simulator with ZERO rejections, and neither path may attach
 *    `=comment=` to any of the three Hotspot resources.
 *
 * WHAT THIS SUITE IS NOT: it is software regression coverage against a
 * project-owned simulator. It does NOT verify hardware compatibility and no
 * real router was involved.
 */

// ---------------------------------------------------------------------------
// SMART path fixtures (copied from smart-advanced-consistency.spec.ts —
// spec files must not import each other).
// ---------------------------------------------------------------------------
function buildDiscoveryFixture(overrides?: Partial<FullRouterDiscoveryReport>): FullRouterDiscoveryReport {
  const capService = new RouterCapabilityService();
  const baseInterfaces = [
    { id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true },
    { id: '*2', name: 'ether2', type: 'ether', disabled: false, running: true },
    { id: '*3', name: 'ether3', type: 'ether', disabled: false, running: false },
    { id: '*4', name: 'ether4', type: 'ether', disabled: false, running: true },
    { id: '*5', name: 'wifi1', type: 'wifi', disabled: false, running: false },
  ];
  const resource = {
    uptime: '3h',
    version: '7.15.2',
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
  const capabilities = capService.detectCapabilities({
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
  };
}

function makeConfigDto(overrides: Partial<AutoProvisionConfigDto> = {}): AutoProvisionConfigDto {
  return {
    template: 'CLEAN_SETUP',
    wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
    lan: {
      bridgeName: 'bridge-hotspot',
      memberInterfaces: ['ether2', 'ether3'],
      gatewayIp: '10.10.20.1/24',
      poolRange: '10.10.20.50-10.10.20.200',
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

const SMART_ALL_READS_OK: Record<string, 'OK'> = {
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

function smartDiscovery(): FullRouterDiscoveryReport {
  return buildDiscoveryFixture({
    discoveryCompleteness: {
      isComplete: true,
      failedCoreQueries: [],
      failedOptionalQueries: [],
      warnings: [],
      collectionReads: { ...SMART_ALL_READS_OK },
    },
  });
}

// ---------------------------------------------------------------------------
// ADVANCED path fixtures (copied from smart-advanced-consistency.spec.ts).
// ---------------------------------------------------------------------------
function advSnapshot(): Record<string, unknown> {
  return {
    resource: {
      uptime: '15d',
      version: '7.15.2',
      cpuLoad: 5,
      freeMemory: 120000000,
      totalMemory: 256000000,
      freeHdd: 30000000,
      totalHdd: 64000000,
    },
    interfaces: [
      { name: 'ether1', type: 'ether', running: true, disabled: false },
      { name: 'ether2', type: 'ether', running: true, disabled: false },
      { name: 'ether3', type: 'ether', running: false, disabled: false },
      { name: 'ether4', type: 'ether', running: false, disabled: false },
      { name: 'ether5', type: 'ether', running: false, disabled: false },
    ],
    bridges: [],
    bridgePorts: [],
    ipAddresses: [{ address: '192.168.88.1/24', interface: 'ether2', disabled: false }],
    dhcpClients: [],
    dhcpServers: [],
    dhcpNetworks: [],
    natRules: [],
    mangleRules: [],
    filterRules: [],
    routes: [
      {
        dstAddress: '0.0.0.0/0',
        gateway: '192.168.1.1',
        'gateway-status': '192.168.1.1 reachable via ether1',
        active: true,
        disabled: false,
      },
    ],
    hotspotServers: [],
    hotspotServerProfiles: [],
    hotspotUserProfiles: [],
    pools: [],
    collectionReads: {
      interfaces: 'OK',
      bridges: 'OK',
      bridgePorts: 'OK',
      ipAddresses: 'OK',
      dhcpClients: 'OK',
      dhcpServers: 'OK',
      dhcpNetworks: 'OK',
      natRules: 'OK',
      mangleRules: 'OK',
      filterRules: 'OK',
      routes: 'OK',
      pools: 'OK',
      hotspotServers: 'OK',
      hotspotServerProfiles: 'OK',
      hotspotUserProfiles: 'OK',
      pppoeClients: 'OK',
    },
    discoveredAt: new Date().toISOString(),
  };
}

function advDto(snapshot: Record<string, unknown>): ProvisionPreviewDto {
  return {
    template: 'CLEAN_SETUP',
    wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
    lan: {
      bridgeName: 'bridge-hotspot',
      memberInterfaces: ['ether3', 'ether4', 'ether5'],
      gatewayIp: '10.5.50.1/24',
      poolRange: '10.5.50.10-10.5.50.254',
    },
    hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
    snapshot: snapshot as unknown as ProvisionPreviewDto['snapshot'],
    discoveredAt: new Date().toISOString(),
  };
}

const sampleDevice = {
  id: 'dev-001',
  tenantId: 'tenant-001',
  name: 'Main Router CCR1009',
  host: '192.168.88.1',
  apiPort: 8728,
  restPort: 443,
  useSsl: false,
  username: 'admin',
  passwordEncrypted: 'enc-pass',
  iv: 'iv-sample',
  authTag: 'tag-sample',
  rosVersion: 'V7',
  deletedAt: null,
};

const HOTSPOT_COMMAND_PREFIXES = [
  '/ip/hotspot/profile/add',
  '/ip/hotspot/profile/set',
  '/ip/hotspot/add',
  '/ip/hotspot/set',
  '/ip/hotspot/user/profile/add',
  '/ip/hotspot/user/profile/set',
];

function isHotspotResourceCommand(path: string): boolean {
  return HOTSPOT_COMMAND_PREFIXES.some((p) => path === p);
}

describe('A–G RouterOS parameter compatibility regression (strict simulator)', () => {
  let planner: ConfigurationPlannerService;
  let advanced: RouterProvisioningService;
  const mockPrisma: any = {
    mikroTikDevice: {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'dev-001', isOnline: true }),
    },
    hotspotProfile: { upsert: jest.fn().mockResolvedValue({ id: 'prof-001', name: 'hsp-sudafi' }) },
  };
  const mockClient: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    isConnected: jest.fn().mockReturnValue(true),
    getSystemResource: jest.fn().mockResolvedValue({
      uptime: '15d',
      version: '7.15.2',
      cpuLoad: 5,
      freeMemory: 120000000,
      totalMemory: 256000000,
      freeHdd: 30000000,
      totalHdd: 64000000,
    }),
    listInterfaces: jest.fn().mockResolvedValue([
      { name: 'ether1', type: 'ether', running: true, disabled: false },
      { name: 'ether2', type: 'ether', running: true, disabled: false },
      { name: 'ether3', type: 'ether', running: false, disabled: false },
      { name: 'ether4', type: 'ether', running: false, disabled: false },
      { name: 'ether5', type: 'ether', running: false, disabled: false },
    ]),
    listBridges: jest.fn().mockResolvedValue([]),
    listBridgePorts: jest.fn().mockResolvedValue([]),
    listIpAddresses: jest.fn().mockResolvedValue([
      { address: '192.168.88.1/24', interface: 'ether2', disabled: false },
    ]),
    listDhcpClients: jest.fn().mockResolvedValue([]),
    listDhcpServers: jest.fn().mockResolvedValue([]),
    listNatRules: jest.fn().mockResolvedValue([]),
    listRoutes: jest.fn().mockResolvedValue([
      {
        dstAddress: '0.0.0.0/0',
        gateway: '192.168.1.1',
        'gateway-status': '192.168.1.1 reachable via ether1',
        active: true,
        disabled: false,
      },
    ]),
    listHotspotServers: jest.fn().mockResolvedValue([]),
    createBackup: jest.fn().mockResolvedValue({
      filename: 'pre-sudafi-backup.backup',
      size: 52400,
      creationTime: '2026-10-20 12:00:00',
    }),
    runRawCommand: jest.fn().mockResolvedValue(undefined),
    pingHost: jest.fn().mockResolvedValue({
      host: '8.8.8.8',
      packetsSent: 3,
      packetsReceived: 3,
      packetLossPercent: 0,
      avgRttMs: 14.5,
      isReachable: true,
    }),
  };
  const mockFactory: any = { getClient: jest.fn().mockResolvedValue(mockClient) };
  const mockEncryption: any = { deriveDeterministicSecret: jest.fn().mockReturnValue('secret') };

  beforeEach(() => {
    planner = new ConfigurationPlannerService(
      new RouterCompatibilityService(),
      new ProvisioningValidatorService(),
      new PlanSigningService(),
    );
    advanced = new RouterProvisioningService(
      mockPrisma as any,
      mockFactory as any,
      mockEncryption as any,
      new PlanSigningService(),
    );
    mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
    mockClient.runRawCommand = jest.fn().mockResolvedValue(undefined);
  });

  const advPreview = () => advanced.preview('tenant-001', 'dev-001', advDto(advSnapshot()));
  const smartPlan = () => planner.buildPlan(makeConfigDto(), smartDiscovery(), 'tenant-x');

  /** A fresh simulator with the one row the smart plan legitimately `set`s. */
  function freshSimulator(): StrictRouterosSimulator {
    const sim = new StrictRouterosSimulator('v7');
    sim.seed('/interface/wifi', { '.id': '*5', name: 'wifi1' });
    return sim;
  }

  // =========================================================================
  // A — ADVANCED PATH (incident replay)
  // =========================================================================
  describe('A — advanced path: incident replay', () => {
    it('/ip/hotspot/profile/add carries NO =comment=, keeps every business parameter, and the strict simulator accepts it', async () => {
      const preview = await advPreview();
      const profileAdd = preview.generatedCommands.find((c) =>
        c.command.startsWith('/ip/hotspot/profile/add'),
      );
      expect(profileAdd).toBeDefined();
      expect(profileAdd!.command).not.toContain('=comment=');

      // Metadata removal must never touch configuration.
      for (const required of [
        '=name=',
        '=hotspot-address=',
        '=dns-name=',
        '=html-directory=',
        '=login-by=',
        '=use-radius=',
      ]) {
        expect(profileAdd!.command).toContain(required);
      }

      const sim = freshSimulator();
      const res = sim.executeCli(profileAdd!.command);
      expect(res.ok).toBe(true);
      expect(sim.rejectedCommands).toHaveLength(0);

      // The row really exists with the business configuration intact.
      const row = sim.collectionRows('/ip/hotspot/profile').find((r) => r.name === 'hsp-sudafi');
      expect(row).toBeDefined();
      expect(row!['dns-name']).toBe('login.sudafi.net');
      expect(row!.comment).toBeUndefined();
    });

    it('/ip/hotspot/add (HOTSPOT_SERVER) is decided from ITS OWN evidence and accepted — not copied from the profile fix', async () => {
      const preview = await advPreview();
      const serverAdd = preview.generatedCommands.find((c) => c.command.startsWith('/ip/hotspot/add '));
      expect(serverAdd).toBeDefined();
      expect(serverAdd!.command).not.toContain('=comment=');
      for (const required of ['=name=', '=interface=', '=address-pool=', '=profile=', '=disabled=no']) {
        expect(serverAdd!.command).toContain(required);
      }

      // Independent evidence for this resource (project commit, not incident).
      const contract = contractFor('/ip/hotspot/add');
      expect(contract.ownershipComment).toBe('UNSUPPORTED');
      expect(contract.evidence.ref).toContain('4f81a6b');
      expect(contract.evidence.ref).not.toContain('incident-2026-12-21');

      const sim = freshSimulator();
      expect(sim.executeCli(serverAdd!.command).ok).toBe(true);
    });

    it('/ip/hotspot/user/profile/add carries no comment and its rate-limit business parameters survive', async () => {
      const preview = await advPreview();
      const userProfileAdd = preview.generatedCommands.find((c) =>
        c.command.startsWith('/ip/hotspot/user/profile/add'),
      );
      expect(userProfileAdd).toBeDefined();
      expect(userProfileAdd!.command).not.toContain('=comment=');
      expect(userProfileAdd!.command).toContain('=rate-limit=');
      expect(userProfileAdd!.command).toContain('=name=');

      const sim = freshSimulator();
      expect(sim.executeCli(userProfileAdd!.command).ok).toBe(true);
    });
  });

  // =========================================================================
  // B — SMART PATH
  // =========================================================================
  describe('B — smart path: auto-provisioning planner', () => {
    it('the Hotspot stage plans no =comment= on profile/server and the strict simulator accepts every command', () => {
      const plan = smartPlan();
      const hotspotCommands = plan.stages
        .filter((s) => s.stage === 'HOTSPOT' || s.stage === 'USER_PROFILES')
        .flatMap((s) => s.commands);
      expect(hotspotCommands.length).toBeGreaterThanOrEqual(3);

      const sim = freshSimulator();
      for (const cmd of hotspotCommands) {
        // The THREE Hotspot resources must never carry ownership metadata;
        // other commands in these stages (walled-garden) keep theirs — that
        // retention is asserted in suite C.
        if (isHotspotResourceCommand(cmd.executionWords[0])) {
          const commentWord = cmd.executionWords.find((w) => w.startsWith('=comment='));
          expect(commentWord).toBeUndefined();
        }
        const res = sim.execute(cmd.executionWords);
        expect({ cmd: cmd.executionWords[0], ok: res.ok, message: res.message }).toEqual({
          cmd: cmd.executionWords[0],
          ok: true,
          message: undefined,
        });
      }

      const profileAdd = hotspotCommands.find((c) => c.executionWords[0] === '/ip/hotspot/profile/add');
      expect(profileAdd).toBeDefined();
      // Smart profile keeps ITS extra business parameter too.
      expect(profileAdd!.executionWords).toContain('=http-cookie-lifetime=3d');
      expect(profileAdd!.executionWords).toContain('=use-radius=no');

      const userProfileAdd = hotspotCommands.find(
        (c) => c.executionWords[0] === '/ip/hotspot/user/profile/add',
      );
      expect(userProfileAdd).toBeDefined();
      expect(userProfileAdd!.executionWords).toContain('=add-mac-cookie=yes');
      expect(userProfileAdd!.executionWords.some((w) => w.startsWith('=rate-limit='))).toBe(true);
    });
  });

  // =========================================================================
  // C — NO BLANKET REMOVAL
  // =========================================================================
  describe('C — comment is only removed where proven rejected (no blanket removal)', () => {
    it('advanced path keeps =comment= on bridge / address / nat / pool and the simulator accepts them', async () => {
      const preview = await advPreview();
      const keepers: Array<[string, string]> = [
        ['/interface/bridge/add', '=comment=SudaFi Hotspot Bridge'],
        ['/ip/address/add', '=comment=SudaFi Hotspot Gateway'],
        ['/ip/firewall/nat/add', '=comment=SudaFi NAT Masquerade'],
        ['/ip/pool/add', '=comment=SudaFi Hotspot Pool'],
        ['/ip/dhcp-server/add', '=comment=SudaFi DHCP Server'],
        ['/ip/dhcp-server/network/add', '=comment=SudaFi DHCP Network'],
      ];
      const sim = freshSimulator();
      for (const [path, comment] of keepers) {
        const cmd = preview.generatedCommands.find((c) => c.command.startsWith(`${path} `));
        expect({ path, found: Boolean(cmd) }).toEqual({ path, found: true });
        expect(cmd!.command).toContain(comment);
        const res = sim.executeCli(cmd!.command);
        expect({ path, ok: res.ok, message: res.message }).toEqual({ path, ok: true, message: undefined });
        // The contract backs the retention with field evidence, not silence.
        expect(contractFor(path).ownershipComment).toBe('SUPPORTED');
        expect(contractFor(path).evidence.level).toBe('FIELD_ACCEPTED');
      }
    });

    it('smart path keeps =comment= on bridge / bridge-port and the simulator accepts them', () => {
      const plan = smartPlan();
      const bridgeAdd = plan.stages
        .flatMap((s) => s.commands)
        .find((c) => c.executionWords[0] === '/interface/bridge/add');
      expect(bridgeAdd).toBeDefined();
      expect(bridgeAdd!.executionWords).toContain('=comment=SudaFi Hotspot Bridge');
      expect(bridgeAdd!.executionWords).toContain('=auto-mac=yes');

      const sim = freshSimulator();
      expect(sim.execute(bridgeAdd!.executionWords).ok).toBe(true);

      const portAdd = plan.stages
        .flatMap((s) => s.commands)
        .find((c) => c.executionWords[0] === '/interface/bridge/port/add');
      expect(portAdd).toBeDefined();
      expect(portAdd!.executionWords).toContain('=comment=SudaFi LAN Member');
      expect(sim.execute(portAdd!.executionWords).ok).toBe(true);
    });
  });

  // =========================================================================
  // D — DEFECT MECHANISM
  // =========================================================================
  describe('D — the strict simulator reproduces the incident and proves no half-application', () => {
    it('the ORIGINAL incident command is rejected with `unknown parameter comment`, mutates nothing, and prints prove absence', () => {
      const sim = freshSimulator();
      const before = sim.mutations;

      const res = sim.executeCli(
        '/ip/hotspot/profile/add =name=incident-profile =hotspot-address=10.5.50.1 ' +
          '=dns-name=login.sudafi.net =html-directory=hotspot =login-by=http-chap ' +
          '=use-radius=no =comment=SudaFi-Profile',
      );
      expect(res.ok).toBe(false);
      expect(res.message).toBe('unknown parameter comment');
      expect(res.words[0]).toBe('!trap');

      // No partial write: state is byte-identical to before the rejection.
      expect(sim.mutations).toBe(before);
      expect(sim.collectionRows('/ip/hotspot/profile').find((r) => r.name === 'incident-profile')).toBeUndefined();

      // A verification read therefore can never claim the resource exists.
      const print = sim.executeCli('/ip/hotspot/profile/print');
      expect(print.ok).toBe(true);
      expect(print.rows).toEqual([]);

      // Same mechanism for the two other UNSUPPORTED resources.
      const server = sim.executeCli(
        '/ip/hotspot/add =name=incident-server =interface=bridge-hotspot =address-pool=p ' +
          '=profile=pr =disabled=no =comment=SudaFi-Managed',
      );
      expect(server.ok).toBe(false);
      expect(server.message).toBe('unknown parameter comment');

      const userProfile = sim.executeCli(
        '/ip/hotspot/user/profile/add =name=incident-up =comment=SudaFi-Profile',
      );
      expect(userProfile.ok).toBe(false);
      expect(userProfile.message).toBe('unknown parameter comment');
      expect(sim.mutations).toBe(before);
    });

    it('the same command WITHOUT the ownership comment is accepted — proving the comment is the only difference', () => {
      const sim = freshSimulator();
      const res = sim.executeCli(
        '/ip/hotspot/profile/add =name=incident-profile =hotspot-address=10.5.50.1 ' +
          '=dns-name=login.sudafi.net =html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(res.ok).toBe(true);
      expect(sim.collectionRows('/ip/hotspot/profile')).toHaveLength(1);
    });
  });

  // =========================================================================
  // E — CREATE vs UPDATE SEPARATION
  // =========================================================================
  describe('E — add and set are validated against different property tables', () => {
    it('set requires .id on a non-singleton collection and never invents a row', () => {
      const sim = freshSimulator();

      const noId = sim.executeCli('/ip/hotspot/profile/set =dns-name=login.x');
      expect(noId.ok).toBe(false);
      expect(noId.message).toContain('.id');

      const missingRow = sim.executeCli('/ip/hotspot/profile/set =.id=*99 =dns-name=login.x');
      expect(missingRow.ok).toBe(false);
      expect(missingRow.message).toBe('no such item');
      expect(sim.collectionRows('/ip/hotspot/profile')).toHaveLength(0);
    });

    it('set is validated against the SET table: =comment= rejected, business property accepted', () => {
      const sim = freshSimulator();
      sim.seed('/ip/hotspot/profile', { name: 'hsp1', 'dns-name': 'old.x' });
      const id = sim.collectionRows('/ip/hotspot/profile')[0]['.id'];

      const withComment = sim.executeCli(`/ip/hotspot/profile/set =.id=${id} =comment=SudaFi-Profile`);
      expect(withComment.ok).toBe(false);
      expect(withComment.message).toBe('unknown parameter comment');
      // The rejected set changed nothing.
      expect(sim.collectionRows('/ip/hotspot/profile')[0]['dns-name']).toBe('old.x');

      const business = sim.executeCli(`/ip/hotspot/profile/set =.id=${id} =dns-name=login.new`);
      expect(business.ok).toBe(true);
      expect(sim.collectionRows('/ip/hotspot/profile')[0]['dns-name']).toBe('login.new');
    });

    it('singleton collections accept set WITHOUT .id (RouterOS implicit one-row collections)', () => {
      const sim = freshSimulator();
      expect(sim.executeCli('/ip/dns/set =servers=1.1.1.1 =allow-remote-requests=yes').ok).toBe(true);
      expect(sim.executeCli('/system/identity/set =name=SudaFi-Main').ok).toBe(true);
      expect(sim.collectionRows('/system/identity')[0].name).toBe('SudaFi-Main');
    });

    it('duplicate names fail on add and unknown properties fail on both operations', () => {
      const sim = freshSimulator();
      expect(
        sim.executeCli('/ip/hotspot/profile/add =name=dup =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no').ok,
      ).toBe(true);
      const dup = sim.executeCli(
        '/ip/hotspot/profile/add =name=dup =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(dup.ok).toBe(false);
      expect(dup.message).toContain('already have dup');

      const unknownProp = sim.executeCli(
        '/ip/hotspot/profile/add =name=other =bogus-property=1 =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(unknownProp.ok).toBe(false);
      expect(unknownProp.message).toBe('unknown parameter bogus-property');
    });

    it('every UNSUPPORTED contract path rejects comment on BOTH operations (no operation smuggling)', () => {
      const sim = freshSimulator();
      sim.seed('/ip/hotspot/profile', { name: 'p1' });
      sim.seed('/ip/hotspot', { name: 's1', interface: 'br' });
      sim.seed('/ip/hotspot/user/profile', { name: 'u1' });
      const idOf = (collection: string) => sim.collectionRows(collection)[0]['.id'];

      const attempts = [
        `/ip/hotspot/profile/set =.id=${idOf('/ip/hotspot/profile')} =comment=x`,
        `/ip/hotspot/set =.id=${idOf('/ip/hotspot')} =comment=x`,
        `/ip/hotspot/user/profile/set =.id=${idOf('/ip/hotspot/user/profile')} =comment=x`,
        '/ip/hotspot/profile/add =name=p2 =comment=x =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no',
        '/ip/hotspot/add =name=s2 =comment=x =interface=br =address-pool=p =profile=pr =disabled=no',
        '/ip/hotspot/user/profile/add =name=u2 =comment=x =rate-limit=1M',
      ];
      for (const cli of attempts) {
        const res = sim.executeCli(cli);
        expect({ cli, ok: res.ok }).toEqual({ cli, ok: false });
        expect(res.message).toBe('unknown parameter comment');
      }
      // Nothing was created by any rejected attempt.
      expect(sim.collectionRows('/ip/hotspot/profile')).toHaveLength(1);
      expect(sim.collectionRows('/ip/hotspot')).toHaveLength(1);
      expect(sim.collectionRows('/ip/hotspot/user/profile')).toHaveLength(1);
    });
  });

  // =========================================================================
  // F — PARTIAL EXECUTION SAFETY (simulator half)
  // =========================================================================
  describe('F — a failed creation never mutates state and never retro-marks existing resources', () => {
    it('a duplicate-name failure leaves the pre-existing row byte-identical (no comment injected, no half-write)', () => {
      const sim = freshSimulator();
      sim.seed('/ip/hotspot/profile', { name: 'hsp-existing', 'dns-name': 'legacy.x' });
      const before = JSON.stringify(sim.collectionRows('/ip/hotspot/profile'));

      const res = sim.executeCli(
        '/ip/hotspot/profile/add =name=hsp-existing =hotspot-address=10.5.50.1 =dns-name=new.x ' +
          '=html-directory=hotspot =login-by=http-chap =use-radius=no =comment=SudaFi-Profile',
      );
      expect(res.ok).toBe(false);

      // State is unchanged — the rejected command touched nothing at all.
      expect(JSON.stringify(sim.collectionRows('/ip/hotspot/profile'))).toBe(before);

      // Even a NON-commented duplicate attempt must not alter the existing row
      // (creation failed ⇒ no update happened either).
      const res2 = sim.executeCli(
        '/ip/hotspot/profile/add =name=hsp-existing =hotspot-address=10.5.50.1 =dns-name=new.x ' +
          '=html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(res2.ok).toBe(false);
      expect(JSON.stringify(sim.collectionRows('/ip/hotspot/profile'))).toBe(before);

      // The failed creation produced NO row that verification could find.
      const print = sim.executeCli('/ip/hotspot/profile/print');
      expect(print.rows).toHaveLength(1);
      expect(print.rows![0].name).toBe('hsp-existing');
      // …and no ownership marker ever landed on the legacy resource.
      expect(print.rows![0].comment).toBeUndefined();
    });
  });

  // =========================================================================
  // G — CROSS-PATH PARITY (full plans through the strict simulator)
  // =========================================================================
  describe("G — both planners' full command sets are accepted, and Hotspot comment parity holds", () => {
    it('the ENTIRE advanced plan executes on the strict simulator with zero rejections', async () => {
      const preview = await advPreview();
      expect(preview.generatedCommands.length).toBeGreaterThan(10);
      const sim = freshSimulator();
      const failures: string[] = [];
      for (const cmd of preview.generatedCommands) {
        const res = sim.executeCli(cmd.command);
        if (!res.ok) failures.push(`ADV ${cmd.stage}: ${cmd.command} → ${res.message}`);
      }
      expect(failures).toEqual([]);
      expect(sim.rejectedCommands).toHaveLength(0);
    });

    it('the ENTIRE smart plan executes on the strict simulator with zero rejections', () => {
      const plan = smartPlan();
      expect(plan.canProceed).toBe(true);
      const sim = freshSimulator();
      const failures: string[] = [];
      let commandCount = 0;
      for (const stage of plan.stages) {
        for (const cmd of stage.commands) {
          commandCount++;
          const res = sim.execute(cmd.executionWords);
          if (!res.ok) failures.push(`SMART ${stage.stage}: ${cmd.executionWords.join(' ')} → ${res.message}`);
        }
      }
      expect(commandCount).toBeGreaterThan(10);
      expect(failures).toEqual([]);
      expect(sim.rejectedCommands).toHaveLength(0);
    });

    it('NEITHER path attaches =comment= to any Hotspot resource command (parity of the incident fix)', async () => {
      const preview = await advPreview();
      const plan = smartPlan();

      const advHotspot = preview.generatedCommands.filter((c) => {
        const path = c.command.split(/\s+/)[0];
        return isHotspotResourceCommand(path);
      });
      const smartHotspot = plan.stages
        .flatMap((s) => s.commands)
        .filter((c) => isHotspotResourceCommand(c.executionWords[0]));

      expect(advHotspot.length).toBeGreaterThanOrEqual(3);
      expect(smartHotspot.length).toBeGreaterThanOrEqual(3);

      for (const cmd of advHotspot) {
        expect({ cmd: cmd.command, hasComment: cmd.command.includes('=comment=') }).toEqual({
          cmd: cmd.command,
          hasComment: false,
        });
      }
      for (const cmd of smartHotspot) {
        expect({
          cmd: cmd.executionWords[0],
          hasComment: cmd.executionWords.some((w) => w.startsWith('=comment=')),
        }).toEqual({ cmd: cmd.executionWords[0], hasComment: false });
      }

      // …while both paths still agree that OTHER resources keep their comment.
      const advBridge = preview.generatedCommands.find((c) => c.command.startsWith('/interface/bridge/add '));
      const smartBridge = plan.stages
        .flatMap((s) => s.commands)
        .find((c) => c.executionWords[0] === '/interface/bridge/add');
      expect(advBridge!.command).toContain('=comment=');
      expect(smartBridge!.executionWords.some((w) => w.startsWith('=comment='))).toBe(true);
    });

    it('linting a planned command never changes its business attributes (idempotent across both paths)', async () => {
      const preview = await advPreview();
      const plan = smartPlan();

      for (const cmd of preview.generatedCommands) {
        const lint = lintRouterosCliCommand(cmd.command);
        expect(lint.removedOwnershipMarkers).toEqual([]);
        expect(lint.missingRequiredParams).toEqual([]);
        expect(lint.cli).toBe(cmd.command.trim());
      }
      for (const stage of plan.stages) {
        for (const cmd of stage.commands) {
          const lint = lintRouterosWords(cmd.executionWords);
          expect(lint.removedOwnershipMarkers).toEqual([]);
          expect(lint.missingRequiredParams).toEqual([]);
          expect(lint.words).toEqual(cmd.executionWords);
        }
      }
    });
  });

  // =========================================================================
  // Supporting invariant: attribute parsing used by the simulator matches the
  // contract tokenizer (single source of parsing truth).
  // =========================================================================
  describe('tokenizer ↔ simulator agreement', () => {
    it('splitAttributeWord round-trips every word of a multi-word comment command', () => {
      const cli = '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge';
      const sim = freshSimulator();
      const res = sim.executeCli(cli);
      expect(res.ok).toBe(true);
      const row = sim.collectionRows('/interface/bridge')[0];
      expect(row.comment).toBe('SudaFi Hotspot Bridge');
      expect(splitAttributeWord('=comment=SudaFi Hotspot Bridge')).toEqual({
        key: 'comment',
        value: 'SudaFi Hotspot Bridge',
      });
    });
  });
});
