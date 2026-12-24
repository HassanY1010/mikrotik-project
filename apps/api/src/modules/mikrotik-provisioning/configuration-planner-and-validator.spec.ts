import { BadRequestException } from '@nestjs/common';
import { PlanSigningService } from '../../core/security/signing.service';
import { ConfigurationPlannerService } from './services/configuration-planner.service';
import { ProvisioningValidatorService } from './services/provisioning-validator.service';
import { RouterCapabilityService } from './services/router-capability.service';
import { RouterCompatibilityService } from './services/router-compatibility.service';
import { RouterDiscoveryEngineService } from './services/router-discovery-engine.service';
import { MikrotikProvisioningService } from './mikrotik-provisioning.service';
import type { AutoProvisionConfigDto, StartAutoProvisioningDto } from './dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport } from './interfaces/auto-provisioning.interface';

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

describe('ConfigurationPlannerService & ProvisioningValidatorService', () => {
  let validator: ProvisioningValidatorService;
  let signingService: PlanSigningService;
  let planner: ConfigurationPlannerService;

  beforeEach(() => {
    validator = new ProvisioningValidatorService();
    signingService = new PlanSigningService();
    planner = new ConfigurationPlannerService(
      new RouterCompatibilityService(),
      validator,
      signingService,
    );
  });

  it('builds all 12 parameterized stages with dependencies and valid Ed25519 signature', () => {
    const discovery = buildDiscoveryFixture();
    const plan = planner.buildPlan(makeConfigDto(), discovery, 'tenant-x');

    expect(plan.canProceed).toBe(true);
    expect(plan.stages).toHaveLength(12);
    expect(plan.stages.map((s) => s.stage)).toEqual([
      'WAN',
      'LAN_BRIDGE',
      'IP_ADDRESSING',
      'DHCP',
      'DNS',
      'FIREWALL',
      'NAT',
      'WIRELESS_WIFI',
      'HOTSPOT',
      'USER_PROFILES',
      'QUEUES',
      'SCHEDULER_MONITORING',
    ]);

    const hsStage = plan.stages.find((s) => s.stage === 'HOTSPOT');
    expect(hsStage?.dependsOn).toEqual(['DHCP', 'DNS', 'NAT']);
    expect(hsStage?.expectedResult.length).toBeGreaterThan(5);
    expect(hsStage?.validationRule.length).toBeGreaterThan(5);
    expect(hsStage?.rollbackAction.length).toBeGreaterThan(5);

    const token = plan.planToken as Record<string, string>;
    expect(signingService.verifyPlan(token.canonicalPayload, token.signature, token.publicKey)).toBe(true);
    expect(token.canonicalPayload.startsWith('SUDAFI-PLAN-V1:tenant-x:dev-1:')).toBe(true);
  });

  it('rejects command injection tokens, malformed CIDRs, and WAN-in-LAN conflicts', () => {
    const discovery = buildDiscoveryFixture();
    const badDto = makeConfigDto({
      wan: { interface: 'ether1; /system reboot', mode: 'STATIC', staticIp: 'bad-cidr', staticGateway: '10.0.0.1/24' },
      lan: { bridgeName: 'bridge-hs', memberInterfaces: ['ether1'], gatewayIp: '999.999.1.1' },
      system: { identity: 'bad`$(whoami)`' },
    });

    const check = validator.validateAndSanitizeConfig(badDto, discovery);
    expect(check.errors.length).toBeGreaterThanOrEqual(4);
    const plan = planner.buildPlan(badDto, discovery, 'tenant-x');
    expect(plan.canProceed).toBe(false);
  });

  it('Management Safety Fail-Closed: blocks direct management port inside LAN memberInterfaces', () => {
    const discovery = buildDiscoveryFixture(); // management IP 192.168.50.1 on ether4
    const plan = planner.buildPlan(
      makeConfigDto({
        lan: { bridgeName: 'bridge-hs', memberInterfaces: ['ether2', 'ether4'], gatewayIp: '10.10.20.1/24' },
      }),
      discovery,
      'tenant-x',
    );

    expect(plan.managementSafety.isSevered).toBe(true);
    expect(plan.canProceed).toBe(false);
    expect(plan.blockedReasons.some((r) => r.includes('ether4'))).toBe(true);
  });

  it('Management Safety Fail-Closed: blocks depletion of Management Bridge & Management VLAN-over-Bridge', () => {
    const discVlanBridge = buildDiscoveryFixture({
      interfaces: [
        { id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true },
        { id: '*2', name: 'ether2', type: 'ether', disabled: false, running: true },
        { id: '*b', name: 'bridge-mgmt', type: 'bridge', disabled: false, running: true },
        { id: '*v', name: 'vlan-mgmt', type: 'vlan', disabled: false, running: true },
      ],
      bridges: [{ id: '*b', name: 'bridge-mgmt' }],
      bridgePorts: [{ id: '*bp2', bridge: 'bridge-mgmt', interface: 'ether2', disabled: false }],
      vlans: [{ id: '*v', name: 'vlan-mgmt', interface: 'bridge-mgmt', vlanId: 100 }],
      ipAddresses: [{ id: '*ipm', address: '192.168.50.1/24', interface: 'vlan-mgmt', disabled: false }],
    });

    const safety = validator.verifyManagementSafety(
      discVlanBridge,
      makeConfigDto({ lan: { bridgeName: 'bridge-hs', memberInterfaces: ['ether2'], gatewayIp: '10.10.20.1/24' } }),
    );
    expect(safety.isDetermined).toBe(true);
    expect(safety.isSevered).toBe(true);
    expect(safety.mgmtPhysicalPorts).toEqual(['ether2']);
  });

  it('Management Safety Fail-Closed: blocks indeterminate path (missing mgmt IP or cyclic/unknown bridge member)', () => {
    const missingIpDisc = buildDiscoveryFixture({ ipAddresses: [] });
    const s1 = validator.verifyManagementSafety(missingIpDisc, makeConfigDto());
    expect(s1.isDetermined).toBe(false);
    expect(s1.isSevered).toBe(true);

    const unknownMemberDisc = buildDiscoveryFixture({
      interfaces: [
        { id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true },
        { id: '*2', name: 'ether2', type: 'ether', disabled: false, running: true },
        { id: '*b', name: 'bridge-mgmt', type: 'bridge', disabled: false, running: true },
      ],
      bridges: [{ id: '*b', name: 'bridge-mgmt' }],
      bridgePorts: [
        { id: '*bp2', bridge: 'bridge-mgmt', interface: 'ether2', disabled: false },
        { id: '*bp3', bridge: 'bridge-mgmt', interface: 'ghost-iface', disabled: false },
      ],
      ipAddresses: [{ id: '*ipm', address: '192.168.50.1/24', interface: 'bridge-mgmt', disabled: false }],
    });
    const s2 = validator.verifyManagementSafety(unknownMemberDisc, makeConfigDto());
    expect(s2.isSevered).toBe(true);
    expect(s2.blockedReasons.some((r) => r.includes('تتبع مسار الإدارة'))).toBe(true);
  });

  it('requires explicit WAN confirmation when WAN role is ambiguous', () => {
    const ambiguousDisc = buildDiscoveryFixture({
      wanRoleAmbiguous: true,
      suggestedWanInterface: undefined,
    });
    const plan = planner.buildPlan(makeConfigDto({ confirmWanChange: false }), ambiguousDisc, 'tenant-x');
    expect(plan.wanConfirmationRequired).toBe(true);
    expect(plan.wanConfirmationReasons.length).toBeGreaterThan(0);

    const confirmedPlan = planner.buildPlan(makeConfigDto({ confirmWanChange: true }), ambiguousDisc, 'tenant-x');
    expect(confirmedPlan.wanConfirmationRequired).toBe(false);
  });

  it('rejects tampered or cross-tenant Ed25519 planToken inside applyProvisioning', async () => {
    const discovery = buildDiscoveryFixture();
    const plan = planner.buildPlan(makeConfigDto(), discovery, 'tenant-a');

    const mockPrisma = {
      mikroTikDevice: { findFirst: jest.fn().mockResolvedValue({ id: 'dev-1', tenantId: 'tenant-a' }) },
    } as any;
    const mockDevicesService = { assertUserDeviceAccess: jest.fn().mockResolvedValue({ id: 'dev-1' }) } as any;
    const mockDiscoverySvc = { discover: jest.fn().mockResolvedValue(discovery) } as any;
    const mockExecutor = { startPlanExecution: jest.fn() } as any;

    const svc = new MikrotikProvisioningService(
      mockPrisma,
      mockDevicesService,
      mockDiscoverySvc,
      new RouterCompatibilityService(),
      planner,
      {} as any,
      {} as any,
      {} as any,
      mockExecutor,
      signingService,
      { log: jest.fn() } as any,
    );

    const dtoWithTamperedToken: StartAutoProvisioningDto = {
      ...makeConfigDto(),
      confirmPlan: true,
      planToken: {
        ...(plan.planToken as Record<string, unknown>),
        signature: '00'.repeat(64),
      },
    };

    await expect(
      svc.applyProvisioning('tenant-a', 'dev-1', dtoWithTamperedToken, undefined, { asyncExecution: false }),
    ).rejects.toThrow(BadRequestException);
    expect(mockExecutor.startPlanExecution).not.toHaveBeenCalled();

    // Also reject planToken issued for another tenant
    const foreignTokenDto: StartAutoProvisioningDto = {
      ...makeConfigDto(),
      confirmPlan: true,
      planToken: plan.planToken as Record<string, unknown>,
    };
    await expect(
      svc.applyProvisioning('tenant-b', 'dev-1', foreignTokenDto, undefined, { asyncExecution: false }),
    ).rejects.toThrow(BadRequestException);
    expect(mockExecutor.startPlanExecution).not.toHaveBeenCalled();
  });
});

