import { RouterDiscoveryEngineService } from './services/router-discovery-engine.service';
import { RouterCapabilityService } from './services/router-capability.service';
import { RouterOs6Adapter } from './adapters/routeros6.adapter';
import { RouterOs7Adapter } from './adapters/routeros7.adapter';
import type { AutoProvisionConfigDto } from './dto/auto-provisioning.dto';
import type { FullRouterDiscoveryReport, PlannedCommandSpec } from './interfaces/auto-provisioning.interface';

/**
 * NTP idempotency suite (ROS7 `/system/ntp/client/servers`):
 *  - Layer 1: discovery must READ the NTP servers table and distinguish
 *    "known empty" from "read failed (UNKNOWN)" from "not applicable (ROS6)".
 *  - Layer 1b: planning must never re-`add` a server that already exists, must
 *    repair a disabled one via `set`, and must keep emitting `add` when the state
 *    is UNKNOWN (the executor then verifies before accepting `duplicate address`).
 * No field results are fabricated: every case runs against in-memory doubles only.
 */

const META = { id: 'dev-1', name: 'Lab Router', host: '192.168.88.1' };

function makeEngine(): RouterDiscoveryEngineService {
  return new RouterDiscoveryEngineService({} as any, {} as any, new RouterCapabilityService());
}

function makeClient(opts?: {
  version?: string;
  ntpServers?: Array<{ id: string; address: string; disabled?: boolean }>;
  ntpReadFails?: boolean;
  omitNtpSupport?: boolean;
}): any {
  const client: any = {
    getSystemResource: jest.fn().mockResolvedValue({
      uptime: '1d2h',
      version: opts?.version ?? '7.24.6 (long-term)',
      cpuLoad: 5,
      freeMemory: 128 * 1024 * 1024,
      totalMemory: 256 * 1024 * 1024,
      freeHdd: 16 * 1024 * 1024,
      totalHdd: 32 * 1024 * 1024,
      boardName: 'hEX',
      model: 'RB750Gr3',
      architectureName: 'arm',
      platform: 'MikroTik',
    }),
    getSystemIdentity: jest.fn().mockResolvedValue('Lab Router'),
    getRouterboardInfo: jest.fn().mockResolvedValue({ model: 'RB750Gr3', serialNumber: 'SN-NTP' }),
    listPackages: jest.fn().mockResolvedValue([{ name: 'routeros', disabled: false }]),
    listInterfaces: jest
      .fn()
      .mockResolvedValue([{ id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true }]),
    listBridges: jest.fn().mockResolvedValue([]),
    listBridgePorts: jest.fn().mockResolvedValue([]),
    listVlans: jest.fn().mockResolvedValue([]),
    listIpAddresses: jest.fn().mockResolvedValue([]),
    listDhcpClients: jest.fn().mockResolvedValue([]),
    listRoutes: jest.fn().mockResolvedValue([]),
    listHotspotProfiles: jest.fn().mockResolvedValue([]),
    listSchedulers: jest.fn().mockResolvedValue([]),
  };
  if (!opts?.omitNtpSupport) {
    client.listNtpServers = jest.fn().mockImplementation(() =>
      opts?.ntpReadFails
        ? Promise.reject(new Error('failure: permission denied (NTP read blocked)'))
        : Promise.resolve(
            (opts?.ntpServers ?? []).map((s) => ({
              id: s.id,
              address: s.address,
              disabled: s.disabled,
            })),
          ),
    );
  }
  return client;
}

function makeSnapshotReport(opts?: {
  version?: string;
  /** `undefined` = snapshot carried no NTP data (UNKNOWN on ROS7). */
  ntpServers?: Array<{ id: string; address: string; disabled?: boolean }>;
  omitNtp?: boolean;
}): FullRouterDiscoveryReport {
  const snapshot: any = {
    resource: {
      version: opts?.version ?? '7.24.6 (long-term)',
      boardName: 'hEX',
      model: 'RB750Gr3',
      uptime: '1h',
      cpuLoad: 5,
      freeMemory: 64 * 1024 * 1024,
      totalMemory: 128 * 1024 * 1024,
      freeHdd: 8 * 1024 * 1024,
      totalHdd: 16 * 1024 * 1024,
      architectureName: 'arm',
      platform: 'MikroTik',
    },
    routerboard: { model: 'RB750Gr3', serialNumber: 'SN-NTP' },
    packages: [{ name: 'routeros', disabled: false }],
    interfaces: [{ id: '*1', name: 'ether1', type: 'ether', disabled: false, running: true }],
  };
  if (!opts?.omitNtp) snapshot.ntpServers = opts?.ntpServers ?? [];
  return makeEngine().buildReportFromSnapshot(snapshot, META);
}

