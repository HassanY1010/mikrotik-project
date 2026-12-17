import { PlanSigningService } from '../../../core/security/signing.service';
import { RouterProvisioningService } from './router-provisioning.service';
import type { ProvisionPreviewDto } from '../dto/provision-preview.dto';
import { ConfigurationPlannerService } from '../../mikrotik-provisioning/services/configuration-planner.service';
import { ProvisioningValidatorService } from '../../mikrotik-provisioning/services/provisioning-validator.service';
import { RouterCompatibilityService } from '../../mikrotik-provisioning/services/router-compatibility.service';
import { RouterCapabilityService } from '../../mikrotik-provisioning/services/router-capability.service';
import type { AutoProvisionConfigDto } from '../../mikrotik-provisioning/dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport } from '../../mikrotik-provisioning/interfaces/auto-provisioning.interface';

/**
 * §10 — SMART ↔ ADVANCED DECISION CONSISTENCY.
 *
 * Both provisioning paths run against the SAME router state and must reach the
 * SAME class of decision:
 *   CREATE  → an `/add` is planned, no conflict, the plan may proceed,
 *   REUSE   → no `/add`, no `/set`, no conflict, the plan may proceed,
 *   BLOCKED → neither an `/add` nor a `/set` may be planned from an unknown
 *             read (FAILED / NOT_READ) or from a foreign object on an
 *             intended interface, and the plan may not proceed.
 *
 * Intentional (documented) differences asserted explicitly at the end of each
 * case:
 *   * command-gated collections (Mangle/Filter) block ONLY their own
 *     dependent command on the advanced path (§3 scoped block), while the
 *     smart path blocks the whole plan — both still withhold the unsafe
 *     `/add`, which is the property §10 compares;
 *   * CLEAN_SETUP on the smart path may EXPLICITLY remove a foreign hotspot
 *     server that carries a valid RouterOS id (documented clean-setup policy,
 *     never a silent rebind), while the advanced path never removes and
 *     reports a non-overridable conflict instead.
 *
 * The two paths keep their own canonical fixtures (values differ:10.10.20.x
 * vs 10.5.50.x); what is compared is the DECISION CLASS, never the values.
 */

// ---------------------------------------------------------------------------
// SMART path fixtures (replicated from configuration-planner-and-validator.spec.ts
// — spec files must not import each other, so the minimal helpers are copied).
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
    // Proven-empty GLOBAL users list: no surviving user references any user
    // profile, so the CLEAN_SETUP user-profile cleanup may run (R3).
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
  // Active Hotspot sessions read: gates the smart CLEAN_SETUP removal
  // (only a proven 'OK' + zero count may authorise deleting a server).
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
  // Global Hotspot users read: gates the CLEAN_SETUP user-profile cleanup
  // (a profile may only be declared unreferenced after this read).
  hotspotUsers: 'OK',
};

function smartDiscovery(
  reads: Record<string, 'OK' | 'FAILED' | 'NOT_READ'>,
  reportOverrides?: Partial<FullRouterDiscoveryReport>,
): FullRouterDiscoveryReport {
  const collectionReads = { ...SMART_ALL_READS_OK, ...reads };
  const failed = Object.entries(collectionReads)
    .filter(([, state]) => state !== 'OK')
    .map(([key]) => key);
  return buildDiscoveryFixture({
    discoveryCompleteness: {
      isComplete: failed.length === 0,
      failedCoreQueries: failed,
      failedOptionalQueries: [],
      warnings: failed.map((key) => `query "${key}" failed`),
      collectionReads,
    },
    ...reportOverrides,
  });
}

// ---------------------------------------------------------------------------
// ADVANCED path fixtures (replicated from router-provisioning.spec.ts).
// ---------------------------------------------------------------------------
const ADV_ALL_READS_OK: Record<string, 'OK'> = {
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
};

