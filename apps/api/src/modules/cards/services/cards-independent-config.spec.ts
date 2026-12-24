import { BadRequestException } from '@nestjs/common';
import { CardsService } from './cards.service';
import { OperationExecutionStatus } from '../../../core/mikrotik/interfaces/mikrotik-operation.interface';

describe('CardsService — Independent Duration, Quota & Price Configuration', () => {
  let service: CardsService;
  let mockPrisma: any;
  let mockExecutor: any;

  const tenantId = 'tenant-1';
  const userId = 'user-1';
  const deviceId = '11111111-1111-4111-8111-111111111111';
  const profileId = '22222222-2222-4222-8222-222222222222';

  const mockProfile = {
    id: profileId,
    tenantId,
    deviceId,
    name: 'default-profile',
    price: 999,
    sessionTimeout: '2h',
    dataLimitBytes: BigInt(1073741824),
  };

  let createdBatchData: any;
  let createdCardsData: any[];

  beforeEach(() => {
    createdBatchData = null;
    createdCardsData = [];

    mockPrisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: userId,
          tenantId,
          role: { name: 'ADMIN' },
        }),
      },
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue({
          id: deviceId,
          tenantId,
          name: 'Main Router',
          host: '192.168.88.1',
          apiPort: 8728,
          restPort: 443,
          useSsl: false,
          username: 'admin',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
          rosVersion: '7.12',
          deletedAt: null,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      hotspotProfile: {
        findFirst: jest.fn().mockResolvedValue(mockProfile),
        findMany: jest.fn().mockResolvedValue([mockProfile]),
      },
      $transaction: jest.fn(async (cb: any) => {
        const tx = {
          cardBatch: {
            create: jest.fn(async ({ data }: any) => {
              createdBatchData = data;
              return { id: 'batch-1', ...data };
            }),
            update: jest.fn().mockResolvedValue({}),
          },
          card: {
            findMany: jest.fn().mockResolvedValue([]),
            createMany: jest.fn(async ({ data }: any) => {
              createdCardsData = data;
              return { count: data.length };
            }),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
        };
        return cb(tx);
      }),
      cardBatch: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn(async () => ({
          id: 'batch-1',
          ...createdBatchData,
          profile: mockProfile,
          device: { name: 'Main Router' },
          cards: createdCardsData,
        })),
      },
      card: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const mockCodeGen = {
      generateBatchNumber: jest.fn().mockReturnValue('B-TEST-001'),
      generateBatchCodes: jest.fn((n: number) => Array.from({ length: n }, (_, i) => `1000000${i}`)),
      generateUniqueCode: jest.fn().mockReturnValue('12345678'),
      generateSerialNumber: jest.fn().mockReturnValue('SN-001'),
      generatePinCode: jest.fn().mockReturnValue('1234'),
      generatePin: jest.fn().mockReturnValue('1234'),
    };

    const mockEncryption = {
      encrypt: jest.fn().mockReturnValue({ ciphertext: 'c', iv: 'i', authTag: 't' }),
      decrypt: jest.fn().mockReturnValue('1234'),
    };

    const mockQuotas = {
      checkAndLockQuota: jest.fn().mockResolvedValue({ remaining: 1000 }),
    };

    mockExecutor = {
      executeHotspotUserCreate: jest.fn().mockResolvedValue({
        status: OperationExecutionStatus.SUCCESS,
      }),
    };

    service = new CardsService(
      mockPrisma as any,
      mockEncryption as any,
      {} as any,
      mockCodeGen as any,
      mockQuotas as any,
      mockExecutor as any,
    );
  });

  it('converts MINUTE, HOUR, DAY and MB, GB accurately without inheriting profile limits or price', async () => {
    await service.createBatch(tenantId, userId, {
      deviceId,
      profileId,
      totalCards: 1,
      durationMode: 'MINUTE',
      durationValue: 10,
      quotaMode: 'MB',
      quotaValue: 500,
      price: 250,
      syncToRouter: true,
    });

    expect(createdBatchData.timeLimit).toBe('10m');
    expect(createdBatchData.dataLimitBytes).toBe(BigInt(500 * 1048576));
    expect(Number(createdBatchData.price)).toBe(250);
    expect(createdCardsData[0].timeLimit).toBe('10m');
    expect(createdCardsData[0].dataLimitBytes).toBe(BigInt(500 * 1048576));
    expect(Number(createdCardsData[0].price)).toBe(250);
  });

  it('supports HOUR + GB combination', async () => {
    await service.createBatch(tenantId, userId, {
      deviceId,
      profileId,
      totalCards: 1,
      durationMode: 'HOUR',
      durationValue: 5,
      quotaMode: 'GB',
      quotaValue: 5,
      price: 1500,
      syncToRouter: false,
    });

    expect(createdBatchData.timeLimit).toBe('5h');
    expect(createdBatchData.dataLimitBytes).toBe(BigInt(5) * BigInt(1073741824));
    expect(Number(createdBatchData.price)).toBe(1500);
  });

  it('supports DAY + OPEN quota without inheriting profile dataLimitBytes', async () => {
    await service.createBatch(tenantId, userId, {
      deviceId,
      profileId,
      totalCards: 1,
      durationMode: 'DAY',
      durationValue: 7,
      quotaMode: 'OPEN',
      price: 2000,
      syncToRouter: true,
    });

    expect(createdBatchData.timeLimit).toBe('7d');
    expect(createdBatchData.dataLimitBytes).toBeNull();
  });

  it('supports OPEN duration + limited quota without inheriting profile sessionTimeout', async () => {
    await service.createBatch(tenantId, userId, {
      deviceId,
      profileId,
      totalCards: 1,
      durationMode: 'OPEN',
      quotaMode: 'GB',
      quotaValue: 10,
      price: 3000,
      syncToRouter: true,
    });

    expect(createdBatchData.timeLimit).toBeNull();
    expect(createdBatchData.dataLimitBytes).toBe(BigInt(10) * BigInt(1073741824));
  });

  it('supports OPEN duration + OPEN quota', async () => {
    await service.createBatch(tenantId, userId, {
      deviceId,
      profileId,
      totalCards: 1,
      durationMode: 'OPEN',
      quotaMode: 'OPEN',
      price: 5000,
      syncToRouter: true,
    });

    expect(createdBatchData.timeLimit).toBeNull();
    expect(createdBatchData.dataLimitBytes).toBeNull();
  });

  it('rejects OPEN duration with a numeric durationValue', async () => {
    await expect(
      service.createBatch(tenantId, userId, {
        deviceId,
        profileId,
        totalCards: 1,
        durationMode: 'OPEN',
        durationValue: 10,
        quotaMode: 'OPEN',
        price: 100,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects OPEN quota with a numeric quotaValue', async () => {
    await expect(
      service.createBatch(tenantId, userId, {
        deviceId,
        profileId,
        totalCards: 1,
        durationMode: 'OPEN',
        quotaMode: 'OPEN',
        quotaValue: 500,
        price: 100,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects zero or negative durationValue / quotaValue', async () => {
    await expect(
      service.createBatch(tenantId, userId, {
        deviceId,
        profileId,
        totalCards: 1,
        durationMode: 'HOUR',
        durationValue: 0,
        quotaMode: 'OPEN',
        price: 100,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createBatch(tenantId, userId, {
        deviceId,
        profileId,
        totalCards: 1,
        durationMode: 'OPEN',
        quotaMode: 'MB',
        quotaValue: -5,
        price: 100,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('preserves existing and imported card price during syncCardsFromRouter', async () => {
    const updatedPayloads: any[] = [];
    const mockClient = {
      listHotspotUsers: jest.fn().mockResolvedValue([
        { id: '*1', name: 'existing-card', profile: 'default-profile', limitUptime: '1h', limitBytesTotal: 1048576 },
        { id: '*2', name: 'imported-card', profile: 'default-profile', limitUptime: '2h', limitBytesTotal: 2097152 },
      ]),
    };
    const mockFactory = { getClient: jest.fn().mockResolvedValue(mockClient) };
    const syncService = new CardsService(
      {
        ...mockPrisma,
        $transaction: jest.fn(async (cb: any) =>
          cb({
            mikroTikDevice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
            hotspotProfile: { findMany: jest.fn().mockResolvedValue([mockProfile]) },
            card: {
              findFirst: jest.fn(async ({ where }: any) => {
                if (where?.rosId === '*1' || where?.username === 'existing-card') {
                  return { id: 'c1', username: 'existing-card', profileId, origin: 'LOCAL_CREATED', price: 1500 };
                }
                if (where?.rosId === '*2' || where?.username === 'imported-card') {
                  return { id: 'c2', username: 'imported-card', profileId, origin: 'IMPORTED', price: 750 };
                }
                return null;
              }),
              update: jest.fn(async ({ data }: any) => {
                updatedPayloads.push(data);
                return {};
              }),
              updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            },
          }),
        ),
      } as any,
      { encrypt: jest.fn().mockReturnValue({ ciphertext: 'c', iv: 'i', authTag: 't' }) } as any,
      mockFactory as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await syncService.syncCardsFromRouter(tenantId, deviceId);
    expect(updatedPayloads).toHaveLength(2);
    expect(updatedPayloads[0]).not.toHaveProperty('price');
    expect(updatedPayloads[1]).not.toHaveProperty('price');
  });
});
