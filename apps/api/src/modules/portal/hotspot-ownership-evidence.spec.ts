import { HotspotOwnershipService, extractCreatedNames, extractResourceNames, OWNERSHIP_PROVENANCE_CONFIG_NAME } from './hotspot-ownership.service';
import { classifyRouterRows } from '@mikrotik-saas/shared-types';

/**
 * OWNERSHIP EVIDENCE SAFETY (incident family 2026-12-21).
 *
 * `provisioning_*` rows are created BEFORE execution with the full intended
 * configuration. If intent were admissible as evidence, every failed or
 * adopted resource would be retro-marked as "ours" — the exact false-ownership
 * failure this layer exists to prevent. These tests pin the four gates:
 *
 *   1. only COMPLETED operations are read (query-level filter),
 *   2. only SUCCESS command logs are read (query-level filter),
 *   3. an operation's configSnapshot name counts ONLY when THAT operation
 *      also holds a SUCCESS `/add` log for the same resource + name
 *      (intent ∩ creation), so adoption can never manufacture ownership,
 *   4. (D2) only configuration rows carrying the EXPLICIT provenance marker
 *      OWNERSHIP_PROVENANCE_CONFIG_NAME are read — historical intention-only
 *      rows (plain `default` configName) are never evidence.
 *
 * All reads stay scoped to (tenantId, deviceId) — a row from another tenant
 * or device is never visible as evidence.
 */

interface FakeConfigRow {
  id: string;
  tenantId: string;
  deviceId: string;
  configName: string;
  hotspotConfig: unknown;
  createdAt: Date;
}
interface FakeOpRow {
  id: string;
  tenantId: string;
  deviceId: string;
  status: string;
  configSnapshot: unknown;
  createdAt: Date;
}
interface FakeLogRow {
  id: string;
  tenantId: string;
  deviceId: string;
  operationId: string;
  status: string;
  commandMasked: string;
  createdAt: Date;
}

function buildHarness(rows: {
  configs?: FakeConfigRow[];
  ops?: FakeOpRow[];
  logs?: FakeLogRow[];
}) {
  const configs = rows.configs ?? [];
  const ops = rows.ops ?? [];
  const logs = rows.logs ?? [];

  const db: any = {
    provisioningConfiguration: {
      // Mirrors the real query: the service MUST ask for the explicit
      // provenance configName (D2) — historical `default` rows are invisible.
      findMany: jest.fn(async ({ where, take }: any) => {
        expect(where.configName).toBe(OWNERSHIP_PROVENANCE_CONFIG_NAME);
        return configs
          .filter(
            (r) =>
              r.tenantId === where.tenantId &&
              r.deviceId === where.deviceId &&
              r.configName === where.configName,
          )
          .slice(0, take ?? configs.length);
      }),
    },
    provisioningOperation: {
      // Mirrors the real query: the service MUST pass status:'COMPLETED'.
      findMany: jest.fn(async ({ where, take }: any) => {
        expect(where.status).toBe('COMPLETED');
        return ops
          .filter(
            (r) =>
              r.tenantId === where.tenantId && r.deviceId === where.deviceId && r.status === where.status,
          )
          .slice(0, take ?? ops.length);
      }),
    },
    provisioningCommandLog: {
      // Mirrors the real queries: the service MUST ask for status:'SUCCESS'
      // on both the standalone and the per-operation lookups.
      findMany: jest.fn(async ({ where, take }: any) => {
        expect(where.status).toBe('SUCCESS');
        return logs
          .filter((r) => {
            if (r.tenantId !== where.tenantId || r.status !== where.status) return false;
            if (where.operation) return r.deviceId === where.operation.deviceId;
            if (where.operationId) return where.operationId.in.includes(r.operationId);
            return false;
          })
          .slice(0, take ?? logs.length);
      }),
    },
  };
  const prisma: any = {
    withTenantRls: jest.fn((_tenantId: string, fn: (tx: any) => Promise<any>) => fn(db)),
  };
  return { db, prisma };
}

const NOW = new Date('2026-12-21T10:00:00.000Z');

