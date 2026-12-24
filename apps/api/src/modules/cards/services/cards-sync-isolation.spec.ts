import { Test, TestingModule } from '@nestjs/testing';
import { CardsService } from './cards.service';
import { PrismaService } from '../../../core/database/prisma.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { EncryptionService } from '../../../core/security/encryption.service';
import { CardCodeGeneratorService } from './card-code-generator.service';
import { QuotasService } from './quotas.service';
import { CardStatus, SyncStatus } from '@prisma/client';

describe('CardsService — Sync, Isolation & Write-back Verification', () => {
  let service: CardsService;
  let prisma: any;
  let mockClient: any;

  beforeEach(async () => {
    mockClient = {
      listHotspotUsers: jest.fn(),
      getHotspotUser: jest.fn(),
      createHotspotUser: jest.fn(),
      updateHotspotUser: jest.fn(),
      listActiveSessions: jest.fn().mockResolvedValue([]),
    };

    prisma = {
      mikroTikDevice: { findFirst: jest.fn() },
      hotspotProfile: { findMany: jest.fn().mockResolvedValue([]) },
      hotspotActiveSession: { findMany: jest.fn().mockResolvedValue([]) },
      card: {
        findFirst: jest.fn(),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(1),
      },
      cardBatch: { findFirst: jest.fn(), update: jest.fn() },
      $transaction: jest.fn((cb) => cb(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CardsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: MikrotikClientFactory,
          useValue: { getClient: jest.fn().mockResolvedValue(mockClient) },
        },
        {
          provide: EncryptionService,
          useValue: {
            encrypt: jest.fn((v) => ({
              passwordEncrypted: `enc:${v}`,
              iv: 'iv',
              authTag: 'tag',
            })),
            decrypt: jest.fn((v) => v.replace('enc:', '')),
            tryDecrypt: jest.fn((v) => v.replace('enc:', '')),
          },
        },
        { provide: CardCodeGeneratorService, useValue: {} },
        { provide: QuotasService, useValue: {} },
      ],
    }).compile();

    service = module.get<CardsService>(CardsService);
  });

  it('imports WinBox-created user without batchId and preserves routerProfileName & server', async () => {
    prisma.mikroTikDevice.findFirst.mockResolvedValue({
      id: 'dev-a',
      tenantId: 't-1',
      name: 'R1',
      host: '10.0.0.1',
      apiPort: 8728,
      restPort: 443,
      useSsl: false,
      username: 'admin',
      passwordEncrypted: 'enc:p',
      iv: 'iv',
      authTag: 'tag',
      rosVersion: 'V7',
    });
    mockClient.listHotspotUsers.mockResolvedValue([
      {
        id: '*99',
        name: 'winbox-user-1',
        profile: 'unmapped-prof',
        server: 'hs-srv1',
        macAddress: 'AA:BB:CC:11:22:33',
        disabled: false,
      },
    ]);
    prisma.card.findFirst.mockResolvedValue(null);

    const res = await service.syncCardsFromRouter('t-1', 'dev-a');

    expect(res.importedCount).toBe(1);
    expect(prisma.card.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          batchId: null,
          profileId: null,
          routerProfileName: 'unmapped-prof',
          server: 'hs-srv1',
          macAddress: 'AA:BB:CC:11:22:33',
          rosId: '*99',
          origin: 'IMPORTED',
          verificationStatus: 'VERIFIED',
        }),
      }),
    );
  });

  it('scopes hotspotActiveSession.findMany by deviceId in getCardById', async () => {
    prisma.card.findFirst.mockResolvedValue({
      id: 'card-1',
      tenantId: 't-1',
      deviceId: 'dev-a',
      username: 'shared-name',
      status: CardStatus.AVAILABLE,
      passwordEncrypted: 'enc:123',
      iv: 'iv',
      authTag: 'tag',
      price: 100,
      createdAt: new Date(),
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h', dataLimitBytes: null },
      batch: { id: 'b-1', batchNumber: 'B1' },
      sales: [],
    });

    await service.getCardById('t-1', 'card-1');

    expect(prisma.hotspotActiveSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: 't-1', deviceId: 'dev-a', username: 'shared-name' },
      }),
    );
  });

  it('marks card SYNC_FAILED when read-back verification returns null', async () => {
    prisma.cardBatch.findFirst.mockResolvedValue({
      id: 'b-1',
      tenantId: 't-1',
      batchNumber: 'B-1',
      status: 'PENDING',
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h' },
      cards: [
        {
          id: 'c-1',
          username: 'u-1',
          passwordEncrypted: 'enc:123',
          iv: 'iv',
          authTag: 'tag',
          status: CardStatus.AVAILABLE,
        },
      ],
    });
    mockClient.createHotspotUser.mockResolvedValue('*1');
    mockClient.getHotspotUser.mockResolvedValue(null);

    const res = await service.syncBatchToRouter('t-1', 'b-1');

    expect(res.failedCount).toBe(1);
    expect(prisma.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c-1' },
        data: expect.objectContaining({
          verificationStatus: 'SYNC_FAILED',
          syncStatus: SyncStatus.FAILED,
        }),
      }),
    );
  });

  it('marks card SYNC_FAILED when read-back server, limit-uptime, or limit-bytes-total mismatches', async () => {
    prisma.cardBatch.findFirst.mockResolvedValue({
      id: 'b-2',
      tenantId: 't-1',
      batchNumber: 'B-2',
      status: 'PENDING',
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h' },
      cards: [
        {
          id: 'c-2',
          username: 'u-2',
          server: 'hotspot1',
          timeLimit: '1h',
          dataLimitBytes: BigInt(1024),
          passwordEncrypted: 'enc:123',
          iv: 'iv',
          authTag: 'tag',
          status: CardStatus.AVAILABLE,
        },
      ],
    });
    mockClient.createHotspotUser.mockResolvedValue('*2');
    mockClient.getHotspotUser.mockResolvedValue({
      id: '*2',
      name: 'u-2',
      profile: '1h',
      server: 'wrong-server',
      limitUptime: '1h',
      limitBytesTotal: 1024,
    });

    const res = await service.syncBatchToRouter('t-1', 'b-2');

    expect(res.failedCount).toBe(1);
    expect(prisma.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c-2' },
        data: expect.objectContaining({
          verificationStatus: 'SYNC_FAILED',
          syncStatus: SyncStatus.FAILED,
        }),
      }),
    );
  });

  it('skips stale snapshot when atomic lastSyncAt guard returns count 0', async () => {
    prisma.mikroTikDevice.findFirst.mockResolvedValue({
      id: 'dev-a',
      tenantId: 't-1',
      name: 'R1',
      host: '10.0.0.1',
      apiPort: 8728,
      restPort: 443,
      useSsl: false,
      username: 'admin',
      passwordEncrypted: 'enc:p',
      iv: 'iv',
      authTag: 'tag',
      rosVersion: 'V7',
    });
    prisma.mikroTikDevice.updateMany = jest.fn().mockResolvedValue({ count: 0 });
    mockClient.listHotspotUsers.mockResolvedValue([{ id: '*1', name: 'u1' }]);

    const res = await service.syncCardsFromRouter('t-1', 'dev-a');

    expect(res.skippedStale).toBe(true);
    expect(res.importedCount).toBe(0);
    expect(prisma.card.updateMany).not.toHaveBeenCalled();
  });

  it('marks card VERIFIED when readable password matches on read-back', async () => {
    prisma.cardBatch.findFirst.mockResolvedValue({
      id: 'b-pwd-1',
      tenantId: 't-1',
      batchNumber: 'B-PWD-1',
      status: 'PENDING',
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h' },
      cards: [
        {
          id: 'c-pwd-1',
          username: 'u-pwd-1',
          passwordEncrypted: 'enc:secret123',
          iv: 'iv',
          authTag: 'tag',
          status: CardStatus.AVAILABLE,
        },
      ],
    });
    mockClient.createHotspotUser.mockResolvedValue('*10');
    mockClient.getHotspotUser.mockResolvedValue({
      id: '*10',
      name: 'u-pwd-1',
      profile: '1h',
      password: 'secret123',
    });

    const res = await service.syncBatchToRouter('t-1', 'b-pwd-1');

    expect(res.syncedCount).toBe(1);
    expect(prisma.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c-pwd-1' },
        data: expect.objectContaining({
          verificationStatus: 'VERIFIED',
          syncStatus: SyncStatus.SYNCED,
          syncError: null,
        }),
      }),
    );
  });

  it('marks card SYNC_FAILED when readable password mismatches on read-back', async () => {
    prisma.cardBatch.findFirst.mockResolvedValue({
      id: 'b-pwd-2',
      tenantId: 't-1',
      batchNumber: 'B-PWD-2',
      status: 'PENDING',
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h' },
      cards: [
        {
          id: 'c-pwd-2',
          username: 'u-pwd-2',
          passwordEncrypted: 'enc:secret123',
          iv: 'iv',
          authTag: 'tag',
          status: CardStatus.AVAILABLE,
        },
      ],
    });
    mockClient.createHotspotUser.mockResolvedValue('*11');
    mockClient.getHotspotUser.mockResolvedValue({
      id: '*11',
      name: 'u-pwd-2',
      profile: '1h',
      password: 'wrong-password',
    });

    const res = await service.syncBatchToRouter('t-1', 'b-pwd-2');

    expect(res.failedCount).toBe(1);
    expect(prisma.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c-pwd-2' },
        data: expect.objectContaining({
          verificationStatus: 'SYNC_FAILED',
          syncStatus: SyncStatus.FAILED,
        }),
      }),
    );
  });

  it('marks card UNVERIFIED (not VERIFIED) when password is unreadable on read-back', async () => {
    prisma.cardBatch.findFirst.mockResolvedValue({
      id: 'b-pwd-3',
      tenantId: 't-1',
      batchNumber: 'B-PWD-3',
      status: 'PENDING',
      device: {
        id: 'dev-a',
        name: 'R1',
        host: '10.0.0.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'enc:p',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: 'V7',
        isOnline: true,
      },
      profile: { id: 'p-1', name: '1h' },
      cards: [
        {
          id: 'c-pwd-3',
          username: 'u-pwd-3',
          passwordEncrypted: 'enc:secret123',
          iv: 'iv',
          authTag: 'tag',
          status: CardStatus.AVAILABLE,
        },
      ],
    });
    mockClient.createHotspotUser.mockResolvedValue('*12');
    mockClient.getHotspotUser.mockResolvedValue({
      id: '*12',
      name: 'u-pwd-3',
      profile: '1h',
    });

    const res = await service.syncBatchToRouter('t-1', 'b-pwd-3');

    expect(res.syncedCount).toBe(1);
    expect(prisma.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c-pwd-3' },
        data: expect.objectContaining({
          verificationStatus: 'UNVERIFIED',
          syncStatus: SyncStatus.SYNCED,
        }),
      }),
    );
  });
});