/**
 * Regressions for the production `failure: pool with such name exists` defect.
 *
 * A `/ip/pool/add` may only be planned when the router's pool list was
 * ACTUALLY read ('OK'): an empty list from a failed/unattempted read is not
 * evidence of absence, and a pool that already exists must be reused instead
 * of re-added on every CLEAN_SETUP run.
 */
describe('Existence-based planning: unreadable collections never authorize creation', () => {
  let planner: ConfigurationPlannerService;

  beforeEach(() => {
    const validator = new ProvisioningValidatorService();
    planner = new ConfigurationPlannerService(
      new RouterCompatibilityService(),
      validator,
      new PlanSigningService(),
    );
  });

  /** Every collection an adapter consults through `collectionRead`. */
  const ALL_COLLECTIONS_READ_OK: Record<string, 'OK'> = {
    dhcpClients: 'OK',
    ipAddresses: 'OK',
    routes: 'OK',
    pppoeClients: 'OK',
    // Active Hotspot sessions read: gates the CLEAN_SETUP foreign-server
    // cleanup (only a proven 'OK' + zero count may authorise a removal).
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

  function discoveryWithReads(
    overrides: Record<string, 'OK' | 'FAILED' | 'NOT_READ'>,
    reportOverrides?: Partial<FullRouterDiscoveryReport>,
  ): FullRouterDiscoveryReport {
    const collectionReads: Record<string, 'OK' | 'FAILED' | 'NOT_READ'> = {
      ...ALL_COLLECTIONS_READ_OK,
      ...overrides,
    };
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

  function plannedCommandWords(
    plan: ReturnType<ConfigurationPlannerService['buildPlan']>,
  ): string[] {
    return plan.stages.flatMap((stage) => stage.commands.map((cmd) => cmd.executionWords[0]));
  }

  it('blocks the plan and plans NO /ip/pool/add when the pool list could not be read', () => {
    const discovery = discoveryWithReads({ pools: 'FAILED' }, { pools: [] });

    const plan = planner.buildPlan(makeConfigDto(), discovery, 'tenant-x');

    // No blind creation from a list we never managed to read.
    expect(plannedCommandWords(plan)).not.toContain('/ip/pool/add');
    expect(plan.resolutionIssues?.some((i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'pools')).toBe(true);

    // The unknown read is a hard block, surfaced with a CRITICAL warning.
    expect(plan.canProceed).toBe(false);
    expect(plan.blockedReasons.some((r) => r.includes('IP Pool'))).toBe(true);
    expect(
      plan.warnings.some((w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE' && w.severity === 'CRITICAL'),
    ).toBe(true);
    expect(
      plan.warnings.find((w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE')?.suggestedAction,
    ).toContain('أعد فحص الراوتر');
  });

  it('plans /ip/pool/add only when the pool list was read and proved the pool absent', () => {
    const discovery = discoveryWithReads({ pools: 'OK' }, { pools: [] });

    const plan = planner.buildPlan(makeConfigDto(), discovery, 'tenant-x');

    expect(plannedCommandWords(plan)).toContain('/ip/pool/add');
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);
  });

  it('reuses an existing matching pool instead of re-adding it (CLEAN_SETUP idempotency)', () => {
    const poolRange = '10.10.20.50-10.10.20.200';
    const config = makeConfigDto({ lan: { ...makeConfigDto().lan, poolRange } });
    const existingPool = { id: '*p1', name: 'HOTSPOT', ranges: poolRange };
    const discovery = discoveryWithReads({ pools: 'OK' }, { pools: [existingPool] });

    const firstRun = planner.buildPlan(config, discovery, 'tenant-x');
    const secondRun = planner.buildPlan(config, discovery, 'tenant-x');

    expect(plannedCommandWords(firstRun)).not.toContain('/ip/pool/add');
    expect(plannedCommandWords(firstRun)).not.toContain('/ip/pool/set');
    expect(plannedCommandWords(secondRun)).toEqual(plannedCommandWords(firstRun));
    expect(firstRun.canProceed).toBe(true);
    expect(firstRun.resolutionIssues ?? []).toHaveLength(0);
  });

  it('falls back to field presence for legacy reports that carry no collectionReads metadata', () => {
    // Legacy report (pre-metadata): a carried `pools` array counts as read,
    // so a proven-empty list still authorizes creation.
    const legacy = buildDiscoveryFixture({
      pools: [],
      discoveryCompleteness: {
        isComplete: true,
        failedCoreQueries: [],
        failedOptionalQueries: [],
        warnings: [],
      },
    });

    expect(plannedCommandWords(planner.buildPlan(makeConfigDto(), legacy, 'tenant-x'))).toContain(
      '/ip/pool/add',
    );
  });

  it('treats a collection missing from present metadata as NOT_READ, never as proven absence', () => {
    // Metadata exists but does not describe `pools`: absence is unprovable.
    const collectionReads: Record<string, 'OK'> = {};
    for (const [key, state] of Object.entries(ALL_COLLECTIONS_READ_OK)) {
      if (key !== 'pools') collectionReads[key] = state;
    }
    const partialMetadata = buildDiscoveryFixture({
      pools: [],
      discoveryCompleteness: {
        isComplete: false,
        failedCoreQueries: ['pools'],
        failedOptionalQueries: [],
        warnings: ['query "pools" was not recorded'],
        collectionReads,
      },
    });

    const plan = planner.buildPlan(makeConfigDto(), partialMetadata, 'tenant-x');

    expect(plannedCommandWords(plan)).not.toContain('/ip/pool/add');
    expect(plan.canProceed).toBe(false);
    expect(plan.resolutionIssues?.some((i) => i.collection === 'pools' && i.kind === 'DISCOVERY_UNKNOWN')).toBe(
      true,
    );
  });

  // ------------------------------------------------------------------
  // C1 — `pppoeClients` across the pipeline: snapshot → report read state
  // → smart PPPoE planning. Only an 'OK' read may prove the router has no
  // PPPoE client; an explicit FAILED and a legacy snapshot (field missing)
  // both stay fail-closed.
  // ------------------------------------------------------------------
  const PPPoE_META = { id: 'dev-1', name: 'Core Router', host: '192.168.50.1' };

  function reportFromSnapshot(overrides: Record<string, unknown>): FullRouterDiscoveryReport {
    const snapshot = {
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
      interfaces: [{ id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true }],
      ...overrides,
    };
    return new RouterDiscoveryEngineService({} as any, {} as any, new RouterCapabilityService())
      .buildReportFromSnapshot(snapshot as never, PPPoE_META);
  }

  const pppoeConfig = makeConfigDto({
    wan: {
      interface: 'ether1',
      mode: 'PPPOE',
      pppoeUser: 'subscriber1',
      pppoePassword: 'secret',
      enableNat: true,
    },
  });

  it('C1: a snapshot that read PPPoE clients reports pppoeClients OK and carries the rows', () => {
    const report = reportFromSnapshot({
      pppoeClients: [],
      collectionReads: { ...ALL_COLLECTIONS_READ_OK },
    });

    expect(report.discoveryCompleteness?.collectionReads?.pppoeClients).toBe('OK');
    expect(report.pppoeClients).toEqual([]);
  });

  it('C1: an explicit FAILED pppoeClients read survives into the report — never OK', () => {
    const report = reportFromSnapshot({
      pppoeClients: [],
      collectionReads: { ...ALL_COLLECTIONS_READ_OK, pppoeClients: 'FAILED' },
    });

    expect(report.discoveryCompleteness?.collectionReads?.pppoeClients).toBe('FAILED');
    expect(report.discoveryCompleteness?.collectionReads?.pools).toBe('OK');
  });

  it('C1: a legacy snapshot without pppoeClients reports NOT_READ — never proven absence', () => {
    const report = reportFromSnapshot({});

    expect(report.discoveryCompleteness?.collectionReads?.pppoeClients).toBe('NOT_READ');
    expect(report.pppoeClients).toEqual([]);
  });

  it('C1: plans /interface/pppoe-client/add when the read is OK and pppoe-out1 is absent (no false DISCOVERY_UNKNOWN)', () => {
    const discovery = discoveryWithReads({ pppoeClients: 'OK' }, { pppoeClients: [] });

    const plan = planner.buildPlan(pppoeConfig, discovery, 'tenant-x');

    expect(plannedCommandWords(plan)).toContain('/interface/pppoe-client/add');
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);
  });

  it('C1: blocks the PPPoE add with DISCOVERY_UNKNOWN when the read FAILED or the field is missing', () => {
    const failed = discoveryWithReads({ pppoeClients: 'FAILED' }, { pppoeClients: [] });
    const planFailed = planner.buildPlan(pppoeConfig, failed, 'tenant-x');

    expect(plannedCommandWords(planFailed)).not.toContain('/interface/pppoe-client/add');
    expect(
      planFailed.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'pppoeClients',
      ),
    ).toBe(true);
    expect(planFailed.canProceed).toBe(false);

    // Legacy report: no pppoeClients field and no read metadata -> NOT_READ.
    const legacy = buildDiscoveryFixture({
      discoveryCompleteness: {
        isComplete: true,
        failedCoreQueries: [],
        failedOptionalQueries: [],
        warnings: [],
      },
    });
    const planLegacy = planner.buildPlan(pppoeConfig, legacy, 'tenant-x');

    expect(plannedCommandWords(planLegacy)).not.toContain('/interface/pppoe-client/add');
    expect(planLegacy.resolutionIssues?.some((i) => i.collection === 'pppoeClients')).toBe(true);
    expect(planLegacy.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // Active Hotspot sessions: the snapshot → report bridge must carry the
  // proven count and its read state — a snapshot without the field stays
  // NOT_READ so the CLEAN_SETUP cleanup can never assume "nobody online".
  // ------------------------------------------------------------------
  it('sessions: buildReportFromSnapshot carries a proven count and its read state', () => {
    const report = reportFromSnapshot({
      activeHotspotSessionsCount: 0,
      collectionReads: { ...ALL_COLLECTIONS_READ_OK },
    });

    expect(report.activeHotspotSessionsCount).toBe(0);
    expect(report.discoveryCompleteness?.collectionReads?.activeHotspotSessions).toBe('OK');
  });

  it('sessions: a legacy snapshot without the field reports NOT_READ and carries no count', () => {
    const report = reportFromSnapshot({});

    expect(report.discoveryCompleteness?.collectionReads?.activeHotspotSessions).toBe('NOT_READ');
    expect(report.activeHotspotSessionsCount).toBeUndefined();
  });

  it('sessions: an explicit FAILED read survives into the report — never OK', () => {
    const report = reportFromSnapshot({
      activeHotspotSessionsCount: 0,
      collectionReads: { ...ALL_COLLECTIONS_READ_OK, activeHotspotSessions: 'FAILED' },
    });

    expect(report.discoveryCompleteness?.collectionReads?.activeHotspotSessions).toBe('FAILED');
    // The read FAILED, so the count recorded by the client proves nothing.
    expect(report.activeHotspotSessionsCount).toBe(0);
  });

  // ------------------------------------------------------------------
  // C2 — explicit overlap test for the SMART path: a proven-absent pool
  // still may not overlap another existing pool (same classification as
  // the advanced path: CONFLICT, hard block, no /ip/pool/add).
  // ------------------------------------------------------------------
  it('C2: blocks /ip/pool/add when the desired range overlaps another existing pool (smart path)', () => {
    const poolRange = '10.10.20.50-10.10.20.200';
    const config = makeConfigDto({ lan: { ...makeConfigDto().lan, poolRange } });
    const discovery = discoveryWithReads(
      { pools: 'OK' },
      { pools: [{ id: '*p2', name: 'guest-pool', ranges: '10.10.20.100-10.10.20.150' }] },
    );

    const plan = planner.buildPlan(config, discovery, 'tenant-x');

    expect(plannedCommandWords(plan)).not.toContain('/ip/pool/add');
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'pools'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  /** Every command in the plan, joined (args included) for comment-level assertions. */
  function plannedCommands(
    plan: ReturnType<ConfigurationPlannerService['buildPlan']>,
  ): string[] {
    return plan.stages.flatMap((stage) =>
      stage.commands.map((cmd) => cmd.executionWords.join(' ')),
    );
  }

  // ------------------------------------------------------------------
  // §3/§4 — per-collection read-state matrix on the SMART path.
  // For EVERY collection the planner consults: (1) OK+empty → creation is
  // planned, (2) OK+existing → exact reuse with no command and no conflict,
  // (3) FAILED and (4) NOT_READ → never an /add and never a /set (an empty
  // array never proves absence), surfaced as an explicit DISCOVERY_UNKNOWN
  // resolution issue with a hard plan block. One test per collection so
  // every collection is explicitly asserted.
  // ------------------------------------------------------------------
  type SmartCollectionCase = {
    key: string;
    label: string;
    addCmd: string;
    setCmd: string;
    existing: Array<Record<string, unknown>>;
  };

  const SMART_COLLECTION_CASES: SmartCollectionCase[] = [
    {
      key: 'pools',
      label: 'IP Pool',
      addCmd: '/ip/pool/add',
      setCmd: '/ip/pool/set',
      existing: [{ id: '*p1', name: 'HOTSPOT', ranges: '10.10.20.50-10.10.20.200' }],
    },
    {
      key: 'dhcpServers',
      label: 'DHCP Server',
      addCmd: '/ip/dhcp-server/add',
      setCmd: '/ip/dhcp-server/set',
      existing: [
        { id: '*d1', name: 'Mikrotik', interface: 'bridge-hotspot', addressPool: 'HOTSPOT' },
      ],
    },
    {
      key: 'dhcpNetworks',
      label: 'DHCP Network',
      addCmd: '/ip/dhcp-server/network/add',
      setCmd: '/ip/dhcp-server/network/set',
      existing: [{ id: '*n1', address: '10.10.20.0/24', gateway: '10.10.20.1' }],
    },
    {
      key: 'natRules',
      label: 'NAT Rules',
      addCmd: '/ip/firewall/nat/add',
      setCmd: '/ip/firewall/nat/set',
      existing: [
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
      label: 'Mangle Rules',
      addCmd: '/ip/firewall/mangle/add',
      setCmd: '/ip/firewall/mangle/set',
      existing: [{ id: '*m1', comment: 'SudaFi_Anti_Tethering_TTL' }],
    },
    {
      key: 'filterRules',
      label: 'Filter Rules',
      addCmd: '/ip/firewall/filter/add',
      setCmd: '/ip/firewall/filter/set',
      existing: [
        { id: '*f1', comment: 'SudaFi_Drop_Subscriber_Admin_Ports' },
        { id: '*f2', comment: 'SudaFi_Accept_Established_Related' },
        { id: '*f3', comment: 'SudaFi_Drop_WAN_Admin_Ports' },
      ],
    },
    {
      key: 'hotspotServerProfiles',
      label: 'Hotspot Server Profile',
      addCmd: '/ip/hotspot/profile/add',
      setCmd: '/ip/hotspot/profile/set',
      existing: [
        {
          id: '*hp1',
          name: 'Mikrotik',
          hotspotAddress: '10.10.20.1',
          dnsName: 'login.sudafi.sd',
        },
      ],
    },
    {
      key: 'hotspotServers',
      label: 'Hotspot Server',
      addCmd: '/ip/hotspot/add',
      setCmd: '/ip/hotspot/set',
      existing: [
        { id: '*hs1', name: 'hs-main', interface: 'bridge-hotspot', profile: 'Mikrotik' },
      ],
    },
  ];

  const matrixConfig = () =>
    makeConfigDto({ lan: { ...makeConfigDto().lan, poolRange: '10.10.20.50-10.10.20.200' } });

  it.each(SMART_COLLECTION_CASES)(
    '§3 matrix — $label ($key): OK+empty creates, OK+existing reuses, FAILED/NOT_READ never add or set',
    ({ key, addCmd, setCmd, existing }) => {
      // (1) OK + empty list → creation is planned, no issue is raised.
      const emptyPlan = planner.buildPlan(
        matrixConfig(),
        discoveryWithReads({ [key]: 'OK' }, { [key]: [] }),
        'tenant-x',
      );
      expect(plannedCommandWords(emptyPlan)).toContain(addCmd);
      expect(emptyPlan.resolutionIssues?.some((i) => i.collection === key)).toBe(false);
      expect(emptyPlan.canProceed).toBe(true);

      // (2) OK + existing matching rows → REUSE: no add, no set, no conflict.
      const reusePlan = planner.buildPlan(
        matrixConfig(),
        discoveryWithReads({ [key]: 'OK' }, { [key]: existing }),
        'tenant-x',
      );
      expect(plannedCommandWords(reusePlan)).not.toContain(addCmd);
      expect(plannedCommandWords(reusePlan)).not.toContain(setCmd);
      expect(reusePlan.resolutionIssues ?? []).toHaveLength(0);
      expect(reusePlan.canProceed).toBe(true);

      // (3)+(4) FAILED / NOT_READ → never an add, never a set; the unknown
      // read surfaces as an explicit DISCOVERY_UNKNOWN issue, a CRITICAL
      // warning and a hard plan block (empty ≠ unread).
      for (const state of ['FAILED', 'NOT_READ'] as const) {
        const blocked = planner.buildPlan(
          matrixConfig(),
          discoveryWithReads({ [key]: state }, { [key]: [] }),
          'tenant-x',
        );
        expect(plannedCommandWords(blocked)).not.toContain(addCmd);
        expect(plannedCommandWords(blocked)).not.toContain(setCmd);
        expect(
          blocked.resolutionIssues?.some(
            (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === key,
          ),
        ).toBe(true);
        expect(blocked.canProceed).toBe(false);
        expect(blocked.blockedReasons.length).toBeGreaterThan(0);
        expect(
          blocked.warnings.some(
            (w) => w.code === 'DISCOVERY_UNKNOWN_RESOURCE' && w.severity === 'CRITICAL',
          ),
        ).toBe(true);
      }
    },
  );

  // ------------------------------------------------------------------
  // §4 — idempotent re-planning and explicit DHCP conflicts (smart path
  // never plans a `set`, so a mismatch can only surface as a conflict).
  // ------------------------------------------------------------------
  it('§4: repeated planning against the same discovery yields identical commands (no duplicate adds)', () => {
    const discovery = discoveryWithReads({}, {});
    const first = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const second = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');

    expect(plannedCommands(second)).toEqual(plannedCommands(first));
    const words = plannedCommandWords(first);
    expect(words.filter((w) => w === '/ip/pool/add')).toHaveLength(1);
    expect(words.filter((w) => w === '/ip/dhcp-server/add')).toHaveLength(1);
    expect(words.filter((w) => w === '/ip/dhcp-server/network/add')).toHaveLength(1);
    expect(words.filter((w) => w === '/ip/hotspot/add')).toHaveLength(1);
    expect(words.filter((w) => w === '/ip/hotspot/profile/add')).toHaveLength(1);
    expect(words.filter((w) => w === '/ip/firewall/nat/add')).toHaveLength(3);
    expect(words.filter((w) => w === '/ip/firewall/mangle/add')).toHaveLength(1);
  });

  it('§4: a same-name DHCP server bound to a DIFFERENT interface keeps its byte-for-byte state — an independent server is created under a deterministic alternate name (never re-bound)', () => {
    // Approved design (incident 2026-12): name collision on a FOREIGN
    // interface is NOT a conflict. The old server (`Mikrotik`@ether9) is
    // never re-bound, renamed, modified or removed; a NEW independent server
    // is created on the target bridge under a deterministic available name.
    const discovery = discoveryWithReads(
      { dhcpServers: 'OK' },
      { dhcpServers: [{ id: '*d1', name: 'Mikrotik', interface: 'ether9', addressPool: 'HOTSPOT' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);
    const addCmd = cmds.find((c) => c.startsWith('/ip/dhcp-server/add'));

    // The plan PROCEEDS: no false conflict for a merely-taken name.
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'dhcpServers'),
    ).toBe(false);
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);

    // A new server IS created — on the TARGET bridge, under the
    // deterministic alternate name (desired name held elsewhere).
    expect(addCmd).toBeDefined();
    expect(addCmd).toContain('=name=DHCP-HOTSPOT');
    expect(addCmd).toContain('=interface=bridge-hotspot');

    // The old server is NEVER touched: no set, no remove, no re-bind.
    expect(cmds.some((c) => c.includes('/ip/dhcp-server/set'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
    expect(cmds.some((c) => c.includes('=.id=*d1'))).toBe(false);

    // The operator sees WHY the alternate name was chosen and that the
    // current server stays as-is (notices surface as RESOURCE_REUSED INFO).
    expect(
      plan.warnings.some(
        (w) =>
          w.code === 'RESOURCE_REUSED' &&
          w.message.includes('DHCP-HOTSPOT') &&
          w.message.includes('ether9'),
      ),
    ).toBe(true);
  });

  it('§4: a same-name DHCP server ON the target segment (member port) is still an explicit conflict — never a second server on one segment', () => {
    const discovery = discoveryWithReads(
      { dhcpServers: 'OK' },
      { dhcpServers: [{ id: '*d1', name: 'Mikrotik', interface: 'ether2', addressPool: 'HOTSPOT' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/dhcp-server/set'))).toBe(false);
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'dhcpServers'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
    // The member-port server itself is never removed by this plan either.
    expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/remove'))).toBe(false);
  });

  it('§4: a DHCP network with a different gateway is an explicit conflict — no add, no set', () => {
    const discovery = discoveryWithReads(
      { dhcpNetworks: 'OK' },
      { dhcpNetworks: [{ id: '*n1', address: '10.10.20.0/24', gateway: '192.168.77.1' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/dhcp-server/network/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/dhcp-server/network/set'))).toBe(false);
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'dhcpNetworks'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // §5 — Force-DNS UDP/TCP independence, unrelated-rule protection and
  // fail-closed NAT discovery on the smart path.
  // ------------------------------------------------------------------
  it('§5: an existing Force-DNS UDP rule plans ONLY the TCP companion (and vice versa)', () => {
    const udpOnly = discoveryWithReads(
      { natRules: 'OK' },
      {
        natRules: [
          {
            id: '*na1',
            chain: 'srcnat',
            action: 'masquerade',
            outInterface: 'ether1',
            comment: 'SudaFi NAT Masquerade',
          },
          { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' },
        ],
      },
    );
    const udpPlanCmds = plannedCommands(planner.buildPlan(matrixConfig(), udpOnly, 'tenant-x'));
    const udpNatAdds = udpPlanCmds.filter((c) => c.startsWith('/ip/firewall/nat/add'));
    expect(udpNatAdds).toHaveLength(1);
    expect(udpNatAdds[0]).toContain('SudaFi_Force_DNS_TCP');
    expect(udpNatAdds.join(' ')).not.toContain('SudaFi_Force_DNS_UDP');

    const tcpOnly = discoveryWithReads(
      { natRules: 'OK' },
      {
        natRules: [
          {
            id: '*na1',
            chain: 'srcnat',
            action: 'masquerade',
            outInterface: 'ether1',
            comment: 'SudaFi NAT Masquerade',
          },
          { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' },
        ],
      },
    );
    const tcpPlanCmds = plannedCommands(planner.buildPlan(matrixConfig(), tcpOnly, 'tenant-x'));
    const tcpNatAdds = tcpPlanCmds.filter((c) => c.startsWith('/ip/firewall/nat/add'));
    expect(tcpNatAdds).toHaveLength(1);
    expect(tcpNatAdds[0]).toContain('SudaFi_Force_DNS_UDP');
    expect(tcpNatAdds.join(' ')).not.toContain('SudaFi_Force_DNS_TCP');
  });

  it('§5: an unrelated redirect rule and a masquerade on ANOTHER interface are never reused as ours', () => {
    const discovery = discoveryWithReads(
      { natRules: 'OK' },
      {
        natRules: [
          {
            id: '*x1',
            chain: 'dstnat',
            action: 'redirect',
            protocol: 'udp',
            comment: 'SudaFi_Force_DNS',
          },
          { id: '*x2', chain: 'srcnat', action: 'masquerade', outInterface: 'ether2' },
        ],
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const natAdds = plannedCommands(plan).filter((c) => c.startsWith('/ip/firewall/nat/add'));

    // Our masquerade (ether1) + both Force-DNS rules: the similar-looking
    // rows above must not be adopted as ours (stable comment/attr identity).
    expect(natAdds).toHaveLength(3);
    expect(natAdds.join(' ')).toContain('SudaFi NAT Masquerade');
    expect(natAdds.join(' ')).toContain('SudaFi_Force_DNS_UDP');
    expect(natAdds.join(' ')).toContain('SudaFi_Force_DNS_TCP');
    expect(plan.canProceed).toBe(true);
  });

  it('§5: a FAILED natRules read blocks masquerade AND both Force-DNS rules (no add on unknown)', () => {
    const discovery = discoveryWithReads({ natRules: 'FAILED' }, { natRules: [] });

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/firewall/nat/add'))).toBe(false);
    expect(cmds.join(' ')).not.toContain('SudaFi_Force_DNS_UDP');
    expect(cmds.join(' ')).not.toContain('SudaFi_Force_DNS_TCP');
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'natRules'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // §6 — Mangle/Filter: comment-only identity, unrelated rules are never
  // adopted, and no unrelated rule is ever removed or rewritten.
  // ------------------------------------------------------------------
  it('§6: an unrelated change-ttl mangle rule is never silently adopted — ours is still planned, nothing removed', () => {
    const discovery = discoveryWithReads(
      { mangleRules: 'OK' },
      { mangleRules: [{ id: '*m9', comment: 'OTHER-TTL-RULE', action: 'change-ttl' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(
      cmds.some(
        (c) => c.startsWith('/ip/firewall/mangle/add') && c.includes('SudaFi_Anti_Tethering_TTL'),
      ),
    ).toBe(true);
    expect(cmds.some((c) => c.includes('/ip/firewall/mangle/remove'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/firewall/mangle/set'))).toBe(false);
    expect(plan.canProceed).toBe(true);
  });

  it('§6: an unrelated input/drop filter rule is never silently adopted — ours is still planned, nothing removed', () => {
    const discovery = discoveryWithReads(
      { filterRules: 'OK' },
      { filterRules: [{ id: '*f9', comment: 'UNRELATED-DROP', chain: 'input', action: 'drop' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(
      cmds.some(
        (c) =>
          c.startsWith('/ip/firewall/filter/add') &&
          c.includes('SudaFi_Drop_Subscriber_Admin_Ports'),
      ),
    ).toBe(true);
    expect(cmds.some((c) => c.includes('/ip/firewall/filter/remove'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/firewall/filter/set'))).toBe(false);
    expect(plan.canProceed).toBe(true);
  });

  // ------------------------------------------------------------------
  // §7 — Smart hotspot server profile (G7) and server (G6) decisions.
  // ------------------------------------------------------------------
  it('§7 (G7): an existing profile with a DIFFERENT login domain is an explicit conflict — never silently reused, never set', () => {
    const discovery = discoveryWithReads(
      { hotspotServerProfiles: 'OK' },
      {
        hotspotServerProfiles: [
          { id: '*hp1', name: 'Mikrotik', hotspotAddress: '10.10.20.1', dnsName: 'other.example' },
        ],
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/set'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServerProfiles',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('§7 (G7): a matching profile is reused and unrelated profile settings are never rewritten', () => {
    const discovery = discoveryWithReads(
      { hotspotServerProfiles: 'OK' },
      {
        hotspotServerProfiles: [
          {
            id: '*hp1',
            name: 'Mikrotik',
            hotspotAddress: '10.10.20.1',
            dnsName: 'login.sudafi.sd',
            // Unrelated settings that must stay untouched (not compared):
            loginBy: 'http-chap',
            useRadius: true,
            httpCookieLifetime: '3d',
          },
        ],
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/profile/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/set'))).toBe(false);
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);
  });

  it('§7 (G6): a foreign hotspot server surviving CLEAN_SETUP on the intended bridge is an explicit conflict — no add, no removal of it', () => {
    // No id → the scoped CLEAN_SETUP cleanup cannot remove it, so it SURVIVES
    // on bridge-hotspot and must block instead of being repurposed/reused.
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      { hotspotServers: [{ name: 'hs-other', interface: 'bridge-hotspot' }] },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('§7 (G6): a foreign server with a valid id is removed by the scoped CLEAN_SETUP cleanup and ours is created (no conflict)', () => {
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      {
        hotspotServers: [{ id: '*77', name: 'hs-other', interface: 'bridge-hotspot' }],
        // Removal requires a PROVEN idle router (zero active sessions).
        activeHotspotSessionsCount: 0,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove') && c.includes('.id=*77'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(true);
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers'),
    ).toBe(false);
    expect(plan.canProceed).toBe(true);
  });

  it('§7 (G6): a same-name server with a MISMATCHED profile is an explicit conflict (smart never plans set)', () => {
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      {
        hotspotServers: [
          { id: '*hs1', name: 'hs-main', interface: 'bridge-hotspot', profile: 'OtherProfile' },
        ],
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/hotspot/set'))).toBe(false);
    expect(
      plan.resolutionIssues?.some((i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers'),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // CLEAN_SETUP removal safety — the foreign-server cleanup is gated by
  // (1) INTERFACE SCOPE: only a server on the intended bridge conflicts
  //     with this plan, and (2) ACTIVE SESSIONS: only a proven 'OK' read
  //     recording ZERO active Hotspot sessions may authorise a removal.
  // ------------------------------------------------------------------
  it('§7+: a foreign server on ANOTHER interface is never removed by CLEAN_SETUP and never conflicts', () => {
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      {
        hotspotServers: [{ id: '*88', name: 'hs-site2', interface: 'ether2' }],
        activeHotspotSessionsCount: 0,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(true);
    expect(plan.resolutionIssues ?? []).toHaveLength(0);
    expect(plan.canProceed).toBe(true);
  });

  it('§7+: active Hotspot sessions withhold the removal — in-use config is never deleted (explicit conflict instead)', () => {
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      {
        hotspotServers: [{ id: '*77', name: 'hs-other', interface: 'bridge-hotspot' }],
        activeHotspotSessionsCount: 4,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    const conflict = plan.resolutionIssues?.find(
      (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
    );
    expect(conflict).toBeDefined();
    expect(conflict?.message).toContain('(4)');
    // The sessions read itself succeeded — the conflict alone carries the block.
    expect(plan.resolutionIssues?.some((i) => i.kind === 'DISCOVERY_UNKNOWN')).toBe(false);
    expect(plan.canProceed).toBe(false);
  });

  it('§7+: an unreadable sessions read (FAILED or NOT_READ) withholds the removal — never "unread" = "nobody online"', () => {
    for (const state of ['FAILED', 'NOT_READ'] as const) {
      const discovery = discoveryWithReads(
        { hotspotServers: 'OK', activeHotspotSessions: state },
        { hotspotServers: [{ id: '*77', name: 'hs-other', interface: 'bridge-hotspot' }] },
      );

      const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
      const cmds = plannedCommands(plan);

      expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
      expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
      expect(
        plan.resolutionIssues?.some(
          (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'activeHotspotSessions',
        ),
      ).toBe(true);
      expect(
        plan.resolutionIssues?.some(
          (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
        ),
      ).toBe(true);
      expect(plan.canProceed).toBe(false);
    }
  });

  it('§7+: a server-profile referenced by a KEPT foreign server is never removed; unreferenced old profiles still are', () => {
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK', hotspotServerProfiles: 'OK' },
      {
        hotspotServers: [{ id: '*88', name: 'hs-site2', interface: 'ether2', profile: 'hsp-site2' }],
        hotspotServerProfiles: [
          { id: '*aa1', name: 'hsp-site2' },
          { id: '*bb2', name: 'hsp-old' },
        ],
        activeHotspotSessionsCount: 0,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(
      cmds.some((c) => c.includes('/ip/hotspot/profile/remove') && c.includes('.id=*aa1')),
    ).toBe(false);
    expect(
      cmds.some((c) => c.includes('/ip/hotspot/profile/remove') && c.includes('.id=*bb2')),
    ).toBe(true);
    expect(plan.canProceed).toBe(true);
  });

  it('§7+: foreign user profiles are removed only on a proven-idle router', () => {
    const userProfiles = [{ id: '*cc1', name: 'old-cards' }];

    const idle = discoveryWithReads(
      { hotspotUserProfiles: 'OK' },
      { hotspotUserProfiles: userProfiles, activeHotspotSessionsCount: 0 },
    );
    const idlePlan = planner.buildPlan(matrixConfig(), idle, 'tenant-x');
    expect(
      plannedCommands(idlePlan).some(
        (c) => c.includes('/ip/hotspot/user/profile/remove') && c.includes('.id=*cc1'),
      ),
    ).toBe(true);
    expect(idlePlan.canProceed).toBe(true);

    // Sessions unreadable → the cleanup is withheld (visible in the planned
    // commands). The sessions read is OPTIONAL (failedOptionalQueries, never
    // a core query), so the requested work itself is not blocked.
    const unknown = buildDiscoveryFixture({
      hotspotUserProfiles: userProfiles,
      discoveryCompleteness: {
        isComplete: true,
        failedCoreQueries: [],
        failedOptionalQueries: ['activeHotspotSessions'],
        warnings: ['query "activeHotspotSessions" failed'],
        collectionReads: { ...ALL_COLLECTIONS_READ_OK, activeHotspotSessions: 'NOT_READ' },
      },
    });
    const unknownPlan = planner.buildPlan(matrixConfig(), unknown, 'tenant-x');
    expect(
      plannedCommands(unknownPlan).some((c) => c.includes('/ip/hotspot/user/profile/remove')),
    ).toBe(false);
    expect(unknownPlan.canProceed).toBe(true);
  });

  it('§7+: a LEGACY report with no activeHotspotSessionsCount field never authorises deletion (missing ≠ zero)', () => {
    // Legacy snapshots predate the sessions-count field entirely: the read
    // state may even say 'OK', but without a numeric count NOTHING proves
    // the router is idle — so the cleanup must be withheld (fail-closed).
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      { hotspotServers: [{ id: '*77', name: 'hs-other', interface: 'bridge-hotspot' }] },
    );
    expect(
      (discovery as { activeHotspotSessionsCount?: unknown }).activeHotspotSessionsCount,
    ).toBeUndefined();

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    // The withheld deletion is VISIBLE in the preview: unknown sessions read
    // (DISCOVERY_UNKNOWN) + the explicit survivor conflict, which names the
    // missing-count edge case instead of pretending the router was idle.
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'activeHotspotSessions',
      ),
    ).toBe(true);
    const conflict = plan.resolutionIssues?.find(
      (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
    );
    expect(conflict).toBeDefined();
    expect(conflict?.message).toContain('العدّاد غير متاح');
    expect(plan.canProceed).toBe(false);
  });

  it('§7+: a foreign server with an INVALID RouterOS id is never removed (never issued, explicit conflict)', () => {
    // A syntactically invalid id can never be put into a remove command —
    // the server survives on the intended interface and must conflict.
    const discovery = discoveryWithReads(
      { hotspotServers: 'OK' },
      {
        hotspotServers: [
          { id: 'not-a-valid-id', name: 'hs-broken', interface: 'bridge-hotspot' },
        ],
        activeHotspotSessionsCount: 0,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/remove'))).toBe(false);
    expect(cmds.some((c) => c.includes('not-a-valid-id'))).toBe(false);
    expect(cmds.some((c) => c.startsWith('/ip/hotspot/add'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'CONFLICT' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  it('§7+: an unreadable Hotspot server list never proves a profile unused — no profile removal is planned', () => {
    // The profile-removal reference guard consults the SERVER list: if that
    // list itself is unknown (FAILED/NOT_READ), no profile may be declared
    // unreferenced — even when the profiles read succeeded and the router
    // was proven idle (§4 fail-closed).
    const discovery = discoveryWithReads(
      { hotspotServers: 'FAILED', hotspotServerProfiles: 'OK' },
      {
        hotspotServerProfiles: [{ id: '*aa1', name: 'hsp-old' }],
        activeHotspotSessionsCount: 0,
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.includes('/ip/hotspot/profile/remove'))).toBe(false);
    expect(
      plan.resolutionIssues?.some(
        (i) => i.kind === 'DISCOVERY_UNKNOWN' && i.collection === 'hotspotServers',
      ),
    ).toBe(true);
    expect(plan.canProceed).toBe(false);
  });

  // ------------------------------------------------------------------
  // §9 (smart side) — pool dependency information travels with the
  // mismatch conflict; the smart path never plans /ip/pool/set at all.
  // ------------------------------------------------------------------
  it('§9: a mismatched pool conflict lists its discovered dependencies and no /ip/pool/set is ever planned', () => {
    const discovery = discoveryWithReads(
      { pools: 'OK', dhcpServers: 'OK', hotspotServers: 'OK' },
      {
        pools: [{ id: '*p1', name: 'HOTSPOT', ranges: '10.10.20.90-10.10.20.99' }],
        dhcpServers: [
          { id: '*d1', name: 'Mikrotik', interface: 'bridge-hotspot', addressPool: 'HOTSPOT' },
        ],
        hotspotServers: [],
      },
    );

    const plan = planner.buildPlan(matrixConfig(), discovery, 'tenant-x');
    const cmds = plannedCommands(plan);

    expect(cmds.some((c) => c.startsWith('/ip/pool/add'))).toBe(false);
    expect(cmds.some((c) => c.includes('/ip/pool/set'))).toBe(false);
    const poolIssue = plan.resolutionIssues?.find(
      (i) => i.kind === 'CONFLICT' && i.collection === 'pools',
    );
    expect(poolIssue).toBeDefined();
    expect(poolIssue?.message).toContain('DHCP:Mikrotik');
    expect(plan.canProceed).toBe(false);
  });
});
