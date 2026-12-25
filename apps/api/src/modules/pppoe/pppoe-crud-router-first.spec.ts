import { BadGatewayException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { PppoeService } from './pppoe.service';

describe('PppoeService CRUD Read-back Verification & Commercial Integrity', () => {
  const deviceA: any = {
    id: 'dev-a',
    tenantId: 'tenant-1',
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
  };

  const makeService = (overrides?: {
    profiles?: any[];
    secrets?: any[];
    readError?: Error;
  }) => {
    const prisma: any = {
      saleTransaction: { deleteMany: jest.fn(), delete: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}), deleteMany: jest.fn() },
    };
    const client = {
      listPppProfiles: overrides?.readError
        ? jest.fn().mockRejectedValue(overrides.readError)
        : jest.fn().mockResolvedValue(overrides?.profiles ?? []),
      listPppSecrets: overrides?.readError
        ? jest.fn().mockRejectedValue(overrides.readError)
        : jest.fn().mockResolvedValue(overrides?.secrets ?? []),
    };
    const factory: any = {
      getClient: jest.fn().mockResolvedValue(client),
    };
    const service = new PppoeService(prisma, {} as any, {} as any, {} as any, factory);
    return { service, prisma, client };
  };

  it('verifies PPPoE profile exists on RouterOS after create/update', async () => {
    const { service } = makeService({ profiles: [{ name: '20M-Pro' }] });
    await expect(
      service.verifyPppoeProfileOnRouter(deviceA, '20M-Pro', true),
    ).resolves.toBeUndefined();
  });

  it('throws BadGatewayException when PPPoE profile is missing on read-back after create', async () => {
    const { service } = makeService({ profiles: [] });
    await expect(
      service.verifyPppoeProfileOnRouter(deviceA, '20M-Pro', true),
    ).rejects.toThrow(BadGatewayException);
  });

  it('throws BadGatewayException when PPPoE profile still exists on read-back after delete', async () => {
    const { service } = makeService({ profiles: [{ name: '20M-Pro' }] });
    await expect(
      service.verifyPppoeProfileOnRouter(deviceA, '20M-Pro', false),
    ).rejects.toThrow(BadGatewayException);
  });

  it('verifies PPPoE account enable/disable state on RouterOS read-back', async () => {
    const { service } = makeService({
      secrets: [{ name: 'alice', disabled: true }],
    });
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', true, true),
    ).resolves.toBeUndefined();
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', true, false),
    ).rejects.toThrow(BadGatewayException);
  });

  it('throws BadGatewayException when PPPoE account still exists on read-back after delete', async () => {
    const { service } = makeService({ secrets: [{ name: 'alice', disabled: false }] });
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', false),
    ).rejects.toThrow(BadGatewayException);
  });

  it('throws BadGatewayException when RouterOS read-back fails', async () => {
    const { service } = makeService({ readError: new Error('ETIMEDOUT') });
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', true),
    ).rejects.toThrow(BadGatewayException);
  });

  it('never touches SaleTransaction or AuditLog deletion during RouterOS verification', async () => {
    const { service, prisma } = makeService({ secrets: [] });
    await service.verifyPppoeAccountOnRouter(deviceA, 'alice', false);
    expect(prisma.saleTransaction.deleteMany).not.toHaveBeenCalled();
    expect(prisma.saleTransaction.delete).not.toHaveBeenCalled();
    expect(prisma.auditLog.deleteMany).not.toHaveBeenCalled();
  });

  it('verifies updated PPPoE profile rateLimit on read-back and rejects stale value', async () => {
    const { service } = makeService({
      profiles: [{ name: '20M-Pro', rateLimit: '20M/20M' }],
    });
    await expect(
      service.verifyPppoeProfileOnRouter(deviceA, '20M-Pro', true, { rateLimit: '20M/20M' }),
    ).resolves.toBeUndefined();
    await expect(
      service.verifyPppoeProfileOnRouter(deviceA, '20M-Pro', true, { rateLimit: '50M/50M' }),
    ).rejects.toThrow(BadGatewayException);
  });

  it('verifies updated PPPoE account profile/service/comment on read-back and rejects stale value', async () => {
    const { service } = makeService({
      secrets: [{ name: 'alice', profile: '20M-Pro', service: 'pppoe', comment: 'VIP' }],
    });
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', true, undefined, {
        profile: '20M-Pro',
        service: 'pppoe',
        comment: 'VIP',
      }),
    ).resolves.toBeUndefined();
    await expect(
      service.verifyPppoeAccountOnRouter(deviceA, 'alice', true, undefined, {
        profile: '50M-Pro',
      }),
    ).rejects.toThrow(BadGatewayException);
  });
});
