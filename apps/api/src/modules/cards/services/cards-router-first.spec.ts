import { BadGatewayException, BadRequestException, NotFoundException } from '@nestjs/common';
import { CardStatus, RouterOsVersion } from '@prisma/client';
import { CardsService } from './cards.service';

describe('CardsService Router-First (findAllCards with source=router)', () => {
  const tenantId = 'tenant-1';
  const deviceId = 'dev-1';

  const makeService = (overrides?: {
    device?: any;
    routerUsers?: any[];
    activeSessions?: any[];
    dbCards?: any[];
    clientError?: Error;
  }) => {
    const prisma: any = {
      tenant: { findFirst: jest.fn().mockResolvedValue({ id: tenantId }) },
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue(
          overrides?.device === null
            ? null
            : overrides?.device ?? {
                id: deviceId,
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
      card: {
        findMany: jest.fn().mockResolvedValue(overrides?.dbCards ?? []),
      },
    };

    const mikrotikClient = {
      listHotspotUsers: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(overrides?.routerUsers ?? []),
      listActiveSessions: jest.fn().mockResolvedValue(overrides?.activeSessions ?? []),
    };

    const mikrotikClientFactory: any = {
      getClient: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(mikrotikClient),
    };

    const service = new CardsService(
      prisma,
      { tryDecrypt: jest.fn().mockReturnValue(null) } as any,
      mikrotikClientFactory,
      { generate: jest.fn() } as any,
      { assertQuota: jest.fn() } as any,
      undefined,
    );

    return { service, prisma, mikrotikClient };
  };

  it('requires deviceId when source=router', async () => {
    const { service } = makeService();
    await expect(service.findAllCards(tenantId, { source: 'router' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('throws NotFoundException when device does not exist', async () => {
    const { service } = makeService({ device: null });
    await expect(
      service.findAllCards(tenantId, { source: 'router', deviceId }),
    ).rejects.toThrow(NotFoundException);
  });

  it('throws BadGatewayException when router is unreachable (no DB fallback)', async () => {
    const { service } = makeService({ clientError: new Error('ETIMEDOUT') });
    await expect(
      service.findAllCards(tenantId, { source: 'router', deviceId }),
    ).rejects.toThrow(BadGatewayException);
  });

  it('reads live users from RouterOS v7/v6, enriches with DB sales, and computes accurate counts', async () => {
    const { service } = makeService({
      routerUsers: [
        { id: '*1', name: 'u-avail', profile: '1GB', disabled: false },
        { id: '*2', name: 'u-sold', profile: '1GB', disabled: false },
        { id: '*3', name: 'u-used', profile: '2GB', disabled: false, bytesIn: 1024 },
        { id: '*4', name: 'u-dis', profile: '1GB', disabled: true },
      ],
      activeSessions: [{ user: 'u-used' }],
      dbCards: [
        {
          id: 'db-2',
          username: 'u-sold',
          serialNumber: 'SN-002',
          price: 500,
          status: CardStatus.SOLD,
          sales: [{ invoiceNumber: 'INV-2', amount: 500 }],
          profile: { id: 'p1', name: '1GB' },
          batch: { batchNumber: 'B-1' },
        },
      ],
    });

    const res: any = await service.findAllCards(tenantId, { source: 'router', deviceId });
    expect(res.source).toBe('router');
    expect(res.counts).toEqual({
      totalInventory: 4,
      available: 1,
      sold: 1,
      active: 1,
      disabled: 1,
    });
    expect(res.data.find((c: any) => c.username === 'u-avail')?.source).toBe('ROUTER_ONLY');
    expect(res.data.find((c: any) => c.username === 'u-sold')?.invoiceNumber).toBe('INV-2');
  });

  it('filters by search and status on router data', async () => {
    const { service } = makeService({
      routerUsers: [
        { id: '*1', name: 'alpha-1', profile: '1GB', disabled: false },
        { id: '*2', name: 'beta-2', profile: '2GB', disabled: true },
      ],
    });

    const res = await service.findAllCards(tenantId, {
      source: 'router',
      deviceId,
      search: 'beta',
      status: 'DISABLED',
    });
    expect(res.total).toBe(1);
    expect(res.data[0].username).toBe('beta-2');
  });
});
