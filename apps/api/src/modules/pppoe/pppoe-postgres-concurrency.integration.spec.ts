import { PrismaClient } from '@prisma/client';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

describeIfDb('PostgreSQL Real Concurrency & Advisory Lock Integration (sudafi_staging)', () => {
  let prisma: PrismaClient;
  const tenantId = 'pg-int-tenant-1';
  const deviceIdA = 'pg-int-device-A';
  const deviceIdB = 'pg-int-device-B';

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();

    const [{ current_database }] = await prisma.$queryRaw<Array<{ current_database: string }>>`
      SELECT current_database()
    `;
    if (current_database !== 'sudafi_staging') {
      throw new Error(`Safety abort: expected sudafi_staging, got ${current_database}`);
    }

    await prisma.tenant.upsert({
      where: { id: tenantId },
      create: {
        id: tenantId,
        name: 'PG Integration Tenant',
        slug: 'pg-int-tenant-1',
        contactEmail: 'pg-int@sudafi.test',
      },
      update: {},
    });

    for (const [id, host] of [
      [deviceIdA, '10.99.0.1'],
      [deviceIdB, '10.99.0.2'],
    ]) {
      await prisma.mikroTikDevice.upsert({
        where: { id },
        create: {
          id,
          tenantId,
          name: id,
          host,
          username: 'admin',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        },
        update: { lastSyncAt: null, pppoeLastSyncAt: null },
      });
    }
  });

  beforeEach(async () => {
    await prisma.pppoeProfile.deleteMany({ where: { tenantId } });
    await prisma.mikroTikDevice.updateMany({
      where: { tenantId },
      data: { lastSyncAt: null, pppoeLastSyncAt: null },
    });
  });

  afterAll(async () => {
    await prisma.pppoeProfile.deleteMany({ where: { tenantId } });
    await prisma.mikroTikDevice.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  async function runPppoeSyncTx(
    targetDeviceId: string,
    syncStartedAt: Date,
    profiles: Array<{ name: string; rosId: string }>,
    options: { forceRollback?: boolean; holdMs?: number } = {},
  ) {
    return prisma.$transaction(async (tx) => {
      const lockKey = `pppoe_sync:${tenantId}:${targetDeviceId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

      if (options.holdMs) {
        await new Promise((r) => setTimeout(r, options.holdMs));
      }

      const guard = await tx.mikroTikDevice.updateMany({
        where: {
          id: targetDeviceId,
          tenantId,
          OR: [{ pppoeLastSyncAt: null }, { pppoeLastSyncAt: { lt: syncStartedAt } }],
        },
        data: { pppoeLastSyncAt: syncStartedAt },
      });

      if (guard.count === 0) {
        return { committed: false, synced: 0, pruned: 0 };
      }

      if (options.forceRollback) {
        throw new Error('FORCED_ROLLBACK');
      }

      for (const p of profiles) {
        await tx.pppoeProfile.upsert({
          where: { tenantId_deviceId_name: { tenantId, deviceId: targetDeviceId, name: p.name } },
          create: {
            tenantId,
            deviceId: targetDeviceId,
            name: p.name,
            rosId: p.rosId,
            origin: 'IMPORTED',
            verificationStatus: 'VERIFIED',
            lastSyncedAt: syncStartedAt,
          },
          update: {
            rosId: p.rosId,
            lastSyncedAt: syncStartedAt,
          },
        });
      }

      const activeNames = profiles.map((p) => p.name);
      const deleted = await tx.pppoeProfile.deleteMany({
        where: {
          tenantId,
          deviceId: targetDeviceId,
          origin: 'IMPORTED',
          ...(activeNames.length > 0 ? { name: { notIn: activeNames } } : {}),
        },
      });

      return { committed: true, synced: profiles.length, pruned: deleted.count };
    });
  }

  it('serializes concurrent PPPoE syncs and blocks older sync from overwriting newer sync', async () => {
    const tNew = new Date('2026-12-24T12:00:10.000Z');
    const tOld = new Date('2026-12-24T12:00:05.000Z');

    const pNew = runPppoeSyncTx(deviceIdA, tNew, [{ name: 'New-10M', rosId: '*2' }], { holdMs: 60 });
    await new Promise((r) => setTimeout(r, 15));
    const pOld = runPppoeSyncTx(deviceIdA, tOld, [{ name: 'Old-2M', rosId: '*1' }]);
    const [resNew, resOld] = await Promise.all([pNew, pOld]);

    expect(resNew.committed).toBe(true);
    expect(resOld.committed).toBe(false);

    const rows = await prisma.pppoeProfile.findMany({ where: { tenantId, deviceId: deviceIdA } });
    expect(rows.map((r) => r.name)).toEqual(['New-10M']);
  });

  it('handles equal timestamps deterministically (second sync aborts)', async () => {
    const tSame = new Date('2026-12-24T12:01:00.000Z');

    const [r1, r2] = await Promise.all([
      runPppoeSyncTx(deviceIdA, tSame, [{ name: 'First', rosId: '*1' }], { holdMs: 40 }),
      runPppoeSyncTx(deviceIdA, tSame, [{ name: 'Second', rosId: '*2' }]),
    ]);

    expect([r1.committed, r2.committed].filter(Boolean)).toHaveLength(1);
    const rows = await prisma.pppoeProfile.findMany({ where: { tenantId, deviceId: deviceIdA } });
    expect(rows).toHaveLength(1);
  });

  it('advances pppoeLastSyncAt on empty [] snapshot and blocks subsequent stale sync', async () => {
    const t1 = new Date('2026-12-24T12:02:00.000Z');
    const t2Empty = new Date('2026-12-24T12:03:00.000Z');
    const tStale = new Date('2026-12-24T12:02:30.000Z');

    await runPppoeSyncTx(deviceIdA, t1, [{ name: 'Temp-1M', rosId: '*1' }]);
    const emptyRes = await runPppoeSyncTx(deviceIdA, t2Empty, []);
    expect(emptyRes).toEqual({ committed: true, synced: 0, pruned: 1 });

    const staleRes = await runPppoeSyncTx(deviceIdA, tStale, [{ name: 'Zombie-1M', rosId: '*9' }]);
    expect(staleRes.committed).toBe(false);

    const rows = await prisma.pppoeProfile.findMany({ where: { tenantId, deviceId: deviceIdA } });
    expect(rows).toHaveLength(0);
  });

  it('releases advisory lock and does not advance pppoeLastSyncAt on rollback', async () => {
    const tFail = new Date('2026-12-24T12:04:00.000Z');
    await expect(
      runPppoeSyncTx(deviceIdA, tFail, [{ name: 'Fail', rosId: '*1' }], { forceRollback: true }),
    ).rejects.toThrow('FORCED_ROLLBACK');

    const dev = await prisma.mikroTikDevice.findUnique({ where: { id: deviceIdA } });
    expect(dev?.pppoeLastSyncAt).toBeNull();

    // Subsequent sync at same timestamp succeeds because lock was released & pppoeLastSyncAt stayed null
    const okRes = await runPppoeSyncTx(deviceIdA, tFail, [{ name: 'Recovered', rosId: '*2' }]);
    expect(okRes.committed).toBe(true);
  });

  it('keeps Hotspot lastSyncAt and PPPoE pppoeLastSyncAt independent on the same device and across devices', async () => {
    const tHotspot = new Date('2026-12-24T12:10:00.000Z');
    const tPppoeOlder = new Date('2026-12-24T12:05:00.000Z');

    await prisma.mikroTikDevice.update({
      where: { id: deviceIdA },
      data: { lastSyncAt: tHotspot },
    });

    const pppRes = await runPppoeSyncTx(deviceIdA, tPppoeOlder, [{ name: 'PPP-5M', rosId: '*5' }]);
    const devBRes = await runPppoeSyncTx(deviceIdB, tPppoeOlder, [{ name: 'DevB-5M', rosId: '*6' }]);

    expect(pppRes.committed).toBe(true);
    expect(devBRes.committed).toBe(true);
  });

  it('isolates synchronization state and profiles across different tenants', async () => {
    const tenant2 = 'pg-int-tenant-2';
    const devTenant2 = 'pg-int-device-T2';

    await prisma.tenant.upsert({
      where: { id: tenant2 },
      create: { id: tenant2, name: 'PG Tenant 2', slug: 'pg-int-tenant-2', contactEmail: 't2@sudafi.test' },
      update: {},
    });
    await prisma.mikroTikDevice.upsert({
      where: { id: devTenant2 },
      create: {
        id: devTenant2,
        tenantId: tenant2,
        name: devTenant2,
        host: '10.99.0.99',
        username: 'admin',
        passwordEncrypted: 'enc',
        iv: 'iv',
        authTag: 'tag',
      },
      update: { lastSyncAt: null, pppoeLastSyncAt: null },
    });

    try {
      const t1 = new Date('2026-12-24T12:20:00.000Z');
      await runPppoeSyncTx(deviceIdA, t1, [{ name: 'SharedName', rosId: '*1' }]);

      // Tenant 2 syncs with an older timestamp and same profile name — must not be blocked by Tenant 1
      const t2Older = new Date('2026-12-24T12:15:00.000Z');
      const t2Res = await prisma.$transaction(async (tx) => {
        const lockKey = `pppoe_sync:${tenant2}:${devTenant2}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        const guard = await tx.mikroTikDevice.updateMany({
          where: { id: devTenant2, tenantId: tenant2, OR: [{ pppoeLastSyncAt: null }, { pppoeLastSyncAt: { lt: t2Older } }] },
          data: { pppoeLastSyncAt: t2Older },
        });
        if (guard.count === 0) return { committed: false };
        await tx.pppoeProfile.upsert({
          where: { tenantId_deviceId_name: { tenantId: tenant2, deviceId: devTenant2, name: 'SharedName' } },
          create: { tenantId: tenant2, deviceId: devTenant2, name: 'SharedName', rosId: '*99', origin: 'IMPORTED', verificationStatus: 'VERIFIED', lastSyncedAt: t2Older },
          update: { rosId: '*99', lastSyncedAt: t2Older },
        });
        return { committed: true };
      });

      expect(t2Res.committed).toBe(true);
      const t1Rows = await prisma.pppoeProfile.findMany({ where: { tenantId, deviceId: deviceIdA } });
      const t2Rows = await prisma.pppoeProfile.findMany({ where: { tenantId: tenant2, deviceId: devTenant2 } });
      expect(t1Rows[0].rosId).toBe('*1');
      expect(t2Rows[0].rosId).toBe('*99');
    } finally {
      await prisma.pppoeProfile.deleteMany({ where: { tenantId: tenant2 } });
      await prisma.mikroTikDevice.deleteMany({ where: { tenantId: tenant2 } });
      await prisma.tenant.deleteMany({ where: { id: tenant2 } });
    }
  });
});
