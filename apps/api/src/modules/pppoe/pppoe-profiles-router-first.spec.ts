import { BadGatewayException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { PppoeService } from './pppoe.service';

describe('PppoeService Stage A — Profiles Router-First', () => {
  const tenantId = 'tenant-1';
  const deviceIdA = 'dev-a';
  const deviceIdB = 'dev-b';

  const makeService = (overrides?: {
    device?: any;
    routerProfiles?: any[];
    dbProfiles?: any[];
    clientError?: Error;
  }) => {
    const prisma: any = {
      mikroTikDevice: {
        findUnique: jest.fn().mockResolvedValue(
          overrides?.device ?? {
            id: deviceIdA,
            tenantId,
            name: 'Router-A',
            deletedAt: null,
            host: '192.168.88.1',
            apiPort: 8728,
            restPort: 443,
            useSsl: false,
            username: 'admin',
            passwordEncrypted: 'enc',
            iv: 'iv',
            authTag: 'tag',
            rosVersion: RouterOsVersion.V7,
          },
        ),
      },
      pppoeProfile: {
        findMany: jest.fn().mockResolvedValue(overrides?.dbProfiles ?? []),
      },
    };

    const mikrotikClient = {
      listPppProfiles: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(overrides?.routerProfiles ?? []),
    };

    const mikrotikClientFactory: any = {
      getClient: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(mikrotikClient),
    };

    const service = new PppoeService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      mikrotikClientFactory,
    );

    return { service, prisma, mikrotikClient };
  };

  it('throws BadGatewayException (ROUTER_UNREACHABLE) when router is offline (no DB fallback)', async () => {
    const { service } = makeService({
      clientError: new Error('ETIMEDOUT'),
      dbProfiles: [{ id: 'db-1', name: 'stale-pppoe-profile' }],
    });

    await expect(service.listProfiles(tenantId, deviceIdA)).rejects.toThrow(
      BadGatewayException,
    );
  });

  it('reads live PPPoE profiles from RouterOS v6/v7 and enriches with DB commercial metadata', async () => {
    const { service } = makeService({
      routerProfiles: [
        { id: '*1', name: '10M-RouterOnly', rateLimit: '10M/10M' },
        { id: '*2', name: '20M-Enriched', rateLimit: '20M/20M' },
      ],
      dbProfiles: [
        {
          id: 'db-2',
          tenantId,
          deviceId: deviceIdA,
          name: '20M-Enriched',
          displayName: 'باقة 20 ميجا',
          monthlyPrice: 25000,
          validityDays: 30,
          syncStatus: 'SYNCED',
          createdAt: new Date(),
          updatedAt: new Date(),
          _count: { accounts: 4 },
        },
        {
          id: 'db-stale',
          tenantId,
          deviceId: deviceIdA,
          name: 'Deleted-From-Router',
        },
      ],
    });

    const res = await service.listProfiles(tenantId, deviceIdA);
    expect(res).toHaveLength(2);
    expect(res.find((p) => p.name === 'Deleted-From-Router')).toBeUndefined();
    expect(res.find((p) => p.name === '10M-RouterOnly')?.id).toContain('router:');
    const enriched = res.find((p) => p.name === '20M-Enriched');
    expect(enriched?.id).toBe('db-2');
    expect(enriched?.accountsCount).toBe(4);
  });

  it('isolates PPPoE profiles by deviceId between Router A and Router B', async () => {
    const { service, prisma } = makeService({
      device: {
        id: deviceIdB,
        tenantId,
        name: 'Router-B',
        deletedAt: null,
        host: '192.168.89.1',
        apiPort: 8728,
        rosVersion: RouterOsVersion.V6,
      },
      routerProfiles: [{ id: '*5', name: 'RouterB-PPPoE', rateLimit: '5M/5M' }],
    });

    const res = await service.listProfiles(tenantId, deviceIdB);
    expect(res).toHaveLength(1);
    expect(res[0].deviceId).toBe(deviceIdB);
    expect(prisma.pppoeProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { deviceId: deviceIdB, tenantId },
      }),
    );
  });
});