const ntpConfig = { system: { ntpEnabled: true } } as unknown as AutoProvisionConfigDto;

function planSchedulerStage(discovery: FullRouterDiscoveryReport): PlannedCommandSpec[] {
  const adapter =
    discovery.device.osFamily === 'ROS6' ? new RouterOs6Adapter() : new RouterOs7Adapter();
  return adapter.buildSchedulerAndSystemCommands({
    config: ntpConfig,
    discovery,
    capabilities: discovery.capabilities,
    startOrder: 1,
  });
}

const addCmds = (cmds: PlannedCommandSpec[]) =>
  cmds.filter((c) => c.executionWords[0] === '/system/ntp/client/servers/add');
const setCmds = (cmds: PlannedCommandSpec[]) =>
  cmds.filter((c) => c.executionWords[0] === '/system/ntp/client/servers/set');

describe('NTP Layer 1: discovery reads /system/ntp/client/servers (ROS7)', () => {
  it('captures existing servers with their disabled state and does not mark the read as failed', async () => {
    const report = await makeEngine().discoverWithClient(
      makeClient({
        ntpServers: [
          { id: '*1', address: 'time.google.com', disabled: false },
          { id: '*2', address: '196.192.32.7', disabled: true },
        ],
      }),
      META,
    );

    expect(report.ntpServers).toEqual([
      { id: '*1', address: 'time.google.com', disabled: false },
      { id: '*2', address: '196.192.32.7', disabled: true },
    ]);
    expect(report.ntpServersReadFailed).toBeFalsy();
    expect(report.discoveryCompleteness?.failedOptionalQueries ?? []).not.toContain('ntpServers');
  });

  it('marks NTP state as UNKNOWN (never as empty) when the read fails', async () => {
    const report = await makeEngine().discoverWithClient(
      makeClient({ ntpReadFails: true }),
      META,
    );

    expect(report.ntpServers).toBeUndefined();
    expect(report.ntpServersReadFailed).toBe(true);
    expect(report.discoveryCompleteness?.failedOptionalQueries).toContain('ntpServers');
    expect(report.discoveryCompleteness?.warnings.join(' ')).toContain('ntpServers');
  });

  it('marks NTP state as UNKNOWN when the client cannot read the table at all (ROS7)', async () => {
    const report = await makeEngine().discoverWithClient(
      makeClient({ omitNtpSupport: true }),
      META,
    );

    expect(report.ntpServers).toBeUndefined();
    expect(report.ntpServersReadFailed).toBe(true);
  });

  it('treats the NTP servers table as NOT APPLICABLE on ROS6 (no false read failure)', async () => {
    const report = await makeEngine().discoverWithClient(
      makeClient({ version: '6.49.10 (long-term)', omitNtpSupport: true }),
      META,
    );

    expect(report.device.osFamily).toBe('ROS6');
    expect(report.ntpServers).toBeUndefined();
    expect(report.ntpServersReadFailed).toBeFalsy();
    expect(report.discoveryCompleteness?.failedOptionalQueries ?? []).not.toContain('ntpServers');
  });

  it('buildReportFromSnapshot: carries known NTP rows, and flags UNKNOWN when the field is missing', async () => {
    const known = makeSnapshotReport({
      ntpServers: [{ id: '*1', address: 'time.google.com', disabled: false }],
    });
    expect(known.ntpServers).toEqual([{ id: '*1', address: 'time.google.com', disabled: false }]);
    expect(known.ntpServersReadFailed).toBe(false);

    const unknown = makeSnapshotReport({ omitNtp: true });
    expect(unknown.ntpServers).toBeUndefined();
    expect(unknown.ntpServersReadFailed).toBe(true);

    const knownEmpty = makeSnapshotReport({ ntpServers: [] });
    expect(knownEmpty.ntpServers).toEqual([]);
    expect(knownEmpty.ntpServersReadFailed).toBe(false);
  });
});

