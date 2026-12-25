import { BadGatewayException } from '@nestjs/common';
import { PppoeAccountStatus, RouterOsVersion } from '@prisma/client';
import { PppoeService } from './pppoe.service';

describe('PppoeService Stage B — Accounts Router-First', () => {
  const tenantId = 'tenant-1';
  const deviceIdA = 'dev-a';
  const deviceIdB = 'dev-b';

  const makeService = (overrides?: {
    device?: any;
    routerSecrets?: any[];
    dbAccounts?: any[];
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
      pppoeAccount: {
        findMany: jest.fn().mockResolvedValue(overrides?.dbAccounts ?? []),
      },
    };

    const mikrotikClient = {
      listPppSecrets: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(overrides?.routerSecrets ?? []),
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
      dbAccounts: [{ id: 'db-1', username: 'stale-user' }],
    });

    await expect(service.listAccounts(tenantId, deviceIdA, {})).rejects.toThrow(
      BadGatewayException,
    );
  });

  it('reads live PPPoE secrets from RouterOS v6/v7 and enriches with DB commercial metadata', async () => {
    const { service } = makeService({
      routerSecrets: [
        { id: '*1', name: 'pppoe-router-only', profile: '10M', disabled: false },
        { id: '*2', name: 'pppoe-customer', profile: '20M', disabled: true },
      ],
      dbAccounts: [
        {
          id: 'db-acc-2',
          tenantId,
          deviceId: deviceIdA,
          profileId: 'prof-2',
          username: 'pppoe-customer',
          customerName: 'أحمد محمد',
          customerPhone: '0912345678',
          status: PppoeAccountStatus.ACTIVE, // stale DB status overridden by RouterOS disabled=true
          syncStatus: 'SYNCED',
          createdAt: new Date(),
          updatedAt: new Date(),
          profile: { id: 'prof-2', name: '20M', rateLimit: '20M/20M' },
        },
        {
          id: 'db-stale',
          tenantId,
          deviceId: deviceIdA,
          username: 'Deleted-From-Router',
        },
      ],
    });

    const res = await service.listAccounts(tenantId, deviceIdA, {});
    expect(res.data).toHaveLength(2);
    expect(res.data.find((a) => a.username === 'Deleted-From-Router')).toBeUndefined();
    expect(res.data.find((a) => a.username === 'pppoe-router-only')?.id).toContain('router:');
    const enriched = res.data.find((a) => a.username === 'pppoe-customer');
    expect(enriched?.customerName).toBe('أحمد محمد');
    expect(enriched?.status).toBe(PppoeAccountStatus.DISABLED);
  });

  it('isolates PPPoE accounts by deviceId between Router A and Router B', async () => {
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
      routerSecrets: [{ id: '*5', name: 'user-b', disabled: false }],
    });

    const res = await service.listAccounts(tenantId, deviceIdB, {});
    expect(res.data).toHaveLength(1);
    expect(res.data[0].deviceId).toBe(deviceIdB);
    expect(prisma.pppoeAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { deviceId: deviceIdB, tenantId },
      }),
    );
  });
});
