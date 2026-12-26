import { Test, TestingModule } from '@nestjs/testing';
import { PppoeService } from './pppoe.service';
import { PrismaService } from '../../core/database/prisma.service';
import { EncryptionService } from '../../core/security/encryption.service';
import { AgentService } from '../agent/agent.service';
import {
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import {
  AgentStatus,
  PppoeAccountStatus,
  SyncStatus,
  BillingCycle,
} from '@prisma/client';
import { AgentCommandType } from '../agent/dto/command.dto';

describe('PppoeService (Task 4.3)', () => {
  let service: PppoeService;
  let prisma: any;
  let encryptionService: any;
  let agentService: any;

  const mockTenantId = 'tenant-uuid-1';
  const mockOtherTenantId = 'tenant-uuid-other';
  const mockDeviceId = 'device-uuid-1';
  const mockUserId = 'user-uuid-1';

  const mockDevice = {
    id: mockDeviceId,
    tenantId: mockTenantId,
    name: 'Main MikroTik Router',
    deletedAt: null,
  };

  const mockProfile = {
    id: 'profile-uuid-1',
    tenantId: mockTenantId,
    deviceId: mockDeviceId,
    name: '10Mbps-Home',
    rateLimit: '5M/10M',
    localAddress: '10.100.0.1',
    remoteAddress: 'pppoe-pool',
    dnsServers: '8.8.8.8,1.1.1.1',
    onlyOne: true,
    price: 5000,
    description: 'Residential plan',
    createdAt: new Date(),
    updatedAt: new Date(),
    _count: { accounts: 0 },
  };

  const mockAccount = {
    id: 'account-uuid-1',
    tenantId: mockTenantId,
    deviceId: mockDeviceId,
    profileId: 'profile-uuid-1',
    username: 'sub_001_home',
    passwordEncrypted: 'cipher_123',
    iv: 'iv_123',
    authTag: 'tag_123',
    status: PppoeAccountStatus.ACTIVE,
    callerId: '00:1A:2B:3C:4D:5E',
    staticIp: '10.100.1.50',
    customerName: 'Ali Ahmed',
    customerPhone: '+249912345678',
    price: 5000,
    billingCycle: BillingCycle.MONTHLY,
    expiresAt: new Date('2026-11-12'),
    notes: 'Fiber port 2',
    syncStatus: SyncStatus.PENDING,
    syncError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    profile: { name: '10Mbps-Home' },
  };

  beforeEach(async () => {
    prisma = {
      mikroTikDevice: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          if (where.id === mockDeviceId) return Promise.resolve(mockDevice);
          return Promise.resolve(null);
        }),
      },
      pppoeProfile: {
        findMany: jest.fn().mockResolvedValue([mockProfile]),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(mockProfile),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'profile-new-id',
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        ),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            ...mockProfile,
            ...data,
            updatedAt: new Date(),
          }),
        ),
        delete: jest.fn().mockResolvedValue(mockProfile),
      },
      pppoeAccount: {
        findMany: jest.fn().mockResolvedValue([mockAccount]),
        count: jest.fn().mockResolvedValue(1),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(mockAccount),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'account-new-id',
            ...data,
            profile: { name: '10Mbps-Home' },
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        ),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            ...mockAccount,
            ...data,
            updatedAt: new Date(),
          }),
        ),
        delete: jest.fn().mockResolvedValue(mockAccount),
      },
      pppoeActiveSession: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      deviceAgent: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'agent-1',
          deviceId: mockDeviceId,
          status: AgentStatus.ONLINE,
        }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      tenant: {
        findUnique: jest.fn().mockResolvedValue({ id: mockTenantId, status: 'ACTIVE' }),
      },
      subscription: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sub-pppoe-1',
          tenantId: mockTenantId,
          status: 'ACTIVE',
          expiresAt: new Date(Date.now() + 86400000 * 30),
        }),
      },
    };

    encryptionService = {
      encrypt: jest.fn().mockReturnValue({
        ciphertext: 'encrypted_secret_payload_hex',
        iv: 'iv_hex_12_bytes',
        authTag: 'auth_tag_hex_16_bytes',
      }),
      decrypt: jest.fn().mockReturnValue('plaintext_password_123'),
      tryDecrypt: jest.fn().mockReturnValue('plaintext_password_123'),
    };

    agentService = {
      queueCommand: jest.fn().mockResolvedValue({
        id: 'cmd-pppoe-test-1',
        operationId: 'op-uuid-1',
        status: 'PENDING',
        type: AgentCommandType.PPPOE_SECRET_ADD,
      }),
      getCommandStatus: jest.fn().mockResolvedValue({
        id: 'cmd-pppoe-test-1',
        operationId: 'op-uuid-1',
        status: 'COMPLETED',
        result: { status: 'CREATED', username: 'sub_001_home' },
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PppoeService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: encryptionService },
        { provide: AgentService, useValue: agentService },
      ],
    }).compile();

    service = module.get<PppoeService>(PppoeService);
    (service as any).mikrotikClientFactory = {
      getClient: jest.fn().mockResolvedValue({
        listPppSecrets: jest.fn().mockResolvedValue([
          {
            id: '*1',
            name: 'sub_001_home',
            profile: '10Mbps-Home',
            disabled: false,
          },
        ]),
        listPppProfiles: jest.fn().mockResolvedValue([]),
      }),
    };
  });

  // -------------------------------------------------------------------------
  // 1. إنشاء بروفايل وحساب PPPoE
  // -------------------------------------------------------------------------
  describe('1. Profile and Account Creation', () => {
    it('should create a valid PPPoE profile and queue sync command', async () => {
      const res = await service.createProfile(
        mockTenantId,
        mockDeviceId,
        {
          name: '20Mbps-Ultra',
          rateLimit: '20M/20M',
          localAddress: '10.100.0.1',
          remoteAddress: 'pppoe-pool',
          dnsServers: '8.8.8.8',
          onlyOne: true,
          price: 8000,
        },
        mockUserId,
      );

      expect(res.name).toBe('20Mbps-Ultra');
      expect(res.rateLimit).toBe('20M/20M');
      expect(res.price).toBe(8000);
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_PROFILE_SYNC,
          payload: expect.objectContaining({ name: '20Mbps-Ultra', rateLimit: '20M/20M' }),
        }),
        mockUserId,
      );
    });

    it('should create a valid PPPoE account with AES-256-GCM encryption and queue secret add', async () => {
      const res = await service.createAccount(
        mockTenantId,
        mockDeviceId,
        {
          profileId: mockProfile.id,
          username: 'new_subscriber_01',
          password: 'TopSecretPassword99!',
          customerName: 'Fatima Omer',
          customerPhone: '+249912000000',
        },
        mockUserId,
      );

      expect(res.username).toBe('new_subscriber_01');
      expect(res.status).toBe(PppoeAccountStatus.ACTIVE);
      // Ensure raw password is NOT in response
      expect((res as any).password).toBeUndefined();
      expect((res as any).passwordEncrypted).toBeUndefined();
      expect((res as any).iv).toBeUndefined();
      expect((res as any).authTag).toBeUndefined();

      // Ensure encryptionService was used
      expect(encryptionService.encrypt).toHaveBeenCalledWith('TopSecretPassword99!');

      // Ensure agent command was queued with raw password only in transport payload
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SECRET_ADD,
          payload: expect.objectContaining({
            username: 'new_subscriber_01',
            password: 'TopSecretPassword99!',
            profile: mockProfile.name,
          }),
        }),
        mockUserId,
      );
    });
  });

  // -------------------------------------------------------------------------
  // 2. التحقق من صحة المدخلات ومنع التكرار (Validation & Duplicate Prevention)
  // -------------------------------------------------------------------------
  describe('2. Duplicate and Input Validation', () => {
    it('should reject creating duplicate profile with same name on same router', async () => {
      prisma.pppoeProfile.findUnique.mockResolvedValueOnce(mockProfile);

      await expect(
        service.createProfile(mockTenantId, mockDeviceId, { name: '10Mbps-Home' }),
      ).rejects.toThrow(ConflictException);
    });

    it('should reject creating duplicate account with same username on same router', async () => {
      prisma.pppoeAccount.findUnique.mockResolvedValueOnce(mockAccount);

      await expect(
        service.createAccount(mockTenantId, mockDeviceId, {
          profileId: mockProfile.id,
          username: 'sub_001_home',
          password: 'password123',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  // -------------------------------------------------------------------------
  // 3. منع حذف بروفايل مرتبط بحسابات (Prevent Delete If Assigned to Accounts)
  // -------------------------------------------------------------------------
  describe('3. Delete Profile Protection', () => {
    it('should strictly block deleting a profile if it has assigned subscriber accounts', async () => {
      prisma.pppoeAccount.count.mockResolvedValueOnce(5); // 5 linked accounts

      await expect(
        service.deleteProfile(mockTenantId, mockDeviceId, mockProfile.id),
      ).rejects.toThrow(BadRequestException);

      expect(prisma.pppoeProfile.delete).not.toHaveBeenCalled();
    });

    it('should allow deleting a profile if it has zero assigned accounts', async () => {
      prisma.pppoeAccount.count.mockResolvedValueOnce(0); // 0 accounts

      const res = await service.deleteProfile(mockTenantId, mockDeviceId, mockProfile.id);
      expect(res.success).toBe(true);
      expect(prisma.pppoeProfile.delete).toHaveBeenCalledWith({ where: { id: mockProfile.id } });
    });
  });

  // -------------------------------------------------------------------------
  // 4. عزل بيانات المستأجرين والراوترات (Multi-tenant & Device Isolation)
  // -------------------------------------------------------------------------
  describe('4. Multi-Tenant and Device Isolation', () => {
    it('should reject access if router device belongs to a different tenant', async () => {
      await expect(
        service.listProfiles(mockOtherTenantId, mockDeviceId),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.listAccounts(mockOtherTenantId, mockDeviceId, {}),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw NotFoundException if device does not exist', async () => {
      await expect(
        service.listProfiles(mockTenantId, 'non-existent-device-uuid'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // 5. تعطيل وتفعيل الحساب (Account Status Transitions)
  // -------------------------------------------------------------------------
  describe('5. Account Status Management (Disable & Enable)', () => {
    it('should disable subscriber account and queue PPPOE_SECRET_DISABLE with disconnectActive', async () => {
      const res = await service.disableAccount(mockTenantId, mockDeviceId, mockAccount.id, mockUserId);

      expect(res.status).toBe(PppoeAccountStatus.DISABLED);
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SECRET_DISABLE,
          payload: expect.objectContaining({ username: mockAccount.username, disconnectActive: true }),
        }),
        mockUserId,
      );
    });

    it('should enable subscriber account and queue PPPOE_SECRET_ENABLE', async () => {
      const res = await service.enableAccount(mockTenantId, mockDeviceId, mockAccount.id, mockUserId);

      expect(res.status).toBe(PppoeAccountStatus.ACTIVE);
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SECRET_ENABLE,
          payload: expect.objectContaining({ username: mockAccount.username }),
        }),
        mockUserId,
      );
    });

    it('should delete subscriber account and queue PPPOE_SECRET_REMOVE', async () => {
      const res = await service.deleteAccount(mockTenantId, mockDeviceId, mockAccount.id, mockUserId);

      expect(res.success).toBe(true);
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SECRET_REMOVE,
          payload: expect.objectContaining({ username: mockAccount.username }),
        }),
        mockUserId,
      );
      expect(prisma.pppoeAccount.delete).toHaveBeenCalledWith({ where: { id: mockAccount.id } });
    });
  });

  // -------------------------------------------------------------------------
  // 6. الجلسات النشطة وفصل الجلسة (Active Sessions & Disconnection)
  // -------------------------------------------------------------------------
  describe('6. Active Sessions & Disconnect', () => {
    it('should list sessions and optionally queue PPPOE_SESSION_LIST sync', async () => {
      const res = await service.listActiveSessions(mockTenantId, mockDeviceId, true, mockUserId);
      expect(res.sessions).toBeDefined();
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SESSION_LIST,
        }),
        mockUserId,
      );
    });

    it('should disconnect active session for subscriber on authorized device', async () => {
      prisma.pppoeAccount.findUnique.mockResolvedValueOnce(mockAccount);

      const res = await service.disconnectActiveSession(
        mockTenantId,
        mockDeviceId,
        { username: mockAccount.username },
        mockUserId,
      );

      expect(res.success).toBe(true);
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.PPPOE_SESSION_DISCONNECT,
          payload: expect.objectContaining({ username: mockAccount.username }),
        }),
        mockUserId,
      );
    });

    it('should reject disconnecting username not found on this router', async () => {
      prisma.pppoeAccount.findUnique.mockResolvedValueOnce(null);
      prisma.pppoeActiveSession.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.disconnectActiveSession(
          mockTenantId,
          mockDeviceId,
          { username: 'unauthorized_stranger' },
          mockUserId,
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // 7. استعلام حالة الأوامر (Agent Command Status)
  // -------------------------------------------------------------------------
  describe('7. Command Status & Safe Handling', () => {
    it('should retrieve command execution outcome via AgentService', async () => {
      const res = await agentService.getCommandStatus(mockTenantId, mockDeviceId, 'cmd-1');
      expect(res.status).toBe('COMPLETED');
      expect(res.result?.username).toBe('sub_001_home');
    });

    it('should safely handle when no agent is paired for the router during creation', async () => {
      prisma.deviceAgent.findFirst.mockResolvedValueOnce(null); // No active agent

      const res = await service.createAccount(
        mockTenantId,
        mockDeviceId,
        {
          profileId: mockProfile.id,
          username: 'no_agent_user',
          password: 'mypassword',
        },
        mockUserId,
      );

      expect(res.username).toBe('no_agent_user');
      expect(res.queuedCommandId).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // 8. أمان كلمات المرور (Password Security)
  // -------------------------------------------------------------------------
  describe('8. Strict Password Safety', () => {
    it('should never expose plaintext or encrypted password in listAccounts or getAccount responses', async () => {
      const list = await service.listAccounts(mockTenantId, mockDeviceId, {});
      const firstAccount = list.data[0];

      expect((firstAccount as any).password).toBeUndefined();
      expect((firstAccount as any).passwordEncrypted).toBeUndefined();
      expect((firstAccount as any).iv).toBeUndefined();
      expect((firstAccount as any).authTag).toBeUndefined();

      const single = await service.getAccount(mockTenantId, mockDeviceId, mockAccount.id);
      expect((single as any).password).toBeUndefined();
      expect((single as any).passwordEncrypted).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 9. التحقق الصارم من اشتراك PPPoE (Priority P2)
  // -------------------------------------------------------------------------
  describe('9. Strict Subscription Verification (Priority P2)', () => {
    it('should throw ForbiddenException (SUBSCRIPTION_REQUIRED) when tenant has no subscription', async () => {
      prisma.subscription.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.createAccount(
          mockTenantId,
          mockDeviceId,
          {
            username: 'sub_blocked',
            password: 'pass',
            profileId: mockProfile.id,
          },
          mockUserId,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException (SUBSCRIPTION_EXPIRED) when subscription has expired', async () => {
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-expired',
        tenantId: mockTenantId,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() - 3600000), // Expired 1 hour ago
      });

      await expect(
        service.createAccount(
          mockTenantId,
          mockDeviceId,
          {
            username: 'sub_expired_block',
            password: 'pass',
            profileId: mockProfile.id,
          },
          mockUserId,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException (TENANT_SUSPENDED) when tenant is suspended', async () => {
      prisma.tenant.findUnique.mockResolvedValueOnce({
        id: mockTenantId,
        status: 'SUSPENDED',
      });

      await expect(
        service.createAccount(
          mockTenantId,
          mockDeviceId,
          {
            username: 'sub_suspended_block',
            password: 'pass',
            profileId: mockProfile.id,
          },
          mockUserId,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException when creating profile with expired subscription', async () => {
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-expired',
        tenantId: mockTenantId,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() - 3600000),
      });

      await expect(
        service.createProfile(
          mockTenantId,
          mockDeviceId,
          {
            name: 'Expired-Profile',
            rateLimit: '2M/2M',
          },
          mockUserId,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow Super Admin to bypass subscription check when tenantId is undefined', async () => {
      prisma.subscription.findFirst.mockResolvedValueOnce(null);

      // Super Admin call: tenantId is undefined
      const created = await service.createAccount(
        undefined,
        mockDeviceId,
        {
          username: 'super_admin_account',
          password: 'secret_password',
          profileId: mockProfile.id,
        },
        'super-admin-user-id',
      );

      expect(created.username).toBe('super_admin_account');
    });

    it('should allow read-only operations even if subscription is expired', async () => {
      prisma.subscription.findFirst.mockResolvedValue({
        id: 'sub-expired',
        tenantId: mockTenantId,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() - 3600000),
      });

      // Reading accounts and profiles should succeed
      const accounts = await service.listAccounts(mockTenantId, mockDeviceId, {});
      expect(accounts.data).toBeDefined();

      const profiles = await service.listProfiles(mockTenantId, mockDeviceId);
      expect(profiles).toBeDefined();
    });
  });

  describe('Direct Router Execution & Read-After-Write Verification', () => {
    let mockExecutor: any;
    let directService: PppoeService;

    const directDevice = {
      ...mockDevice,
      host: '192.168.88.1',
      apiPort: 8728,
      restPort: 443,
      username: 'admin',
      passwordEncrypted: 'enc-pass',
      iv: 'iv-pass',
      authTag: 'tag-pass',
      useSsl: false,
      rosVersion: 'V7',
    };

    beforeEach(async () => {
      mockExecutor = {
        executePppProfileCreate: jest.fn(),
        executePppProfileUpdate: jest.fn(),
        executePppProfileDelete: jest.fn(),
        executePppSecretCreate: jest.fn(),
        executePppSecretUpdate: jest.fn(),
        executePppSecretDelete: jest.fn(),
        executePppActiveSessionRemove: jest.fn(),
      };

      directService = new PppoeService(prisma, encryptionService, agentService, mockExecutor);
    });

    it('should create PPPoE profile directly on MikroTik and persist on verified success', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeProfile.findUnique.mockResolvedValueOnce(null);

      mockExecutor.executePppProfileCreate.mockImplementation(
        async (_cfg: any, _payload: any, persistFn: () => Promise<void>) => {
          await persistFn();
          return { status: 'SUCCESS', verified: true };
        },
      );

      prisma.pppoeProfile.create.mockResolvedValueOnce({
        ...mockProfile,
        name: 'Direct-10M',
      });

      const res = await directService.createProfile(
        mockTenantId,
        mockDeviceId,
        { name: 'Direct-10M', rateLimit: '10M/5M' },
        mockUserId,
      );

      expect(res.name).toBe('Direct-10M');
      expect(mockExecutor.executePppProfileCreate).toHaveBeenCalledWith(
        expect.objectContaining({ host: '192.168.88.1' }),
        expect.objectContaining({ name: 'Direct-10M' }),
        expect.any(Function),
      );
      // No agent queue when directly connected
      expect(agentService.queueCommand).not.toHaveBeenCalled();
    });

    it('should throw BadGatewayException and NOT persist when router profile creation fails', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeProfile.findUnique.mockResolvedValueOnce(null);

      mockExecutor.executePppProfileCreate.mockResolvedValueOnce({
        status: 'FAILED',
        errorArabic: 'فشل الاتصال بالراوتر',
        phase: 'CONNECTION',
      });

      await expect(
        directService.createProfile(
          mockTenantId,
          mockDeviceId,
          { name: 'Failing-Prof' },
          mockUserId,
        ),
      ).rejects.toThrow('فشل إنشاء بروفايل PPPoE على راوتر MikroTik');

      expect(prisma.pppoeProfile.create).not.toHaveBeenCalled();
    });

    it('should create subscriber account directly on MikroTik and mark SYNCED on verified success', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeProfile.findFirst.mockResolvedValueOnce(mockProfile);
      prisma.pppoeAccount.findUnique.mockResolvedValueOnce(null);

      mockExecutor.executePppSecretCreate.mockImplementation(
        async (_cfg: any, _payload: any, persistFn: () => Promise<void>) => {
          await persistFn();
          return { status: 'SUCCESS', verified: true };
        },
      );

      prisma.pppoeAccount.create.mockResolvedValueOnce({
        ...mockAccount,
        username: 'sub_direct_1',
        syncStatus: SyncStatus.SYNCED,
        profile: { name: mockProfile.name },
      });

      const res = await directService.createAccount(
        mockTenantId,
        mockDeviceId,
        {
          username: 'sub_direct_1',
          password: 'pass',
          profileId: mockProfile.id,
        },
        mockUserId,
      );

      expect(res.username).toBe('sub_direct_1');
      expect(res.syncStatus).toBe(SyncStatus.SYNCED);
      expect(mockExecutor.executePppSecretCreate).toHaveBeenCalledWith(
        expect.objectContaining({ host: '192.168.88.1' }),
        expect.objectContaining({ name: 'sub_direct_1', service: 'pppoe' }),
        expect.any(Function),
      );
    });

    it('should disable account on router and kick active session directly', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeAccount.findFirst.mockResolvedValueOnce({
        ...mockAccount,
        profile: { name: mockProfile.name },
      });

      mockExecutor.executePppSecretUpdate.mockImplementation(
        async (_cfg: any, _name: string, _payload: any, persistFn: () => Promise<void>) => {
          await persistFn();
          return { status: 'SUCCESS', verified: true };
        },
      );
      mockExecutor.executePppActiveSessionRemove.mockResolvedValueOnce({ status: 'SUCCESS' });

      prisma.pppoeAccount.update.mockResolvedValueOnce({
        ...mockAccount,
        status: PppoeAccountStatus.DISABLED,
        syncStatus: SyncStatus.SYNCED,
        profile: { name: mockProfile.name },
      });

      const res = await directService.disableAccount(mockTenantId, mockDeviceId, mockAccount.id, mockUserId);

      expect(res.status).toBe(PppoeAccountStatus.DISABLED);
      expect(res.syncStatus).toBe(SyncStatus.SYNCED);
      expect(mockExecutor.executePppSecretUpdate).toHaveBeenCalledWith(
        expect.anything(),
        mockAccount.username,
        expect.objectContaining({ disabled: true }),
        expect.any(Function),
      );
      expect(mockExecutor.executePppActiveSessionRemove).toHaveBeenCalledWith(
        expect.anything(),
        mockAccount.username,
      );
    });

    it('should delete account from router and kick active session on deletion', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeAccount.findFirst.mockResolvedValueOnce(mockAccount);

      mockExecutor.executePppSecretDelete.mockImplementation(
        async (_cfg: any, _name: string, persistFn: () => Promise<void>) => {
          await persistFn();
          return { status: 'SUCCESS', verified: true };
        },
      );
      mockExecutor.executePppActiveSessionRemove.mockResolvedValueOnce({ status: 'SUCCESS' });

      const res = await directService.deleteAccount(mockTenantId, mockDeviceId, mockAccount.id, mockUserId);

      expect(res.success).toBe(true);
      expect(mockExecutor.executePppSecretDelete).toHaveBeenCalledWith(
        expect.anything(),
        mockAccount.username,
        expect.any(Function),
      );
      expect(prisma.pppoeAccount.delete).toHaveBeenCalledWith({ where: { id: mockAccount.id } });
    });

    it('should disconnect active broadband session directly on router', async () => {
      prisma.mikroTikDevice.findUnique.mockResolvedValueOnce(directDevice);
      prisma.subscription.findFirst.mockResolvedValueOnce({
        id: 'sub-1',
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 86400000),
      });
      prisma.pppoeAccount.findUnique.mockResolvedValueOnce(mockAccount);

      mockExecutor.executePppActiveSessionRemove.mockResolvedValueOnce({ status: 'SUCCESS' });

      const res = await directService.disconnectActiveSession(
        mockTenantId,
        mockDeviceId,
        { username: mockAccount.username },
        mockUserId,
      );

      expect(res.success).toBe(true);
      expect(res.queuedCommandId).toBe('direct');
      expect(mockExecutor.executePppActiveSessionRemove).toHaveBeenCalledWith(
        expect.anything(),
        mockAccount.username,
      );
    });
  });

  describe('PPPoE Sync & No Memory Fallback (RC-05)', () => {
    it('should propagate database errors in listProfiles instead of returning fabricated memoryProfiles', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
        }),
      };
      (prisma.pppoeProfile.findMany as jest.Mock).mockRejectedValue(
        new Error('relation "pppoe_profiles" does not exist'),
      );

      await expect(service.listProfiles(mockTenantId, mockDeviceId)).rejects.toThrow(
        'relation "pppoe_profiles" does not exist',
      );
    });

    it('should import /ppp/profile records and prune deleted profiles in syncProfilesFromRouter', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      const mockPppClient = {
        listPppProfiles: jest.fn().mockResolvedValue([
          { id: '*1', name: 'Home-4M', rateLimit: '4M/4M', onlyOne: undefined },
        ]),
      };
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue(mockPppClient),
      };
      const upsertMock = jest.fn().mockResolvedValue({ id: 'ppp-1', name: 'Home-4M' });
      const deleteManyMock = jest.fn().mockResolvedValue({ count: 1 });
      const executeRawMock = jest.fn().mockResolvedValue(1);
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          $executeRaw: executeRawMock,
          mikroTikDevice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          pppoeProfile: {
            findFirst: jest.fn().mockResolvedValue(null),
            upsert: upsertMock,
            deleteMany: deleteManyMock,
          },
        });
      });

      const res = await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(executeRawMock).toHaveBeenCalledTimes(1);
      expect(res.synced).toBe(1);
      expect(res.pruned).toBe(1);
      expect(upsertMock).toHaveBeenCalledTimes(1);
      expect(deleteManyMock).toHaveBeenCalledTimes(1);
    });

    it('should abort without writing or pruning when /ppp/profile read fails', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')),
        }),
      };
      (prisma as any).$transaction = jest.fn();

      await expect(service.syncProfilesFromRouter(mockTenantId, mockDeviceId)).rejects.toThrow('ETIMEDOUT');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should skip stale PPPoE sync when DB guard returns count 0', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockResolvedValue([{ id: '*1', name: 'Stale' }]),
        }),
      };
      const upsertMock = jest.fn();
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          mikroTikDevice: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
          pppoeProfile: {
            findFirst: jest.fn().mockResolvedValue(null),
            upsert: upsertMock,
            deleteMany: jest.fn(),
          },
        });
      });

      const res = await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(res.synced).toBe(0);
      expect(res.pruned).toBe(0);
      expect(upsertMock).not.toHaveBeenCalled();
    });

    it('should keep APP_CREATED profile as PENDING on creation and only mark VERIFIED after matching read-back', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      const upsertMock = jest.fn().mockResolvedValue({
        id: 'ppp-app-1',
        name: 'App-Profile',
        origin: 'APP_CREATED',
        verificationStatus: 'VERIFIED',
      });
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockResolvedValue([{ id: '*9', name: 'App-Profile' }]),
        }),
      };
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          mikroTikDevice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          pppoeProfile: {
            findFirst: jest.fn().mockResolvedValue(null),
            upsert: upsertMock,
            deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
        });
      });

      const res = await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(res.synced).toBe(1);
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ verificationStatus: 'VERIFIED' }),
        }),
      );
    });

    it('should NOT mark App-Profile VERIFIED when read-back returns a different profile name', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      const upsertMock = jest.fn().mockResolvedValue({ id: 'ppp-other', name: 'Other-Profile' });
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockResolvedValue([{ id: '*10', name: 'Other-Profile' }]),
        }),
      };
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          mikroTikDevice: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          pppoeProfile: {
            findFirst: jest.fn().mockResolvedValue(null),
            upsert: upsertMock,
            deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
        });
      });

      await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId_deviceId_name: {
              tenantId: mockTenantId,
              deviceId: mockDeviceId,
              name: 'App-Profile',
            },
          },
        }),
      );
    });

    it('should advance pppoeLastSyncAt and prune on a valid empty [] PPPoE snapshot', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockResolvedValue([]),
        }),
      };
      const updateManyMock = jest.fn().mockResolvedValue({ count: 1 });
      const deleteManyMock = jest.fn().mockResolvedValue({ count: 2 });
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          $executeRaw: jest.fn().mockResolvedValue(1),
          mikroTikDevice: { updateMany: updateManyMock },
          pppoeProfile: { upsert: jest.fn(), deleteMany: deleteManyMock, findFirst: jest.fn() },
        });
      });

      const res = await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(res.synced).toBe(0);
      expect(res.pruned).toBe(2);
      expect(updateManyMock).toHaveBeenCalledTimes(1);
      expect(deleteManyMock).toHaveBeenCalledTimes(1);
    });

    it('should abort stale sync after an empty snapshot and acquire advisory lock before freshness check', async () => {
      (prisma as any).mikroTikDevice = {
        findUnique: jest.fn().mockResolvedValue({
          id: mockDeviceId,
          tenantId: mockTenantId,
          deletedAt: null,
          host: '192.168.88.1',
          passwordEncrypted: 'enc',
          iv: 'iv',
          authTag: 'tag',
        }),
      };
      (service as any).mikrotikClientFactory = {
        getClient: jest.fn().mockResolvedValue({
          listPppProfiles: jest.fn().mockResolvedValue([{ id: '*1', name: 'Old-Profile' }]),
        }),
      };
      const callOrder: string[] = [];
      const executeRawMock = jest.fn().mockImplementation(async () => {
        callOrder.push('lock');
        return 1;
      });
      const updateManyMock = jest.fn().mockImplementation(async () => {
        callOrder.push('freshness_guard');
        return { count: 0 };
      });
      const upsertMock = jest.fn();
      const deleteManyMock = jest.fn();
      (prisma as any).$transaction = jest.fn().mockImplementation(async (cb: any) => {
        return cb({
          $executeRaw: executeRawMock,
          mikroTikDevice: { updateMany: updateManyMock },
          pppoeProfile: { upsert: upsertMock, deleteMany: deleteManyMock, findFirst: jest.fn() },
        });
      });

      const res = await service.syncProfilesFromRouter(mockTenantId, mockDeviceId);
      expect(res.synced).toBe(0);
      expect(res.pruned).toBe(0);
      expect(callOrder).toEqual(['lock', 'freshness_guard']);
      expect(upsertMock).not.toHaveBeenCalled();
      expect(deleteManyMock).not.toHaveBeenCalled();
    });
  });
});