describe('NTP Layer 1b: ROS7 planning never re-adds an existing server', () => {
  it('case 1 — server absent: emits add for every configured address', () => {
    const cmds = planSchedulerStage(makeSnapshotReport({ ntpServers: [] }));
    const adds = addCmds(cmds);
    expect(adds).toHaveLength(2);
    expect(adds.map((c) => c.executionWords[1])).toEqual([
      '=address=time.google.com',
      '=address=196.192.32.7',
    ]);
    expect(setCmds(cmds)).toHaveLength(0);
    expect(adds.every((c) => c.idempotent === true)).toBe(true);
  });

  it('case 2 — server present and active: emits neither add nor set for it', () => {
    const cmds = planSchedulerStage(
      makeSnapshotReport({
        ntpServers: [
          { id: '*1', address: 'time.google.com', disabled: false },
          { id: '*2', address: '196.192.32.7', disabled: false },
        ],
      }),
    );
    expect(addCmds(cmds)).toHaveLength(0);
    expect(setCmds(cmds)).toHaveLength(0);
  });

  it('case 3 — server present but disabled: repairs it with set (=disabled=no) instead of add', () => {
    const cmds = planSchedulerStage(
      makeSnapshotReport({
        ntpServers: [{ id: '*1', address: 'time.google.com', disabled: true }],
      }),
    );
    const sets = setCmds(cmds);
    expect(sets).toHaveLength(1);
    expect(sets[0].executionWords).toEqual([
      '/system/ntp/client/servers/set',
      '=.id=*1',
      '=disabled=no',
    ]);
    // time.google.com must NOT be re-added; only the still-missing second server is added
    const adds = addCmds(cmds);
    expect(adds.map((c) => c.executionWords[1])).toEqual(['=address=196.192.32.7']);
  });

  it('case 4 — UNKNOWN state (snapshot without NTP data): still emits add so NTP gets configured', () => {
    const cmds = planSchedulerStage(makeSnapshotReport({ omitNtp: true }));
    const adds = addCmds(cmds);
    expect(adds).toHaveLength(2);
    expect(adds.map((c) => c.executionWords[1])).toContain('=address=time.google.com');
  });

  it('links both layers: live discovery output drives planning (no add for servers already read)', async () => {
    const report = await makeEngine().discoverWithClient(
      makeClient({
        ntpServers: [
          { id: '*1', address: 'time.google.com', disabled: false },
          { id: '*2', address: '196.192.32.7', disabled: false },
        ],
      }),
      META,
    );
    expect(addCmds(planSchedulerStage(report))).toHaveLength(0);
  });
});

describe('NTP ROS6/ROS7 command compatibility', () => {
  it('ROS7 uses the servers table (add/set), never the ROS6 primary-ntp attributes', () => {
    const cmds = planSchedulerStage(makeSnapshotReport({ ntpServers: [] }));
    const words = cmds.map((c) => c.executionWords.join(' '));
    expect(words.some((w) => w.startsWith('/system/ntp/client/servers/add'))).toBe(true);
    expect(words.some((w) => w.includes('primary-ntp'))).toBe(false);
    expect(words.some((w) => w.startsWith('/system/ntp/client/set =enabled=yes'))).toBe(true);
  });

  it('ROS6 keeps the idempotent /system/ntp/client/set path and never touches the servers table', () => {
    const cmds = planSchedulerStage(makeSnapshotReport({ version: '6.49.10 (long-term)' }));
    const words = cmds.map((c) => c.executionWords.join(' '));
    expect(words.some((w) => w.startsWith('/system/ntp/client/servers/'))).toBe(false);
    const ntpSet = cmds.find((c) => c.executionWords[0] === '/system/ntp/client/set');
    expect(ntpSet).toBeDefined();
    expect(ntpSet!.executionWords).toContain('=enabled=yes');
  });
});