describe('HotspotOwnershipService evidence admission (fail closed)', () => {
  it('admits provisioning_configurations names for the SAME tenant+device only', async () => {
    const { db, prisma } = buildHarness({
      configs: [
        {
          id: 'cfg-1',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
          hotspotConfig: { serverName: 'hs-mine', profileName: 'ignored-key' },
          createdAt: NOW,
        },
        {
          id: 'cfg-other-tenant',
          tenantId: 'tenant-2',
          deviceId: 'dev-1',
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
          hotspotConfig: { serverName: 'hs-theirs' },
          createdAt: NOW,
        },
        {
          id: 'cfg-other-device',
          tenantId: 'tenant-1',
          deviceId: 'dev-2',
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
          hotspotConfig: { serverName: 'hs-elsewhere' },
          createdAt: NOW,
        },
      ],
    });
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');

    expect(evidence.get('HOTSPOT_SERVER hs-mine')).toBeDefined();
    expect(evidence.get('HOTSPOT_SERVER hs-mine')![0].source).toBe('PROVISIONING_CONFIGURATION');
    // Scoping: names from another tenant or device are invisible.
    expect(evidence.get('HOTSPOT_SERVER hs-theirs')).toBeUndefined();
    expect(evidence.get('HOTSPOT_SERVER hs-elsewhere')).toBeUndefined();
    // Only EXPLICIT name keys count — `profileName` is not a provenance key.
    expect(evidence.get('HOTSPOT_SERVER_PROFILE ignored-key')).toBeUndefined();

    expect(db.provisioningConfiguration.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
        },
      }),
    );
  });

  it('D2: historical intention-only configuration rows are NEVER ownership evidence', async () => {
    const { prisma } = buildHarness({
      configs: [
        {
          // The exact shape written BEFORE the write-side gates existed:
          // plain `default` configName + intention keys, no creation proof.
          id: 'cfg-historical',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          configName: 'default',
          hotspotConfig: { serverName: 'hs-legacy', serverProfileName: 'hsp-legacy' },
          createdAt: NOW,
        },
        {
          // A marked row WITHOUT any name key proves nothing either.
          id: 'cfg-marked-empty',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
          hotspotConfig: { dnsName: 'login.sudafi.net' },
          createdAt: NOW,
        },
      ],
    });
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');

    // Intention keys alone → no evidence at all.
    expect(evidence.get('HOTSPOT_SERVER hs-legacy')).toBeUndefined();
    expect(evidence.get('HOTSPOT_SERVER_PROFILE hsp-legacy')).toBeUndefined();

    // …so the router rows classify UNKNOWN (nothing auto-modified) even
    // though the names match our provisioning defaults exactly.
    const maps = classifyRouterRows({
      tenantId: 'tenant-1',
      deviceId: 'dev-1',
      routerIdentityOk: true,
      servers: [{ name: 'hs-legacy' }],
      profiles: [{ name: 'hsp-legacy' }],
      evidence,
    });
    expect(maps.byServer['hs-legacy']).toBe('UNKNOWN');
    expect(maps.byProfile['hsp-legacy']).toBe('UNKNOWN');
  });

  it('excludes FAILED command logs — a failed creation never manufactures ownership', async () => {
    const { db, prisma } = buildHarness({
      logs: [
        {
          id: 'log-failed',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          operationId: 'op-1',
          status: 'FAILED',
          commandMasked: '/ip/hotspot/profile/add =name=hsp-failed',
          createdAt: NOW,
        },
        {
          id: 'log-succeeded',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          operationId: 'op-1',
          status: 'SUCCESS',
          commandMasked: '/ip/hotspot/profile/add =name=hsp-ok',
          createdAt: NOW,
        },
      ],
    });
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');

    expect(evidence.get('HOTSPOT_SERVER_PROFILE hsp-failed')).toBeUndefined();
    expect(evidence.get('HOTSPOT_SERVER_PROFILE hsp-ok')).toBeDefined();
    expect(evidence.get('HOTSPOT_SERVER_PROFILE hsp-ok')![0].source).toBe('PROVISIONING_COMMAND_LOG');

    // The query itself must be status-filtered (not filtered in JS after the
    // fact — the WHERE clause is the contract).
    expect(db.provisioningCommandLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-1', status: 'SUCCESS' }),
      }),
    );
  });

  it('excludes operations that are not COMPLETED — intent recorded before execution is not evidence', async () => {
    const { prisma } = buildHarness({
      ops: [
        {
          id: 'op-pending',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          status: 'PENDING',
          configSnapshot: { hotspot: { serverName: 'hs-meant-to-be' } },
          createdAt: NOW,
        },
        {
          id: 'op-failed',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          status: 'FAILED',
          configSnapshot: { hotspot: { serverName: 'hs-never-happened' } },
          createdAt: NOW,
        },
      ],
    });
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');

    expect(evidence.get('HOTSPOT_SERVER hs-meant-to-be')).toBeUndefined();
    expect(evidence.get('HOTSPOT_SERVER hs-never-happened')).toBeUndefined();
  });

  it('a COMPLETED operation counts ONLY for names it actually created (adoption is never ownership)', async () => {
    const { prisma } = buildHarness({
      ops: [
        {
          id: 'op-adopt',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          status: 'COMPLETED',
          // The run finished green while REUSING a pre-existing server.
          configSnapshot: { hotspot: { serverName: 'hs-adopted' } },
          createdAt: NOW,
        },
        {
          id: 'op-created',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          status: 'COMPLETED',
          configSnapshot: { hotspot: { serverName: 'hs-created', userProfileName: 'CARD' } },
          createdAt: NOW,
        },
      ],
      logs: [
        {
          id: 'log-created',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          operationId: 'op-created',
          status: 'SUCCESS',
          commandMasked: '/ip/hotspot/add =name=hs-created =interface=bridge',
          createdAt: NOW,
        },
        {
          id: 'log-userprofile',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          operationId: 'op-created',
          status: 'SUCCESS',
          commandMasked: '/ip/hotspot/user/profile/add =name=CARD =rate-limit=5M/10M',
          createdAt: NOW,
        },
        {
          id: 'log-other-op',
          tenantId: 'tenant-1',
          deviceId: 'dev-1',
          operationId: 'op-unrelated',
          status: 'SUCCESS',
          commandMasked: '/ip/hotspot/add =name=hs-from-another-op',
          createdAt: NOW,
        },
      ],
    });
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');

    // Adopted (no /add by this operation) → NOT evidence.
    expect(evidence.get('HOTSPOT_SERVER hs-adopted')).toBeUndefined();
    // Created by this operation (SUCCESS /add) → evidence.
    expect(evidence.get('HOTSPOT_SERVER hs-created')).toBeDefined();
    const createdEvidence = evidence.get('HOTSPOT_SERVER hs-created')!;
    expect(createdEvidence.map((e) => e.source)).toContain('PROVISIONING_OPERATION');
    expect(evidence.get('HOTSPOT_USER_PROFILE CARD')).toBeDefined();
    // A name created by a DIFFERENT operation never satisfies this one.
    expect(evidence.get('HOTSPOT_SERVER hs-from-another-op')).toBeDefined(); // …but only via the standalone SUCCESS log, never via op-created's snapshot
    const otherOp = evidence.get('HOTSPOT_SERVER hs-from-another-op')!;
    expect(otherOp.every((e) => e.source === 'PROVISIONING_COMMAND_LOG')).toBe(true);
  });

  it('a failed DB read degrades to EMPTY evidence (UNKNOWN), never to "probably ours"', async () => {
    const prisma: any = {
      withTenantRls: jest.fn(() => {
        throw new Error('connection lost');
      }),
    };
    const svc = new HotspotOwnershipService(prisma);
    const evidence = await svc.collectEvidence('tenant-1', 'dev-1');
    expect(evidence.size).toBe(0);
  });

  describe('pure helpers', () => {
    it('extractCreatedNames trusts ONLY /add commands — a set/remove is never creation evidence', () => {
      expect(
        extractCreatedNames('/ip/hotspot/profile/add =name=hsp1 =dns-name=x.y'),
      ).toEqual([['HOTSPOT_SERVER_PROFILE', 'hsp1']]);
      expect(extractCreatedNames('/ip/hotspot/profile/set =.id=*1 =name=hsp1')).toEqual([]);
      expect(extractCreatedNames('/ip/hotspot/remove =.id=*1')).toEqual([]);
      expect(extractCreatedNames('/ip/firewall/nat/add =chain=srcnat')).toEqual([]);
      expect(extractCreatedNames(null)).toEqual([]);
      // Multi-command masked strings are split on ';'.
      expect(
        extractCreatedNames('/ip/hotspot/add =name=hs1;/ip/hotspot/profile/add =name=p1'),
      ).toEqual([
        ['HOTSPOT_SERVER', 'hs1'],
        ['HOTSPOT_SERVER_PROFILE', 'p1'],
      ]);
    });

    it('extractResourceNames reads only the three explicit provenance keys, at any depth', () => {
      expect(
        extractResourceNames({
          hotspot: { serverName: 'hs1', serverProfileName: 'sp1', userProfileName: 'up1' },
          nested: [{ serverName: 'hs2' }],
        }),
      ).toEqual([
        ['HOTSPOT_SERVER', 'hs1'],
        ['HOTSPOT_SERVER_PROFILE', 'sp1'],
        ['HOTSPOT_USER_PROFILE', 'up1'],
        ['HOTSPOT_SERVER', 'hs2'],
      ]);
      // Similar-looking keys are NOT provenance keys.
      expect(extractResourceNames({ name: 'hs3', profileName: 'p3', dnsName: 'd3' })).toEqual([]);
    });
  });
});
