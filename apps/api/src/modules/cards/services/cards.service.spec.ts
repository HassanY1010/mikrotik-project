import { Test, TestingModule } from '@nestjs/testing';
import { CardsService } from './cards.service';
import { PrismaService } from '../../../core/database/prisma.service';
import { EncryptionService } from '../../../core/security/encryption.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { CardCodeGeneratorService } from './card-code-generator.service';
import { QuotasService } from './quotas.service';
import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { CardStatus, CardBatchStatus, RouterOsVersion, SyncStatus, PrintJobStatus } from '@prisma/client';
import { OperationExecutionStatus } from '../../../core/mikrotik/interfaces/mikrotik-operation.interface';

describe('CardsService', () => {
  let service: CardsService;
  let prisma: any;
  let encryptionService: any;
  let mikrotikClientFactory: any;
  let codeGenerator: any;
  let mockClient: any;

  const mockTenantId = 'tenant-uuid-1';
  const mockUserId = 'user-uuid-1';
  const mockDeviceId = 'device-uuid-1';
  const mockDevice = {
    id: mockDeviceId,
    name: 'Main Router',
    host: '192.168.88.1',
    apiPort: 8728,
    restPort: 443,
    useSsl: false,
    username: 'admin',
    passwordEncrypted: 'enc',
    iv: 'iv',
    authTag: 'tag',
    rosVersion: 'V7',
    isOnline: true,
  };
  const mockProfileId = 'profile-uuid-1';
  const mockBatchId = 'batch-uuid-1';

  beforeEach(async () => {
    const createdUsers: any[] = [];
    mockClient = {
      createHotspotUser: jest.fn().mockImplementation(async (payload) => {
        const item = {
          id: `*${createdUsers.length + 1}`,
          name: payload.name,
          profile: payload.profile,
          comment: payload.comment,
          limitUptime: payload.limitUptime,
          limitBytesTotal: payload.limitBytesTotal,
          disabled: Boolean(payload.disabled),
        };
        createdUsers.push(item);
        return item.id;
      }),
      getHotspotUser: jest.fn().mockImplementation(async (name) => {
        return createdUsers.find((u) => u.name === name) || null;
      }),
      disableHotspotUser: jest.fn().mockResolvedValue(undefined),
      enableHotspotUser: jest.fn().mockResolvedValue(undefined),
      deleteHotspotUser: jest.fn().mockResolvedValue(undefined),
      removeActiveSession: jest.fn().mockResolvedValue(undefined),
      listActiveSessions: jest.fn().mockResolvedValue([]),
      listHotspotUsers: jest.fn().mockImplementation(async () => createdUsers),
    };

    prisma = {
      mikroTikDevice: {
        findFirst: jest.fn(),
      },
      hotspotProfile: {
        findFirst: jest.fn(),
      },
      cardBatch: {
        create: jest.fn(),
        update: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
      },
      card: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        createMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn(),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      hotspotActiveSession: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      cardTemplate: {
        findFirst: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: mockUserId, role: { name: 'OWNER' } }),
      },
      printJob: {
        create: jest.fn(),
      },
      $transaction: jest.fn((cb) => (typeof cb === 'function' ? cb(prisma) : Promise.all(cb))),
    };

    encryptionService = {
      encrypt: jest.fn().mockReturnValue({
        ciphertext: 'cipher_hex',
        iv: 'iv_hex',
        authTag: 'tag_hex',
      }),
      decrypt: jest.fn().mockReturnValue('plain_secret'),
      tryDecrypt: jest.fn().mockReturnValue('plain_secret'),
    };

    mikrotikClientFactory = {
      getClient: jest.fn().mockResolvedValue(mockClient),
    };

    codeGenerator = {
      generateBatchNumber: jest.fn().mockReturnValue('B-261003-ABCD'),
      generateBatchCodes: jest.fn().mockReturnValue(['10010001', '10010002']),
      generatePin: jest.fn().mockReturnValue('1234'),
      generateSerialNumber: jest.fn((batch, i) => `${batch}-000${i}`),
    };

    const mockQuotaDetails = {
      subscriptionId: 'sub-uuid-1',
      planId: 'plan-uuid-1',
      planName: 'PRO',
      planNameAr: 'احترافي',
      status: 'ACTIVE',
      cycleStart: new Date('2026-10-01'),
      cycleEnd: new Date('2026-11-01'),
      expiresAt: new Date('2027-10-01'),
      isUnlimited: false,
      cardLimit: 50000,
      usedCards: 100,
      remainingCards: 49900,
    };

    const mockQuotasService = {
      checkAndLockQuota: jest.fn().mockResolvedValue(mockQuotaDetails),
      getTenantQuota: jest.fn().mockResolvedValue(mockQuotaDetails),
    };

    prisma.$transaction = jest.fn(async (cb) => {
      return cb(prisma);
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CardsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: encryptionService },
        { provide: MikrotikClientFactory, useValue: mikrotikClientFactory },
        { provide: CardCodeGeneratorService, useValue: codeGenerator },
        { provide: QuotasService, useValue: mockQuotasService },
      ],
    }).compile();

    service = module.get<CardsService>(CardsService);
  });

  describe('createBatch', () => {
    it('should throw NotFoundException if device does not exist for tenant', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue(null);

      await expect(
        service.createBatch(mockTenantId, mockUserId, {
          deviceId: mockDeviceId,
          profileId: mockProfileId,
          totalCards: 2,
          price: 500,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException if profile does not exist on device', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({ id: mockDeviceId });
      prisma.hotspotProfile.findFirst.mockResolvedValue(null);

      await expect(
        service.createBatch(mockTenantId, mockUserId, {
          deviceId: mockDeviceId,
          profileId: mockProfileId,
          totalCards: 2,
          price: 500,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should create batch, insert cards with encrypted credentials, and provision on router', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({
        id: mockDeviceId,
        name: 'Core Router',
        host: '192.168.88.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'pw',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: RouterOsVersion.V7,
        isOnline: true,
      });

      prisma.hotspotProfile.findFirst.mockResolvedValue({
        id: mockProfileId,
        name: '1hour-unlimited',
        sessionTimeout: '1h',
      });

      prisma.cardBatch.create.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        status: CardBatchStatus.PROCESSING,
      });

      prisma.card.findMany.mockResolvedValue([]);
      prisma.card.createMany.mockResolvedValue({ count: 2 });

      prisma.cardBatch.update.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        status: CardBatchStatus.COMPLETED,
        createdAt: new Date(),
        device: { name: 'Core Router' },
        profile: { name: '1hour-unlimited' },
      });

      prisma.cardBatch.findUnique.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        status: CardBatchStatus.COMPLETED,
        createdAt: new Date(),
        device: { name: 'Core Router' },
        profile: { name: '1hour-unlimited' },
      });

      const result = await service.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        price: 500,
        syncToRouter: true,
      });

      expect(prisma.card.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({
            username: '10010001',
            passwordEncrypted: 'cipher_hex',
            serialNumber: 'B-261003-ABCD-0001',
          }),
        ]),
      });

      expect(mockClient.createHotspotUser).toHaveBeenCalledTimes(2);
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: {
          batchId: mockBatchId,
          username: { in: ['10010001', '10010002'] },
        },
        data: {
          syncStatus: SyncStatus.SYNCED,
          syncError: null,
        },
      });

      expect(result.batch.status).toBe(CardBatchStatus.COMPLETED);
      expect(result.batch.syncedToRouter).toBe(true);
    });

    it('should throw NotFoundException if templateId is specified but template does not exist', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({ id: mockDeviceId });
      prisma.hotspotProfile.findFirst.mockResolvedValue({ id: mockProfileId });
      prisma.cardTemplate.findFirst.mockResolvedValue(null);

      await expect(
        service.createBatch(mockTenantId, mockUserId, {
          deviceId: mockDeviceId,
          profileId: mockProfileId,
          totalCards: 2,
          price: 500,
          templateId: 'non-existent-template-id',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should gracefully handle client-side/imported templateId without querying DB or failing', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({ id: mockDeviceId });
      prisma.hotspotProfile.findFirst.mockResolvedValue({ id: mockProfileId });
      prisma.cardBatch.create.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        status: CardBatchStatus.PROCESSING,
      });
      prisma.card.findMany.mockResolvedValue([]);
      prisma.card.createMany.mockResolvedValue({ count: 2 });
      prisma.cardBatch.findUnique.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        status: CardBatchStatus.COMPLETED,
        createdAt: new Date(),
        device: { name: 'Core Router' },
        profile: { name: '1hour-unlimited' },
      });

      const result = await service.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        price: 500,
        templateId: 'media-1793045018436',
        syncToRouter: false,
      });

      expect(prisma.cardTemplate.findFirst).not.toHaveBeenCalled();
      expect(result.batch).toBeDefined();
    });

    it('should link matchedTemplate and create PrintJob record when valid templateId is provided', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({
        id: mockDeviceId,
        name: 'Core Router',
        host: '192.168.88.1',
        apiPort: 8728,
        restPort: 443,
        useSsl: false,
        username: 'admin',
        passwordEncrypted: 'pw',
        iv: 'iv',
        authTag: 'tag',
        rosVersion: RouterOsVersion.V7,
        isOnline: true,
      });

      prisma.hotspotProfile.findFirst.mockResolvedValue({
        id: mockProfileId,
        name: '1hour-unlimited',
        sessionTimeout: '1h',
      });

      prisma.cardTemplate.findFirst.mockResolvedValue({
        id: 'tpl-custom-1',
        name: 'قالب كرت مخصص',
        themePreset: 'TURQUOISE',
        widthMm: 85,
      });

      prisma.card.findMany.mockResolvedValue([]);
      prisma.card.createMany.mockResolvedValue({ count: 2 });

      prisma.cardBatch.create.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        themePreset: 'TURQUOISE',
        createdAt: new Date(),
      });

      prisma.cardBatch.findUnique.mockResolvedValue({
        id: mockBatchId,
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        status: CardBatchStatus.COMPLETED,
        themePreset: 'TURQUOISE',
        createdAt: new Date(),
        device: { name: 'Core Router' },
        profile: { name: '1hour-unlimited' },
      });

      const result = await service.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        price: 500,
        templateId: 'tpl-custom-1',
      });

      expect(prisma.printJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: mockTenantId,
          templateId: 'tpl-custom-1',
          cardBatchId: mockBatchId,
          printerType: 'A4_SHEET',
          status: PrintJobStatus.PENDING,
          totalCards: 2,
        }),
      });
      expect(result.batch.templateId).toBe('tpl-custom-1');
      expect(result.batch.templateName).toBe('قالب كرت مخصص');
      expect(result.batch.themePreset).toBe('TURQUOISE');
    });
  });

  describe('updateCardStatus', () => {
    it('should throw BadRequestException on illegal status transition', async () => {
      prisma.card.findFirst.mockResolvedValue({
        id: 'card-1',
        status: CardStatus.AVAILABLE,
        device: { id: mockDeviceId },
      });

      // AVAILABLE -> EXPIRED is illegal (must be SOLD then ACTIVE first)
      await expect(
        service.updateCardStatus(mockTenantId, 'card-1', {
          status: CardStatus.EXPIRED,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should allow legal transition from AVAILABLE to DISABLED and command router', async () => {
      prisma.card.findFirst.mockResolvedValue({
        id: 'card-1',
        username: '10010001',
        status: CardStatus.AVAILABLE,
        device: {
          id: mockDeviceId,
          name: 'Core Router',
          host: '192.168.88.1',
          apiPort: 8728,
          useSsl: false,
          username: 'admin',
          passwordEncrypted: 'pw',
          iv: 'iv',
          authTag: 'tag',
          rosVersion: RouterOsVersion.V7,
          isOnline: true,
        },
      });

      prisma.card.update.mockResolvedValue({
        id: 'card-1',
        batchId: mockBatchId,
        serialNumber: 'SN-0001',
        username: '10010001',
        pinCode: '1234',
        price: '500',
        status: CardStatus.DISABLED,
        validityDays: null,
        timeLimit: '1h',
        dataLimitBytes: null,
        syncStatus: SyncStatus.SYNCED,
        soldAt: null,
        activatedAt: null,
        expiresAt: null,
        createdAt: new Date(),
      });

      const res = await service.updateCardStatus(mockTenantId, 'card-1', {
        status: CardStatus.DISABLED,
      });

      expect(mockClient.disableHotspotUser).toHaveBeenCalledWith('10010001');
      expect(res.status).toBe(CardStatus.DISABLED);
    });
  });

  describe('bulkDeleteCards and deleteSingleCard', () => {
    const mockDevice = {
      id: mockDeviceId,
      name: 'Main MikroTik',
      host: '192.168.88.1',
      apiPort: 8728,
      restPort: 443,
      useSsl: false,
      username: 'admin',
      passwordEncrypted: 'cipher',
      iv: 'iv',
      authTag: 'tag',
      rosVersion: 'V7',
    };

    beforeEach(() => {
      mockClient.getHotspotUser = undefined;
    });

    it('should bulk delete unsold cards from DB and delete users from MikroTik router', async () => {
      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-1',
          username: 'user001',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
        {
          id: 'card-2',
          username: 'user002',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-1', 'card-2'],
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(2);
      expect(result.skippedCount).toBe(0);
      expect(result.mikrotikRemovedCount).toBe(2);
      expect(mockClient.deleteHotspotUser).toHaveBeenCalledWith('user001');
      expect(mockClient.deleteHotspotUser).toHaveBeenCalledWith('user002');
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: {
          tenantId: mockTenantId,
          id: { in: ['card-1', 'card-2'] },
        },
      });
    });

    it('should skip sold cards to preserve audit and financial records', async () => {
      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-sold',
          username: 'userSold',
          status: CardStatus.SOLD,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [{ id: 'sale-1', invoiceNumber: 'INV-101' }],
        },
        {
          id: 'card-available',
          username: 'userAvail',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-sold', 'card-available'],
      });

      expect(result.deletedCount).toBe(1);
      expect(result.skippedCount).toBe(1);
      expect(result.details.skipped[0].id).toBe('card-sold');
      expect(result.details.deletedIds).toEqual(['card-available']);
      expect(mockClient.deleteHotspotUser).toHaveBeenCalledWith('userAvail');
      expect(mockClient.deleteHotspotUser).not.toHaveBeenCalledWith('userSold');
    });

    it('should NOT delete card from DB when router is offline, preserving record with DISABLED and PENDING_ROUTER_DELETION', async () => {
      mikrotikClientFactory.getClient.mockRejectedValueOnce(new Error('Connection timed out'));

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-offline',
          username: 'userOffline',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-offline'],
      });

      // Crucial: operation is NOT marked fully successful when router deletion fails
      expect(result.success).toBe(false);
      expect(result.deletedCount).toBe(0);
      expect(result.pendingCount).toBe(1);
      expect(result.mikrotikPendingCount).toBe(1);
      expect(result.mikrotikRemovedCount).toBe(0);
      // Hard delete MUST NOT be called on DB
      expect(prisma.card.deleteMany).not.toHaveBeenCalled();
      // Record must be preserved as DISABLED with PENDING_ROUTER_DELETION in DB
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: {
          tenantId: mockTenantId,
          id: { in: ['card-offline'] },
        },
        data: expect.objectContaining({
          status: CardStatus.DISABLED,
          syncStatus: SyncStatus.FAILED,
          syncError: expect.stringContaining('PENDING_ROUTER_DELETION'),
        }),
      });
    });

    it('should handle partial failure when one card succeeds on router and another fails', async () => {
      mockClient.deleteHotspotUser
        .mockResolvedValueOnce(undefined) // first succeeds
        .mockRejectedValueOnce(new Error('Router internal error')); // second fails

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-ok',
          username: 'userOk',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
        {
          id: 'card-fail',
          username: 'userFail',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-ok', 'card-fail'],
      });

      expect(result.success).toBe(false); // Not fully successful because of partial router failure
      expect(result.deletedCount).toBe(1);
      expect(result.pendingCount).toBe(1);
      expect(result.mikrotikRemovedCount).toBe(1);
      expect(result.mikrotikPendingCount).toBe(1);
      expect(result.details.deletedIds).toEqual(['card-ok']);
      expect(result.details.pendingIds).toEqual(['card-fail']);
      // card-ok is deleted from DB
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-ok'] } },
      });
      // card-fail is kept in DB as DISABLED
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-fail'] } },
        data: expect.objectContaining({
          status: CardStatus.DISABLED,
          syncError: expect.stringContaining('PENDING_ROUTER_DELETION'),
        }),
      });
    });

    it('should retry pending deletions and permanently clean up cards once router is reachable', async () => {
      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-pending-1',
          username: 'userPending1',
          status: CardStatus.DISABLED,
          deviceId: mockDeviceId,
          device: mockDevice,
          syncError: 'PENDING_ROUTER_DELETION: timeout',
        },
      ]);

      const retryRes = await service.retryPendingDeletions(mockTenantId, mockDeviceId);

      expect(retryRes.processedCount).toBe(1);
      expect(retryRes.cleanedCount).toBe(1);
      expect(retryRes.stillPendingCount).toBe(0);
      expect(mockClient.deleteHotspotUser).toHaveBeenCalledWith('userPending1');
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-pending-1'] } },
      });
    });

    it('should report cards not found or belonging to another tenant', async () => {
      prisma.card.findMany.mockResolvedValue([]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['alien-card-999'],
      });

      expect(result.deletedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(result.details.failed[0].id).toBe('alien-card-999');
    });

    it('should NOT delete card from DB if router returns 403 Forbidden or permission error, categorizing as pending', async () => {
      mockClient.deleteHotspotUser.mockRejectedValueOnce(
        new Error('MikroTik REST error (403 Forbidden): not enough permissions'),
      );

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-perm-err',
          username: 'userPermErr',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-perm-err'],
      });

      expect(result.success).toBe(false);
      expect(result.deletedCount).toBe(0);
      expect(result.pendingCount).toBe(1);
      expect(result.mikrotikPendingCount).toBe(1);
      // Hard delete MUST NOT be called
      expect(prisma.card.deleteMany).not.toHaveBeenCalled();
      // Must be preserved in DB as DISABLED
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-perm-err'] } },
        data: expect.objectContaining({
          status: CardStatus.DISABLED,
          syncError: expect.stringContaining('PENDING_ROUTER_DELETION'),
        }),
      });
    });

    it('should safely hard-delete card from DB if router returns true 404 / no such item (user already gone from router)', async () => {
      mockClient.deleteHotspotUser.mockRejectedValueOnce(
        new Error('MikroTik REST error (404 Not Found): no such item'),
      );

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-404',
          username: 'user404',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-404'],
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(1);
      expect(result.pendingCount).toBe(0);
      expect(result.mikrotikRemovedCount).toBe(1);
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-404'] } },
      });
    });

    it('should reject concurrent deletion attempts on the same card IDs with ConflictException', async () => {
      let resolveFirstFind: any;
      const firstFindPromise = new Promise((resolve) => {
        resolveFirstFind = resolve;
      });

      prisma.card.findMany.mockImplementationOnce(() => firstFindPromise);

      const firstCall = service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-concurrent-1'],
      });

      // Second call while first call is in-flight with same cardId
      await expect(
        service.bulkDeleteCards(mockTenantId, {
          cardIds: ['card-concurrent-1'],
        }),
      ).rejects.toThrow(ConflictException);

      // Clean up first call
      resolveFirstFind([
        {
          id: 'card-concurrent-1',
          username: 'userConcurrent1',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);
      await firstCall;
    });

    it('should reject concurrent retryPendingDeletions for the same tenant with ConflictException', async () => {
      let resolveFirstFind: any;
      const firstFindPromise = new Promise((resolve) => {
        resolveFirstFind = resolve;
      });

      prisma.card.findMany.mockImplementationOnce(() => firstFindPromise);

      const firstRetry = service.retryPendingDeletions(mockTenantId);

      await expect(service.retryPendingDeletions(mockTenantId)).rejects.toThrow(ConflictException);

      resolveFirstFind([]);
      await firstRetry;
    });

    it('should handle repeated idempotent deletion requests gracefully without side-effects', async () => {
      // First call deletes card
      prisma.card.findMany.mockResolvedValueOnce([
        {
          id: 'card-idemp',
          username: 'userIdemp',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const res1 = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-idemp'],
      });
      expect(res1.deletedCount).toBe(1);

      // Second call with same card ID after DB deletion returns failedCount: 1 with clear explanation
      prisma.card.findMany.mockResolvedValueOnce([]);
      const res2 = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-idemp'],
      });
      expect(res2.deletedCount).toBe(0);
      expect(res2.failedCount).toBe(1);
      expect(res2.details.failed[0].id).toBe('card-idemp');
    });

    it('should reject generic proxy/gateway 404 HTML errors from being treated as user absence', async () => {
      mockClient.deleteHotspotUser.mockRejectedValueOnce(
        new Error('MikroTik REST error (404 Not Found): <html><head><title>404 Not Found</title></head><body>nginx</body></html>'),
      );

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-proxy-404',
          username: 'userProxy404',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-proxy-404'],
      });

      expect(result.success).toBe(false);
      expect(result.deletedCount).toBe(0);
      expect(result.pendingCount).toBe(1);
      expect(prisma.card.deleteMany).not.toHaveBeenCalled();
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-proxy-404'] } },
        data: expect.objectContaining({
          status: CardStatus.DISABLED,
          syncError: expect.stringContaining('PENDING_ROUTER_DELETION'),
        }),
      });
    });

    it('should recognize RouterOS Socket API trap "!trap =message=no such item" as HotSpot user absence', async () => {
      mockClient.deleteHotspotUser.mockRejectedValueOnce(
        new Error('MikroTik API error: !trap =category=2 =message=no such item'),
      );

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-socket-trap',
          username: 'userSocketTrap',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-socket-trap'],
      });

      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(1);
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-socket-trap'] } },
      });
    });

    it('should recover gracefully and reconcile DB with reality if backend crashes after router deletion but before DB update', async () => {
      // Step 1: Simulated previous run removed user from router, but backend died before PostgreSQL update.
      // Step 2: Backend rebooted, recovery / repeat bulk delete is called on the card.
      // Router now reports user is gone ('no such item').
      mockClient.deleteHotspotUser.mockRejectedValueOnce(
        new Error('MikroTik REST error (404 Not Found): {"detail":"no such item"}'),
      );

      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-reboot-reconcile',
          username: 'userReconciled',
          status: CardStatus.DISABLED,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const result = await service.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-reboot-reconcile'],
      });

      // System recognizes user was already deleted from router and completes DB cleanup
      expect(result.success).toBe(true);
      expect(result.deletedCount).toBe(1);
      expect(result.pendingCount).toBe(0);
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-reboot-reconcile'] } },
      });
    });

    it('should delete a single card and return success message', async () => {
      prisma.card.findMany.mockResolvedValue([
        {
          id: 'card-single',
          username: 'singleUser',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      const res = await service.deleteSingleCard(mockTenantId, 'card-single');
      expect(res.success).toBe(true);
      expect(res.mikrotikRemoved).toBe(true);
    });
  });

  describe('getCardById', () => {
    it('should throw NotFoundException if card does not exist', async () => {
      prisma.card.findFirst.mockResolvedValueOnce(null);
      await expect(service.getCardById(mockTenantId, 'non-existent')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should return enriched card details for a new unactivated card', async () => {
      const mockCard = {
        id: 'card-101',
        tenantId: mockTenantId,
        batchId: 'batch-1',
        deviceId: mockDeviceId,
        profileId: 'prof-1',
        username: 'user101',
        passwordEncrypted: 'enc_pw',
        iv: 'iv_val',
        authTag: 'tag_val',
        pinCode: '1234',
        serialNumber: 'SN-101',
        price: 50,
        status: CardStatus.AVAILABLE,
        validityDays: 7,
        timeLimit: '2h',
        dataLimitBytes: BigInt(500 * 1024 * 1024),
        syncStatus: SyncStatus.SYNCED,
        soldAt: null,
        activatedAt: null,
        expiresAt: null,
        createdAt: new Date(),
        batch: { batchNumber: 'BATCH-001' },
        device: { ...mockDevice, isOnline: false },
        profile: {
          id: 'prof-1',
          name: '1Hour-500MB',
          rateLimit: '2M/4M',
          sessionTimeout: '1h',
          dataLimitBytes: BigInt(1024 * 1024 * 1024),
        },
        sales: [],
      };

      prisma.card.findFirst.mockResolvedValueOnce(mockCard);
      encryptionService.tryDecrypt.mockReturnValueOnce('plain_pass');

      const res = await service.getCardById(mockTenantId, 'card-101');

      expect(res.id).toBe('card-101');
      expect(res.lifecycleStatus).toBe('NEW');
      expect(res.uploadSpeedLimit).toBe('2 Mbps');
      expect(res.downloadSpeedLimit).toBe('4 Mbps');
      expect(res.dataLimitBytes).toBe(500 * 1024 * 1024);
      expect(res.effectiveDataLimitBytes).toBe(500 * 1024 * 1024); // Card overrides profile
      expect(res.isCustomQuota).toBe(true);
      expect(res.hasLiveAccounting).toBe(false); // Router is offline
      expect(res.consumedBytes).toBeNull(); // No false zero!
    });

    it('should query live router and reconcile consumption for an online active card', async () => {
      const pastDate = new Date(Date.now() - 3600 * 1000);
      const futureDate = new Date(Date.now() + 86400 * 1000 * 6);
      const mockCard = {
        id: 'card-102',
        tenantId: mockTenantId,
        batchId: 'batch-1',
        deviceId: mockDeviceId,
        profileId: 'prof-1',
        username: 'activeUser',
        passwordEncrypted: 'enc_pw',
        iv: 'iv_val',
        authTag: 'tag_val',
        pinCode: null,
        serialNumber: 'SN-102',
        price: 100,
        status: CardStatus.ACTIVE,
        validityDays: 7,
        timeLimit: '24h',
        dataLimitBytes: BigInt(1000 * 1024 * 1024),
        syncStatus: SyncStatus.SYNCED,
        soldAt: pastDate,
        activatedAt: pastDate,
        expiresAt: futureDate,
        createdAt: pastDate,
        batch: { batchNumber: 'BATCH-001' },
        device: { ...mockDevice, isOnline: true },
        profile: {
          id: 'prof-1',
          name: '7Days-1GB',
          rateLimit: '1M/2M',
          sessionTimeout: '24h',
          dataLimitBytes: BigInt(1000 * 1024 * 1024),
        },
        sales: [],
      };

      prisma.card.findFirst.mockResolvedValueOnce(mockCard);
      encryptionService.tryDecrypt.mockReturnValueOnce('user_pass');

      // Mock router live data: user active session + cumulative closed sessions
      mockClient.listActiveSessions.mockResolvedValueOnce([
        {
          id: '*1',
          user: 'activeUser',
          address: '192.168.88.20',
          macAddress: 'AA:BB:CC:DD:EE:FF',
          uptime: '15m',
          sessionTimeLeft: '23h45m',
          bytesIn: 10 * 1024 * 1024,
          bytesOut: 40 * 1024 * 1024, // 50MB current active
        },
      ]);
      mockClient.listHotspotUsers.mockResolvedValueOnce([
        {
          id: '*u1',
          name: 'activeUser',
          bytesIn: 50 * 1024 * 1024,
          bytesOut: 100 * 1024 * 1024, // 150MB previous closed sessions
          limitBytesTotal: 1000 * 1024 * 1024,
        },
      ]);

      const res = await service.getCardById(mockTenantId, 'card-102');

      expect(res.lifecycleStatus).toBe('USED');
      expect(res.isOnline).toBe(true);
      expect(res.hasLiveAccounting).toBe(true);
      // Total consumed = 150MB (closed) + 50MB (active) = 200MB
      expect(res.consumedBytes).toBe(200 * 1024 * 1024);
      expect(res.remainingBytes).toBe(800 * 1024 * 1024);
      expect(res.consumptionPercentage).toBe(20);
      expect(res.sessionUptime).toBe('15 د');
    });

    it('should mark card as EXPIRED if expiresAt is in the past', async () => {
      const pastDate = new Date(Date.now() - 3600 * 1000);
      const mockCard = {
        id: 'card-103',
        tenantId: mockTenantId,
        username: 'expiredUser',
        passwordEncrypted: 'enc_pw',
        iv: 'iv_val',
        authTag: 'tag_val',
        serialNumber: 'SN-103',
        price: 50,
        status: CardStatus.ACTIVE,
        expiresAt: pastDate,
        createdAt: pastDate,
        device: { ...mockDevice, isOnline: false },
        profile: { id: 'p1', name: 'p', rateLimit: null },
        sales: [],
      };
      prisma.card.findFirst.mockResolvedValueOnce(mockCard);
      encryptionService.tryDecrypt.mockReturnValueOnce('pw');

      const res = await service.getCardById(mockTenantId, 'card-103');
      expect(res.lifecycleStatus).toBe('EXPIRED');
    });

    it('should reconcile usage from DB hotspotActiveSession if router counters were reset to 0 after reboot', async () => {
      const pastDate = new Date(Date.now() - 3600 * 1000);
      const mockCard = {
        id: 'card-reset',
        tenantId: mockTenantId,
        username: 'resetUser',
        passwordEncrypted: 'enc_pw',
        iv: 'iv_val',
        authTag: 'tag_val',
        pinCode: null,
        serialNumber: 'SN-RESET',
        price: 100,
        status: CardStatus.ACTIVE,
        validityDays: 7,
        dataLimitBytes: BigInt(500 * 1024 * 1024),
        syncStatus: SyncStatus.SYNCED,
        soldAt: pastDate,
        activatedAt: pastDate,
        expiresAt: new Date(Date.now() + 86400 * 1000),
        createdAt: pastDate,
        batch: { batchNumber: 'BATCH-001' },
        device: { ...mockDevice, isOnline: true },
        profile: {
          id: 'prof-1',
          name: 'ResetProfile',
          dataLimitBytes: BigInt(500 * 1024 * 1024),
        },
        sales: [],
      };

      prisma.card.findFirst.mockResolvedValueOnce(mockCard);
      encryptionService.tryDecrypt.mockReturnValueOnce('pw');

      // Router rebooted: active session has 10MB, but /ip/hotspot/user counters are 0!
      mockClient.listActiveSessions.mockResolvedValueOnce([
        {
          id: '*1',
          user: 'resetUser',
          bytesIn: 4 * 1024 * 1024,
          bytesOut: 6 * 1024 * 1024, // 10MB
        },
      ]);
      mockClient.listHotspotUsers.mockResolvedValueOnce([
        {
          id: '*u1',
          name: 'resetUser',
          bytesIn: 0,
          bytesOut: 0, // Reset to 0 by reboot
        },
      ]);

      // DB has historical sessions: 90MB closed
      prisma.hotspotActiveSession.findMany.mockResolvedValueOnce([
        { bytesIn: BigInt(40 * 1024 * 1024), bytesOut: BigInt(50 * 1024 * 1024) },
      ]);

      const res = await service.getCardById(mockTenantId, 'card-reset');

      // Total consumed must be 90MB (DB historical) + 10MB (live session) = 100MB
      expect(res.consumedBytes).toBe(100 * 1024 * 1024);
      expect(res.remainingBytes).toBe(400 * 1024 * 1024);
    });
  });

  describe('bulkActivateCards', () => {
    it('should throw BadRequestException if cardIds is empty', async () => {
      await expect(service.bulkActivateCards(mockTenantId, { cardIds: [] })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should activate a disabled card by enabling on router and updating DB', async () => {
      const card = {
        id: 'card-disabled',
        username: 'userDisabled',
        status: CardStatus.DISABLED,
        syncStatus: SyncStatus.SYNCED,
        soldAt: null,
        activatedAt: null,
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([card]);
      prisma.card.updateMany.mockResolvedValueOnce({ count: 1 });

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-disabled'],
      });

      expect(res.success).toBe(true);
      expect(res.activatedCount).toBe(1);
      expect(res.failedCount).toBe(0);
      expect(mockClient.enableHotspotUser).toHaveBeenCalledWith('userDisabled');
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { id: 'card-disabled', tenantId: mockTenantId, status: CardStatus.DISABLED },
        data: { status: CardStatus.AVAILABLE, syncStatus: SyncStatus.SYNCED, syncError: null },
      });
    });

    it('should transition a disabled sold card back to SOLD (never to ACTIVE if not yet activated by end user)', async () => {
      const card = {
        id: 'card-sold-disabled',
        username: 'userSoldDisabled',
        status: CardStatus.DISABLED,
        syncStatus: SyncStatus.SYNCED,
        soldAt: new Date(),
        activatedAt: null, // NOT YET USED OR ACTIVATED BY SUBSCRIBER
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([card]);
      prisma.card.updateMany.mockResolvedValueOnce({ count: 1 });

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-sold-disabled'],
      });

      expect(res.success).toBe(true);
      expect(res.activatedCount).toBe(1);
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { id: 'card-sold-disabled', tenantId: mockTenantId, status: CardStatus.DISABLED },
        data: { status: CardStatus.SOLD, syncStatus: SyncStatus.SYNCED, syncError: null }, // Strictly SOLD, never ACTIVE!
      });
      expect(res.details.activated[0].status).toBe(CardStatus.SOLD);
    });

    it('should reject concurrent activation attempts on the same card with CARDS_LOCKED ConflictException', async () => {
      (service as any).activeCardLocks.add('card-locked-1');

      try {
        await expect(
          service.bulkActivateCards(mockTenantId, {
            cardIds: ['card-locked-1'],
          }),
        ).rejects.toThrow(ConflictException);
      } finally {
        (service as any).activeCardLocks.delete('card-locked-1');
      }
    });

    it('should handle repeated activation requests idempotently without duplicating router users', async () => {
      const alreadyActiveCard = {
        id: 'card-already-synced',
        username: 'userAlreadyActive',
        status: CardStatus.AVAILABLE,
        syncStatus: SyncStatus.SYNCED,
        soldAt: null,
        activatedAt: null,
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([alreadyActiveCard]);

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-already-synced'],
      });

      expect(res.success).toBe(true);
      expect(res.activatedCount).toBe(0);
      expect(res.alreadyActiveCount).toBe(1);
      expect(mockClient.createHotspotUser).not.toHaveBeenCalled();
      expect(res.details.alreadyActive[0].username).toBe('userAlreadyActive');
    });

    it('should reject activation of expired cards with clear reason', async () => {
      const expiredCard = {
        id: 'card-expired',
        username: 'userExpired',
        status: CardStatus.EXPIRED,
        expiresAt: new Date(Date.now() - 1000),
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([expiredCard]);

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-expired'],
      });

      expect(res.success).toBe(false);
      expect(res.activatedCount).toBe(0);
      expect(res.failedCount).toBe(1);
      expect(res.details.failed[0].reason).toContain('لا يمكن تفعيل كرت منتهي الصلاحية');
    });

    it('should handle offline router gracefully and report OFFLINE reason', async () => {
      const card = {
        id: 'card-off',
        username: 'userOff',
        status: CardStatus.DISABLED,
        syncStatus: SyncStatus.SYNCED,
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: false }, // OFFLINE!
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([card]);

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-off'],
      });

      expect(res.success).toBe(false);
      expect(res.failedCount).toBe(1);
      expect(res.details.failed[0].reason).toContain('OFFLINE');
    });

    it('should provision unsynced cards on router and mark SYNCED', async () => {
      const unsyncedCard = {
        id: 'card-unsynced',
        username: 'userUnsynced',
        passwordEncrypted: 'enc',
        iv: 'iv',
        authTag: 'tag',
        status: CardStatus.AVAILABLE,
        syncStatus: SyncStatus.PENDING,
        timeLimit: '2h',
        dataLimitBytes: BigInt(500 * 1024 * 1024),
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'Profile1' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([unsyncedCard]);
      encryptionService.decrypt.mockReturnValueOnce('decrypted_password');
      mockClient.createHotspotUser.mockResolvedValueOnce('userUnsynced');
      prisma.card.update.mockResolvedValueOnce({ ...unsyncedCard, syncStatus: SyncStatus.SYNCED });

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-unsynced'],
      });

      expect(res.success).toBe(true);
      expect(res.activatedCount).toBe(1);
      expect(mockClient.createHotspotUser).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'userUnsynced',
          password: 'decrypted_password',
          profile: 'Profile1',
        }),
      );
      expect(prisma.card.update).toHaveBeenCalledWith({
        where: { id: 'card-unsynced' },
        data: expect.objectContaining({ syncStatus: SyncStatus.SYNCED }),
      });
    });

    it('should rollback router state by disabling user if DB update fails after router command succeeds', async () => {
      const card = {
        id: 'card-rollback',
        username: 'userRollback',
        status: CardStatus.DISABLED,
        syncStatus: SyncStatus.SYNCED,
        soldAt: null,
        activatedAt: null,
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'def' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([card]);
      mockClient.enableHotspotUser.mockResolvedValueOnce(undefined);
      // Simulate database failure during status update
      prisma.card.updateMany.mockRejectedValueOnce(new Error('DB Connection Timeout'));

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-rollback'],
      });

      expect(res.success).toBe(false);
      expect(res.failedCount).toBe(1);
      // Router must be rolled back to disabled to prevent inconsistent state
      expect(mockClient.disableHotspotUser).toHaveBeenCalledWith('userRollback');
      expect(res.details.failed[0].reason).toContain('فشل تفعيل الكرت');
    });

    it('should rollback router user creation if DB update fails when activating unsynced card', async () => {
      const unsyncedCard = {
        id: 'card-unsynced-rollback',
        username: 'userUnsyncedRollback',
        passwordEncrypted: 'enc',
        iv: 'iv',
        authTag: 'tag',
        status: CardStatus.AVAILABLE,
        syncStatus: SyncStatus.PENDING,
        timeLimit: '1h',
        dataLimitBytes: null,
        expiresAt: null,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        profile: { name: 'Profile1' },
        batch: { batchNumber: 'B1' },
      };

      prisma.card.findMany.mockResolvedValueOnce([unsyncedCard]);
      encryptionService.decrypt.mockReturnValueOnce('pw');
      mockClient.createHotspotUser.mockResolvedValueOnce(undefined);
      // Simulate DB update failure
      prisma.card.update.mockRejectedValueOnce(new Error('Prisma Transaction Aborted'));

      const res = await service.bulkActivateCards(mockTenantId, {
        cardIds: ['card-unsynced-rollback'],
      });

      expect(res.success).toBe(false);
      expect(res.failedCount).toBe(1);
      // Created user must be deleted from router to prevent orphan accounts
      expect(mockClient.deleteHotspotUser).toHaveBeenCalledWith('userUnsyncedRollback');
    });

    it('should skip cards that were sold in retryPendingDeletions to preserve financial records', async () => {
      const soldPendingCard = {
        id: 'card-sold-pending',
        username: 'userSoldPending',
        status: CardStatus.DISABLED,
        syncError: 'PENDING_ROUTER_DELETION: router offline',
        soldAt: new Date(), // SOLD!
        sales: [{ id: 'sale-1' }],
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
      };

      prisma.card.findMany.mockResolvedValueOnce([soldPendingCard]);

      const retryRes = await service.retryPendingDeletions(mockTenantId);

      expect(retryRes.processedCount).toBe(1);
      expect(retryRes.cleanedCount).toBe(0);
      expect(retryRes.stillPendingCount).toBe(0);
      // User must NOT be deleted from router or database
      expect(mockClient.deleteHotspotUser).not.toHaveBeenCalled();
      expect(prisma.card.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('checkAndExpireCards', () => {
    it('should find expired cards, disable them on the router, kick active session, and update status to EXPIRED', async () => {
      const pastDate = new Date(Date.now() - 3600000);
      const expiredCard = {
        id: 'card-exp-1',
        username: 'userExp1',
        status: CardStatus.ACTIVE,
        expiresAt: pastDate,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
      };

      prisma.card.findMany.mockResolvedValueOnce([expiredCard]);
      mockClient.listActiveSessions.mockResolvedValueOnce([
        { id: '*A1', user: 'userExp1', uptime: '1h' },
      ]);
      prisma.card.update.mockResolvedValueOnce({ ...expiredCard, status: CardStatus.EXPIRED });

      const res = await service.checkAndExpireCards(mockTenantId, mockDeviceId);

      expect(res.expiredFound).toBe(1);
      expect(res.disabledOnRouterCount).toBe(1);
      expect(res.markedExpiredInDbCount).toBe(1);
      expect(mockClient.removeActiveSession).toHaveBeenCalledWith('*A1');
      expect(mockClient.disableHotspotUser).toHaveBeenCalledWith('userExp1');
      expect(prisma.card.update).toHaveBeenCalledWith({
        where: { id: 'card-exp-1' },
        data: { status: CardStatus.EXPIRED, syncError: null },
      });
    });

    it('should mark card with PENDING_ROUTER_EXPIRATION in DB when router is unreachable so it can be retried', async () => {
      const pastDate = new Date(Date.now() - 3600000);
      const expiredCard = {
        id: 'card-exp-2',
        username: 'userExp2',
        status: CardStatus.ACTIVE,
        expiresAt: pastDate,
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: false },
      };

      prisma.card.findMany.mockResolvedValueOnce([expiredCard]);
      prisma.card.update.mockResolvedValueOnce({ ...expiredCard, status: CardStatus.EXPIRED });

      const res = await service.checkAndExpireCards(mockTenantId, mockDeviceId);

      expect(res.expiredFound).toBe(1);
      expect(res.disabledOnRouterCount).toBe(0);
      expect(res.markedExpiredInDbCount).toBe(1);
      expect(prisma.card.update).toHaveBeenCalledWith({
        where: { id: 'card-exp-2' },
        data: {
          status: CardStatus.EXPIRED,
          syncError: 'PENDING_ROUTER_EXPIRATION: router offline or unreachable',
        },
      });
    });
  });

  describe('getCardById live activation and expiration', () => {
    it('should record activatedAt and calculate expiresAt when unactivated card is detected online', async () => {
      const freshCard = {
        id: 'card-fresh-1',
        username: 'userFresh',
        status: CardStatus.AVAILABLE,
        activatedAt: null,
        expiresAt: null,
        validityDays: 7,
        passwordEncrypted: 'enc',
        iv: 'iv',
        authTag: 'tag',
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        batch: { batchNumber: 'B1' },
        profile: { name: 'default' },
        sales: [],
      };

      prisma.card.findFirst.mockResolvedValueOnce(freshCard);
      mockClient.listActiveSessions.mockResolvedValueOnce([
        { id: '*S1', user: 'userFresh', uptime: '5m' },
      ]);
      mockClient.listHotspotUsers.mockResolvedValueOnce([]);
      prisma.card.update.mockResolvedValueOnce({ ...freshCard, status: CardStatus.ACTIVE });

      const res = await service.getCardById(mockTenantId, 'card-fresh-1');

      expect(res.isOnline).toBe(true);
      expect(prisma.card.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'card-fresh-1' },
          data: expect.objectContaining({
            status: CardStatus.ACTIVE,
            activatedAt: expect.any(Date),
            expiresAt: expect.any(Date),
          }),
        }),
      );
    });

    it('should kick session and disable user on router if card has reached expiration', async () => {
      const pastDate = new Date(Date.now() - 7200000);
      const expiredCard = {
        id: 'card-expired-live',
        username: 'userExpiredLive',
        status: CardStatus.ACTIVE,
        activatedAt: new Date(Date.now() - 86400000),
        expiresAt: pastDate,
        validityDays: 1,
        passwordEncrypted: 'enc',
        iv: 'iv',
        authTag: 'tag',
        deviceId: mockDeviceId,
        device: { ...mockDevice, isOnline: true },
        batch: { batchNumber: 'B1' },
        profile: { name: 'default' },
        sales: [],
      };

      prisma.card.findFirst.mockResolvedValueOnce(expiredCard);
      mockClient.listActiveSessions.mockResolvedValueOnce([
        { id: '*S99', user: 'userExpiredLive', uptime: '10h' },
      ]);
      mockClient.listHotspotUsers.mockResolvedValueOnce([]);
      prisma.card.update.mockResolvedValueOnce({ ...expiredCard, status: CardStatus.EXPIRED });

      const res = await service.getCardById(mockTenantId, 'card-expired-live');

      expect(res.lifecycleStatus).toBe('EXPIRED');
      expect(mockClient.removeActiveSession).toHaveBeenCalledWith('*S99');
      expect(mockClient.disableHotspotUser).toHaveBeenCalledWith('userExpiredLive');
    });
  });

  describe('CardsService - Direct MikrotikOperationExecutor Integration & Evidence Verification', () => {
    let mockExecutor: any;
    let serviceWithExecutor: CardsService;
    let mockQuotas: any;

    beforeEach(() => {
      mockExecutor = {
        executeHotspotUserCreate: jest.fn(),
        executeHotspotUserDelete: jest.fn(),
        executeHotspotUserUpdate: jest.fn(),
      };

      mockQuotas = {
        checkAndLockQuota: jest.fn().mockResolvedValue({
          subscriptionId: 'sub-1',
          planId: 'plan-1',
          planName: 'PRO',
          status: 'ACTIVE',
          cardLimit: 50000,
          usedCards: 100,
          remainingCards: 5000,
          isUnlimited: false,
          cycleEnd: new Date('2026-11-01'),
        }),
        getTenantQuota: jest.fn().mockResolvedValue({
          remainingCards: 5000,
        }),
      };

      prisma.cardBatch.findUnique.mockImplementation(async ({ where }: any) => ({
        id: where?.id ?? 'batch-uuid-1',
        batchNumber: 'B-261003-ABCD',
        totalCards: 2,
        price: '500',
        status: CardBatchStatus.COMPLETED,
        createdAt: new Date(),
        device: { name: 'Main Router' },
        profile: { name: 'default' },
      }));

      serviceWithExecutor = new CardsService(
        prisma,
        encryptionService,
        mikrotikClientFactory,
        codeGenerator,
        mockQuotas,
        mockExecutor,
      );
    });

    it('Scenario 1 & 5: should call executeHotspotUserCreate through executor and mark SYNCED upon verified router success', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValueOnce({
        ...mockDevice,
        isOnline: true,
      });
      prisma.hotspotProfile.findFirst.mockResolvedValueOnce({
        id: mockProfileId,
        name: 'default',
        tenantId: mockTenantId,
      });
      prisma.cardBatch.create.mockResolvedValueOnce({
        id: 'batch-exec-1',
        batchNumber: 'B-261003-ABCD',
      });
      prisma.card.createMany.mockResolvedValueOnce({ count: 2 });

      mockExecutor.executeHotspotUserCreate.mockResolvedValue({
        status: OperationExecutionStatus.SUCCESS,
        phase: 'COMPLETED',
        data: { id: '*1', name: '10010001', profile: 'default' },
      });

      const res = await serviceWithExecutor.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        syncToRouter: true,
      });

      expect(res.routerSyncStatus).toBe('SYNCED');
      expect(mockExecutor.executeHotspotUserCreate).toHaveBeenCalledTimes(2);
      expect(mockExecutor.executeHotspotUserCreate).toHaveBeenCalledWith(
        expect.objectContaining({ host: '192.168.88.1' }),
        expect.objectContaining({ name: '10010001', profile: 'default' }),
      );
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { batchId: 'batch-exec-1', username: { in: ['10010001', '10010002'] } },
        data: { syncStatus: SyncStatus.SYNCED, syncError: null },
      });
    });

    it('Scenario 2: should leave batch and cards as PENDING_OFFLINE when router is offline without claiming success', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValueOnce({
        ...mockDevice,
        isOnline: false,
      });
      prisma.hotspotProfile.findFirst.mockResolvedValueOnce({
        id: mockProfileId,
        name: 'default',
        tenantId: mockTenantId,
      });
      prisma.cardBatch.create.mockResolvedValueOnce({
        id: 'batch-exec-offline',
        batchNumber: 'B-261003-ABCD',
      });

      const res = await serviceWithExecutor.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        syncToRouter: true,
      });

      expect(res.routerSyncStatus).toBe('PENDING_OFFLINE');
      expect(mockExecutor.executeHotspotUserCreate).not.toHaveBeenCalled();
      expect(prisma.card.updateMany).not.toHaveBeenCalled();
    });

    it('Scenario 3: should record partial sync independently when one card succeeds on router and another fails', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValueOnce({
        ...mockDevice,
        isOnline: true,
      });
      prisma.hotspotProfile.findFirst.mockResolvedValueOnce({
        id: mockProfileId,
        name: 'default',
        tenantId: mockTenantId,
      });
      prisma.cardBatch.create.mockResolvedValueOnce({
        id: 'batch-exec-partial',
        batchNumber: 'B-261003-ABCD',
      });

      mockExecutor.executeHotspotUserCreate
        .mockResolvedValueOnce({
          status: OperationExecutionStatus.SUCCESS,
          phase: 'COMPLETED',
        })
        .mockResolvedValueOnce({
          status: OperationExecutionStatus.FAILED,
          phase: 'POST_VERIFICATION',
          errorArabic: 'تعذر التحقق من وجود الكرت على الراوتر بعد أمر الإنشاء',
        });

      const res = await serviceWithExecutor.createBatch(mockTenantId, mockUserId, {
        deviceId: mockDeviceId,
        profileId: mockProfileId,
        totalCards: 2,
        syncToRouter: true,
      });

      expect(res.routerSyncStatus).toBe('PARTIAL');
      expect(res.syncedCount).toBe(1);
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { batchId: 'batch-exec-partial', username: { in: ['10010001'] } },
        data: { syncStatus: SyncStatus.SYNCED, syncError: null },
      });
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: { batchId: 'batch-exec-partial', username: { in: ['10010002'] } },
        data: {
          syncStatus: SyncStatus.FAILED,
          syncError: 'Failed to provision on MikroTik HotSpot user list',
        },
      });
    });

    it('Scenario 6 & 7: should call executeHotspotUserDelete and delete from DB on verified router removal, skipping sold cards', async () => {
      prisma.card.findMany.mockResolvedValueOnce([
        {
          id: 'card-unsold-1',
          username: 'userUnsold',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
        {
          id: 'card-sold-1',
          username: 'userSold',
          status: CardStatus.SOLD,
          soldAt: new Date(),
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [{ id: 'sale-1', invoiceNumber: 'INV-001' }],
        },
      ]);

      mockExecutor.executeHotspotUserDelete.mockResolvedValueOnce({
        status: OperationExecutionStatus.SUCCESS,
        phase: 'COMPLETED',
      });

      const res = await serviceWithExecutor.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-unsold-1', 'card-sold-1'],
      });

      expect(res.deletedCount).toBe(1);
      expect(res.skippedCount).toBe(1);
      expect(mockExecutor.executeHotspotUserDelete).toHaveBeenCalledTimes(1);
      expect(mockExecutor.executeHotspotUserDelete).toHaveBeenCalledWith(
        expect.objectContaining({ host: '192.168.88.1' }),
        'userUnsold',
      );
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-unsold-1'] } },
      });
    });

    it('Scenario 8 & 9: should mark card as PENDING_ROUTER_DELETION on failure and clean up upon retry', async () => {
      prisma.card.findMany.mockResolvedValueOnce([
        {
          id: 'card-fail-1',
          username: 'userFail1',
          status: CardStatus.AVAILABLE,
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);

      mockExecutor.executeHotspotUserDelete.mockResolvedValueOnce({
        status: OperationExecutionStatus.FAILED,
        phase: 'COMMAND_EXECUTION',
        errorArabic: 'انتهت مهلة الاتصال بالراوتر',
      });

      const res = await serviceWithExecutor.bulkDeleteCards(mockTenantId, {
        cardIds: ['card-fail-1'],
      });

      expect(res.success).toBe(false);
      expect(res.deletedCount).toBe(0);
      expect(res.pendingCount).toBe(1);
      expect(prisma.card.updateMany).toHaveBeenCalledWith({
        where: {
          tenantId: mockTenantId,
          id: { in: ['card-fail-1'] },
        },
        data: {
          status: CardStatus.DISABLED,
          syncStatus: SyncStatus.FAILED,
          syncError: expect.stringContaining('PENDING_ROUTER_DELETION'),
        },
      });

      // Scenario 9: Retry pending deletion
      prisma.card.findMany.mockResolvedValueOnce([
        {
          id: 'card-fail-1',
          username: 'userFail1',
          status: CardStatus.DISABLED,
          syncStatus: SyncStatus.FAILED,
          syncError: 'PENDING_ROUTER_DELETION: تعذر الاتصال بالراوتر',
          deviceId: mockDeviceId,
          device: mockDevice,
          sales: [],
        },
      ]);
      mockExecutor.executeHotspotUserDelete.mockResolvedValueOnce({
        status: OperationExecutionStatus.SUCCESS,
        phase: 'COMPLETED',
      });

      const retryRes = await serviceWithExecutor.retryPendingDeletions(mockTenantId);

      expect(retryRes.cleanedCount).toBe(1);
      expect(retryRes.stillPendingCount).toBe(0);
      expect(prisma.card.deleteMany).toHaveBeenCalledWith({
        where: { tenantId: mockTenantId, id: { in: ['card-fail-1'] } },
      });
    });

    it('Scenario 10: should reject concurrent deletion attempts on the same card IDs with ConflictException', async () => {
      let resolveFirstFind: any;
      const delayedFind = new Promise((resolve) => {
        resolveFirstFind = resolve;
      });

      prisma.card.findMany.mockReturnValueOnce(delayedFind);

      const promise1 = serviceWithExecutor.bulkDeleteCards(mockTenantId, { cardIds: ['card-concurrent-1'] });

      await expect(
        serviceWithExecutor.bulkDeleteCards(mockTenantId, { cardIds: ['card-concurrent-1'] }),
      ).rejects.toThrow(ConflictException);

      resolveFirstFind([]);
      await promise1;
    });
  });

  describe('bulkDisableCards & strict router-first updateCardStatus', () => {
    it('should NOT update DB in updateCardStatus if router is offline', async () => {
      prisma.card.findFirst.mockResolvedValue({
        id: 'card-off-1',
        username: 'u-off-1',
        status: CardStatus.AVAILABLE,
        syncStatus: SyncStatus.SYNCED,
        device: { ...mockDevice, isOnline: false },
      });

      await expect(
        service.updateCardStatus(mockTenantId, 'card-off-1', { status: CardStatus.DISABLED }),
      ).rejects.toThrow();
      expect(prisma.card.update).not.toHaveBeenCalled();
    });

    it('should disable cards on router first then DB, skip expired, and report offline failures', async () => {
      prisma.card.findMany.mockResolvedValue([
        {
          id: 'c-avail',
          username: 'u-avail',
          status: CardStatus.AVAILABLE,
          syncStatus: SyncStatus.SYNCED,
          expiresAt: null,
          deviceId: mockDeviceId,
          device: { ...mockDevice, isOnline: true },
        },
        {
          id: 'c-exp',
          username: 'u-exp',
          status: CardStatus.EXPIRED,
          syncStatus: SyncStatus.SYNCED,
          expiresAt: new Date(Date.now() - 10000),
          deviceId: mockDeviceId,
          device: { ...mockDevice, isOnline: true },
        },
        {
          id: 'c-off',
          username: 'u-off',
          status: CardStatus.AVAILABLE,
          syncStatus: SyncStatus.SYNCED,
          expiresAt: null,
          deviceId: 'dev-offline',
          device: { ...mockDevice, id: 'dev-offline', name: 'Offline Router', isOnline: false },
        },
      ]);
      prisma.card.updateMany.mockResolvedValue({ count: 1 });

      const res = await service.bulkDisableCards(mockTenantId, {
        cardIds: ['c-avail', 'c-exp', 'c-off'],
      });

      expect(mockClient.disableHotspotUser).toHaveBeenCalledWith('u-avail');
      expect(res.disabledCount).toBe(1);
      expect(res.skippedCount).toBe(1);
      expect(res.failedCount).toBe(1);
      expect(res.success).toBe(false);
    });
  });

  describe('Cross-Router Profile Isolation', () => {
    it('should reject creating a batch when deviceId is missing', async () => {
      await expect(
        service.createBatch(
          'tenant-1',
          'user-1',
          {
            profileId: 'prof-A',
            quantity: 5,
          } as any,
        ),
      ).rejects.toThrow('يجب إضافة راوتر ميكروتيك أولاً قبل توليد الكروت');
    });

    it('should reject creating a batch for Router A using Router B profile (same tenant, same name)', async () => {
      prisma.mikroTikDevice.findFirst.mockResolvedValue({
        id: 'router-A',
        tenantId: 'tenant-1',
        deletedAt: null,
      });
      // Profile belongs to router-B, so querying with { id: 'prof-B', tenantId: 'tenant-1', deviceId: 'router-A' } returns null
      prisma.hotspotProfile.findFirst.mockResolvedValue(null);

      await expect(
        service.createBatch(
          'tenant-1',
          'user-1',
          {
            deviceId: 'router-A',
            profileId: 'prof-B',
            quantity: 5,
          } as any,
        ),
      ).rejects.toThrow();
    });
  });
});
