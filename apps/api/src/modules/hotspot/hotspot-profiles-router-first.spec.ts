import { BadGatewayException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { HotspotService } from './hotspot.service';

describe('HotspotService Router-First (listProfiles)', () => {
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
        findFirst: jest.fn().mockResolvedValue(
          overrides?.device ?? {
            id: deviceIdA,
            name: 'Router-A',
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
      hotspotProfile: {
        findMany: jest.fn().mockResolvedValue(overrides?.dbProfiles ?? []),
      },
    };

    const mikrotikClient = {
      listHotspotProfiles: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(overrides?.routerProfiles ?? []),
    };

    const mikrotikClientFactory: any = {
      getClient: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(mikrotikClient),
    };

    const service = new HotspotService(
      prisma,
      mikrotikClientFactory,
    );

    return { service, prisma, mikrotikClient };
  };

  it('throws BadGatewayException (ROUTER_UNREACHABLE) when router is offline (no DB fallback)', async () => {
    const { service } = makeService({
      clientError: new Error('ETIMEDOUT'),
      dbProfiles: [{ id: 'db-1', name: 'stale-db-profile', price: 100 }],
    });

    await expect(service.listProfiles(tenantId, deviceIdA)).rejects.toThrow(
      BadGatewayException,
    );
  });

  it('reads live profiles from RouterOS v6/v7 and enriches with DB commercial metadata', async () => {
    const { service } = makeService({
      routerProfiles: [
        { id: '*1', name: '1GB-RouterOnly', rateLimit: '2M/2M', sharedUsers: 1 },
        { id: '*2', name: '5GB-Enriched', rateLimit: '5M/5M', sharedUsers: 2 },
      ],
      dbProfiles: [
        {
          id: 'db-2',
          name: '5GB-Enriched',
          displayName: 'باقة 5 جيجا',
          price: 1500,
          dataLimitBytes: BigInt(5 * 1024 * 1024 * 1024),
        },
        {
          id: 'db-stale',
          name: 'Deleted-From-Router',
          price: 500,
        },
      ],
    });

    const res = await service.listProfiles(tenantId, deviceIdA);
    expect(res).toHaveLength(2);
    expect(res.find((p) => p.name === 'Deleted-From-Router')).toBeUndefined();
    expect(res.find((p) => p.name === '1GB-RouterOnly')?.source).toBe('ROUTER_ONLY');
    const enriched = res.find((p) => p.name === '5GB-Enriched');
    expect(enriched?.source).toBe('ROUTER_AND_DB');
    expect(enriched?.price).toBe(1500);
    expect(enriched?.displayName).toBe('باقة 5 جيجا');
    expect(enriched?.dataLimitGb).toBe(5);
  });

  it('isolates profiles by deviceId between Router A and Router B', async () => {
    const { service, prisma } = makeService({
      device: {
        id: deviceIdB,
        name: 'Router-B',
        host: '192.168.89.1',
        apiPort: 8728,
        rosVersion: RouterOsVersion.V6,
      },
      routerProfiles: [{ id: '*10', name: 'RouterB-Only', rateLimit: '1M/1M' }],
    });

    const res = await service.listProfiles(tenantId, deviceIdB);
    expect(res).toHaveLength(1);
    expect(res[0].deviceId).toBe(deviceIdB);
    expect(prisma.hotspotProfile.findMany).toHaveBeenCalledWith({
      where: { tenantId, deviceId: deviceIdB },
    });
  });

  it('listAllProfiles reads from RouterOS across accessible devices and throws ROUTER_UNREACHABLE when all offline', async () => {
    const prisma: any = {
      mikroTikDevice: {
        findMany: jest.fn().mockResolvedValue([
          { id: deviceIdA, name: 'Router-A', host: '192.168.88.1', apiPort: 8728, rosVersion: RouterOsVersion.V7 },
        ]),
      },
      hotspotProfile: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const mikrotikClientFactory: any = {
      getClient: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    };
    const service = new HotspotService(prisma, mikrotikClientFactory);

    await expect(service.listAllProfiles(tenantId)).rejects.toThrow(BadGatewayException);
  });
});