function advSnapshot(overrides?: Record<string, unknown>): Record<string, unknown> {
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
    collectionReads: { ...ADV_ALL_READS_OK },
    discoveredAt: new Date().toISOString(),
    ...overrides,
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

// ---------------------------------------------------------------------------
// Normalised decision class produced by each path.
// ---------------------------------------------------------------------------
type Decision = {
  plannedAdd: boolean;
  plannedSet: boolean;
  canProceed: boolean;
  /** Explicit "we do not know this collection" block (§3 fail-closed). */
  unknownBlock: boolean;
  /** Explicit conflict recorded for the compared resource. */
  conflict: boolean;
  /** The conflict cannot be cleared by any overwrite flag. */
  nonOverridable: boolean;
};

function smartDecision(
  plan: ReturnType<ConfigurationPlannerService['buildPlan']>,
  addCmd: string,
  setCmd: string,
): Decision {
  const words = plan.stages.flatMap((s) => s.commands.map((c) => c.executionWords[0]));
  const issues = plan.resolutionIssues ?? [];
  const conflict = issues.find((i) => i.kind === 'CONFLICT');
  return {
    plannedAdd: words.includes(addCmd),
    plannedSet: words.includes(setCmd),
    canProceed: plan.canProceed,
    unknownBlock: issues.some((i) => i.kind === 'DISCOVERY_UNKNOWN'),
    conflict: Boolean(conflict),
    // The smart path has no overwrite flag: every conflict hard-blocks.
    nonOverridable: Boolean(conflict) && !plan.canProceed,
  };
}

describe('§10 Smart ↔ Advanced decision consistency', () => {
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

  const smartPlan = (
    reads: Record<string, 'OK' | 'FAILED' | 'NOT_READ'> = {},
    report?: Partial<FullRouterDiscoveryReport>,
  ) => planner.buildPlan(makeConfigDto(), smartDiscovery(reads, report), 'tenant-x');

  const advPreview = (snapshot?: Record<string, unknown>) =>
    advanced.preview('tenant-001', 'dev-001', advDto(snapshot ?? advSnapshot()));

  function advancedDecision(
    preview: Awaited<ReturnType<typeof advPreview>>,
    addCmd: string,
    setCmd: string,
    resource: string,
  ): Decision {
    const cmds = preview.generatedCommands.map((c) => c.command);
    const conflict = preview.conflicts.find((c) => c.resource === resource);
    return {
      plannedAdd: cmds.some((c) => c.includes(addCmd)),
      plannedSet: cmds.some((c) => c.includes(setCmd)),
      canProceed: preview.canProceed,
      unknownBlock:
        (preview.resourceAudits ?? []).some(
          (a) => a.state === 'VERIFICATION_FAILED' || a.state === 'CONFLICT',
        ) || Boolean(conflict),
      conflict: Boolean(conflict),
      nonOverridable: conflict ? !conflict.isOverridable : false,
    };
  }

  // ------------------------------------------------------------------
  // Cross-path matrix: the same router state must yield the same decision
  // class on both paths, for every collection the reconcilers consult.
  // ------------------------------------------------------------------
  type ConsistencyCase = {
    key: string;
    label: string;
    addCmd: string;
    setCmd: string;
    /** `${resourceType}:${identifier}` of the advanced conflict entry. */
    advResource: string;
    /** Existing matching rows for the SMART fixture. */
    smartExisting: Array<Record<string, unknown>>;
    /** Existing matching rows for the ADVANCED fixture. */
    advExisting: Array<Record<string, unknown>>;
    /**
     * false → reconcile-based resource: an unknown read blocks the WHOLE
     * advanced plan (non-overridable conflict), exactly like the smart path.
     * true  → command-gated resource (Mangle/Filter): the advanced path
     * blocks ONLY its dependent command (§3 scoped block, plan proceeds).
     */
    advScopedBlock?: boolean;
  };

  const CASES: ConsistencyCase[] = [
    {
      key: 'pools',
      label: 'IP Pool',
      addCmd: '/ip/pool/add',
      setCmd: '/ip/pool/set',
      advResource: 'IP Pool:hs-pool-sudafi',
      smartExisting: [{ id: '*p1', name: 'HOTSPOT', ranges: '10.10.20.50-10.10.20.200' }],
      advExisting: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.10-10.5.50.254' }],
    },
    {
      key: 'dhcpServers',
      label: 'DHCP Server',
      addCmd: '/ip/dhcp-server/add',
      setCmd: '/ip/dhcp-server/set',
      advResource: 'DHCP Server:dhcp-sudafi',
      smartExisting: [{ id: '*d1', name: 'Mikrotik', interface: 'bridge-hotspot', addressPool: 'HOTSPOT' }],
      advExisting: [
        {
          id: '*1',
          name: 'dhcp-sudafi',
          interface: 'bridge-hotspot',
          addressPool: 'hs-pool-sudafi',
          disabled: false,
        },
      ],
    },
    {
      key: 'dhcpNetworks',
      label: 'DHCP Network',
      addCmd: '/ip/dhcp-server/network/add',
      setCmd: '/ip/dhcp-server/network/set',
      advResource: 'DHCP Network:10.5.50.0/24',
      smartExisting: [{ id: '*n1', address: '10.10.20.0/24', gateway: '10.10.20.1' }],
      advExisting: [{ id: '*1', address: '10.5.50.0/24', gateway: '10.5.50.1' }],
    },
    {
      key: 'natRules',
      label: 'NAT (masquerade + Force-DNS)',
      addCmd: '/ip/firewall/nat/add',
      setCmd: '/ip/firewall/nat/set',
      advResource: 'NAT Masquerade:srcnat:ether1',
      smartExisting: [
        {
          id: '*na1',
          chain: 'srcnat',
          action: 'masquerade',
          outInterface: 'ether1',
          comment: 'SudaFi NAT Masquerade',
        },
        { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' },
        { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' },
      ],
      advExisting: [
        {
          id: '*na1',
          chain: 'srcnat',
          action: 'masquerade',
          outInterface: 'ether1',
          comment: 'SudaFi NAT Masquerade',
        },
        { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' },
        { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' },
      ],
    },
    {
      key: 'mangleRules',
      label: 'Mangle Rule',
      addCmd: '/ip/firewall/mangle/add',
      setCmd: '/ip/firewall/mangle/set',
      advResource: 'Mangle Rule:SudaFi_Anti_Tethering_TTL',
      smartExisting: [{ id: '*m1', comment: 'SudaFi_Anti_Tethering_TTL' }],
      advExisting: [
        { id: '*m1', comment: 'SudaFi_Anti_Tethering_TTL', chain: 'postrouting', action: 'change-ttl' },
      ],
      advScopedBlock: true,
    },
    {
      key: 'filterRules',
      label: 'Filter Rule',
      addCmd: '/ip/firewall/filter/add',
      setCmd: '/ip/firewall/filter/set',
      advResource: 'Filter Rule:SudaFi_Drop_Subscriber_Admin_Ports',
      smartExisting: [
        { id: '*f1', comment: 'SudaFi_Drop_Subscriber_Admin_Ports' },
        { id: '*f2', comment: 'SudaFi_Accept_Established_Related' },
        { id: '*f3', comment: 'SudaFi_Drop_WAN_Admin_Ports' },
      ],
      advExisting: [{ id: '*f1', comment: 'SudaFi_Drop_Subscriber_Admin_Ports' }],
      advScopedBlock: true,
    },
    {
      key: 'hotspotServerProfiles',
      label: 'Hotspot Server Profile',
      addCmd: '/ip/hotspot/profile/add',
      setCmd: '/ip/hotspot/profile/set',
      advResource: 'Hotspot Server Profile:hsp-sudafi',
      smartExisting: [
        { id: '*hp1', name: 'Mikrotik', hotspotAddress: '10.10.20.1', dnsName: 'login.sudafi.sd' },
      ],
      advExisting: [
        {
          id: '*hp1',
          name: 'hsp-sudafi',
          hotspotAddress: '10.5.50.1',
          dnsName: 'login.sudafi.net',
          htmlDirectory: 'hotspot',
        },
      ],
    },
    {
      key: 'hotspotServers',
      label: 'Hotspot Server',
      addCmd: '/ip/hotspot/add',
      setCmd: '/ip/hotspot/set',
      advResource: 'Hotspot Server:hs-sudafi',
      smartExisting: [{ id: '*hs1', name: 'hs-main', interface: 'bridge-hotspot', profile: 'Mikrotik' }],
      advExisting: [
        {
          id: '*hs1',
          name: 'hs-sudafi',
          interface: 'bridge-hotspot',
          profile: 'hsp-sudafi',
          addressPool: 'hs-pool-sudafi',
          disabled: false,
        },
      ],
    },
  ];

  it.each(CASES)(
    '§10 — $label ($key): CREATE / REUSE / BLOCKED decide identically on both paths',
    async ({
      key,
      addCmd,
      setCmd,
      advResource,
      smartExisting,
      advExisting,
      advScopedBlock,
    }) => {
      // (1) OK + empty → CREATE on both: add planned, no conflict, proceed.
      const smartCreate = smartPlan({ [key]: 'OK' }, { [key]: [] });
      const advCreate = await advPreview(
        advSnapshot({ collectionReads: { ...ADV_ALL_READS_OK, [key]: 'OK' }, [key]: [] }),
      );
      const createS = smartDecision(smartCreate, addCmd, setCmd);
      const createA = advancedDecision(advCreate, addCmd, setCmd, advResource);
      expect(createS).toMatchObject({ plannedAdd: true, plannedSet: false, unknownBlock: false, conflict: false });
      expect(createA).toMatchObject({ plannedAdd: true, plannedSet: false, conflict: false });
      expect(createS.canProceed).toBe(true);
      expect(createA.canProceed).toBe(true);

      // (2) OK + existing matching → REUSE on both: no add, no set, no
      // conflict, plan proceeds. Neither path rewrites what already matches.
      const smartReuse = smartPlan({ [key]: 'OK' }, { [key]: smartExisting });
      const advReuse = await advPreview(
        advSnapshot({
          collectionReads: { ...ADV_ALL_READS_OK, [key]: 'OK' },
          [key]: advExisting,
        }),
      );
      const reuseS = smartDecision(smartReuse, addCmd, setCmd);
      const reuseA = advancedDecision(advReuse, addCmd, setCmd, advResource);
      expect(reuseS).toMatchObject({ plannedAdd: false, plannedSet: false, unknownBlock: false, conflict: false });
      expect(reuseA).toMatchObject({ plannedAdd: false, plannedSet: false, conflict: false });
      expect(reuseS.canProceed).toBe(true);
      expect(reuseA.canProceed).toBe(true);

      // (3)+(4) FAILED / NOT_READ → NEVER an add and NEVER a set on either
      // path (an empty list from an unknown read proves nothing), and the
      // unknown state is surfaced explicitly instead of being guessed.
      for (const state of ['FAILED', 'NOT_READ'] as const) {
        const smartBlocked = smartPlan({ [key]: state }, { [key]: [] });
        const advBlocked = await advPreview(
          advSnapshot({ collectionReads: { ...ADV_ALL_READS_OK, [key]: state } }),
        );
        const blockS = smartDecision(smartBlocked, addCmd, setCmd);
        const blockA = advancedDecision(advBlocked, addCmd, setCmd, advResource);

        // Equivalent safety property on both paths.
        expect(blockS.plannedAdd).toBe(false);
        expect(blockS.plannedSet).toBe(false);
        expect(blockA.plannedAdd).toBe(false);
        expect(blockA.plannedSet).toBe(false);
        expect(blockS.unknownBlock).toBe(true);
        expect(blockA.unknownBlock).toBe(true);

        if (advScopedBlock) {
          // DOCUMENTED §10 DIFFERENCE: command-gated Mangle/Filter block only
          // their own dependent command on the advanced path (§3 scoped
          // block) — the unsafe add is withheld on both paths either way.
          expect(blockS.canProceed).toBe(false);
          expect(blockA.canProceed).toBe(true);
          expect(blockA.conflict).toBe(false);
        } else {
          // Reconcile-based resource: the unknown read blocks BOTH plans and
          // the advanced conflict is non-overridable (allowOverwrite too).
          expect(blockS.canProceed).toBe(false);
          expect(blockA.canProceed).toBe(false);
          expect(blockA.conflict).toBe(true);
          expect(blockA.nonOverridable).toBe(true);

          const overwrittenDto = {
            ...advDto(advSnapshot({ collectionReads: { ...ADV_ALL_READS_OK, [key]: state } })),
            allowOverwrite: true,
          };
          const overwrittenPreview = await advanced.preview(
            'tenant-001',
            'dev-001',
            overwrittenDto as any,
          );
          expect(overwrittenPreview.canProceed).toBe(false);
          expect(
            overwrittenPreview.generatedCommands.some((c) => c.command.includes(addCmd)),
          ).toBe(false);
          expect(
            overwrittenPreview.generatedCommands.some((c) => c.command.includes(setCmd)),
          ).toBe(false);
        }
      }
    },
  );

  // ------------------------------------------------------------------
  // §7/§10 — a foreign Hotspot Server on the intended interface is never
  // silently repurposed on either path.
  // ------------------------------------------------------------------
  it('§10 — foreign hotspot server (no valid RouterOS id): explicit conflict on both paths, nothing added/set/removed', async () => {
    const foreign = [{ id: '*zz', name: 'hs-other', interface: 'bridge-hotspot' }];

    const smartP = smartPlan({ hotspotServers: 'OK' }, { hotspotServers: foreign });
    const smartWords = smartP.stages.flatMap((s) => s.commands.map((c) => c.executionWords));
    const smartConflict = smartP.resolutionIssues?.find(
      (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
    );
    expect(smartConflict).toBeDefined();
    expect(smartP.canProceed).toBe(false);
    expect(smartWords.some((w) => w[0] === '/ip/hotspot/add')).toBe(false);
    expect(smartWords.some((w) => w[0] === '/ip/hotspot/set')).toBe(false);
    expect(smartWords.some((w) => w[0] === '/ip/hotspot/remove')).toBe(false);

    const advP = await advPreview(advSnapshot({ hotspotServers: foreign }));
    const advConflict = advP.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
    expect(advConflict).toBeDefined();
    expect(advConflict?.isOverridable).toBe(false);
    expect(advP.canProceed).toBe(false);
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/set'))).toBe(false);
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);

    // allowOverwrite never converts the unknown/conflicting state into action.
    const overwritten = await advanced.preview(
      'tenant-001',
      'dev-001',
      { ...advDto(advSnapshot({ hotspotServers: foreign })), allowOverwrite: true } as any,
    );
    expect(overwritten.canProceed).toBe(false);
    expect(overwritten.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
  });

  it('§10 — foreign hotspot server WITH a valid id: documented CLEAN_SETUP difference (explicit remove vs non-overridable block)', async () => {
    const foreign = [{ id: '*9', name: 'hs-other', interface: 'bridge-hotspot' }];

    // SMART: CLEAN_SETUP may EXPLICITLY remove the foreign server (documented
    // clean-setup policy, command carries the foreign id — never a silent
    // rebind, never a `/set` over it) and then create ours — but only with a
    // proven-idle router (zero active sessions recorded by the discovery).
    const smartP = smartPlan(
      { hotspotServers: 'OK' },
      { hotspotServers: foreign, activeHotspotSessionsCount: 0 },
    );
    const smartCommands = smartP.stages.flatMap((s) => s.commands);
    const removes = smartCommands.filter((c) => c.executionWords[0] === '/ip/hotspot/remove');
    expect(removes).toHaveLength(1);
    expect(removes[0].executionWords).toContain('=.id=*9');
    expect(
      smartCommands.some(
        (c) => c.executionWords[0] === '/ip/hotspot/set' && c.executionWords.includes('=.id=*9'),
      ),
    ).toBe(false);
    expect(smartP.resolutionIssues?.some((i) => i.kind === 'CONFLICT')).toBe(false);

    // ADVANCED: never removes and never rebinds — explicit non-overridable
    // conflict instead (documented §10 difference from the smart CLEAN_SETUP).
    const advP = await advPreview(advSnapshot({ hotspotServers: foreign }));
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/set'))).toBe(false);
    const conflict = advP.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
    expect(conflict).toBeDefined();
    expect(conflict?.isOverridable).toBe(false);
    expect(advP.canProceed).toBe(false);
  });

  it('§10 — foreign hotspot server + ACTIVE sessions: BOTH paths withhold deletion (BLOCKED on both)', async () => {
    const foreign = [{ id: '*9', name: 'hs-other', interface: 'bridge-hotspot' }];

    // SMART: the documented CLEAN_SETUP removal is WITHHELD while sessions
    // are active — in-use config is never deleted; the surviving server
    // surfaces as an explicit conflict instead.
    const smartP = smartPlan(
      { hotspotServers: 'OK' },
      { hotspotServers: foreign, activeHotspotSessionsCount: 4 },
    );
    const smartWords = smartP.stages.flatMap((s) => s.commands.map((c) => c.executionWords));
    expect(smartWords.some((w) => w[0] === '/ip/hotspot/remove')).toBe(false);
    expect(smartWords.some((w) => w[0] === '/ip/hotspot/add')).toBe(false);
    expect(
      smartP.resolutionIssues?.some(
        (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(smartP.canProceed).toBe(false);

    // ADVANCED: never removes — the same non-overridable conflict as always.
    const advP = await advPreview(
      advSnapshot({ hotspotServers: foreign, activeHotspotSessionsCount: 4 }),
    );
    expect(advP.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);
    const conflict = advP.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
    expect(conflict).toBeDefined();
    expect(conflict?.isOverridable).toBe(false);
    expect(advP.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // §5/§10 — partial Force-DNS pairs: both paths plan exactly the missing
  // companion and never duplicate the rule that already exists.
  // ------------------------------------------------------------------
  const MASQ = {
    id: '*na1',
    chain: 'srcnat',
    action: 'masquerade',
    outInterface: 'ether1',
    comment: 'SudaFi NAT Masquerade',
  };
  const UDP = { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' };
  const TCP = { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' };

  it('§10 — existing Force-DNS UDP: BOTH paths plan only the TCP companion', async () => {
    const smartP = smartPlan({ natRules: 'OK' }, { natRules: [MASQ, UDP] });
    const smartAdds = smartP.stages
      .flatMap((s) => s.commands)
      .filter((c) => c.executionWords[0] === '/ip/firewall/nat/add');
    expect(smartAdds).toHaveLength(1);
    expect(smartAdds[0].executionWords.join(' ')).toContain('SudaFi_Force_DNS_TCP');

    const advP = await advPreview(advSnapshot({ natRules: [MASQ, UDP] }));
    const advAdds = advP.generatedCommands.filter((c) => c.command.includes('/ip/firewall/nat/add'));
    expect(advAdds).toHaveLength(1);
    expect(advAdds[0].command).toContain('SudaFi_Force_DNS_TCP');
    expect(advP.canProceed).toBe(true);
    expect(smartP.canProceed).toBe(true);
  });

  it('§10 — existing Force-DNS TCP: BOTH paths plan only the UDP companion', async () => {
    const smartP = smartPlan({ natRules: 'OK' }, { natRules: [MASQ, TCP] });
    const smartAdds = smartP.stages
      .flatMap((s) => s.commands)
      .filter((c) => c.executionWords[0] === '/ip/firewall/nat/add');
    expect(smartAdds).toHaveLength(1);
    expect(smartAdds[0].executionWords.join(' ')).toContain('SudaFi_Force_DNS_UDP');

    const advP = await advPreview(advSnapshot({ natRules: [MASQ, TCP] }));
    const advAdds = advP.generatedCommands.filter((c) => c.command.includes('/ip/firewall/nat/add'));
    expect(advAdds).toHaveLength(1);
    expect(advAdds[0].command).toContain('SudaFi_Force_DNS_UDP');
    expect(advP.canProceed).toBe(true);
    expect(smartP.canProceed).toBe(true);
  });

  // ------------------------------------------------------------------
  // §4/§10 — repeating the same input yields the same decisions on both
  // paths: no accumulation, no flip-flop between CREATE and REUSE.
  // ------------------------------------------------------------------
  it('§10 — repeated planning is stable on both paths (identical commands, identical decisions)', async () => {
    const s1 = smartPlan();
    const s2 = smartPlan();
    const sWords = (p: typeof s1) =>
      p.stages.flatMap((st) => st.commands.map((c) => c.executionWords.join(' ')));
    expect(sWords(s2)).toEqual(sWords(s1));
    expect(s1.canProceed).toBe(s2.canProceed);

    const a1 = await advPreview();
    const a2 = await advPreview();
    expect(a2.generatedCommands.map((c) => c.command)).toEqual(
      a1.generatedCommands.map((c) => c.command),
    );
    expect(a2.canProceed).toBe(a1.canProceed);
    expect(a1.conflicts).toEqual(a2.conflicts);
  });
});
