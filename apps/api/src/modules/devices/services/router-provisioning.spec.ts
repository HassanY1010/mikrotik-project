import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException, BadRequestException, BadGatewayException } from '@nestjs/common';
import { generateKeyPairSync } from 'crypto';
import { RouterProvisioningService } from './router-provisioning.service';
import { FakeRouterOs } from './router-provisioning-fake-router';
import { PrismaService } from '../../../core/database/prisma.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { EncryptionService } from '../../../core/security/encryption.service';
import { PlanSigningService } from '../../../core/security/signing.service';
import { ProvisionPreviewDto } from '../dto/provision-preview.dto';
import { ProvisionApplyDto } from '../dto/provision-apply.dto';
import { isValidIpv4Cidr } from '../../../core/security/snapshot-integrity.util';
import { attributeMatches } from './provisioning-verification';

/**
 * وصف صريح لحالة قراءة المجموعات (metadata الجديد `collectionReads`):
 * كل المجموعات تمت قراءتها من الراوتر بنجاح. لقطات الاختبار اليدوية
 * الناقصة (بلا بعض الحقول) لا تعني "قراءة فاشلة" — الإعلان الصريح هنا
 * يمنع اعتبار الحقول الغائبة NOT_READ وحجب الخطة، مع بقاء القاعدة
 * سليمة: أي قائمة غير مقروءة فعلاً تبقى تُصنَّف NOT_READ وتحجب الإنشاء.
 */
const ALL_COLLECTIONS_READ_OK: Record<string, 'OK'> = {
  interfaces: 'OK',
  bridges: 'OK',
  bridgePorts: 'OK',
  ipAddresses: 'OK',
  dhcpClients: 'OK',
  dhcpServers: 'OK',
  dhcpNetworks: 'OK',
  natRules: 'OK',
  mangleRules: 'OK',
  filterRules: 'OK',
  routes: 'OK',
  pools: 'OK',
  hotspotServers: 'OK',
  hotspotServerProfiles: 'OK',
  hotspotUserProfiles: 'OK',
  pppoeClients: 'OK',
};

describe('RouterProvisioningService (MikroTik Provisioning Engine Phase 1)', () => {
  let service: RouterProvisioningService;

  const mockEncryptionService = {
    deriveDeterministicSecret: jest.fn().mockReturnValue('mock_prov_derived_secret'),
  };

  const mockMikrotikClient: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    isConnected: jest.fn().mockReturnValue(true),
    getSystemResource: jest.fn().mockResolvedValue({
      uptime: '15d',
      version: '7.15.2',
      cpuLoad: 5,
      freeMemory: 120000000,
      totalMemory: 256000000,
      freeHdd: 30000000,
      totalHdd: 64000000,
    }),
    listInterfaces: jest.fn().mockResolvedValue([
      { name: 'ether1', type: 'ether', running: true, disabled: false },
      { name: 'ether2', type: 'ether', running: true, disabled: false },
      { name: 'ether3', type: 'ether', running: false, disabled: false },
      { name: 'ether4', type: 'ether', running: false, disabled: false },
      { name: 'ether5', type: 'ether', running: false, disabled: false },
    ]),
    listBridges: jest.fn().mockResolvedValue([]),
    listBridgePorts: jest.fn().mockResolvedValue([]),
    listIpAddresses: jest.fn().mockResolvedValue([
      { address: '192.168.88.1/24', interface: 'ether2', disabled: false },
    ]),
    listDhcpClients: jest.fn().mockResolvedValue([]),
    listDhcpServers: jest.fn().mockResolvedValue([]),
    listNatRules: jest.fn().mockResolvedValue([]),
    listRoutes: jest.fn().mockResolvedValue([
      {
        dstAddress: '0.0.0.0/0',
        gateway: '192.168.1.1',
        'gateway-status': '192.168.1.1 reachable via ether1',
        active: true,
        disabled: false,
      },
    ]),
    listHotspotServers: jest.fn().mockResolvedValue([]),
    createBackup: jest.fn().mockResolvedValue({
      filename: 'pre-sudafi-backup.backup',
      size: 52400,
      creationTime: '2026-10-20 12:00:00',
    }),
    runRawCommand: jest.fn().mockResolvedValue(undefined),
    pingHost: jest.fn().mockResolvedValue({
      host: '8.8.8.8',
      packetsSent: 3,
      packetsReceived: 3,
      packetLossPercent: 0,
      avgRttMs: 14.5,
      isReachable: true,
    }),
  };

  const mockClientFactory = {
    getClient: jest.fn().mockResolvedValue(mockMikrotikClient),
  };

  const sampleDevice = {
    id: 'dev-001',
    tenantId: 'tenant-001',
    name: 'Main Router CCR1009',
    host: '192.168.88.1',
    apiPort: 8728,
    restPort: 443,
    useSsl: false,
    username: 'admin',
    passwordEncrypted: 'enc-pass',
    iv: 'iv-sample',
    authTag: 'tag-sample',
    rosVersion: 'V7',
    deletedAt: null,
  };

  const mockPrisma: any = {
    mikroTikDevice: {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'dev-001', isOnline: true }),
    },
    hotspotProfile: {
      upsert: jest.fn().mockResolvedValue({ id: 'prof-001', name: 'hsp-sudafi' }),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockClientFactory.getClient = jest.fn().mockResolvedValue(mockMikrotikClient);
    mockMikrotikClient.runRawCommand = jest.fn().mockResolvedValue(undefined);
    mockMikrotikClient.createBackup = jest.fn().mockResolvedValue({
      filename: 'pre-sudafi-backup.backup',
      size: 52400,
      creationTime: '2026-10-20 12:00:00',
    });
    mockMikrotikClient.pingHost = jest.fn().mockResolvedValue({
      host: '8.8.8.8',
      packetsSent: 3,
      packetsReceived: 3,
      packetLossPercent: 0,
      avgRttMs: 14.5,
      isReachable: true,
    });
    mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
      { address: '192.168.88.1/24', interface: 'ether2', disabled: false },
    ]);
    mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue([
      {
        dstAddress: '0.0.0.0/0',
        gateway: '192.168.1.1',
        'gateway-status': '192.168.1.1 reachable via ether1',
        active: true,
        disabled: false,
      },
    ]);
    mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue([
      { name: 'ether1', type: 'ether', running: true, disabled: false },
      { name: 'ether2', type: 'ether', running: true, disabled: false },
      { name: 'ether3', type: 'ether', running: false, disabled: false },
      { name: 'ether4', type: 'ether', running: false, disabled: false },
      { name: 'ether5', type: 'ether', running: false, disabled: false },
    ]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RouterProvisioningService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: MikrotikClientFactory, useValue: mockClientFactory },
        { provide: EncryptionService, useValue: mockEncryptionService },
      ],
    }).compile();

    service = module.get<RouterProvisioningService>(RouterProvisioningService);
  });

  describe('1. Discovery (استكشاف الشبكة والمنافذ)', () => {
    it('should query live interfaces, bridges, ips, and routes from router', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const snapshot = await service.discover('tenant-001', 'dev-001');

      expect(snapshot).toBeDefined();
      expect(snapshot.interfaces).toHaveLength(5);
      expect(snapshot.interfaces[0].name).toBe('ether1');
      expect(snapshot.ipAddresses).toHaveLength(1);
      expect(snapshot.resource.version).toBe('7.15.2');
      expect(mockMikrotikClient.listInterfaces).toHaveBeenCalled();
    });

    it('should throw NotFoundException if device does not exist or tenant mismatched', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(null);

      await expect(service.discover('tenant-001', 'non-existing-id')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('2. Preview & Conflict Detection (المعاينة وفحص التعارضات)', () => {
    const validDto: ProvisionPreviewDto = {
      template: 'CLEAN_SETUP',
      wan: {
        interface: 'ether1',
        mode: 'DHCP',
        enableNat: true,
      },
      lan: {
        bridgeName: 'bridge-hotspot',
        memberInterfaces: ['ether3', 'ether4', 'ether5'],
        gatewayIp: '10.5.50.1/24',
        poolRange: '10.5.50.10-10.5.50.254',
      },
      hotspot: {
        serverName: 'hs-sudafi',
        profileName: 'hsp-sudafi',
        dnsName: 'login.sudafi.net',
      },
    };

    it('should generate planned steps and valid RouterOS commands', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview('tenant-001', 'dev-001', validDto);

      expect(preview.canProceed).toBe(true);
      expect(preview.plannedSteps.length).toBeGreaterThanOrEqual(4);
      expect(preview.generatedCommands.some((c) => c.stage === 'BRIDGE_SETUP')).toBe(true);
      expect(preview.generatedCommands.some((c) => c.stage === 'WAN_CONFIG')).toBe(true);
      expect(preview.generatedCommands.some((c) => c.stage === 'FIREWALL_NAT')).toBe(true);
      expect(preview.generatedCommands.some((c) => c.stage === 'HOTSPOT_SERVER')).toBe(true);
    });

    it('should detect WAN port already assigned to a Bridge', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listBridgePorts.mockResolvedValueOnce([
        { bridge: 'bridge-local', interface: 'ether1' },
      ]);

      const preview = await service.preview('tenant-001', 'dev-001', validDto);

      expect(preview.canProceed).toBe(false);
      expect(preview.conflicts.some((c) => c.resource === 'WAN_BRIDGE_CONFLICT')).toBe(true);
    });

    it('should detect overlap between WAN port and LAN member interfaces', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const invalidOverlapDto = {
        ...validDto,
        lan: {
          ...validDto.lan,
          memberInterfaces: ['ether1', 'ether2'], // ether1 is WAN!
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', invalidOverlapDto);

      expect(preview.canProceed).toBe(false);
      expect(preview.conflicts.some((c) => c.resource === 'WAN_LAN_OVERLAP')).toBe(true);
    });

    it('should detect IP subnet overlap with existing interfaces', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // Existing router has 10.5.50.1 on ether3
      mockMikrotikClient.listIpAddresses.mockResolvedValueOnce([
        { address: '10.5.50.1/24', interface: 'ether3', disabled: false },
      ]);

      const preview = await service.preview('tenant-001', 'dev-001', {
        ...validDto,
        template: 'CUSTOM',
      });

      expect(preview.canProceed).toBe(false);
      expect(preview.conflicts.some((c) => c.resource === 'IP_SUBNET_OVERLAP')).toBe(true);
    });

    it('should flag requiresCleanConfirmation when CLEAN_SETUP is chosen on in-use router', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // Router has multiple IPs and bridges
      mockMikrotikClient.listBridges.mockResolvedValueOnce([{ name: 'bridge-lan' }]);

      const preview = await service.preview('tenant-001', 'dev-001', validDto);

      expect(preview.requiresCleanConfirmation).toBe(true);
      expect(preview.warnings.some((w) => w.type === 'CLEAN_SETUP_IN_USE_ROUTER')).toBe(true);
    });
  });

  describe('3. Apply Provisioning (التنفيذ الفعلي والأمان والنسخ الاحتياطي)', () => {
    const applyDto: ProvisionApplyDto = {
      template: 'CLEAN_SETUP',
      cleanSetupConfirmed: true,
      allowOverwrite: true,
      wan: {
        interface: 'ether1',
        mode: 'DHCP',
        enableNat: true,
      },
      lan: {
        bridgeName: 'bridge-hotspot',
        memberInterfaces: ['ether3', 'ether4'],
        gatewayIp: '10.5.50.1/24',
      },
      hotspot: {
        serverName: 'hs-sudafi',
        profileName: 'hsp-sudafi',
        dnsName: 'login.sudafi.net',
      },
      // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً في هذه الحالة (ليست قيمة
      // افتراضية في الكود) — بدونها يبقى إثبات الإنترنت UNKNOWN ولا يُعلن
      // النجاح الكامل لخطة اتصال.
      internetProbeTarget: '9.9.9.9',
    };

    it('should block execution if cleanSetupConfirmed is missing on in-use router', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listBridges.mockResolvedValueOnce([{ name: 'bridge-existing' }]);

      const unconfirmedDto: ProvisionApplyDto = {
        ...applyDto,
        cleanSetupConfirmed: false,
      };

      await expect(
        service.apply('tenant-001', 'dev-001', unconfirmedDto, 'user-01'),
      ).rejects.toThrow(ConflictException);

      expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
    });

    it('should block execution if conflicts exist and allowOverwrite is false', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listBridgePorts.mockResolvedValueOnce([
        { bridge: 'bridge-main', interface: 'ether1' },
      ]);

      const safeDto: ProvisionApplyDto = {
        ...applyDto,
        allowOverwrite: false,
      };

      await expect(service.apply('tenant-001', 'dev-001', safeDto, 'user-01')).rejects.toThrow(
        ConflictException,
      );

      expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
    });

    it('should create pre-backup, execute commands sequentially, verify and sync with DB', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotServers.mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);
      // Live RouterOS simulation: every print/add/set is served by FakeRouterOs,
      // so STAGE 3 verification reads back exactly what STAGE 2 wrote.
      const fakeRouter = new FakeRouterOs();
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.success).toBe(true);
      expect(result.backupFilename).toBe('pre-sudafi-backup.backup');
      expect(mockMikrotikClient.createBackup).toHaveBeenCalledWith(
        expect.any(String),
        'mock_prov_derived_secret',
      );
      const preBackupStage = result.executedStages.find((s) => s.stage === 'PRE_BACKUP');
      expect(preBackupStage?.command).toContain('password=******');
      expect(preBackupStage?.command).not.toContain('mock_prov_derived_secret');
      expect(mockMikrotikClient.runRawCommand).toHaveBeenCalled();
      expect(result.executedStages.some((s) => s.stage === 'PRE_BACKUP')).toBe(true);
      expect(result.executedStages.some((s) => s.stage === 'BRIDGE_SETUP')).toBe(true);
      expect(result.executedStages.some((s) => s.stage === 'HOTSPOT_SERVER')).toBe(true);
      expect(result.verification.overallStatus).toBe('VERIFIED_READY');
      expect(mockPrisma.hotspotProfile.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenantId_deviceId_name: {
              tenantId: 'tenant-001',
              deviceId: 'dev-001',
              name: 'hsp-sudafi',
            },
          }),
        }),
      );

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });

    it('should abort safely if pre-backup fails (preventing unbacked changes)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.createBackup.mockRejectedValueOnce(new Error('Out of disk space'));

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.success).toBe(false);
      expect(result.failedStage).toBe('PRE_BACKUP');
      expect(result.failureReason).toContain('Out of disk space');
      expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
    });

    it('should halt on command failure and return explicit recovery instructions referencing backup', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // Simulate failure during Hotspot profile creation
      mockMikrotikClient.runRawCommand.mockImplementation(async (words: string[]) => {
        if (words.some((w) => w.includes('hotspot/profile'))) {
          throw new Error('Profile quota syntax error');
        }
      });

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.success).toBe(false);
      expect(result.failedStage).toBe('HOTSPOT_PROFILE');
      expect(result.recoveryInstructions).toContain('pre-sudafi-backup.backup');
    });

    it('should adapt idempotently if resources already exist', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // The bridge already exists on the router: RouterOS rejects the add with
      // "already have bridge with this name" even though discovery missed it.
      // The engine must read the live object and compare it with the plan —
      // never treat "already exists" as an automatic success.
      const fakeRouter = new FakeRouterOs({
        seed: {
          '/interface/bridge': [{ name: 'bridge-hotspot', comment: 'SudaFi Hotspot Bridge' }],
        },
      });
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);
      mockMikrotikClient.listHotspotServers.mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.success).toBe(true);
      const bridgeStage = result.executedStages.find((s) => s.stage === 'BRIDGE_SETUP');
      // The live object matched the plan, so the stage is SKIPPED_VERIFIED —
      // never a blind SUCCESS for a command that was rejected by RouterOS.
      expect(bridgeStage?.status).toBe('SKIPPED_VERIFIED');
      expect(bridgeStage?.error).toContain('مطابقة للخطة');

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });

    it('C3: duplicate at execution with an equivalent-notated pool is MATCHED_EXISTING — never a /ip/pool/set', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      // Stale discovery says the pool is absent (so the add is planned), while
      // the live router already carries it — written as split intervals that
      // describe the SAME address set as the desired range.
      const fakeRouter = new FakeRouterOs({
        seed: {
          '/ip/pool': [
            {
              name: 'hs-pool-sudafi',
              // Same address set as 10.5.50.10-10.5.50.254, written as split
              // intervals — plus the comment this tool writes, modelling a pool
              // provisioned by an earlier run of this same engine.
              ranges: '10.5.50.10-10.5.50.200,10.5.50.201-10.5.50.254',
              comment: 'SudaFi Hotspot Pool',
            },
          ],
        },
      });
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listIpPools = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);

      const dto: ProvisionApplyDto = {
        ...applyDto,
        lan: { ...applyDto.lan, poolRange: '10.5.50.10-10.5.50.254' },
      };
      const result = await service.apply('tenant-001', 'dev-001', dto, 'user-01');

      const poolStage = result.executedStages.find((s) =>
        String(s.command ?? '').includes('/ip/pool/add'),
      );
      expect(poolStage).toBeDefined();
      expect(poolStage?.action).toBe('MATCHED_EXISTING');
      expect(poolStage?.status).toBe('SKIPPED_VERIFIED');
      expect(String(poolStage?.error)).toContain('مطابق');

      // Semantic equality short-circuits before any rewrite: neither the
      // engine nor the router ever sees a /ip/pool/set for this pool.
      expect(
        result.executedStages.some((s) => String(s.command ?? '').includes('/ip/pool/set')),
      ).toBe(false);
      expect(fakeRouter.commandLog.some((w) => w[0] === '/ip/pool/set')).toBe(false);
      expect(result.success).toBe(true);

      // Restore the baseline mock state expected by the tests that follow.
      delete (mockMikrotikClient as { listIpPools?: unknown }).listIpPools;
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });
  });

  describe('4. Multi-Point Verification (التحقق المتعدد من الشبكة والإنترنت والهوتسبوت)', () => {
    it('should detect when Hotspot is operational but Internet is unreachable', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.pingHost.mockResolvedValue({
        host: '8.8.8.8',
        packetsSent: 3,
        packetsReceived: 0,
        packetLossPercent: 100,
        isReachable: false,
      });
      mockMikrotikClient.listHotspotServers.mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);
      // Live router simulation so every plan assertion except the failed ping
      // is proven by an actual read-back.
      const fakeRouter = new FakeRouterOs();
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        allowOverwrite: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        // المشغّل حدّد وجهة اختبار صراحةً؛ الفحص الخارجي يفشل فيها هنا
        // (المحاكي يرفض كل الضوابط) — الإنترنت لا يُثبت أبداً.
        internetProbeTarget: '9.9.9.9',
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.verification.internetReachable).toBe(false);
      expect(result.verification.hotspotOperational).toBe(true);
      expect(result.verification.diagnosticsMessage).toContain(
        'تعذر إعلان نجاح كامل: فحص الاتصال الخارجي (Ping) فشل',
      );

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
    });
  });

  describe('5. Critical Safety Guarantees (ضمانات الأمان الصارمة والنسخ الاحتياطي)', () => {
    it('should strictly block bridging direct management IP port even if allowOverwrite is true', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const lockoutDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        allowOverwrite: true, // Attempt generic overwrite
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' }, // ether2 has 192.168.88.1 (host IP)
      };

      await expect(
        service.apply('tenant-001', 'dev-001', lockoutDto, 'user-01'),
      ).rejects.toThrow(ConflictException);

      expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
    });

    it('should halt safely without changes if client lacks createBackup method and skipBackupOnError is false', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const clientWithoutBackup = { ...mockMikrotikClient, createBackup: undefined };
      mockClientFactory.getClient.mockResolvedValue(clientWithoutBackup);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        allowOverwrite: true,
        skipBackupOnError: false,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-01');

      expect(result.success).toBe(false);
      expect(result.failedStage).toBe('PRE_BACKUP');
      expect(result.failureReason).toContain('لا يدعم إنشاء نسخة احتياطية آمنة');
      expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
    });

    it('should mask PPPoE passwords in preview commands and executed logs to prevent credential leakage', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: {
          interface: 'ether1',
          mode: 'PPPOE',
          pppoeUser: 'isp_user_test',
          pppoePassword: 'SuperSecretPassword123!',
        },
        lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);
      const wanCmd = preview.generatedCommands.find((c) => c.stage === 'WAN_CONFIG');

      expect(wanCmd).toBeDefined();
      expect(wanCmd!.command).toContain('=user=isp_user_test');
      expect(wanCmd!.command).toContain('=password=********');
      expect(wanCmd!.command).not.toContain('SuperSecretPassword123!');
    });

    it('should detect direct IP on member interface and flag critical conflict if it matches device.host', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice); // device.host is '192.168.88.1'
      mockMikrotikClient.listIpAddresses.mockResolvedValue([
        { address: '192.168.88.1/24', interface: 'ether2', disabled: false },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      const lockoutConflict = preview.conflicts.find((c) => c.resource === 'MANAGEMENT_PORT_BRIDGED');
      expect(lockoutConflict).toBeDefined();
      expect(lockoutConflict!.details).toContain('فقدان الاتصال بالراوتر');

      const directIpWarning = preview.warnings.find((w) => w.type === 'PORT_DIRECT_IP_RISK');
      expect(directIpWarning).toBeDefined();
      expect(directIpWarning!.severity).toBe('CRITICAL');
    });

    it('should avoid generating duplicate Bridge, IP and NAT commands if already present in router discovery', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // Simulate existing bridge, existing IP on bridge, and existing NAT
      mockMikrotikClient.listBridges.mockResolvedValue([{ name: 'bridge-hotspot' }]);
      mockMikrotikClient.listIpAddresses.mockResolvedValue([
        { address: '10.5.50.1/24', interface: 'bridge-hotspot', disabled: false },
      ]);
      mockMikrotikClient.listNatRules.mockResolvedValue([
        { chain: 'srcnat', action: 'masquerade', outInterface: 'ether1', disabled: false },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify no duplicate BRIDGE_SETUP
      expect(preview.generatedCommands.some((c) => c.stage === 'BRIDGE_SETUP')).toBe(false);
      // Verify no duplicate LAN_IP
      expect(preview.generatedCommands.some((c) => c.stage === 'LAN_IP')).toBe(false);
      // Verify no duplicate FIREWALL_NAT
      expect(preview.generatedCommands.some((c) => c.stage === 'FIREWALL_NAT')).toBe(false);
      // Verify new port is still added
      expect(preview.generatedCommands.some((c) => c.stage === 'BRIDGE_PORT')).toBe(true);
    });
  });

  describe('6. Anti-Sharing & Security Policies (سياسات الحماية ومكافحة مشاركة الإنترنت)', () => {
    it('should include anti-tethering, client isolation, management drop and DNS redirect commands by default', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // 1. Verify Anti-Tethering Mangle rule
      const antiTetheringCmd = preview.generatedCommands.find(
        (c) => c.stage === 'SECURITY_POLICIES' && c.command.includes('SudaFi_Anti_Tethering_TTL'),
      );
      expect(antiTetheringCmd).toBeDefined();
      expect(antiTetheringCmd!.command).toContain('=action=change-ttl =new-ttl=set:1');
      expect(antiTetheringCmd!.command).toContain('=out-interface=bridge-hotspot');

      // 2. Verify Client Isolation on bridge member port
      const bridgePortCmd = preview.generatedCommands.find(
        (c) => c.stage === 'BRIDGE_PORT' && c.command.includes('ether2'),
      );
      expect(bridgePortCmd).toBeDefined();
      expect(bridgePortCmd!.command).toContain('=horizon=1');

      // 3. Verify Management Access Drop
      const mgmtDropCmd = preview.generatedCommands.find(
        (c) => c.stage === 'SECURITY_POLICIES' && c.command.includes('SudaFi_Drop_Subscriber_Admin_Ports'),
      );
      expect(mgmtDropCmd).toBeDefined();
      expect(mgmtDropCmd!.command).toContain('=dst-port=22,23,8291,8728,8729 =action=drop');

      // 4. Verify DNS Redirection (UDP and TCP)
      const dnsUdpCmd = preview.generatedCommands.find(
        (c) => c.stage === 'SECURITY_POLICIES' && c.command.includes('SudaFi_Force_DNS_UDP'),
      );
      const dnsTcpCmd = preview.generatedCommands.find(
        (c) => c.stage === 'SECURITY_POLICIES' && c.command.includes('SudaFi_Force_DNS_TCP'),
      );
      expect(dnsUdpCmd).toBeDefined();
      expect(dnsTcpCmd).toBeDefined();

      // 5. Verify Security Report contains realistic effect and known limitations
      expect(preview.securityPoliciesReport).toBeDefined();
      expect(preview.securityPoliciesReport.length).toBeGreaterThanOrEqual(5);

      const antiTetheringReport = preview.securityPoliciesReport.find((r) => r.id === 'ANTI_TETHERING');
      expect(antiTetheringReport).toBeDefined();
      expect(antiTetheringReport!.realisticEffect).toContain('Mobile Hotspot');
      expect(antiTetheringReport!.knownLimitations).toContain('Rooted Android');
    });

    it('should respect independent toggles to disable specific security policies', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: false,
          clientIsolation: false,
          protectManagementAccess: true,
          forceRouterDns: false,
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify Anti-Tethering is NOT generated
      expect(preview.generatedCommands.some((c) => c.command.includes('SudaFi_Anti_Tethering_TTL'))).toBe(false);

      // Verify Bridge port does NOT have horizon
      const bridgePortCmd = preview.generatedCommands.find((c) => c.stage === 'BRIDGE_PORT');
      expect(bridgePortCmd!.command).not.toContain('=horizon=1');

      // Verify DNS redirect is NOT generated
      expect(preview.generatedCommands.some((c) => c.command.includes('SudaFi_Force_DNS_UDP'))).toBe(false);

      // Verify Management drop is still generated
      expect(preview.generatedCommands.some((c) => c.command.includes('SudaFi_Drop_Subscriber_Admin_Ports'))).toBe(true);

      // Verify report statuses
      const tetheringReport = preview.securityPoliciesReport.find((r) => r.id === 'ANTI_TETHERING');
      expect(tetheringReport!.status).toBe('DISABLED');
      const mgmtReport = preview.securityPoliciesReport.find((r) => r.id === 'PROTECT_MANAGEMENT');
      expect(mgmtReport!.status).toBe('PROPOSED');
    });

    it('should verify security policies during apply and mark verification successful', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      // Live router simulation: verification must read back what was written.
      const fakeRouter = new FakeRouterOs();
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: true,
          protectManagementAccess: true,
        },
        // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
        internetProbeTarget: '9.9.9.9',
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.success).toBe(true);
      expect(result.verification.securityPoliciesVerified).toBe(true);
    });

    it('should mark securityPoliciesVerified as false if anti-tethering rule is missing on router during verification', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: true,
        },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.verification.securityPoliciesVerified).toBe(false);
    });

    it('should avoid duplicating mangle and filter rules if already present in router discovery snapshot', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: true,
          protectManagementAccess: true,
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify that Mangle TTL and Filter Drop are not added again because they already exist on router
      expect(preview.generatedCommands.some((c) => c.command.includes('SudaFi_Anti_Tethering_TTL'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('SudaFi_Drop_Subscriber_Admin_Ports'))).toBe(false);

      // And report reflects ACTIVE_ON_ROUTER
      const ttlReport = preview.securityPoliciesReport.find((r) => r.id === 'ANTI_TETHERING');
      expect(ttlReport!.status).toBe('ACTIVE_ON_ROUTER');
      const mgmtReport = preview.securityPoliciesReport.find((r) => r.id === 'PROTECT_MANAGEMENT');
      expect(mgmtReport!.status).toBe('ACTIVE_ON_ROUTER');
    });

    it('should generate both default user profile and named user profile matching cards service', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // The readable state DIFFERS from the desired one ⇒ the conditional
      // `set` is emitted only now (rule B: no change without a proven need).
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'default', sharedUsers: 2, keepaliveTimeout: '10m' },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '5M/10M',
          dnsName: 'login.sudafi.net',
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // 1. Check default profile set command (emitted because shared-users and
      //    keepalive-timeout were read and differ from the desired values)
      const defaultProfileCmd = preview.generatedCommands.find((c) =>
        c.command.includes('/ip/hotspot/user/profile/set') && (c.command.includes('=.id=*0') || c.command.includes('=.id=default')),
      );
      expect(defaultProfileCmd).toBeDefined();
      expect(defaultProfileCmd!.command).toContain('=shared-users=1');
      expect(defaultProfileCmd!.command).toContain('=keepalive-timeout=2m');

      // 2. Check named user profile add command for cards
      const namedProfileCmd = preview.generatedCommands.find((c) =>
        c.command.includes('/ip/hotspot/user/profile/add =name=hsp-sudafi'),
      );
      expect(namedProfileCmd).toBeDefined();
      expect(namedProfileCmd!.command).toContain('=rate-limit=5M/10M');
      expect(namedProfileCmd!.command).toContain('=shared-users=1');
    });

    it('should NOT touch the default user profile when the read state already matches (rule B)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'default', sharedUsers: 1, keepaliveTimeout: '2m' },
      ]);

      const preview = await service.preview('tenant-001', 'dev-001', {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '5M/10M',
          dnsName: 'login.sudafi.net',
        },
      });

      // No proven difference ⇒ no blind `set` against a guessed `*0` id
      expect(
        preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/user/profile/set')),
      ).toBe(false);
      const audit = (preview.resourceAudits ?? []).find(
        (a) => a.resourceType === 'Hotspot User Profile' && a.identifier === 'default',
      );
      expect(audit?.action).toBe('USE_EXISTING');
    });

    it('should set horizon=1 on existing bridge member port if horizon is not set', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([
        { name: 'bridge-hotspot' },
      ]);
      mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
        { bridge: 'bridge-hotspot', interface: 'ether3', horizon: 0 },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          clientIsolation: true,
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify that bridge port add is not called, but set horizon=1 is called
      expect(preview.generatedCommands.some((c) => c.command.includes('/interface/bridge/port/add'))).toBe(false);
      const setHorizonCmd = preview.generatedCommands.find((c) =>
        c.command.includes('/interface/bridge/port/set') && c.command.includes('=horizon=1'),
      );
      expect(setHorizonCmd).toBeDefined();
    });

    it('should strictly downgrade overallStatus from VERIFIED_READY to PARTIALLY_VERIFIED if security policies are unverified', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // Hotspot is operational, ping reachable, but mangle rules missing
      mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false },
      ]);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      // Live router simulation: every other plan assertion is proven by a
      // read-back — only the security policies stay unproven.
      const fakeRouter = new FakeRouterOs();
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: true,
        },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      // Crucial requirement: NEVER VERIFIED_READY when essential security checks cannot be confirmed
      expect(result.verification.securityPoliciesVerified).toBe(false);
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.verification.diagnosticsMessage).toContain(
        'تعذر إعلان نجاح كامل: سياسات الحماية (TTL Lock وعزل منافذ الإدارة) (غير مطابق)',
      );
    });

    it('should verify packet flow direction: anti-tethering matches only downstream bridge and leaves WAN upstream untouched', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: true,
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);
      const ttlCommand = preview.generatedCommands.find((c) => c.command.includes('SudaFi_Anti_Tethering_TTL'));

      expect(ttlCommand).toBeDefined();
      // Packet Flow guarantees:
      // 1. Must be in postrouting
      expect(ttlCommand!.command).toContain('=chain=postrouting');
      // 2. Must target subscriber bridge interface
      expect(ttlCommand!.command).toContain('=out-interface=bridge-hotspot');
      // 3. Must NEVER target WAN interface (which would kill upstream normal internet traffic)
      expect(ttlCommand!.command).not.toContain('=out-interface=ether1');
      // 4. Must NEVER be in prerouting
      expect(ttlCommand!.command).not.toContain('=chain=prerouting');
    });

    it('should preserve custom user profiles created by the client and only touch default and named profile', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'default', sharedUsers: 5 },
        { name: 'custom-vip-profile', sharedUsers: 3, rateLimit: '20M/20M' },
        { name: 'staff-profile', sharedUsers: 2, rateLimit: '10M/10M' },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify that commands touch default and add hsp-sudafi, but NEVER remove or alter custom-vip-profile or staff-profile
      const profileCommands = preview.generatedCommands.filter((c) => c.stage === 'HOTSPOT_PROFILE');
      for (const cmd of profileCommands) {
        expect(cmd.command).not.toContain('custom-vip-profile');
        expect(cmd.command).not.toContain('staff-profile');
      }
    });
  });

  describe('7. Direct IP & Out-of-Band Management Protection (حماية منافذ الإدارة المستقلة)', () => {
    it('should block execution with CRITICAL conflict DIRECT_IP_PORT_BRIDGED when member interface has IP different from device.host', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
        ...sampleDevice,
        host: '10.0.0.50', // Connected via WAN or tunnel
      });
      mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
        { address: '10.0.0.50/24', interface: 'ether1', disabled: false },
        { address: '192.168.99.1/24', interface: 'ether5', disabled: false }, // Out-of-band management port
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'STATIC', staticIp: '10.0.0.50/24', staticGateway: '10.0.0.1' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2', 'ether5'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Verify that canProceed is blocked
      expect(preview.canProceed).toBe(false);

      // Verify conflict details
      const oobConflict = preview.conflicts.find((c) => c.resource === 'DIRECT_IP_PORT_BRIDGED');
      expect(oobConflict).toBeDefined();
      expect(oobConflict?.existingValue).toContain('192.168.99.1/24');
      expect(oobConflict?.proposedValue).toContain('ether5');

      // Verify critical warning is emitted
      const oobWarning = preview.warnings.find((w) => w.type === 'PORT_DIRECT_IP_RISK');
      expect(oobWarning?.severity).toBe('CRITICAL');
      expect(oobWarning?.message).toContain('خارج النطاق');
    });
  });

  describe('8. HOTSPOT_PROFILE Idempotency, Differential Updates & already exists (إصلاح البروفايل الموجود مسبقاً)', () => {
    it('should NOT generate add or update command if existing profile properties match desired rateLimit', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'default', sharedUsers: 1 },
        { name: 'hsp-sudafi', rateLimit: '2M/5M', sharedUsers: 1, id: '*P1' },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      // Neither add nor set should be generated for hsp-sudafi user profile since properties match
      const namedUserProfileCmds = preview.generatedCommands.filter(
        (c) => c.stage === 'HOTSPOT_PROFILE' && c.command.includes('/ip/hotspot/user/profile') && c.command.includes('hsp-sudafi'),
      );
      expect(namedUserProfileCmds.length).toBe(0);
    });

    it('should generate explicit set update command if existing profile has different rateLimit', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'default', sharedUsers: 1 },
        { name: 'hsp-sudafi', rateLimit: '512k/1M', sharedUsers: 1, id: '*P1' }, // Slow speed
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '4M/10M', // Desired speed
        },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      const updateCmd = preview.generatedCommands.find(
        (c) => c.stage === 'HOTSPOT_PROFILE' && c.command.includes('/ip/hotspot/user/profile/set') && c.command.includes('hsp-sudafi'),
      );
      expect(updateCmd).toBeDefined();
      expect(updateCmd?.command).toContain('=rate-limit=4M/10M');
      expect(updateCmd?.description).toContain('تحديث بروفايل مستخدمي الكروت');
    });

    it('should adapt and verify when already exists error occurs with matching rateLimit', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest
        .fn()
        .mockResolvedValueOnce([]) // Profile not yet detected in initial preview
        .mockResolvedValue([{ name: 'hsp-sudafi', rateLimit: '2M/5M', sharedUsers: 1 }]); // Detected upon already exists
      // The profile already exists on the live router: the fake rejects the
      // add exactly like RouterOS ("already have user profile with this name")
      // and holds the matching row that STAGE 3 must read back.
      const fakeRouter = new FakeRouterOs({
        seed: {
          '/ip/hotspot/user/profile': [
            {
              name: 'hsp-sudafi',
              'rate-limit': '2M/5M',
              'shared-users': '1',
              'keepalive-timeout': '2m',
              'status-autorefresh': '1m',
              'transparent-proxy': 'no',
              'mac-cookie-timeout': '1d',
            },
          ],
        },
      });
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
        },
        // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
        internetProbeTarget: '9.9.9.9',
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.success).toBe(true);
      const stageLog = result.executedStages.find(
        (s) => s.stage === 'HOTSPOT_PROFILE' && s.command?.includes('/user/profile') && s.command?.includes('hsp-sudafi'),
      );
      // The rejected add was reconciled against a live read: the stage is
      // SKIPPED_VERIFIED, never a blind SUCCESS.
      expect(stageLog?.status).toBe('SKIPPED_VERIFIED');
      expect(stageLog?.error).toContain('تطابقت خصائصه وسرعته الفعلية');

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });

    it('should safely update existing profile when already exists error occurs with different rateLimit', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotProfiles = jest
        .fn()
        .mockResolvedValueOnce([]) // Not in initial discovery
        .mockResolvedValueOnce([{ name: 'hsp-sudafi', rateLimit: '512k/512k', sharedUsers: 1, id: '*P1' }]) // Found with old speed
        .mockResolvedValue([{ name: 'hsp-sudafi', rateLimit: '2M/5M', sharedUsers: 1, id: '*P1' }]); // Re-verified with new speed
      // The profile exists on the live router with the OLD speed: the fake
      // rejects the add like RouterOS and stores the 512k row. The typed
      // update must be written back into the simulated router so STAGE 3 can
      // read the new speed from an actual print.
      const fakeRouter = new FakeRouterOs({
        seed: {
          '/ip/hotspot/user/profile': [
            {
              name: 'hsp-sudafi',
              'rate-limit': '512k/512k',
              'shared-users': '1',
              'keepalive-timeout': '2m',
              'status-autorefresh': '1m',
              'transparent-proxy': 'no',
              'mac-cookie-timeout': '1d',
            },
          ],
        },
      });
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.updateHotspotProfile = jest.fn(
        async (name: string, attrs: Record<string, unknown>) => {
          fakeRouter.applyTypedUpdate('/ip/hotspot/user/profile', name, attrs);
        },
      );
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
        },
        // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
        internetProbeTarget: '9.9.9.9',
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.success).toBe(true);
      expect(mockMikrotikClient.updateHotspotProfile).toHaveBeenCalledWith('hsp-sudafi', { rateLimit: '2M/5M' });

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.updateHotspotProfile = jest.fn().mockResolvedValue(undefined);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });

    it('should halt provisioning and fail if already exists occurs and profile cannot be verified', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      // listHotspotProfiles returns empty (cannot verify existing profile)
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.runRawCommand.mockImplementation(async (words: string[]) => {
        if (words[0] === '/ip/hotspot/user/profile/add') {
          throw new Error('failure: already exists');
        }
      });

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.success).toBe(false);
      expect(result.failedStage).toBe('HOTSPOT_PROFILE');
      expect(result.failureReason).toContain('تعذر التحقق من خصائصه وسرعته الفعلية');
    });

    it('should downgrade overallStatus to PARTIALLY_VERIFIED if router profile rateLimit does not match requested rateLimit', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'hsp-sudafi', rateLimit: '1M/1M' }, // Does not match 2M/5M
      ]);
      // Live router simulation: the profile row exists with the OLD speed so
      // the plan issues a `set` — while the typed read still reports 1M/1M,
      // proving the speed check reads the real router instead of assuming.
      const fakeRouter = new FakeRouterOs({
        seed: {
          '/ip/hotspot/user/profile': [{ name: 'hsp-sudafi', 'rate-limit': '1M/1M' }],
        },
      });
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([
        { chain: 'postrouting', action: 'change-ttl', comment: 'SudaFi_Anti_Tethering_TTL', disabled: false },
      ]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([
        { chain: 'input', action: 'drop', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', disabled: false },
      ]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
        },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.verification.profileSpeedVerified).toBe(false);
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.verification.diagnosticsMessage).toContain(
        'تعذر إعلان نجاح كامل: سرعة بروفايل الهوتسبوت (غير مطابق)',
      );

      // Restore the baseline mock state expected by the tests that follow.
      mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([]);
    });
  });

  describe('9. WAN Security & Rule Ordering (أمان بطاقة الإنترنت وترتيب القواعد)', () => {
    it('should order established/related accept rule BEFORE WAN drop rule and prevent duplicates', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          protectManagementAccess: true,
          protectWanAccess: true,
        } as any,
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      const filterCommands = preview.generatedCommands.filter(
        (c) => c.command.includes('/ip/firewall/filter/add'),
      );

      const acceptIndex = filterCommands.findIndex((c) => c.command.includes('SudaFi_Accept_Established_Related'));
      const wanDropIndex = filterCommands.findIndex((c) => c.command.includes('SudaFi_Drop_WAN_Admin_Ports'));

      expect(acceptIndex).toBeGreaterThanOrEqual(0);
      expect(wanDropIndex).toBeGreaterThan(acceptIndex); // Accept must strictly precede Drop
      expect(filterCommands[wanDropIndex].command).toContain('=in-interface=ether1');
    });

    it('should sanitize credentials in commands display and never leak passwords or secrets', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const previewDto: ProvisionPreviewDto = {
        template: 'CUSTOM',
        wan: { interface: 'ether1', mode: 'PPPOE', pppoeUser: 'secret-user', pppoePassword: 'UltraSecretPassword99!' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      for (const cmd of preview.generatedCommands) {
        expect(cmd.command).not.toContain('UltraSecretPassword99!');
        if (cmd.command.includes('password=')) {
          expect(cmd.command).toContain('password=********');
        }
      }
    });
  });

  describe('10. Captive Portal File Detection (التحقق من ملفات صفحة الدخول)', () => {
    it('should set portalFilesVerified to true when login.html is present in router filesystem', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
        { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
      ]);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'hsp-sudafi', rateLimit: '2M/5M' },
      ]);
      mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);
      // Live router simulation: verification must read back what was written.
      const fakeRouter = new FakeRouterOs();
      mockMikrotikClient.runRawCommand = jest.fn(fakeRouter.runRawCommand);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        securityPolicies: {
          antiTethering: false,
          protectManagementAccess: false,
        },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
          htmlDirectory: 'hotspot',
        },
        // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
        internetProbeTarget: '9.9.9.9',
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.verification.portalFilesVerified).toBe(true);
      expect(result.verification.overallStatus).toBe('VERIFIED_READY');
    });

    it('should warn and set portalFilesVerified to false if login.html is missing from router filesystem', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue([
        { type: '!re', attributes: { name: 'skins/default.png', size: '2048' } },
        // login.html is missing!
      ]);
      mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([
        { name: 'hsp-sudafi', rateLimit: '2M/5M' },
      ]);
      mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([
        { name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false, invalid: false },
      ]);

      const applyDto: ProvisionApplyDto = {
        template: 'CUSTOM',
        cleanSetupConfirmed: true,
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: {
          profileName: 'hsp-sudafi',
          defaultRateLimit: '2M/5M',
          htmlDirectory: 'hotspot',
        },
      };

      const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-admin');

      expect(result.verification.portalFilesVerified).toBe(false);
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.verification.diagnosticsMessage).toContain('login.html / alogin.html');
    });
  });

  describe('11. RouterOS 7 Pre-Programmed Router Preview (L009UiGS Support)', () => {
    it('should generate non-zero planned steps and commands for pre-programmed RouterOS 7 router', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
        ...sampleDevice,
        name: 'L009UiGS-Sudafi',
        rosVersion: 'V7',
        host: '192.168.88.1',
      });

      // Pre-programmed router state with existing bridge, hotspot, dhcp, ip
      mockMikrotikClient.listBridges.mockResolvedValueOnce([{ id: '*1', name: 'bridge-hotspot', disabled: false }]);
      mockMikrotikClient.listHotspotServers.mockResolvedValueOnce([
        { id: '*1', name: 'hs-sudafi', interface: 'bridge-hotspot', disabled: false },
      ]);
      mockMikrotikClient.listDhcpServers.mockResolvedValueOnce([
        { id: '*1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', disabled: false },
      ]);
      mockMikrotikClient.listIpAddresses.mockResolvedValueOnce([
        { id: '*1', address: '10.5.50.1/24', interface: 'bridge-hotspot', disabled: false },
        { id: '*2', address: '192.168.88.1/24', interface: 'ether1', disabled: false },
      ]);

      const previewDto: ProvisionPreviewDto = {
        template: 'CLEAN_SETUP',
        wan: { interface: 'ether1', mode: 'DHCP' },
        lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2', 'ether3'], gatewayIp: '10.5.50.1/24' },
        hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
      };

      const preview = await service.preview('tenant-001', 'dev-001', previewDto);

      expect(preview.routerVersion).toContain('V7');
      expect(preview.plannedSteps.length).toBeGreaterThan(0);
      expect(preview.generatedCommands.length).toBeGreaterThan(0);
      expect(preview.requiresCleanConfirmation).toBe(true);

      // Verify that every command has non-empty command and description
      for (const cmd of preview.generatedCommands) {
        expect(cmd.command).toBeDefined();
        expect(cmd.command.length).toBeGreaterThan(0);
        expect(cmd.description).toBeDefined();
        expect(cmd.stage).toBeDefined();
      }
    });

    describe('12. Local Discovery & Execution Architecture (معمارية الاستكشاف والتنفيذ المحلي)', () => {
      it('should use client-provided snapshot in preview() without calling backend discover()', async () => {
        // Spy on discover method to ensure it is NEVER called when snapshot is provided
        const discoverSpy = jest.spyOn(service, 'discover');

        const clientSnapshot = {
          resource: {
            uptime: '5d12h',
            version: '7.16.2',
            cpuLoad: 5,
            freeMemory: 100000000,
            totalMemory: 256000000,
            freeHdd: 50000000,
            totalHdd: 128000000,
          },
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
          ],
          bridges: [{ name: 'bridge-local' }],
          bridgePorts: [{ interface: 'ether2', bridge: 'bridge-local' }],
          ipAddresses: [{ address: '192.168.88.1/24', interface: 'ether1' }],
          dhcpServers: [],
          dhcpClients: [],
          natRules: [],
          routes: [],
          hotspotServers: [],
        };

        const previewDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: clientSnapshot,
          snapshotHash: 'mock-hash-abcdef123456',
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', previewDto);

        expect(discoverSpy).not.toHaveBeenCalled();
        expect(preview.plannedSteps.length).toBeGreaterThan(0);
        expect(preview.generatedCommands.length).toBeGreaterThan(0);
        expect(preview.discovery.interfaces.length).toBe(2);

        discoverSpy.mockRestore();
      });

      it('should complete apply() in LOCAL execution mode without calling getConnectedClient()', async () => {
        const getConnectedClientSpy = jest.spyOn<any, any>(service as any, 'getConnectedClient');

        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          snapshot: {
            resource: { version: '7.16.2', uptime: '1h' },
            interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
            bridges: [],
            bridgePorts: [],
            ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'ether1' }],
            hotspotServers: [],
          },
          discoveredAt: new Date().toISOString(),
          clientExecutionResult: {
            success: true,
            backupFilename: 'pre-sudafi-backup.backup',
            executedStages: [
              { stage: 'PRE_BACKUP', status: 'SUCCESS', timestamp: new Date().toISOString() },
              { stage: 'BRIDGE_SETUP', status: 'SUCCESS', timestamp: new Date().toISOString() },
            ],
            verification: {
              internetReachable: true,
              wanConfigured: true,
              defaultRouteActive: true,
              hotspotOperational: true,
              securityPoliciesVerified: true,
              pingPacketsReceived: 3,
              overallStatus: 'VERIFIED_READY',
              diagnosticsMessage: 'تم تطبيق وبرمجة الراوتر بنجاح والتحقق من حالته محلياً.',
            },
          },
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');

        expect(getConnectedClientSpy).not.toHaveBeenCalled();
        expect(result.success).toBe(true);
        expect(result.backupFilename).toBe('pre-sudafi-backup.backup');
        expect(result.verification.overallStatus).toBe('VERIFIED_READY');

        getConnectedClientSpy.mockRestore();
      });

      const completeValidSnapshot = {
        resource: { version: '7.16.2', uptime: '1h' },
        interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
        bridges: [],
        bridgePorts: [],
        ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'ether1' }],
      };

      it('should reject preview with ConflictException if discoveredAt is older than 15 minutes (stale snapshot)', async () => {
        const staleDate = new Date(Date.now() - 20 * 60 * 1000).toISOString(); // 20 minutes ago
        const previewDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: completeValidSnapshot,
          discoveredAt: staleDate,
        };

        await expect(service.preview('tenant-001', 'dev-001', previewDto)).rejects.toThrow(ConflictException);
      });

      it('should generate an Ed25519 signed planToken binding tenantId, deviceId, commandsHash, and expiresAt', async () => {
        const previewDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          sessionId: 'session-ed25519-test',
        };

        const preview = await service.preview('tenant-001', 'dev-001', previewDto);

        expect(preview.planToken).toBeDefined();
        expect(preview.planToken!.tenantId).toBe('tenant-001');
        expect(preview.planToken!.deviceId).toBe('dev-001');
        expect(preview.planToken!.sessionId).toBe('session-ed25519-test');
        expect(preview.planToken!.signature).toBeDefined();
        expect(preview.planToken!.signature.length).toBe(128); // 64-byte Ed25519 hex signature
        expect(preview.planToken!.publicKey).toBeDefined();
        expect(preview.planToken!.publicKey.length).toBe(64); // 32-byte Ed25519 raw pubkey hex
      });

      it('should reject apply in LOCAL mode if the same session is applied twice (replay attack)', async () => {
        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          sessionId: 'session-replay-123',
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          clientExecutionResult: {
            success: true,
            backupFilename: 'pre-sudafi.backup',
            executedStages: [],
            verification: {
              internetReachable: true,
              wanConfigured: true,
              defaultRouteActive: true,
              hotspotOperational: true,
              securityPoliciesVerified: true,
              pingPacketsReceived: 3,
              overallStatus: 'VERIFIED_READY',
              diagnosticsMessage: 'OK',
            },
          },
        };

        // First apply succeeds
        const res1 = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(res1.success).toBe(true);

        // Second apply with identical session MUST be rejected as replay attack
        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
      });

      it('should not promote isOnline to true if verification overallStatus is not VERIFIED_READY', async () => {
        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          sessionId: 'session-unverified-456',
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          clientExecutionResult: {
            success: false,
            executedStages: [],
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'Unverified',
            },
          },
        };

        const res = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(res.success).toBe(false);
        // Expect update was NOT called with isOnline: true
        expect(mockPrisma.mikroTikDevice.update).not.toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ isOnline: true }),
          }),
        );
      });

      it('should reject apply with ConflictException if client-provided planToken belongs to another tenant', async () => {
        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          sessionId: 'session-tenant-spoof-1',
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          planToken: {
            tenantId: 'tenant-attacker-999',
            deviceId: 'dev-001',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
      });

      it('should reject apply with ConflictException if client-provided planToken belongs to another device', async () => {
        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          sessionId: 'session-device-spoof-1',
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          planToken: {
            tenantId: 'tenant-001',
            deviceId: 'dev-different-888',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          },
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
      });

      it('should reject apply with ConflictException if client-provided planToken signature is tampered', async () => {
        const signService = new PlanSigningService();
        const payload = {
          tenantId: 'tenant-001',
          deviceId: 'dev-001',
          sessionId: 'session-tamper-test',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          commands: [{ stage: 'BRIDGE', command: '/interface bridge add name=legit' }],
        };
        const signResult = signService.signPlan(payload);

        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          executionMode: 'LOCAL',
          sessionId: 'session-tamper-test',
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          planToken: {
            tenantId: 'tenant-001',
            deviceId: 'dev-001',
            expiresAt: payload.expiresAt,
            // Tampered canonical payload:
            canonicalPayload: signResult.canonicalPayload + '_TAMPERED',
            signature: signResult.signature,
            publicKey: signResult.publicKey,
          },
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
      });

      it('should reject apply with UNTRUSTED_PUBLIC_KEY if client substitutes public key with an attacker key', async () => {
        // Generate arbitrary attacker Ed25519 keypair
        const attackerKey = generateKeyPairSync('ed25519');
        const attackerPubKeyHex = attackerKey.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');

        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          executionMode: 'LOCAL',
          sessionId: 'session-attacker-key-1',
          planToken: {
            tenantId: 'tenant-001',
            deviceId: 'dev-001',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
            canonicalPayload: 'SUDAFI-PLAN-V1:tenant-001:dev-001',
            signature: 'aabbccdd',
            publicKey: attackerPubKeyHex, // Attacker's substituted public key!
          },
        };

        try {
          await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
          fail('Should have thrown ConflictException');
        } catch (err: any) {
          expect(err).toBeInstanceOf(ConflictException);
          expect(err.getResponse().code).toBe('UNTRUSTED_PUBLIC_KEY');
        }
      });

      it('should reject apply with PLAN_PAYLOAD_MISMATCH if client modifies a command or passes untrusted canonical payload', async () => {
        const signService = new PlanSigningService();
        const trustedPubKey = signService.getPublicKeyHex();

        const applyDto: any = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          executionMode: 'LOCAL',
          sessionId: 'session-payload-tamper-1',
          planToken: {
            tenantId: 'tenant-001',
            deviceId: 'dev-001',
            expiresAt: new Date(Date.now() + 60000).toISOString(),
            // Manipulated canonical payload with rogue command:
            canonicalPayload: 'SUDAFI-PLAN-V1:tenant-001:dev-001:ROGUE_COMMAND_HASH',
            signature: 'aabbccdd11223344',
            publicKey: trustedPubKey,
          },
        };

        try {
          await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
          fail('Should have thrown ConflictException');
        } catch (err: any) {
          expect(err).toBeInstanceOf(ConflictException);
          expect(err.getResponse().code).toBe('PLAN_PAYLOAD_MISMATCH');
        }
      });

      it('should accept apply with valid Ed25519 signed planToken generated by backend preview', async () => {
        const previewDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
          snapshot: completeValidSnapshot,
          discoveredAt: new Date().toISOString(),
          sessionId: 'session-valid-token-1',
        };

        const previewRes = await service.preview('tenant-001', 'dev-001', previewDto);
        expect(previewRes.planToken).toBeDefined();

        const applyDto: any = {
          ...previewDto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'LOCAL',
          sessionId: 'session-valid-token-1',
          planToken: previewRes.planToken,
          clientExecutionResult: {
            success: true,
            executedStages: [],
            verification: {
              internetReachable: true,
              wanConfigured: true,
              defaultRouteActive: true,
              hotspotOperational: true,
              securityPoliciesVerified: true,
              pingPacketsReceived: 3,
              overallStatus: 'VERIFIED_READY',
            },
          },
        };

        const res = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(res.success).toBe(true);
      });
    });

    describe('13. L009 Clean Setup Remediation, Snapshot Integrity & Anti-Fallback Engine', () => {
      const l009Snapshot = {
        resource: { version: '7.16', uptime: '2d 4h', cpuLoad: 3 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: false },
          { name: 'ether5', type: 'ether', running: false },
          { name: 'ether6', type: 'ether', running: true },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.1/24', interface: 'ether3' },
        ],
        // R1 contract: a snapshot claiming a successful hotspot-server read
        // must carry COMPLETE rows (name + interface) — a name-only legacy row
        // is no longer trusted and would fail-closed block the plan.
        hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'ether6', profile: 'default' }],
        hotspotServerProfiles: [],
        collectionReads: ALL_COLLECTIONS_READ_OK,
      };

      it('should generate PRE_CLEANUP commands and permit canProceed=true for real L009 in CLEAN_SETUP', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
          rosVersion: 'V7',
        });

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2', 'ether3', 'ether4', 'ether5'],
            gatewayIp: '10.5.50.1/24',
          },
          hotspot: {
            serverName: 'hs-sudafi',
            profileName: 'hsp-sudafi',
            dnsName: 'login.sudafi.net',
          },
          snapshot: l009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);

        // 1. Must produce genuine 6 planned steps (NOT 0)
        expect(preview.plannedSteps.length).toBe(6);

        // 2. Must produce valid commands including PRE_CLEANUP
        expect(preview.generatedCommands.length).toBeGreaterThan(0);
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.length).toBeGreaterThanOrEqual(2);

        // 3. Must remove conflicting IP on member port ether3 and remove port from old bridge
        expect(cleanupCmds.some((c) => c.command.includes('/ip/address/remove'))).toBe(true);
        expect(cleanupCmds.some((c) => c.command.includes('/interface/bridge/port/remove'))).toBe(true);

        // 4. Must enforce clean confirmation and allow canProceed = true
        expect(preview.requiresCleanConfirmation).toBe(true);
        expect(preview.canProceed).toBe(true);

        // 5. Must contain authoritative snapshotHash
        expect(preview.planToken?.snapshotHash).toBeDefined();
        expect(preview.planToken?.snapshotHash?.length).toBe(64);
      });

      it('should strictly block canProceed=false if member port carries router management IP even in CLEAN_SETUP', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.5.50.1', // Management IP is 10.5.50.1 on ether3!
          rosVersion: 'V7',
        });

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'], // Bridging management port!
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: l009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);

        // Must strictly block management port bridging
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PORT_BRIDGED')).toBe(true);

        // Must NEVER generate cleanup command to remove management IP
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.1'))).toBe(false);
      });

      it('should reject incomplete snapshot missing interfaces with BadRequestException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: {
            interfaces: [], // Empty interfaces
            ipAddresses: [],
          },
        };

        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      it('should reject stale snapshot older than 15 minutes with ConflictException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

        const staleTime = new Date(Date.now() - 20 * 60 * 1000).toISOString(); // 20m old
        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: l009Snapshot,
          discoveredAt: staleTime,
        };

        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(ConflictException);
      });

      it('should throw BadGatewayException and NO fake fallback when direct discovery fails without snapshot', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          id: 'dev-discovery-fail',
          host: '192.168.88.1',
        });
        mockClientFactory.getClient.mockRejectedValueOnce(new Error('connect ETIMEDOUT 192.168.88.1:8728'));

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          // No snapshot provided
        };

        await expect(service.preview('tenant-001', 'dev-discovery-fail', dto)).rejects.toThrow(BadGatewayException);
      });
    });

    describe('14. Mandatory Security & Negative Verification Suite (Audit Requirements)', () => {
      const validL009Snapshot = {
        resource: { version: '7.16', uptime: '3d 12h', cpuLoad: 4 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: false },
          { name: 'ether5', type: 'ether', running: false },
          { name: 'ether6', type: 'ether', running: true },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '172.16.1.1/24', interface: 'ether3' },
        ],
        hotspotServers: [],
      };

      // 1. Snapshot missing ipAddresses throws BadRequestException
      it('Negative 1: should reject snapshot missing ipAddresses with BadRequestException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
        const badSnapshot: any = {
          interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [{ id: '*1', interface: 'ether2', bridge: 'bridge' }],
          // missing ipAddresses!
        };
        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: badSnapshot,
        };
        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      // 2. Snapshot missing bridgePorts throws BadRequestException
      it('Negative 2: should reject snapshot missing bridgePorts with BadRequestException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
        const badSnapshot: any = {
          interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
          bridges: [{ name: 'bridge' }],
          ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'ether2' }],
          // missing bridgePorts!
        };
        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: badSnapshot,
        };
        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      // 3. Management IP on Bridge where all member ports are stolen triggers MANAGEMENT_BRIDGE_DEPLETED and blocks canProceed: false
      it('Negative 3: should trigger MANAGEMENT_BRIDGE_DEPLETED and block canProceed=false when all bridge ports are stolen', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });
        const depletedSnapshot = {
          resource: { version: '7.16' },
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'ether3', type: 'ether' },
          ],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge' },
            { id: '*2', interface: 'ether3', bridge: 'bridge' },
          ],
          ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'bridge' }],
        };
        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            // Stealing BOTH ether2 and ether3 from the management bridge!
            memberInterfaces: ['ether2', 'ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: depletedSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_BRIDGE_DEPLETED')).toBe(true);
      });

      // 4. Snapshot with WAN inside Bridge triggers WAN_BRIDGE_CONFLICT and blocks canProceed: false
      it('Negative 4: should detect WAN_BRIDGE_CONFLICT and block canProceed=false when WAN port is a member of a bridge', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });
        const wanBridgeSnapshot = {
          resource: { version: '7.16' },
          interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [{ id: '*1', interface: 'ether1', bridge: 'bridge' }],
          ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'ether2' }],
        };
        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: wanBridgeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_BRIDGE_CONFLICT')).toBe(true);
      });

      // 5. Snapshot with invalid .id in ipAddresses or bridgePorts throws BadRequestException
      it('Negative 5: should reject snapshot with invalid/malicious .id format with BadRequestException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
        const maliciousSnapshot = {
          interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [{ id: '*1', interface: 'ether2', bridge: 'bridge' }],
          ipAddresses: [
            { id: '*bad!id;reboot;', address: '192.168.88.1/24', interface: 'ether2' },
          ],
        };
        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: maliciousSnapshot,
        };
        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      it('should normalize dot-prefixed .id on bridgePorts and ipAddresses and emit PRE_CLEANUP commands', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
          rosVersion: 'V7',
        });

        const rawMobileSnapshot = {
          resource: { version: '7.23.8' },
          interfaces: [
            { name: 'ether1', type: 'ether', running: true },
            { name: 'ether2', type: 'ether', running: true },
            { name: 'ether3', type: 'ether', running: true },
          ],
          bridges: [{ name: 'LAN' }],
          bridgePorts: [
            { '.id': '*7', interface: 'ether2', bridge: 'LAN' },
            { '.id': '*8', interface: 'ether3', bridge: 'LAN' },
          ],
          ipAddresses: [
            { '.id': '*1', address: '192.168.88.1/24', interface: 'LAN' },
            { '.id': '*9', address: '10.5.50.1/24', interface: 'ether2' },
          ],
          // R1/R2 contract: complete rows (name + interface + id) and the
          // profile rows under the tracked key — a name-only legacy payload is
          // no longer trusted and would fail-closed block the plan.
          hotspotServers: [{ id: '*77', name: 'hs-old', interface: 'LAN', profile: 'default' }],
          hotspotServerProfiles: [],
          collectionReads: ALL_COLLECTIONS_READ_OK,
        };

        const preview = await service.preview('tenant-001', 'dev-001', {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'],
            gatewayIp: '10.5.50.1/24',
          },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi' },
          snapshot: rawMobileSnapshot,
          discoveredAt: new Date().toISOString(),
        });

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('/interface/bridge/port/remove =.id=*7'))).toBe(true);
        expect(cleanupCmds.some((c) => c.command.includes('/ip/address/remove =.id=*9'))).toBe(true);
        expect(preview.canProceed).toBe(true);
      });

      it('Negative 5b: should reject snapshot with invalid/malicious .id format on bridgePorts with BadRequestException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
        const maliciousSnapshot = {
          interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
          bridges: [{ name: 'LAN' }],
          bridgePorts: [{ '.id': '*bad!id;reboot', interface: 'ether2', bridge: 'LAN' }],
          ipAddresses: [{ address: '192.168.88.1/24', interface: 'LAN' }],
        };
        const dto: any = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: maliciousSnapshot,
          discoveredAt: new Date().toISOString(),
        };
        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      it('should not re-emit bridge/port/add for ether2 already in bridge-hotspot on CLEAN_SETUP retry while still removing/re-adding ether3 from LAN', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
          rosVersion: 'V7',
        });

        const partialRetrySnapshot = {
          resource: { version: '7.23.8' },
          interfaces: [
            { name: 'ether1', type: 'ether', running: true },
            { name: 'ether2', type: 'ether', running: true },
            { name: 'ether3', type: 'ether', running: true },
            { name: 'ether4', type: 'ether', running: true },
          ],
          bridges: [{ name: 'LAN' }, { name: 'bridge-hotspot' }],
          bridgePorts: [
            { '.id': '*7', interface: 'ether2', bridge: 'bridge-hotspot', horizon: 1 },
            { '.id': '*8', interface: 'ether3', bridge: 'LAN' },
            { '.id': '*9', interface: 'ether4', bridge: 'LAN' },
          ],
          ipAddresses: [
            { '.id': '*1', address: '192.168.88.1/24', interface: 'LAN' },
            { '.id': '*2', address: '10.5.50.1/24', interface: 'bridge-hotspot' },
          ],
          // R1/R2 contract: the tracked collections must actually be carried —
          // a snapshot claiming 'OK' without rows can never prove absence.
          hotspotServers: [],
          hotspotServerProfiles: [],
          collectionReads: ALL_COLLECTIONS_READ_OK,
        };

        const preview = await service.preview('tenant-001', 'dev-001', {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2', 'ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi' },
          snapshot: partialRetrySnapshot,
          discoveredAt: new Date().toISOString(),
        });

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        const bridgePortAdds = preview.generatedCommands.filter(
          (c) => c.stage === 'BRIDGE_PORT' && c.command.includes('/interface/bridge/port/add'),
        );

        expect(cleanupCmds.some((c) => c.command.includes('/interface/bridge/port/remove =.id=*8'))).toBe(true);
        expect(cleanupCmds.some((c) => c.command.includes('*7'))).toBe(false);
        expect(bridgePortAdds.some((c) => c.command.includes('=interface=ether2'))).toBe(false);
        expect(bridgePortAdds.some((c) => c.command.includes('=interface=ether3'))).toBe(true);
        expect(preview.canProceed).toBe(true);
      });

      it('should omit unsupported =comment= parameter from /ip/hotspot/profile, /ip/hotspot/user/profile, and /ip/hotspot commands', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
          rosVersion: 'V7',
        });

        const preview = await service.preview('tenant-001', 'dev-001', {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'],
            gatewayIp: '10.5.50.1/24',
          },
          hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi' },
          snapshot: {
            resource: { version: '7.23.8' },
            interfaces: [
              { name: 'ether1', type: 'ether', running: true },
              { name: 'ether2', type: 'ether', running: true },
            ],
            bridges: [],
            bridgePorts: [],
            ipAddresses: [{ '.id': '*1', address: '192.168.88.1/24', interface: 'ether1' }],
            // R1/R2 contract: the tracked collections must actually be carried —
            // a snapshot claiming 'OK' without rows can never prove absence.
            hotspotServers: [],
            hotspotServerProfiles: [],
            collectionReads: ALL_COLLECTIONS_READ_OK,
          },
          discoveredAt: new Date().toISOString(),
        });

        const hotspotProfileCmds = preview.generatedCommands.filter(
          (c) =>
            c.command.startsWith('/ip/hotspot/profile/') ||
            c.command.startsWith('/ip/hotspot/user/profile/') ||
            c.command.startsWith('/ip/hotspot/add'),
        );

        // 3 instead of 4: the unconditional `/ip/hotspot/user/profile/set`
        // against the guessed `*0` id is gone — the default user profile is
        // only touched when its state was READ and differs (rule B).
        expect(hotspotProfileCmds.length).toBeGreaterThanOrEqual(3);

        // =========================================================================
        // REGRESSION GUARD — incident 2026-12-21 (`unknown parameter comment`).
        //
        // `/ip/hotspot/profile/add` REJECTED `=comment=` on a customer router
        // (FIELD_REJECTED), `/ip/hotspot/add` was already removed by 4f81a6b
        // as "unsupported hotspot comments", and `/ip/hotspot/user/profile/*`
        // was removed by the same commit. Commit 72053b1 re-introduced the
        // markers and INVERTED this test so it asserted their presence.
        //
        // The test must assert the ORIGINAL property again: none of these
        // commands may carry application ownership metadata, and the business
        // configuration must survive intact (metadata removal is never
        // configuration removal).
        // =========================================================================
        for (const cmd of hotspotProfileCmds) {
          expect(cmd.command).not.toContain('=comment=');
        }

        const profileAdd = hotspotProfileCmds.find((c) => c.command.startsWith('/ip/hotspot/profile/add'));
        expect(profileAdd).toBeDefined();
        for (const required of [
          '=name=',
          '=hotspot-address=',
          '=dns-name=',
          '=html-directory=',
          '=login-by=',
          '=use-radius=',
        ]) {
          expect(profileAdd!.command).toContain(required);
        }

        const serverAdd = hotspotProfileCmds.find((c) => c.command.startsWith('/ip/hotspot/add'));
        expect(serverAdd).toBeDefined();
        for (const required of ['=name=', '=interface=', '=address-pool=', '=profile=', '=disabled=no']) {
          expect(serverAdd!.command).toContain(required);
        }

        const userProfileAdd = hotspotProfileCmds.find((c) =>
          c.command.startsWith('/ip/hotspot/user/profile/add'),
        );
        expect(userProfileAdd).toBeDefined();
        expect(userProfileAdd!.command).toContain('=name=');
        expect(userProfileAdd!.command).toContain('=rate-limit=');
      });

      // 6. Dynamic IP conflict cannot be cleaned up and is NOT downgraded (blocks canProceed: false)
      it('Negative 6: should not remove dynamic IP via PRE_CLEANUP and must keep conflict hard-blocking (canProceed=false)', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });
        const dynamicIpSnapshot = {
          resource: { version: '7.16' },
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'ether3', type: 'ether' },
          ],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [{ id: '*1', interface: 'ether2', bridge: 'bridge' }],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'ether2' },
            // ether3 has a dynamic IP (e.g. from DHCP client)
            { id: '*2', address: '10.5.50.1/24', interface: 'ether3', dynamic: true },
          ],
        };
        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'], // Bridging ether3 which has dynamic IP
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: dynamicIpSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        // Because dynamic IP cannot be removed by PRE_CLEANUP, DIRECT_IP_PORT_BRIDGED cannot be resolved
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'DIRECT_IP_PORT_BRIDGED')).toBe(true);
        // And no cleanup command was emitted for the dynamic IP
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('/ip/address/remove'))).toBe(false);
      });

      // 7. Failure during PRE_CLEANUP execution in apply() halts immediately with failedStage: 'PRE_CLEANUP'
      it('Negative 7: should halt immediately with failedStage=PRE_CLEANUP when cleanup command fails in apply', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '172.16.1.1/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ]);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(validL009Snapshot.interfaces);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(validL009Snapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue([]);
        mockMikrotikClient.runRawCommand.mockRejectedValueOnce(new Error('no such item (*2)'));

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: validL009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_CLEANUP');
      });

      // 8. Tampered snapshot between preview and apply throws PLAN_PAYLOAD_MISMATCH or PLAN_SIGNATURE_INVALID
      it('Negative 8: should reject tampered planToken or payload mismatch during apply with ConflictException', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: validL009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', previewDto);

        // Client attempts to apply with tampered canonicalPayload or altered signature
        const applyDto: ProvisionApplyDto = {
          ...previewDto,
          executionMode: 'LOCAL',
          cleanSetupConfirmed: true,
          planToken: {
            ...preview.planToken!,
            canonicalPayload: 'TAMPERED_PAYLOAD_DATA',
          },
          clientExecutionResult: {
            success: true,
            verification: {
              overallStatus: 'VERIFIED_READY',
              internetReachable: true,
              wanConfigured: true,
              defaultRouteActive: true,
              hotspotOperational: true,
              securityPoliciesVerified: true,
              pingPacketsReceived: 3,
              diagnosticsMessage: 'OK',
            },
          },
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(
          ConflictException,
        );
      });

      // 9. Snapshot with indeterminate management path triggers MANAGEMENT_PATH_INDETERMINATE and blocks canProceed: false
      it('Negative 9: should trigger MANAGEMENT_PATH_INDETERMINATE and block canProceed=false when device.host is missing from all interfaces', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.99.99.99', // Unknown host IP not present in any interface
        });

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: validL009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
      });
    });

    describe('15. Advanced Pre-Execution Security, Mixed IP Roles & State Drift Guard Suite', () => {
      const baseValidSnapshot = {
        resource: { version: '7.16', uptime: '3d 12h', cpuLoad: 4 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: false },
          { name: 'ether5', type: 'ether', running: false },
          { name: 'ether6', type: 'ether', running: true },
          { name: 'ether8', type: 'ether', running: false },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
        ],
        hotspotServers: [],
      };

      // 1. Mixed Static + Dynamic IPs on same port:
      it('Adv 1: should block canProceed=false and NOT resolve DIRECT_IP_PORT_BRIDGED when member port has both static and dynamic IPs', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const mixedSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // ether3 has BOTH static IP (*2) and dynamic IP (*3)
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3', dynamic: false },
            { id: '*3', address: '10.5.50.100/24', interface: 'ether3', dynamic: true },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: mixedSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'DIRECT_IP_PORT_BRIDGED')).toBe(true);

        // Crucial: PRE_CLEANUP must NOT remove the static IP if the port cannot be fully cleared of dynamic IPs!
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('/ip/address/remove'))).toBe(false);
      });

      // 2. WAN address within proposed Subnet:
      it('Adv 2: should block canProceed=false and NEVER delete WAN IP when WAN is within proposed subnet', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const wanOverlapSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // WAN interface ether1 has IP in 10.5.50.0/24!
            { id: '*1a', address: '10.5.50.254/24', interface: 'ether1', dynamic: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: wanOverlapSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_LAN_OVERLAP')).toBe(true);

        // PRE_CLEANUP must NEVER delete WAN IP
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.254'))).toBe(false);
      });

      // 3. Secondary management address (different from device.host):
      it('Adv 3: should block canProceed=false and NEVER delete secondary management IP', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const secMgmtSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // Secondary management IP on ether5 with management comment
            { id: '*2b', address: '10.5.50.99/24', interface: 'ether5', comment: 'Management_OOB' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: secMgmtSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'IP_SUBNET_OVERLAP')).toBe(true);

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.99'))).toBe(false);
      });

      // 4. Interface with unknown role:
      it('Adv 4: should block canProceed=false and NEVER delete IP on unknown/unmanaged interface', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const unknownRoleSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // ether8 is unmanaged / unknown role
            { id: '*3c', address: '10.5.50.77/24', interface: 'ether8' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: unknownRoleSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'IP_SUBNET_OVERLAP')).toBe(true);

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.77'))).toBe(false);
      });

      // 5. State Drift between Preview and Apply (Resource .id or value changed):
      it('Adv 5: should detect State Drift before Apply if targeted IP value changed on router and halt execution', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        // Live router now has a DIFFERENT IP value on *2 (State Drift!)
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '172.16.99.1/24', interface: 'ether5' }, // Drifted!
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: previewSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('State Drift');
        // Precondition guarantee: runRawCommand must NEVER have been called!
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 6. Pre-removal verification failure (Target resource .id missing):
      it('Adv 6: should fail pre-verification and halt before Apply if target .id does not exist on router', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        // Live router NO LONGER HAS *2 at all!
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: previewSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 7. Ensure NO commands executed if any protection precondition fails:
      it('Adv 7: should guarantee 0 commands executed when pre-verification detects failure', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });
        mockMikrotikClient.listIpAddresses = jest.fn().mockRejectedValueOnce(new Error('Connection dropped during pre-check'));

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: {
            ...baseValidSnapshot,
            ipAddresses: [
              { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
              { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
            ],
          },
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 8. WAN Membership Drift with targeted .id intact:
      it('Adv 8: should halt execution before any command when WAN membership drifts (e.g. ether1 added to bridge) even if target .id still exists', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        // Targeted resource *2 still exists and matches on ether3!
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);

        // BUT WAN port (ether1) was added to a bridge between Preview and Apply!
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*99', interface: 'ether1', bridge: 'bridge-wan-drift' }, // WAN bridged!
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([{ name: 'bridge' }, { name: 'bridge-wan-drift' }]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: previewSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('WAN');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 9. Management Path Drift: host IP moved to a member port
      it('Adv 9: should halt execution before any command when management IP moves to member port between Preview and Apply', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        // Live router now has 192.168.88.1 on ether3 (which is a memberInterface!)
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'ether3' }, // Moved to member port!
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([{ name: 'bridge' }]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: previewSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('مسار الإدارة');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 10. Secondary WAN address within proposed subnet:
      it('Adv 10: should block canProceed=false and NEVER delete secondary WAN IP on WAN interface within proposed subnet', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const multiWanSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // ether1 has primary WAN IP and secondary WAN IP within proposed 10.5.50.0/24!
            { id: '*10a', address: '192.168.1.100/24', interface: 'ether1' },
            { id: '*10b', address: '10.5.50.200/24', interface: 'ether1' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'STATIC', staticIp: '192.168.1.100/24' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: multiWanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_LAN_OVERLAP')).toBe(true);

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.200'))).toBe(false);
        expect(cleanupCmds.some((c) => c.command.includes('192.168.1.100'))).toBe(false);
      });

      // 11. Unknown interface with IP in proposed subnet:
      it('Adv 11: should block canProceed=false and NEVER delete IP on unknown SFP interface (sfp-plus1) within proposed subnet', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const unknownSfpSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'sfp-plus1', type: 'sfp-plus', running: true },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // sfp-plus1 is unmanaged, has IP overlapping with 10.5.50.0/24
            { id: '*11a', address: '10.5.50.88/24', interface: 'sfp-plus1' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: unknownSfpSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'IP_SUBNET_OVERLAP')).toBe(true);

        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('10.5.50.88'))).toBe(false);
        expect(cleanupCmds.some((c) => c.command.includes('sfp-plus1'))).toBe(false);
      });
    });

    describe('16. Phase 2 Mandatory Pre-Execution Security Invariants & Negative Guard Suite', () => {
      const baseValidSnapshot = {
        resource: { version: '7.16', uptime: '3d 12h', cpuLoad: 4 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: false },
          { name: 'ether5', type: 'ether', running: false },
          { name: 'ether6', type: 'ether', running: true },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ],
        routes: [{ dstAddress: '0.0.0.0/0', gateway: 'ether1' }],
        hotspotServers: [],
      };

      // 1. فقدان مسار الإدارة عبر VLAN
      it('Mandatory 1: should halt in PRE_VERIFICATION when management VLAN parent interface is bridged into subscriber LAN', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.10.10.1',
        });

        const vlanSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan100', type: 'vlan', parentInterface: 'ether3' }, // parent is ether3!
          ],
          ipAddresses: [
            { id: '*1', address: '10.10.10.1/24', interface: 'vlan100' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(vlanSnapshot.ipAddresses);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(vlanSnapshot.interfaces);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'], // ether3 is subscriber member!
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: vlanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        // In apply(), critical lockout conflict is detected, throwing ConflictException before any command
        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 2. وجود Bridge بلا منافذ يمكن إثباتها
      it('Mandatory 2: should halt in PRE_VERIFICATION when management bridge has 0 physical member ports', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // bridge has NO member ports in bridgePorts list!
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether5' },
        ]);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([]); // Zero ports!
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([{ name: 'bridge' }]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether5'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: {
            ...baseValidSnapshot,
            bridgePorts: [],
          },
          discoveredAt: new Date().toISOString(),
        };

        // Bridge with 0 physical ports blocks execution before any command via ConflictException
        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 3. تغير Default Route بعد المعاينة
      it('Mandatory 3: should halt in PRE_VERIFICATION when default route (0.0.0.0/0) vanishes after preview', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(baseValidSnapshot.ipAddresses);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        // Default route vanished from router!
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue([
          { dstAddress: '192.168.88.0/24', gateway: 'bridge' },
        ]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('المسار الافتراضي');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 4. ظهور Secondary WAN بعد المعاينة يتداخل مع Subnet المقترح
      it('Mandatory 4: should halt in PRE_VERIFICATION when a secondary WAN IP appears and overlaps with subscriber subnet', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // Live router now has secondary WAN IP 10.5.50.250 on ether1!
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          { id: '*9a', address: '10.5.50.250/24', interface: 'ether1' }, // Drift secondary WAN!
        ]);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('WAN');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 5. تغير علاقة VLAN بالواجهة الأم بعد المعاينة
      it('Mandatory 5: should halt in PRE_VERIFICATION when management VLAN parent interface changes to member port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.20.20.1',
        });

        const vlanSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-mgmt', type: 'vlan', parentInterface: 'ether5' }, // Originally on ether5 (safe)
          ],
          ipAddresses: [
            { id: '*1', address: '10.20.20.1/24', interface: 'vlan-mgmt' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        // Live state: vlan-mgmt parent drifted to ether3 (which is in memberInterfaces!)
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue([
          ...baseValidSnapshot.interfaces,
          { name: 'vlan-mgmt', type: 'vlan', parentInterface: 'ether3' }, // Drifted to ether3!
        ]);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(vlanSnapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: vlanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('مسار الإدارة');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 6. فقدان IP ID أو وجود ID غير صالح
      it('Mandatory 6: should refuse to generate removal command and keep canProceed=false when IP ID is missing or invalid', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const missingIdSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            // ether3 has IP without an internal ID!
            { address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: missingIdSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'DIRECT_IP_PORT_BRIDGED')).toBe(true);

        // Crucial: No /ip/address/remove command should be generated without a valid ID (no fallback)
        const cleanupCmds = preview.generatedCommands.filter((c) => c.stage === 'PRE_CLEANUP');
        expect(cleanupCmds.some((c) => c.command.includes('/ip/address/remove'))).toBe(false);
      });

      // 7. Snapshot بتاريخ غير صالح أو مفقود
      it('Mandatory 7: should throw BadRequestException when discoveredAt is missing or invalid date format', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

        const dtoMissingDate: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          // discoveredAt missing!
        };

        await expect(service.preview('tenant-001', 'dev-001', dtoMissingDate)).rejects.toThrow(BadRequestException);

        const dtoInvalidDate: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          discoveredAt: 'not-a-valid-timestamp',
        };

        await expect(service.preview('tenant-001', 'dev-001', dtoInvalidDate)).rejects.toThrow(BadRequestException);
      });

      // 8. نقص قسم أساسي من Snapshot
      it('Mandatory 8: should throw BadRequestException when essential snapshot section (e.g. interfaces) is missing', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

        const incompleteSnapshot: any = {
          resource: { version: '7.16' },
          // interfaces missing entirely!
          bridges: [],
          bridgePorts: [],
          ipAddresses: [],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: incompleteSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      // 9. تحول واجهة الإدارة إلى واجهة تابعة لمنفذ المشتركين
      it('Mandatory 9: should halt in PRE_VERIFICATION when management interface becomes a slave port of a bridge', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // In live router, ether2 carries 192.168.88.1, but ether2 is already enslaved to bridge!
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'ether2' }, // on physical ether2!
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' }, // ether2 is slave!
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([{ name: 'bridge' }]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('منفذ تابع');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 10. وجود WAN على Bond أو VLAN وتعارضه مع الجسر أو منافذ المشتركين
      it('Mandatory 10: should halt in PRE_VERIFICATION when WAN is on a Bond whose slave is in subscriber bridge', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // WAN is on bond-wan whose slaves are ether1, ether3 (ether3 is memberInterface!)
        const bondSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'bond-wan', type: 'bonding', slaves: 'ether1,ether3' },
          ],
        };

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(bondSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'bond-wan', mode: 'DHCP' }, // WAN on bond!
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'], // ether3 is bond slave AND memberInterface!
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: bondSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('WAN');
        expect(result.failureReason).toContain('bond-wan');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });
    });

    describe('17. Recursive Topology & Stage 0 Hardening Invariant Tests', () => {
      const baseValidSnapshot: any = {
        resource: { version: '7.16' },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: true },
          { name: 'ether5', type: 'ether', running: true },
          { name: 'ether6', type: 'ether', running: true },
          { name: 'bridge', type: 'bridge', running: true },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ],
        routes: [{ dstAddress: '0.0.0.0/0', gateway: 'ether1' }],
        hotspotServers: [],
      };

      // 1. VLAN Management Parent غير معروف
      it('Security Gate 1: should reject preview and block apply when management VLAN parent interface is unknown/non-existent', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.50.50.1',
        });

        const vlanSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-mgmt', type: 'vlan', parentInterface: 'non-existent-ether' }, // Unknown parent!
          ],
          ipAddresses: [
            { id: '*1', address: '10.50.50.1/24', interface: 'vlan-mgmt' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: vlanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 2. VLAN متداخلة بمسار غير مكتمل
      it('Security Gate 2: should reject nested VLAN (Q-in-Q) when parent chain is broken or terminates without physical port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.60.60.1',
        });

        const nestedVlanSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-inner', type: 'vlan', parentInterface: 'vlan-outer' },
            { name: 'vlan-outer', type: 'vlan', parentInterface: 'broken-parent' }, // broken!
          ],
          ipAddresses: [
            { id: '*1', address: '10.60.60.1/24', interface: 'vlan-inner' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: nestedVlanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 3. Bonding يحتوي Slaves غير معروفة
      it('Security Gate 3: should reject management path when Bonding interface contains unknown/non-existent slaves', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.70.70.1',
        });

        const bondSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'bond-mgmt', type: 'bonding', slaves: 'ether99,ether100' }, // Non-existent slaves!
          ],
          ipAddresses: [
            { id: '*1', address: '10.70.70.1/24', interface: 'bond-mgmt' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: bondSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 4. تغير WAN Parent بعد Preview
      it('Security Gate 4: should halt in PRE_VERIFICATION when WAN VLAN parent changes to subscriber member port after preview', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // In preview: WAN is vlan-wan on ether1 (safe)
        const wanVlanSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-wan', type: 'vlan', parentInterface: 'ether1' },
          ],
        };

        // In live router: vlan-wan parent drifted to ether3 (which is in memberInterfaces!)
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue([
          ...baseValidSnapshot.interfaces,
          { name: 'vlan-wan', type: 'vlan', parentInterface: 'ether3' }, // Drifted to subscriber port!
        ]);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'vlan-wan', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: wanVlanSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('WAN');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      // 5. تغير Bridge Membership بعد Preview
      it('Security Gate 5: should halt in PRE_VERIFICATION when a member port bridge membership changes after preview', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        // In preview, ether3 was in bridge 'bridge'
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        // In live router: ether3 joined 'bridge-foreign' after preview!
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge-foreign' }, // Drift!
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([{ name: 'bridge' }, { name: 'bridge-foreign' }]);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('عضوية الجسور');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      // 6. تغير أو اختفاء Default Route بعد Preview
      it('Security Gate 6: should halt in PRE_VERIFICATION when default route gateway changes after preview', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        // Default route gateway changed from 192.168.1.1 to 10.99.99.1!
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue([
          { dstAddress: '0.0.0.0/0', gateway: '10.99.99.1' },
        ]);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: {
            ...baseValidSnapshot,
            routes: [{ dstAddress: '0.0.0.0/0', gateway: '192.168.1.1' }],
          },
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('بوابة المسار الافتراضي');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      // 7. نقص قسم حيوي من Snapshot أو بنية غير صالحة
      it('Security Gate 7: should throw BadRequestException when snapshot contains malformed IP address syntax', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

        const malformedSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: 'not-a-valid-ip-or-cidr', interface: 'bridge' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: malformedSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        await expect(service.preview('tenant-001', 'dev-001', dto)).rejects.toThrow(BadRequestException);
      });

      // 8. فشل قراءة أي قسم مطلوب في Stage 0
      it('Security Gate 8: should halt in PRE_VERIFICATION with 0 commands executed when reading routes fails in Stage 0', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        // Stage 0 routes query fails due to socket drop!
        mockMikrotikClient.listRoutes = jest.fn().mockRejectedValue(new Error('ETIMEDOUT reading routes'));

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('فشل التحقق من حالة الراوتر الحالية قبل البدء بالتنفيذ');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      // 9. Fail-Closed in Bridge Traversal: Bridge with known port and unknown port
      it('Security Gate 9: should reject bridge traversal fail-closed when bridge contains a valid port AND an unknown port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const mixedBridgeSnapshot = {
          ...baseValidSnapshot,
          bridges: [{ name: 'bridge' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge' },
            { id: '*99', interface: 'ghost-ether-99', bridge: 'bridge' }, // Unknown port!
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: mixedBridgeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 10. Fail-Closed in Bridge Traversal: Bridge with cyclic port and valid port
      it('Security Gate 10: should reject bridge traversal fail-closed when bridge contains a cyclic port loop', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const cyclicBridgeSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-loop1', type: 'vlan', parentInterface: 'vlan-loop2' },
            { name: 'vlan-loop2', type: 'vlan', parentInterface: 'vlan-loop1' }, // Cycle!
          ],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge' },
            { id: '*2', interface: 'vlan-loop1', bridge: 'bridge' }, // Member port leads to cyclic loop!
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: cyclicBridgeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 11. Interface without type
      it('Security Gate 11: should reject management interface when type attribute is missing', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.88.88.1',
        });

        const noTypeSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'ether-notype' }, // No type!
          ],
          ipAddresses: [
            { id: '*1', address: '10.88.88.1/24', interface: 'ether-notype' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: noTypeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 12. Interface with unknown type
      it('Security Gate 12: should reject management interface when type is unknown or unsupported', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.89.89.1',
        });

        const unknownTypeSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'mysterious-iface', type: 'quantum-tunnel' },
          ],
          ipAddresses: [
            { id: '*1', address: '10.89.89.1/24', interface: 'mysterious-iface' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: unknownTypeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // 13. VLAN on Bridge where Bridge contains an untraceable port
      it('Security Gate 13: should reject VLAN on bridge when the parent bridge has an unresolvable port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.95.95.1',
        });

        const vlanOnBrokenBridgeSnapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-mgmt', type: 'vlan', parentInterface: 'bridge-broken' },
            { name: 'bridge-broken', type: 'bridge' },
          ],
          bridges: [{ name: 'bridge' }, { name: 'bridge-broken' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge' },
            { id: '*2', interface: 'ether4', bridge: 'bridge-broken' }, // ether4 is valid
            { id: '*3', interface: 'ether-missing', bridge: 'bridge-broken' }, // ether-missing is not in interfaces!
          ],
          ipAddresses: [
            { id: '*1', address: '10.95.95.1/24', interface: 'vlan-mgmt' },
            { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: vlanOnBrokenBridgeSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });
    });

    describe('18. SudaFi Final Four Critical Security Corrections Suite', () => {
      const baseValidSnapshot = {
        resource: { version: '7.16', uptime: '3d 12h', cpuLoad: 4 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true },
          { name: 'ether2', type: 'ether', running: true },
          { name: 'ether3', type: 'ether', running: true },
          { name: 'ether4', type: 'ether', running: false },
          { name: 'ether5', type: 'ether', running: false },
          { name: 'ether6', type: 'ether', running: true },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3' },
        ],
        routes: [{ dstAddress: '0.0.0.0/0', gateway: 'ether1' }],
        hotspotServers: [],
      };

      // --- AREA 1: Management Bridge / Bonding Recursive Safety ---
      it('Area 1.1: Management Bridge -> Bonding -> ether2, with ether2 in memberPorts', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'bond1', type: 'bonding', slaves: 'ether2' },
            { name: 'bridge-mgmt', type: 'bridge' },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'bond1', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge-mgmt' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_BRIDGE_DEPLETED' || c.resource === 'MANAGEMENT_PORT_BRIDGED')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 1.2: Management VLAN -> Bridge -> Bonding -> ether2, with ether2 in memberPorts', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '10.10.10.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'bond1', type: 'bonding', slaves: 'ether2' },
            { name: 'bridge-mgmt', type: 'bridge' },
            { name: 'vlan-mgmt', type: 'vlan', parentInterface: 'bridge-mgmt' },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'bond1', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '10.10.10.1/24', interface: 'vlan-mgmt' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_BRIDGE_DEPLETED' || c.resource === 'MANAGEMENT_PORT_BRIDGED')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 1.3: Management Bridge with known physical port and another unknown port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'bridge-mgmt', type: 'bridge' },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge-mgmt' },
            { id: '*2', interface: 'ghost-unknown-port', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge-mgmt' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 1.4: Management Bridge with overlapping WAN path', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'bridge-mgmt', type: 'bridge' },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'ether1', bridge: 'bridge-mgmt' },
            { id: '*2', interface: 'ether2', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge-mgmt' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_MANAGEMENT_LOCKOUT' || c.resource === 'WAN_BRIDGE_CONFLICT')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // --- AREA 2: Default Route / WAN Egress Verification ---
      it('Area 2.1: Gateway IP routing through a member port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
            { id: '*2', address: '192.168.5.50/24', interface: 'ether3' },
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '192.168.5.1', active: true, disabled: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'STATIC' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.warnings.some((w) => w.type === 'WAN_TOPOLOGY_INVALID')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 2.2: Default Route inactive (active: false or disabled: true)', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: 'ether1', active: false, disabled: true },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.warnings.some((w) => w.type === 'WAN_TOPOLOGY_INVALID')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 2.3: Gateway resolves to unknown path (scoped ghost interface)', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '10.99.99.1%ghost-iface', active: true, disabled: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.warnings.some((w) => w.type === 'WAN_TOPOLOGY_INVALID')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 2.4: WAN VLAN parent changes to unknown Bonding', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            ...baseValidSnapshot.interfaces,
            { name: 'vlan-wan', type: 'vlan', parentInterface: 'bond-unknown' },
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: 'vlan-wan', active: true, disabled: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'vlan-wan', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.warnings.some((w) => w.type === 'WAN_TOPOLOGY_INVALID')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      it('Area 2.5: Default route exists without sufficient info to resolve egress interface', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '10.77.77.1', active: true, disabled: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.warnings.some((w) => w.type === 'WAN_TOPOLOGY_INVALID')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // --- AREA 3: Strict PRE_CLEANUP Resource Identity in Stage 0 ---
      it('Area 3.1: Stage 0 halts when Bridge Port has same ID but different interface', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(baseValidSnapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether4', bridge: 'bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('تغيرت واجهته');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      it('Area 3.2: Stage 0 halts when Bridge Port has same ID but different bridge', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(baseValidSnapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether3', bridge: 'other-bridge' },
          { id: '*3', interface: 'ether6', bridge: 'bridge' },
        ]);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([
          { name: 'bridge' },
          { name: 'other-bridge' },
        ]);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('تغير الجسر المرتبط به');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      it('Area 3.3: Stage 0 halts when IP has same ID but different IP address', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.99/24', interface: 'ether3' },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('تم تعديله');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      it('Area 3.4: Stage 0 halts when IP changed from static to dynamic on router', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(baseValidSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          { id: '*2', address: '10.5.50.2/24', interface: 'ether3', dynamic: true },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(baseValidSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(baseValidSnapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(baseValidSnapshot.routes);

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: baseValidSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('أصبح ديناميكياً');
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
        expect(result.executedStages.length).toBe(0);
      });

      // --- AREA 4: Strict Input Validation ---
      it('Area 4.1: isValidIpv4Cidr mathematical validation enforces octet 0-255, prefix 0-32 and rejects leading zeros', () => {
        expect(isValidIpv4Cidr('192.168.88.1')).toBe(true);
        expect(isValidIpv4Cidr('192.168.88.1/24')).toBe(true);
        expect(isValidIpv4Cidr('0.0.0.0/0')).toBe(true);
        expect(isValidIpv4Cidr('255.255.255.255/32')).toBe(true);

        // Invalid octet (> 255)
        expect(isValidIpv4Cidr('999.1.1.1')).toBe(false);
        expect(isValidIpv4Cidr('256.0.0.1')).toBe(false);

        // Invalid prefix (> 32)
        expect(isValidIpv4Cidr('192.168.1.1/33')).toBe(false);
        expect(isValidIpv4Cidr('192.168.1.1/99')).toBe(false);

        // Invalid leading zeros
        expect(isValidIpv4Cidr('01.2.3.4')).toBe(false);
        expect(isValidIpv4Cidr('192.168.01.1')).toBe(false);
        expect(isValidIpv4Cidr('192.168.1.1/024')).toBe(false);

        // Malformed strings
        expect(isValidIpv4Cidr('192.168.1')).toBe(false);
        expect(isValidIpv4Cidr('192.168.1.1.1')).toBe(false);
        expect(isValidIpv4Cidr('abc.def.ghi.jkl')).toBe(false);
        expect(isValidIpv4Cidr('')).toBe(false);
        expect(isValidIpv4Cidr(null)).toBe(false);
      });

      it('Area 4.2: handles Bonding slaves whether array, string, or unexpected type without throwing uncaught errors', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const arraySlavesSnapshot = {
          ...baseValidSnapshot,
          // R2 contract: the profile rows must travel with the 'OK' claim.
          hotspotServerProfiles: [],
          collectionReads: ALL_COLLECTIONS_READ_OK,
          interfaces: [
            { name: 'ether1', type: 'ether' },
            { name: 'ether2', type: 'ether' },
            { name: 'ether4', type: 'ether' },
            { name: 'bond-array', type: 'bonding', slaves: ['ether2', 'ether4'] },
            { name: 'bridge', type: 'bridge' },
          ],
          bridges: [{ name: 'bridge' }],
          bridgePorts: [
            { id: '*1', interface: 'bond-array', bridge: 'bridge' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether3'], gatewayIp: '10.5.50.1/24' },
          snapshot: arraySlavesSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview).toBeDefined();
        expect(preview.canProceed).toBe(true);
      });
    });

    describe('19. Authoritative SudaFi L009 Gate Negative Security Invariants', () => {
      const baseValidSnapshot: any = {
        resource: { version: '7.16', uptime: '3d 12h', cpuLoad: 4 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true, disabled: false },
          { name: 'ether2', type: 'ether', running: true, disabled: false },
          { name: 'ether3', type: 'ether', running: true, disabled: false },
          { name: 'ether4', type: 'ether', running: true, disabled: false },
          { name: 'bridge', type: 'bridge', running: true, disabled: false },
        ],
        bridges: [{ name: 'bridge' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'bridge' },
          { id: '*2', interface: 'ether4', bridge: 'bridge' },
        ],
        ipAddresses: [
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge', dynamic: false },
        ],
        routes: [
          { dstAddress: '0.0.0.0/0', gateway: '192.168.1.1', 'gateway-status': '192.168.1.1 reachable via ether1', active: true },
        ],
        hotspotServers: [],
      };

      beforeEach(() => {
        jest.clearAllMocks();
      });

      // Negative 1: إدارة على Bridge وWAN على PPPoE فوق نفس Ethernet
      it('Negative 1: should reject when management is on Bridge and WAN is on PPPoE over the same Ethernet port', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'bridge-mgmt', type: 'bridge', running: true, disabled: false },
            { name: 'pppoe-out1', type: 'pppoe-out', interface: 'ether1', running: true, disabled: false },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'ether1', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge-mgmt', dynamic: false },
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: 'pppoe-out1', active: true },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'pppoe-out1', mode: 'PPPOE', pppoeUser: 'user1', pppoePassword: 'pw1' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_MANAGEMENT_LOCKOUT')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 2: بقاء منفذ Bridge غير موصول لا يثبت سلامة الإدارة
      it('Negative 2: should reject when remaining bridge port is link down (running: false)', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'ether3', type: 'ether', running: false, disabled: false }, // link down!
            { name: 'bridge-mgmt', type: 'bridge', running: true, disabled: false },
          ],
          bridges: [{ name: 'bridge-mgmt' }],
          bridgePorts: [
            { id: '*1', interface: 'ether2', bridge: 'bridge-mgmt' },
            { id: '*2', interface: 'ether3', bridge: 'bridge-mgmt' },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge-mgmt', dynamic: false },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'], // steals ether2! ether3 remains but has running: false
            gatewayIp: '10.5.50.1/24',
          },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_BRIDGE_DEPLETED')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 3: Default Route يخرج عبر ether3 بينما WAN المحدد ether1
      it('Negative 3: should reject when active default route exits via ether3 while WAN is ether1', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'ether3', type: 'ether', running: true, disabled: false },
            { name: 'ether4', type: 'ether', running: true, disabled: false },
            { name: 'bridge', type: 'bridge', running: true, disabled: false },
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '192.168.3.1', 'gateway-status': '192.168.3.1 reachable via ether3', active: true },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'WAN_BRIDGE_CONFLICT' || c.resource === 'WAN_LAN_OVERLAP')).toBe(true);

        // Pre-verification in Stage 0
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(snapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(snapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(snapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(snapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(snapshot.routes);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('المسار الافتراضي');
        expect(result.executedStages.length).toBe(0);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 4: وجود أكثر من واجهة لها نفس الشبكة الفرعية دون gateway-status محددة
      it('Negative 4: should reject when multiple interfaces share the same subnet (ambiguous match) without gateway-status', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'ether4', type: 'ether', running: true, disabled: false },
            { name: 'bridge', type: 'bridge', running: true, disabled: false },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge', dynamic: false },
            { id: '*2', address: '10.0.0.2/24', interface: 'ether1', dynamic: false },
            { id: '*3', address: '10.0.0.3/24', interface: 'ether4', dynamic: false }, // shared subnet 10.0.0.0/24!
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '10.0.0.1', active: true }, // ambiguous gateway without gateway-status!
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(snapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(snapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(snapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(snapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(snapshot.routes);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('نطاق بوابة المسار الافتراضي');
        expect(result.executedStages.length).toBe(0);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 5: وجود Default Routes متعددة بمنافذ خروج مختلفة/متعارضة
      it('Negative 5: should reject when multiple default routes exist with conflicting egress interfaces', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'ether3', type: 'ether', running: true, disabled: false },
            { name: 'ether4', type: 'ether', running: true, disabled: false },
            { name: 'bridge', type: 'bridge', running: true, disabled: false },
          ],
          routes: [
            { dstAddress: '0.0.0.0/0', gateway: '192.168.1.1', 'gateway-status': '192.168.1.1 reachable via ether1', active: true },
            { dstAddress: '0.0.0.0/0', gateway: '192.168.3.1', 'gateway-status': '192.168.3.1 reachable via ether3', active: true },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(snapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(snapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(snapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(snapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(snapshot.routes);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('المسار الافتراضي');
        expect(result.executedStages.length).toBe(0);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 6: immediate-gw يحدد واجهة تختلف عن الواجهة المستنتجة من gateway
      it('Negative 6: should reject when immediate-gw contradicts inferred gateway interface', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'ether3', type: 'ether', running: true, disabled: false },
            { name: 'ether4', type: 'ether', running: true, disabled: false },
            { name: 'bridge', type: 'bridge', running: true, disabled: false },
          ],
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge', dynamic: false },
            { id: '*2', address: '192.168.1.50/24', interface: 'ether1', dynamic: false },
          ],
          routes: [
            {
              dstAddress: '0.0.0.0/0',
              gateway: '192.168.1.1',
              'immediate-gw': '192.168.3.1%ether3', // points to ether3!
              'gateway-status': '192.168.1.1 recursive via 192.168.3.1 ether3',
              active: true,
            },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);

        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(snapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue(snapshot.ipAddresses);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(snapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(snapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(snapshot.routes);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.executedStages.length).toBe(0);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 7: غياب المورد الأصلي من snapshot المعاينة -> Stage 0 يتوقف مع failedStage: 'PRE_VERIFICATION'
      it('Negative 7: should halt in Stage 0 PRE_VERIFICATION when target PRE_CLEANUP resource was missing from preview snapshot', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const previewSnapshot = {
          ...baseValidSnapshot,
          ipAddresses: [
            { id: '*1', address: '192.168.88.1/24', interface: 'bridge', dynamic: false },
            // Note: *99 is completely missing from preview snapshot!
          ],
        };

        // Live router has *99
        mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue(previewSnapshot.interfaces);
        mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
          { id: '*1', address: '192.168.88.1/24', interface: 'bridge', dynamic: false },
          { id: '*99', address: '10.5.50.99/24', interface: 'ether3', dynamic: false },
        ]);
        mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue(previewSnapshot.bridgePorts);
        mockMikrotikClient.listBridges = jest.fn().mockResolvedValue(previewSnapshot.bridges);
        mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue(previewSnapshot.routes);

        // Spy on generateRouterCommands to inject a PRE_CLEANUP command targeting *99
        const originalGen = (service as any).generateRouterCommands.bind(service);
        jest.spyOn(service as any, 'generateRouterCommands').mockImplementation((...args: any[]) => {
          const cmds = originalGen(...args);
          return [
            {
              stage: 'PRE_CLEANUP',
              command: '/ip/address/remove =.id=*99',
              description: 'Synthetic unauthorized cleanup command targeting un-previewed resource',
            },
            ...cmds,
          ];
        });

        const applyDto: ProvisionApplyDto = {
          template: 'CLEAN_SETUP',
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot: previewSnapshot,
          discoveredAt: new Date().toISOString(),
        };

        const result = await service.apply('tenant-001', 'dev-001', applyDto, 'user-001');
        expect(result.success).toBe(false);
        expect(result.failedStage).toBe('PRE_VERIFICATION');
        expect(result.failureReason).toContain('Pre-Cleanup Identity');
        expect(result.executedStages.length).toBe(0);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });

      // Negative 8: Bonding slaves من نوع Object مشوه -> rejected
      it('Negative 8: should reject fail-closed when Bonding slaves are malformed Object', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1',
        });

        const snapshot = {
          ...baseValidSnapshot,
          interfaces: [
            { name: 'ether1', type: 'ether', running: true, disabled: false },
            { name: 'ether2', type: 'ether', running: true, disabled: false },
            { name: 'bond-bad', type: 'bonding', slaves: { port1: 'ether1', port2: 'ether2' } as any },
            { name: 'bridge', type: 'bridge', running: true, disabled: false },
          ],
          bridgePorts: [
            { id: '*1', interface: 'bond-bad', bridge: 'bridge' },
          ],
        };

        const dto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP' },
          lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
          snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.canProceed).toBe(false);
        expect(preview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(true);

        const applyDto: ProvisionApplyDto = {
          ...dto,
          cleanSetupConfirmed: true,
          allowOverwrite: true,
          executionMode: 'CLOUD',
        };

        await expect(service.apply('tenant-001', 'dev-001', applyDto, 'user-001')).rejects.toThrow(ConflictException);
        expect(mockMikrotikClient.runRawCommand).not.toHaveBeenCalled();
      });
    });

    describe('16. Connected Host Reconciliation, Resolution Options & Overridable Flags', () => {
      const programmedL009Snapshot = {
        resource: { version: '7.16', uptime: '5d 2h', cpuLoad: 2 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true, disabled: false },
          { name: 'ether2', type: 'ether', running: true, disabled: false },
          { name: 'ether3', type: 'ether', running: true, disabled: false },
          { name: 'sfp1', type: 'ether', running: false, disabled: false },
          { name: 'ether5', type: 'ether', running: false, disabled: false },
          { name: 'LAN', type: 'bridge', running: true, disabled: false },
        ],
        bridges: [{ name: 'LAN' }],
        bridgePorts: [
          { id: '*1', interface: 'ether2', bridge: 'LAN' },
          { id: '*2', interface: 'ether3', bridge: 'LAN' },
        ],
        ipAddresses: [
          { id: '*1', address: '10.0.0.1/22', interface: 'LAN', disabled: false },
          { id: '*2', address: '192.168.1.55/24', interface: 'ether1', disabled: false },
        ],
        routes: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1', 'gateway-status': '192.168.1.1 reachable ether1' }],
        dhcpServers: [],
        natRules: [],
        hotspotServers: [{ name: 'Mikrotik', interface: 'LAN' }],
        // R2 contract: the profile rows must travel with the 'OK' claim —
        // otherwise "no profiles" would be a fabricated proof of absence.
        hotspotServerProfiles: [],
        collectionReads: ALL_COLLECTIONS_READ_OK,
      };

      it('should reconcile stale DB host (192.168.88.1) when connectedHost (10.0.0.1) or confirmedManagementHost exists in discovery', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1', // Stale host saved in PostgreSQL
          rosVersion: 'V7',
        });

        // Pre-condition: without connectedHost, still triggers MANAGEMENT_PATH_INDETERMINATE with options & isOverridable=false
        const blockedDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2', 'ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          snapshot: programmedL009Snapshot,
          discoveredAt: new Date().toISOString(),
        };
        const blockedPreview = await service.preview('tenant-001', 'dev-001', blockedDto);
        expect(blockedPreview.canProceed).toBe(false);
        const mgmtConflict = blockedPreview.conflicts.find(
          (c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE',
        );
        expect(mgmtConflict).toBeDefined();
        expect(mgmtConflict?.isOverridable).toBe(false);
        expect(mgmtConflict?.resolutionOptions?.some((o) => o.type === 'SELECT_HOST' && o.host === '192.168.1.55')).toBe(true);
        expect(mgmtConflict?.resolutionOptions?.some((o) => o.type === 'SELECT_INTERFACE' && o.interfaceName === 'ether1')).toBe(true);
        expect(mgmtConflict?.existingValue).not.toContain('غير مسجل على أي واجهة');

        // With connectedHost from WAN IP (not depleted!) -> proves management path cleanly
        const reconciledDto: ProvisionPreviewDto = {
          ...blockedDto,
          connectedHost: '192.168.1.55',
        };
        const okPreview = await service.preview('tenant-001', 'dev-001', reconciledDto);
        expect(okPreview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(false);
        expect(okPreview.canProceed).toBe(true);
      });

      it('should allow explicitly confirmed indirect WAN/NAT management interface while still enforcing member-port lockout rules', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({
          ...sampleDevice,
          host: '192.168.88.1', // NAT / upstream IP not present verbatim in MikroTik /ip/address
          rosVersion: 'V7',
        });

        // Confirming WAN interface ether1 passes topology safely
        const natDto: ProvisionPreviewDto = {
          template: 'CLEAN_SETUP',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2', 'ether3'],
            gatewayIp: '10.5.50.1/24',
          },
          confirmedManagementInterface: 'ether1',
          snapshot: programmedL009Snapshot,
          discoveredAt: new Date().toISOString(),
        };

        const natPreview = await service.preview('tenant-001', 'dev-001', natDto);
        expect(natPreview.conflicts.some((c) => c.resource === 'MANAGEMENT_PATH_INDETERMINATE')).toBe(false);
        expect(natPreview.canProceed).toBe(true);

        // Security invariant: confirming an interface that IS in memberInterfaces must STILL block with MANAGEMENT_PORT_BRIDGED
        const unsafeDto: ProvisionPreviewDto = {
          ...natDto,
          confirmedManagementInterface: 'ether2',
        };
        const unsafePreview = await service.preview('tenant-001', 'dev-001', unsafeDto);
        expect(unsafePreview.canProceed).toBe(false);
        expect(unsafePreview.conflicts.some((c) => c.resource === 'MANAGEMENT_PORT_BRIDGED')).toBe(true);
      });
    });

    describe('Stage 6 Inspect-Compare-Classify & IP Pool Reconciliation', () => {
      it('Scenario 3: should classify matching hs-pool-sudafi as MATCHED and NOT emit /ip/pool/add', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({ ...sampleDevice, host: '192.168.1.50' });
        const dto: ProvisionPreviewDto = {
          template: 'HOTSPOT_ON_EXISTING',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'],
            gatewayIp: '10.5.50.1/24',
            poolRange: '10.5.50.10-10.5.50.254',
          },
          snapshot: {
            resource: { uptime: '1d', version: '7.15.2', cpuLoad: 3, freeMemory: 100, totalMemory: 200, freeHdd: 10, totalHdd: 20 },
            interfaces: [
              { name: 'ether1', type: 'ether', running: true, disabled: false },
              { name: 'ether2', type: 'ether', running: true, disabled: false },
            ],
            bridges: [{ name: 'bridge-hotspot' }],
            bridgePorts: [{ bridge: 'bridge-hotspot', interface: 'ether2', horizon: 1 }],
            ipAddresses: [
              { address: '192.168.1.50/24', interface: 'ether1', disabled: false },
              { address: '10.5.50.1/24', interface: 'bridge-hotspot', disabled: false },
            ],
            dhcpClients: [{ interface: 'ether1', disabled: false }],
            dhcpServers: [{ name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi', disabled: false }],
            dhcpNetworks: [{ id: '*1', address: '10.5.50.0/24', gateway: '10.5.50.1' }],
            pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.10-10.5.50.254' }],
            natRules: [{ action: 'masquerade', outInterface: 'ether1' }],
            routes: [{ dstAddress: '0.0.0.0/0', gateway: '192.168.1.1', disabled: false }],
            hotspotServers: [{ name: 'hs-sudafi', interface: 'bridge-hotspot', profile: 'hsp-sudafi', disabled: false }],
            hotspotServerProfiles: [{ id: '*1', name: 'hsp-sudafi', hotspotAddress: '10.5.50.1', dnsName: 'login.sudafi.net' }],
            hotspotUserProfiles: [{ id: '*1', name: 'hsp-sudafi', rateLimit: '2M/5M', sharedUsers: 1 }],
          },
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/dhcp-server/add'))).toBe(false);
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
        const poolAudit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
        expect(poolAudit?.state).toBe('MATCHED');
        expect(poolAudit?.action).toBe('USE_EXISTING');
      });

      it('Scenario 4 & 6: should block hs-pool-sudafi modification as CONFLICT when ranges differ and active subscribers exist', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({ ...sampleDevice, host: '192.168.1.50' });
        const dto: ProvisionPreviewDto = {
          template: 'HOTSPOT_ON_EXISTING',
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'],
            gatewayIp: '10.5.50.1/24',
            poolRange: '10.5.50.10-10.5.50.254',
          },
          snapshot: {
            resource: { uptime: '1d', version: '7.15.2', cpuLoad: 3, freeMemory: 100, totalMemory: 200, freeHdd: 10, totalHdd: 20 },
            interfaces: [
              { name: 'ether1', type: 'ether', running: true, disabled: false },
              { name: 'ether2', type: 'ether', running: true, disabled: false },
            ],
            bridges: [{ name: 'bridge-hotspot' }],
            bridgePorts: [],
            ipAddresses: [{ address: '192.168.1.50/24', interface: 'ether1', disabled: false }],
            dhcpClients: [],
            dhcpServers: [{ name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi', disabled: false }],
            pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.50-10.5.50.200' }],
            natRules: [],
            routes: [{ dstAddress: '0.0.0.0/0', gateway: '192.168.1.1', disabled: false }],
            hotspotServers: [],
            activeHotspotSessionsCount: 4,
          },
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        const poolAudit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
        expect(poolAudit?.state).toBe('CONFLICT');
        expect(poolAudit?.action).toBe('SKIP_CONFLICT');
        expect(preview.conflicts.some((c) => c.resource === 'IP Pool:hs-pool-sudafi')).toBe(true);
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      });

      it('Scenario 4b: should safely emit /ip/pool/set when hs-pool-sudafi has different range and allowOverwrite=true with 0 active subscribers', async () => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue({ ...sampleDevice, host: '192.168.1.50' });
        const dto: ProvisionPreviewDto = {
          template: 'HOTSPOT_ON_EXISTING',
          allowOverwrite: true,
          wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
          lan: {
            bridgeName: 'bridge-hotspot',
            memberInterfaces: ['ether2'],
            gatewayIp: '10.5.50.1/24',
            poolRange: '10.5.50.10-10.5.50.254',
          },
          snapshot: {
            resource: { uptime: '1d', version: '7.15.2', cpuLoad: 3, freeMemory: 100, totalMemory: 200, freeHdd: 10, totalHdd: 20 },
            interfaces: [
              { name: 'ether1', type: 'ether', running: true, disabled: false },
              { name: 'ether2', type: 'ether', running: true, disabled: false },
            ],
            bridges: [{ name: 'bridge-hotspot' }],
            bridgePorts: [],
            ipAddresses: [{ address: '192.168.1.50/24', interface: 'ether1', disabled: false }],
            dhcpClients: [],
            dhcpServers: [],
            pools: [{ id: '*A', name: 'hs-pool-sudafi', ranges: '10.5.50.50-10.5.50.200' }],
            natRules: [],
            routes: [{ dstAddress: '0.0.0.0/0', gateway: '192.168.1.1', disabled: false }],
            hotspotServers: [],
            activeHotspotSessionsCount: 0,
            activeDhcpLeasesCount: 0,
          },
          discoveredAt: new Date().toISOString(),
        };

        const preview = await service.preview('tenant-001', 'dev-001', dto);
        const poolAudit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
        expect(poolAudit?.state).toBe('DIFFERENT');
        expect(poolAudit?.action).toBe('UPDATE');
        expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set =.id=*A =ranges=10.5.50.10-10.5.50.254'))).toBe(true);
      });
    });
  });

  /**
   * Regressions for the production `failure: pool with such name exists` defect
   * on the ADVANCED path:
   *  - `discover()` must record the read state it actually observed (a query
   *    that threw is FAILED, not "the router has no pools");
   *  - a pool list that was not proven readable may never authorize `/ip/pool/add`.
   */
  describe('Advanced path: collection read integrity & fail-closed IP Pool creation', () => {
    /** Every key tracked by RouterProvisioningService.SNAPSHOT_COLLECTION_KEYS. */
    const ALL_COLLECTIONS_READ_OK: Record<string, 'OK'> = {
      interfaces: 'OK',
      bridges: 'OK',
      bridgePorts: 'OK',
      ipAddresses: 'OK',
      dhcpClients: 'OK',
      dhcpServers: 'OK',
      dhcpNetworks: 'OK',
      natRules: 'OK',
      mangleRules: 'OK',
      filterRules: 'OK',
      routes: 'OK',
      pools: 'OK',
      hotspotServers: 'OK',
      hotspotServerProfiles: 'OK',
      hotspotUserProfiles: 'OK',
      pppoeClients: 'OK',
      // Active Hotspot sessions read: tracked by SNAPSHOT_COLLECTION_KEYS.
      // The ADVANCED path never removes anything, so it does not require a
      // proven count — the key is tracked here for completeness of this list.
      activeHotspotSessions: 'OK',
    };

    afterEach(() => {
      delete (mockMikrotikClient as { listIpPools?: unknown }).listIpPools;
    });

    function baseSnapshot(overrides?: Record<string, unknown>) {
      return {
        resource: { uptime: '15d', version: '7.15.2', cpuLoad: 5, freeMemory: 120000000, totalMemory: 256000000, freeHdd: 30000000, totalHdd: 64000000 },
        interfaces: [
          { name: 'ether1', type: 'ether', running: true, disabled: false },
          { name: 'ether2', type: 'ether', running: true, disabled: false },
          { name: 'ether3', type: 'ether', running: false, disabled: false },
          { name: 'ether4', type: 'ether', running: false, disabled: false },
          { name: 'ether5', type: 'ether', running: false, disabled: false },
        ],
        bridges: [],
        bridgePorts: [],
        ipAddresses: [{ address: '192.168.88.1/24', interface: 'ether2', disabled: false }],
        dhcpClients: [],
        dhcpServers: [],
        dhcpNetworks: [],
        natRules: [],
        mangleRules: [],
        filterRules: [],
        routes: [
        {
          dstAddress: '0.0.0.0/0',
          gateway: '192.168.1.1',
          'gateway-status': '192.168.1.1 reachable via ether1',
          active: true,
          disabled: false,
        },
      ],
        hotspotServers: [],
        hotspotServerProfiles: [],
        hotspotUserProfiles: [],
        pools: [],
        collectionReads: { ...ALL_COLLECTIONS_READ_OK },
        discoveredAt: new Date().toISOString(),
        ...overrides,
      };
    }

    function previewDto(snapshot: Record<string, unknown>): ProvisionPreviewDto {
      return {
        template: 'CLEAN_SETUP',
        wan: { interface: 'ether1', mode: 'DHCP', enableNat: true },
        lan: {
          bridgeName: 'bridge-hotspot',
          memberInterfaces: ['ether3', 'ether4', 'ether5'],
          gatewayIp: '10.5.50.1/24',
          poolRange: '10.5.50.10-10.5.50.254',
        },
        hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
        snapshot: snapshot as unknown as ProvisionPreviewDto['snapshot'],
        discoveredAt: new Date().toISOString(),
      };
    }

    it('discover() records a FAILED pool read while still returning an empty list (empty ≠ unread)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listIpPools = jest
        .fn()
        .mockRejectedValue(new Error('failure: permission denied (pool read blocked)'));

      const snapshot = await service.discover('tenant-001', 'dev-001');

      // The fallback list is empty, but the metadata says we do NOT know why.
      expect(snapshot.pools).toEqual([]);
      expect(snapshot.collectionReads?.pools).toBe('FAILED');
      // Unaffected collections keep their real, successful state.
      expect(snapshot.collectionReads?.bridges).toBe('OK');
      expect(snapshot.collectionReads?.natRules).toBe('OK');
      expect(snapshot.collectionReads?.interfaces).toBe('OK');
    });

    it('discover() records OK and carries the rows for a successful pool read', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      mockMikrotikClient.listIpPools = jest.fn().mockResolvedValue([
        { id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.10-10.5.50.254' },
      ]);

      const snapshot = await service.discover('tenant-001', 'dev-001');

      expect(snapshot.collectionReads?.pools).toBe('OK');
      expect(snapshot.pools).toHaveLength(1);
      expect((snapshot.pools as Array<{ name: string }>)[0].name).toBe('hs-pool-sudafi');
    });

    it('blocks /ip/pool/add with a non-overridable conflict when the pool list read FAILED', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [],
            collectionReads: { ...ALL_COLLECTIONS_READ_OK, pools: 'FAILED' },
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('CONFLICT');
      expect(audit?.action).toBe('SKIP_CONFLICT');
      expect(audit?.reason).toContain('تعذر قراءة قائمة');

      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(conflict?.details).toContain('تعذر إثبات غياب');
      expect(preview.canProceed).toBe(false);
    });

    it('plans /ip/pool/add only when the pool list was read and proved the pool absent', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview('tenant-001', 'dev-001', previewDto(baseSnapshot()));

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(true);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('MISSING');
      expect(audit?.action).toBe('CREATE');
      expect(preview.conflicts.some((c) => c.resource === 'IP Pool:hs-pool-sudafi')).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('reuses an existing matching pool: no /ip/pool/add and no /ip/pool/set on a re-run', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.10-10.5.50.254' }],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('MATCHED');
      expect(audit?.action).toBe('USE_EXISTING');
      expect(preview.canProceed).toBe(true);
    });

    // ------------------------------------------------------------------
    // C2 — overlap gate: a NEW pool may never overlap another discovered
    // pool. Classification mirrors the smart path (CONFLICT + SKIP_CONFLICT
    // + non-overridable); the other pool is never deleted or modified.
    // ------------------------------------------------------------------
    it('C2: blocks /ip/pool/add when the desired range overlaps another discovered pool', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            // Overlaps the desired 10.5.50.10-10.5.50.254 on 10.5.50.100-150.
            pools: [{ id: '*2', name: 'guest-pool', ranges: '10.5.50.100-10.5.50.150' }],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('CONFLICT');
      expect(audit?.action).toBe('SKIP_CONFLICT');
      expect(audit?.reason).toContain('يتداخل');

      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(conflict?.details).toContain('يتداخل');
      // The overlapping pool itself is untouched — no removal, no rewrite.
      expect(
        preview.generatedCommands.some(
          (c) => c.command.includes('/ip/pool/set') && c.command.includes('guest-pool'),
        ),
      ).toBe(false);
      expect(preview.canProceed).toBe(false);
    });

    it('C2: plans /ip/pool/add when the other discovered pools do NOT overlap', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [{ id: '*2', name: 'guest-pool', ranges: '192.168.77.10-192.168.77.50' }],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(true);
      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('MISSING');
      expect(audit?.action).toBe('CREATE');
      expect(preview.conflicts.some((c) => c.resource === 'IP Pool:hs-pool-sudafi')).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('C2: an unproven pools read (NOT_READ) blocks the add — never treated as "no overlap"', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [],
            collectionReads: { ...ALL_COLLECTIONS_READ_OK, pools: 'NOT_READ' },
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(conflict?.details).toContain('تعذر إثبات غياب');
      expect(preview.canProceed).toBe(false);
    });

    it('C2: allowOverwrite=true never bypasses the overlap conflict (still no add, no set)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const dto = {
        ...previewDto(
          baseSnapshot({
            pools: [{ id: '*2', name: 'guest-pool', ranges: '10.5.50.100-10.5.50.150' }],
          }),
        ),
        allowOverwrite: true,
      };
      const preview = await service.preview('tenant-001', 'dev-001', dto);

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);
    });

    // ------------------------------------------------------------------
    // C3 — semantic range equality (routerOsRangesEqual): equivalent
    // notations reuse the pool without any command; genuinely different
    // ranges keep the existing UPDATE/CONFLICT behaviour.
    // ------------------------------------------------------------------
    it('C3: an equivalently-notated pool (split intervals) is MATCHED — no add, no set', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [
              {
                id: '*1',
                name: 'hs-pool-sudafi',
                // Same address set as 10.5.50.10-10.5.50.254, written differently.
                ranges: '10.5.50.10-10.5.50.200,10.5.50.201-10.5.50.254',
              },
            ],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('MATCHED');
      expect(audit?.action).toBe('USE_EXISTING');
      expect(preview.canProceed).toBe(true);
    });

    it('C3: a CIDR vs interval equivalent pool emits no /ip/pool/set (reuse, not rewrite)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const dto = previewDto(
        baseSnapshot({
          pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.0-10.5.50.255' }],
        }),
      );
      dto.lan = { ...dto.lan, poolRange: '10.5.50.0/24' };
      const preview = await service.preview('tenant-001', 'dev-001', dto);

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('MATCHED');
      expect(audit?.action).toBe('USE_EXISTING');
      expect(preview.canProceed).toBe(true);
    });

    it('C3: a genuinely different range stays DIFFERENT (update path, never falsely matched)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.50-10.5.50.200' }],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(
        preview.generatedCommands.some((c) =>
          c.command.includes('/ip/pool/set =.id=*1 =ranges=10.5.50.10-10.5.50.254'),
        ),
      ).toBe(true);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('DIFFERENT');
      expect(audit?.action).toBe('UPDATE');
    });

    it('C3: active-subscriber protection survives semantic matching — different range still conflicts', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.50-10.5.50.200' }],
            activeHotspotSessionsCount: 4,
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);

      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-pool-sudafi');
      expect(audit?.state).toBe('CONFLICT');
      expect(audit?.action).toBe('SKIP_CONFLICT');

      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);
    });

    // ------------------------------------------------------------------
    // §3/§4 — per-collection read-state matrix on the ADVANCED path.
    // For EVERY collection the reconciler consults: (1) OK+empty → CREATE
    // (MISSING/CREATE audit), (2) OK+existing matching rows → REUSE
    // (MATCHED/USE_EXISTING — no command, no conflict), (3) FAILED and
    // (4) NOT_READ → never an /add and never a /set: the unknown read is
    // recorded explicitly (an empty array never proves absence) and, for
    // reconcile-based resources, as a NON-overridable conflict that
    // hard-blocks the plan (allowOverwrite included). One test per
    // collection — every collection is explicitly asserted.
    // ------------------------------------------------------------------
    type AdvancedCollectionCase = {
      key: string;
      label: string;
      resourceType: string;
      addCmd: string;
      setCmd: string;
      existing: Array<Record<string, unknown>>;
      /** Identifier of the audit entry this resource records. */
      auditIdentifier: string;
      /** true → MISSING/MATCHED audits + reconcile conflict on unknown reads. */
      reconcileBased: boolean;
    };

    const ADVANCED_COLLECTION_CASES: AdvancedCollectionCase[] = [
      {
        key: 'pools',
        label: 'IP Pool',
        resourceType: 'IP Pool',
        addCmd: '/ip/pool/add',
        setCmd: '/ip/pool/set',
        existing: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.10-10.5.50.254' }],
        auditIdentifier: 'hs-pool-sudafi',
        reconcileBased: true,
      },
      {
        key: 'dhcpServers',
        label: 'DHCP Server',
        resourceType: 'DHCP Server',
        addCmd: '/ip/dhcp-server/add',
        setCmd: '/ip/dhcp-server/set',
        existing: [
          {
            id: '*1',
            name: 'dhcp-sudafi',
            interface: 'bridge-hotspot',
            addressPool: 'hs-pool-sudafi',
            disabled: false,
          },
        ],
        auditIdentifier: 'dhcp-sudafi',
        reconcileBased: true,
      },
      {
        key: 'dhcpNetworks',
        label: 'DHCP Network',
        resourceType: 'DHCP Network',
        addCmd: '/ip/dhcp-server/network/add',
        setCmd: '/ip/dhcp-server/network/set',
        existing: [{ id: '*1', address: '10.5.50.0/24', gateway: '10.5.50.1' }],
        auditIdentifier: '10.5.50.0/24',
        reconcileBased: true,
      },
      {
        key: 'natRules',
        label: 'NAT (masquerade + Force-DNS UDP/TCP)',
        resourceType: 'NAT Masquerade',
        addCmd: '/ip/firewall/nat/add',
        setCmd: '/ip/firewall/nat/set',
        existing: [
          {
            id: '*na1',
            chain: 'srcnat',
            action: 'masquerade',
            outInterface: 'ether1',
            comment: 'SudaFi NAT Masquerade',
          },
          { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' },
          { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' },
        ],
        auditIdentifier: 'srcnat:ether1',
        reconcileBased: true,
      },
      {
        key: 'mangleRules',
        label: 'Mangle Rule',
        resourceType: 'Mangle Rule',
        addCmd: '/ip/firewall/mangle/add',
        setCmd: '/ip/firewall/mangle/set',
        existing: [
          { id: '*m1', comment: 'SudaFi_Anti_Tethering_TTL', chain: 'postrouting', action: 'change-ttl' },
        ],
        auditIdentifier: 'SudaFi_Anti_Tethering_TTL',
        reconcileBased: false,
      },
      {
        key: 'filterRules',
        label: 'Filter Rule',
        resourceType: 'Filter Rule',
        addCmd: '/ip/firewall/filter/add',
        setCmd: '/ip/firewall/filter/set',
        existing: [
          { id: '*f1', comment: 'SudaFi_Drop_Subscriber_Admin_Ports', chain: 'input', action: 'drop' },
        ],
        auditIdentifier: 'SudaFi_Drop_Subscriber_Admin_Ports',
        reconcileBased: false,
      },
      {
        key: 'hotspotServerProfiles',
        label: 'Hotspot Server Profile',
        resourceType: 'Hotspot Server Profile',
        addCmd: '/ip/hotspot/profile/add',
        setCmd: '/ip/hotspot/profile/set',
        existing: [
          {
            id: '*hp1',
            name: 'hsp-sudafi',
            hotspotAddress: '10.5.50.1',
            dnsName: 'login.sudafi.net',
            htmlDirectory: 'hotspot',
          },
        ],
        auditIdentifier: 'hsp-sudafi',
        reconcileBased: true,
      },
      {
        key: 'hotspotServers',
        label: 'Hotspot Server',
        resourceType: 'Hotspot Server',
        addCmd: '/ip/hotspot/add',
        setCmd: '/ip/hotspot/set',
        existing: [
          {
            id: '*hs1',
            name: 'hs-sudafi',
            interface: 'bridge-hotspot',
            profile: 'hsp-sudafi',
            addressPool: 'hs-pool-sudafi',
            disabled: false,
          },
        ],
        auditIdentifier: 'hs-sudafi',
        reconcileBased: true,
      },
    ];

    it.each(ADVANCED_COLLECTION_CASES)(
      '§3 matrix (advanced) — $label ($key): OK+empty creates, OK+existing reuses, FAILED/NOT_READ never add or set',
      async ({ key, resourceType, addCmd, setCmd, existing, auditIdentifier, reconcileBased }) => {
        mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
        const reads = (state: 'OK' | 'FAILED' | 'NOT_READ') => ({
          ...ALL_COLLECTIONS_READ_OK,
          [key]: state,
        });
        const hasCmd = (p: { generatedCommands: Array<{ command: string }> }, needle: string) =>
          p.generatedCommands.some((c) => c.command.includes(needle));

        // (1) OK + empty list → creation is planned (MISSING/CREATE audit).
        const emptyPreview = await service.preview(
          'tenant-001',
          'dev-001',
          previewDto(baseSnapshot({ collectionReads: reads('OK') })),
        );
        expect(hasCmd(emptyPreview, addCmd)).toBe(true);
        if (reconcileBased) {
          const audit = emptyPreview.resourceAudits?.find((a) => a.identifier === auditIdentifier);
          expect(audit?.state).toBe('MISSING');
          expect(audit?.action).toBe('CREATE');
        }
        expect(emptyPreview.canProceed).toBe(true);

        // (2) OK + existing matching rows → REUSE: no add, no set, no conflict.
        const reusePreview = await service.preview(
          'tenant-001',
          'dev-001',
          previewDto(baseSnapshot({ collectionReads: reads('OK'), [key]: existing })),
        );
        expect(hasCmd(reusePreview, addCmd)).toBe(false);
        expect(hasCmd(reusePreview, setCmd)).toBe(false);
        const reuseAudit = reusePreview.resourceAudits?.find((a) => a.identifier === auditIdentifier);
        expect(reuseAudit?.state).toBe('MATCHED');
        expect(reuseAudit?.action).toBe('USE_EXISTING');
        expect(
          reusePreview.conflicts.some((c) =>
            reconcileBased
              ? c.resource === `${resourceType}:${auditIdentifier}`
              : c.resource.includes(resourceType),
          ),
        ).toBe(false);
        expect(reusePreview.canProceed).toBe(true);

        // (3)+(4) FAILED / NOT_READ → never an add, never a set; the unknown
        // read is recorded explicitly (an empty array never proves absence).
        for (const state of ['FAILED', 'NOT_READ'] as const) {
          const blockedPreview = await service.preview(
            'tenant-001',
            'dev-001',
            previewDto(baseSnapshot({ collectionReads: reads(state) })),
          );
          expect(hasCmd(blockedPreview, addCmd)).toBe(false);
          expect(hasCmd(blockedPreview, setCmd)).toBe(false);

          if (reconcileBased) {
            // Reconcile-based resource: explicit CONFLICT audit + NON-overridable
            // conflict — creation/rewrite withheld and the whole plan blocked.
            const audit = blockedPreview.resourceAudits?.find((a) => a.identifier === auditIdentifier);
            expect(audit?.state).toBe('CONFLICT');
            expect(audit?.action).toBe('SKIP_CONFLICT');
            const conflict = blockedPreview.conflicts.find(
              (c) => c.resource === `${resourceType}:${auditIdentifier}`,
            );
            expect(conflict).toBeDefined();
            expect(conflict?.isOverridable).toBe(false);
            expect(blockedPreview.canProceed).toBe(false);
          } else {
            // Command-gated resource (Mangle/Filter): the failed collection
            // blocks ONLY its dependent add (§3 scoped block) — recorded as
            // an explicit VERIFICATION_FAILED audit, never a blind /add.
            const audit = blockedPreview.resourceAudits?.find(
              (a) => a.resourceType === resourceType && a.state === 'VERIFICATION_FAILED',
            );
            expect(audit).toBeDefined();
            expect(audit?.action).toBe('SKIP_CONFLICT');
            expect(blockedPreview.canProceed).toBe(true);
          }

          // allowOverwrite never converts an unknown read into creation.
          const overwritten = await service.preview(
            'tenant-001',
            'dev-001',
            { ...previewDto(baseSnapshot({ collectionReads: reads(state) })), allowOverwrite: true },
          );
          expect(hasCmd(overwritten, addCmd)).toBe(false);
          expect(hasCmd(overwritten, setCmd)).toBe(false);
          if (reconcileBased) expect(overwritten.canProceed).toBe(false);
        }
      },
    );

    // ------------------------------------------------------------------
    // §4 — idempotent re-planning: the same snapshot yields identical
    // commands, and every add is planned exactly once (no accumulation).
    // ------------------------------------------------------------------
    it('§4 (advanced): re-planning the same snapshot yields identical commands (each add exactly once)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const run = async () => {
        const p = await service.preview('tenant-001', 'dev-001', previewDto(baseSnapshot()));
        return p.generatedCommands.map((c) => c.command);
      };
      const first = await run();
      const second = await run();

      expect(second).toEqual(first);
      const count = (needle: string) => first.filter((c) => c.includes(needle)).length;
      expect(count('/ip/pool/add')).toBe(1);
      expect(count('/ip/dhcp-server/add')).toBe(1);
      expect(count('/ip/dhcp-server/network/add')).toBe(1);
      expect(count('/ip/firewall/nat/add')).toBe(3); // masquerade + Force-DNS UDP + TCP
      expect(count('/ip/firewall/mangle/add')).toBe(1);
      expect(count('/ip/firewall/filter/add')).toBe(1);
      expect(count('/ip/hotspot/profile/add')).toBe(1);
      expect(count('/ip/hotspot/user/profile/add')).toBe(1);
      expect(count('/ip/hotspot/add')).toBe(1);
    });

    // ------------------------------------------------------------------
    // §5 — Force-DNS UDP/TCP independence, unrelated-rule protection and
    // fail-closed NAT discovery on the advanced path.
    // ------------------------------------------------------------------
    it('§5 (advanced): an existing Force-DNS UDP rule plans ONLY the TCP companion (and vice versa)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const masq = {
        id: '*na1',
        chain: 'srcnat',
        action: 'masquerade',
        outInterface: 'ether1',
        comment: 'SudaFi NAT Masquerade',
      };

      const udpOnly = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            natRules: [
              masq,
              { id: '*na2', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS_UDP' },
            ],
          }),
        ),
      );
      const udpAdds = udpOnly.generatedCommands.filter((c) => c.command.includes('/ip/firewall/nat/add'));
      expect(udpAdds).toHaveLength(1);
      expect(udpAdds[0].command).toContain('SudaFi_Force_DNS_TCP');
      expect(udpAdds.map((c) => c.command).join(' ')).not.toContain('SudaFi_Force_DNS_UDP');

      const tcpOnly = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            natRules: [
              masq,
              { id: '*na3', chain: 'dstnat', action: 'redirect', protocol: 'tcp', comment: 'SudaFi_Force_DNS_TCP' },
            ],
          }),
        ),
      );
      const tcpAdds = tcpOnly.generatedCommands.filter((c) => c.command.includes('/ip/firewall/nat/add'));
      expect(tcpAdds).toHaveLength(1);
      expect(tcpAdds[0].command).toContain('SudaFi_Force_DNS_UDP');
      expect(tcpAdds.map((c) => c.command).join(' ')).not.toContain('SudaFi_Force_DNS_TCP');
    });

    it('§5 (advanced): an unrelated redirect rule and a masquerade on ANOTHER interface are never reused as ours', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            natRules: [
              { id: '*x1', chain: 'dstnat', action: 'redirect', protocol: 'udp', comment: 'SudaFi_Force_DNS' },
              { id: '*x2', chain: 'srcnat', action: 'masquerade', outInterface: 'ether2' },
            ],
          }),
        ),
      );

      const natAdds = preview.generatedCommands.filter((c) => c.command.includes('/ip/firewall/nat/add'));
      // Our masquerade (ether1) + both Force-DNS rules: the similar-looking
      // rows above must not be adopted as ours (stable comment/attr identity).
      expect(natAdds).toHaveLength(3);
      const joined = natAdds.map((c) => c.command).join(' ');
      expect(joined).toContain('SudaFi NAT Masquerade');
      expect(joined).toContain('SudaFi_Force_DNS_UDP');
      expect(joined).toContain('SudaFi_Force_DNS_TCP');
      // Nothing unrelated is ever removed or rewritten.
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/nat/remove'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/nat/set'))).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('§5 (advanced): a FAILED natRules read blocks masquerade AND both Force-DNS rules', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(baseSnapshot({ collectionReads: { ...ALL_COLLECTIONS_READ_OK, natRules: 'FAILED' } })),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/nat/add'))).toBe(false);
      // Masquerade: reconcile conflict (non-overridable).
      const masqConflict = preview.conflicts.find((c) => c.resource === 'NAT Masquerade:srcnat:ether1');
      expect(masqConflict).toBeDefined();
      expect(masqConflict?.isOverridable).toBe(false);
      // Force-DNS UDP/TCP: independent, explicit scoped record.
      const dnsAudit = preview.resourceAudits?.find((a) => a.identifier === 'SudaFi_Force_DNS_UDP/TCP');
      expect(dnsAudit?.state).toBe('VERIFICATION_FAILED');
      expect(dnsAudit?.action).toBe('SKIP_CONFLICT');
      expect(preview.canProceed).toBe(false);
    });

    // ------------------------------------------------------------------
    // §6 — Mangle/Filter: comment-only identity; unrelated rules are never
    // adopted, and no unrelated rule is ever removed or rewritten.
    // ------------------------------------------------------------------
    it('§6 (advanced): an unrelated change-ttl mangle rule is never adopted — ours is planned, nothing removed', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            mangleRules: [{ id: '*m9', comment: 'OTHER-TTL-RULE', chain: 'postrouting', action: 'change-ttl' }],
          }),
        ),
      );

      expect(
        preview.generatedCommands.some(
          (c) =>
            c.command.includes('/ip/firewall/mangle/add') &&
            c.command.includes('SudaFi_Anti_Tethering_TTL'),
        ),
      ).toBe(true);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/mangle/remove'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/mangle/set'))).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('§6 (advanced): an unrelated input/drop filter rule is never adopted — ours is planned, nothing removed', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            filterRules: [{ id: '*f9', comment: 'UNRELATED-DROP', chain: 'input', action: 'drop' }],
          }),
        ),
      );

      expect(
        preview.generatedCommands.some(
          (c) =>
            c.command.includes('/ip/firewall/filter/add') &&
            c.command.includes('SudaFi_Drop_Subscriber_Admin_Ports'),
        ),
      ).toBe(true);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/filter/remove'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/firewall/filter/set'))).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    // ------------------------------------------------------------------
    // §7 — foreign servers on the intended interface are EXPLICIT,
    // NON-OVERRIDABLE conflicts (never repurposed, never re-bound, never
    // removed); OUR same-name server stays reconcilable, but active
    // subscribers make its update non-overridable too.
    // ------------------------------------------------------------------
    it('§7 (advanced): a foreign hotspot server on the intended bridge is an explicit NON-overridable conflict', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const dto = previewDto(
        baseSnapshot({
          hotspotServers: [{ id: '*9', name: 'hs-other', interface: 'bridge-hotspot' }],
        }),
      );

      const preview = await service.preview('tenant-001', 'dev-001', dto);

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/set'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);

      // allowOverwrite bypasses neither the conflict nor the missing creation.
      const overwritten = await service.preview('tenant-001', 'dev-001', { ...dto, allowOverwrite: true });
      expect(overwritten.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      expect(overwritten.canProceed).toBe(false);
    });

    it('§7 (advanced): a foreign DHCP server on the intended bridge is an explicit NON-overridable conflict', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const dto = previewDto(
        baseSnapshot({
          dhcpServers: [{ id: '*9', name: 'other-dhcp', interface: 'bridge-hotspot' }],
        }),
      );

      const preview = await service.preview('tenant-001', 'dev-001', dto);

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/dhcp-server/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/dhcp-server/set'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'DHCP Server:dhcp-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);

      const overwritten = await service.preview('tenant-001', 'dev-001', { ...dto, allowOverwrite: true });
      expect(overwritten.generatedCommands.some((c) => c.command.includes('/ip/dhcp-server/add'))).toBe(false);
      expect(overwritten.canProceed).toBe(false);
    });

    it('§7 (advanced): OUR same-name server with a mismatched profile is updated (never re-added); active sessions make it non-overridable', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const mismatched = baseSnapshot({
        hotspotServers: [
          { id: '*hs1', name: 'hs-sudafi', interface: 'bridge-hotspot', profile: 'other-prof' },
        ],
      });

      const preview = await service.preview('tenant-001', 'dev-001', previewDto(mismatched));
      // Our own named server: reconcile by UPDATE, never a duplicate add.
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      expect(
        preview.generatedCommands.some(
          (c) => c.command.includes('/ip/hotspot/set') && c.command.includes('=.id=*hs1'),
        ),
      ).toBe(true);
      const audit = preview.resourceAudits?.find((a) => a.identifier === 'hs-sudafi');
      expect(audit?.state).toBe('DIFFERENT');
      expect(audit?.action).toBe('UPDATE');
      expect(preview.canProceed).toBe(true);

      // With active hotspot sessions the very same update becomes an
      // explicit non-overridable conflict (no silent rebind).
      const active = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto({ ...mismatched, activeHotspotSessionsCount: 4 }),
      );
      expect(active.generatedCommands.some((c) => c.command.includes('/ip/hotspot/set'))).toBe(false);
      expect(active.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      const conflict = active.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(active.canProceed).toBe(false);
    });

    // ------------------------------------------------------------------
    // §9 — IP Pool dependency protection: unknown dependency state,
    // active subscribers and dependent references each gate the pool
    // UPDATE; allowOverwrite bypasses neither the non-overridable gates
    // nor the active-subscriber protection, and dependencies are always
    // documented in the conflict instead of being silently detached.
    // ------------------------------------------------------------------
    it('§9 (advanced): unknown dependency state + mismatched pool = NON-overridable conflict — no /ip/pool/set, even with allowOverwrite', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const dto = previewDto(
        baseSnapshot({
          pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.90-10.5.50.99' }],
          collectionReads: { ...ALL_COLLECTIONS_READ_OK, dhcpServers: 'FAILED' },
        }),
      );

      const preview = await service.preview('tenant-001', 'dev-001', dto);

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(conflict?.details).toContain('/ip/pool/set');
      expect(preview.canProceed).toBe(false);

      const overwritten = await service.preview('tenant-001', 'dev-001', { ...dto, allowOverwrite: true });
      expect(overwritten.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      expect(overwritten.canProceed).toBe(false);
    });

    it('§9 (advanced): active subscribers block a pool update even when dependencies were read and allowOverwrite is set', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const dto = previewDto(
        baseSnapshot({
          pools: [{ id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.90-10.5.50.99' }],
          dhcpServers: [
            { id: '*d1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi', disabled: false },
          ],
          activeDhcpLeasesCount: 3,
        }),
      );

      const preview = await service.preview('tenant-001', 'dev-001', { ...dto, allowOverwrite: true });

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);
    });

    it('§9 (advanced): known dependents withhold the update until allowOverwrite — the conflict lists them, and only our pool is touched', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);
      const dto = previewDto(
        baseSnapshot({
          pools: [
            { id: '*1', name: 'hs-pool-sudafi', ranges: '10.5.50.90-10.5.50.99' },
            { id: '*2', name: 'guest-pool', ranges: '192.168.77.10-192.168.77.50' },
          ],
          dhcpServers: [
            { id: '*d1', name: 'dhcp-sudafi', interface: 'bridge-hotspot', addressPool: 'hs-pool-sudafi', disabled: false },
          ],
        }),
      );

      // Without allowOverwrite: the dependent-referenced update is withheld
      // behind an overridable conflict that DOCUMENTS the dependents.
      const blocked = await service.preview('tenant-001', 'dev-001', dto);
      expect(blocked.generatedCommands.some((c) => c.command.includes('/ip/pool/set'))).toBe(false);
      const conflict = blocked.conflicts.find((c) => c.resource === 'IP Pool:hs-pool-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(true);
      expect(conflict?.details).toContain('DHCP:dhcp-sudafi');
      expect(blocked.canProceed).toBe(false);

      // With allowOverwrite (and no active subscribers): the update is
      // planned against OUR pool only — the other pool is never touched.
      const allowed = await service.preview('tenant-001', 'dev-001', { ...dto, allowOverwrite: true });
      const setCmds = allowed.generatedCommands.filter((c) => c.command.includes('/ip/pool/set'));
      expect(setCmds).toHaveLength(1);
      expect(setCmds[0].command).toContain('=.id=*1');
      expect(setCmds[0].command).not.toContain('guest-pool');
      expect(allowed.generatedCommands.some((c) => c.command.includes('/ip/pool/add'))).toBe(false);
      expect(allowed.canProceed).toBe(true);
    });

    // ------------------------------------------------------------------
    // R1/R2 — client-snapshot payload trust on the ADVANCED path.
    // The same fixtures are asserted on the SMART path in
    // `mikrotik-provisioning/hotspot-payload-trust.spec.ts`: both paths must
    // withhold the blind add (DISCOVERY_UNKNOWN / non-overridable conflict)
    // when the payload cannot prove absence, and both must plan the add when
    // the payload IS complete (policy parity, scenario "Smart & Advanced").
    // ------------------------------------------------------------------
    it('R1 (advanced): a name-only server row fails-closed — no add, no removal, non-overridable conflict', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(baseSnapshot({ hotspotServers: [{ name: 'hs-old' }] })),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);
      const conflict = preview.conflicts.find((c) => c.resource === 'Hotspot Server:hs-sudafi');
      expect(conflict).toBeDefined();
      expect(conflict?.isOverridable).toBe(false);
      expect(preview.canProceed).toBe(false);
    });

    it('R1 (advanced): a snapshot WITHOUT the servers field never proves absence — same fail-closed policy', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(baseSnapshot({ hotspotServers: undefined })),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/add'))).toBe(false);
      expect(preview.conflicts.some((c) => c.resource === 'Hotspot Server:hs-sudafi')).toBe(true);
      expect(preview.canProceed).toBe(false);
    });

    it('R1 (advanced): a COMPLETE server on another interface never blocks our add (parity with the smart path)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            hotspotServers: [{ id: '*88', name: 'hs-site2', interface: 'ether2', profile: 'default' }],
          }),
        ),
      );

      expect(
        preview.generatedCommands.some(
          (c) => c.command.includes('/ip/hotspot/add') && c.command.includes('=name=hs-sudafi'),
        ),
      ).toBe(true);
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/remove'))).toBe(false);
      expect(preview.conflicts.some((c) => c.resource === 'Hotspot Server:hs-sudafi')).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('R2 (advanced): the LEGACY `hotspotProfiles` key still reaches the engine — ours is reused, never re-added', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            hotspotServerProfiles: undefined,
            hotspotProfiles: [
              { id: '*9', name: 'hsp-sudafi', hotspotAddress: '10.5.50.1', dnsName: 'login.sudafi.net' },
            ],
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/profile/add'))).toBe(false);
      expect(preview.conflicts.some((c) => c.resource.includes('Hotspot Server Profile'))).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('R2 (advanced): when both keys carry rows the NEW key wins as a whole — no merge, no legacy profile', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            hotspotServerProfiles: [
              { id: '*1', name: 'hsp-sudafi', hotspotAddress: '10.5.50.1', dnsName: 'login.sudafi.net' },
            ],
            hotspotProfiles: [{ id: '*2', name: 'hsp-legacy' }],
          }),
        ),
      );

      // Ours exists under the NEW key -> no creation, and the legacy list is
      // never consulted (no command may ever mention `hsp-legacy`).
      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/profile/add'))).toBe(false);
      expect(preview.generatedCommands.some((c) => c.command.includes('hsp-legacy'))).toBe(false);
      expect(preview.canProceed).toBe(true);
    });

    it('R2 (advanced): an explicit FAILED profiles read blocks the profile creation (fabricated absence impossible)', async () => {
      mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

      const preview = await service.preview(
        'tenant-001',
        'dev-001',
        previewDto(
          baseSnapshot({
            collectionReads: { ...ALL_COLLECTIONS_READ_OK, hotspotServerProfiles: 'FAILED' },
          }),
        ),
      );

      expect(preview.generatedCommands.some((c) => c.command.includes('/ip/hotspot/profile/add'))).toBe(false);
      expect(preview.canProceed).toBe(false);
    });
  });

  // =========================================================================
  // Problem 1 — LOCAL success gate invariants: success ↔ overallStatus.
  // The API may NEVER return success:false while declaring VERIFIED_READY;
  // an unproven gate (Ping / WAN) downgrades the status to
  // PARTIALLY_VERIFIED with a SPECIFIC reason that names the missing
  // evidence (never the old generic sentence, never hiding diagnostics).
  // =========================================================================
  describe('20. LOCAL success gate invariants (success ↔ overallStatus)', () => {
    // Each apply() below is a distinct session: the engine's replay guard
    // rejects a second apply of an already-applied session key.
    let gateSessionSeq = 0;
    const localSnapshot = {
      resource: { version: '7.16.2', uptime: '1h' },
      interfaces: [
        { name: 'ether1', type: 'ether' },
        { name: 'ether2', type: 'ether' },
      ],
      bridges: [],
      bridgePorts: [],
      ipAddresses: [{ id: '*1', address: '192.168.88.1/24', interface: 'ether1' }],
      hotspotServers: [],
    };

    const localApplyDto = (
      verification: Record<string, unknown>,
      opts: { clientSuccess?: boolean; sessionId?: string } = {},
    ): any => ({
      template: 'CLEAN_SETUP',
      cleanSetupConfirmed: true,
      allowOverwrite: true,
      wan: { interface: 'ether1', mode: 'DHCP' },
      lan: { bridgeName: 'bridge-hotspot', memberInterfaces: ['ether2'], gatewayIp: '10.5.50.1/24' },
      hotspot: { serverName: 'hs-sudafi', profileName: 'hsp-sudafi', dnsName: 'login.sudafi.net' },
      executionMode: 'LOCAL',
      sessionId: opts.sessionId ?? `gate-${++gateSessionSeq}`,
      snapshot: localSnapshot,
      discoveredAt: new Date().toISOString(),
      clientExecutionResult: {
        success: opts.clientSuccess ?? true,
        backupFilename: 'pre-sudafi-backup.backup',
        executedStages: [
          { stage: 'PRE_BACKUP', status: 'SUCCESS', timestamp: new Date().toISOString() },
        ],
        verification,
      },
    });

    const provenVerification = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      internetReachable: true,
      wanConfigured: true,
      defaultRouteActive: true,
      hotspotOperational: true,
      securityPoliciesVerified: true,
      pingPacketsReceived: 3,
      overallStatus: 'VERIFIED_READY',
      diagnosticsMessage: 'تم التحقق الفعلي من جاهزية الراوتر.',
      ...overrides,
    });

    it('proven gates (success:true + VERIFIED_READY + Ping/WAN proven) → full success with VERIFIED_READY', async () => {
      const result = await service.apply(
        'tenant-001',
        'dev-001',
        localApplyDto(provenVerification()),
        'user-001',
      );

      expect(result.success).toBe(true);
      expect(result.verification.overallStatus).toBe('VERIFIED_READY');
      expect(result.failureReason).toBeUndefined();
    });

    it('success:true + VERIFIED_READY but Ping NOT proven (internetReachable:false) → success:false + PARTIALLY_VERIFIED + a reason naming the ping gap', async () => {
      const result = await service.apply(
        'tenant-001',
        'dev-001',
        localApplyDto(provenVerification({ internetReachable: false, pingPacketsReceived: 0 })),
        'user-001',
      );

      // The prohibited combination can no longer be emitted.
      expect(result.success).toBe(false);
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
      // Specific reason: names the missing evidence AND keeps diagnostics visible.
      expect(result.failureReason).toContain('فحص الاتصال الخارجي (Ping)');
      expect(result.failureReason).toContain('تم التحقق الفعلي من جاهزية الراوتر.');
      expect(result.failureReason).not.toBe(
        'فشل التحقق الفعلي من إمكانية الوصول إلى الإنترنت أو الهوتسبوت بعد البرمجة.',
      );
      expect(result.failedStage).toBe('ROUTER_VERIFICATION');
    });

    it('success:true + VERIFIED_READY but WAN NOT proven → success:false + PARTIALLY_VERIFIED + a reason naming the WAN gap', async () => {
      const result = await service.apply(
        'tenant-001',
        'dev-001',
        localApplyDto(provenVerification({ wanConfigured: false })),
        'user-001',
      );

      expect(result.success).toBe(false);
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.failureReason).toContain('WAN');
      expect(result.failureReason).toContain('غير مؤكد');
    });

    it('client reports failure while declaring VERIFIED_READY → the response never declares VERIFIED_READY', async () => {
      const result = await service.apply(
        'tenant-001',
        'dev-001',
        localApplyDto(provenVerification(), { clientSuccess: false }),
        'user-001',
      );

      expect(result.success).toBe(false);
      expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
      expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
      expect(result.failureReason).toBeTruthy();
    });

    it('no verification report at all → VERIFICATION_FAILED, never a success, with an explanatory reason', async () => {
      const dto = localApplyDto({});
      delete dto.clientExecutionResult.verification;

      const result = await service.apply('tenant-001', 'dev-001', dto, 'user-001');

      expect(result.success).toBe(false);
      expect(result.verification.overallStatus).toBe('VERIFICATION_FAILED');
      expect(result.failureReason).toBeTruthy();
    });

    it('invariant sweep: no LOCAL response may ever pair success:false with VERIFIED_READY', async () => {
      const cases: Array<Record<string, unknown>> = [
        provenVerification(),
        provenVerification({ internetReachable: false }),
        provenVerification({ wanConfigured: false }),
        provenVerification({ internetReachable: false, wanConfigured: false }),
        provenVerification({ overallStatus: 'PARTIALLY_VERIFIED' }),
        provenVerification({ overallStatus: 'VERIFICATION_FAILED', internetReachable: false }),
        provenVerification({ overallStatus: 'VERIFIED_READY' }),
      ];
      for (const verification of cases) {
        for (const clientSuccess of [true, false]) {
          const result = await service.apply(
            'tenant-001',
            'dev-001',
            localApplyDto(verification, { clientSuccess }),
            'user-001',
          );
          if (result.success === false) {
            expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
          }
          if (result.success === true) {
            expect(result.verification.overallStatus).toBe('VERIFIED_READY');
          }
        }
      }
    });
  });

});

/**
 * C3 — read-back verification compares IP pool ranges as address SETS
 * (routerOsRangesEqual), never as raw text: an equivalent notation must
 * verify, a different one must not, and unparseable input can never prove
 * equality. Non-range attributes keep the plain trimmed-string comparison.
 */
describe('attributeMatches: `ranges` compares address sets, not raw text', () => {
  it('equivalent notations (split intervals / CIDR) verify as equal', () => {
    expect(
      attributeMatches(
        'ranges',
        '10.5.50.10-10.5.50.254',
        '10.5.50.10-10.5.50.200,10.5.50.201-10.5.50.254',
      ),
    ).toBe(true);
    expect(attributeMatches('ranges', '10.5.50.0/24', '10.5.50.0-10.5.50.255')).toBe(true);
    expect(attributeMatches('ranges', '10.5.50.5', '10.5.50.5-10.5.50.5')).toBe(true);
  });

  it('a genuinely different address set never verifies', () => {
    expect(attributeMatches('ranges', '10.5.50.10-10.5.50.254', '10.5.50.50-10.5.50.200')).toBe(
      false,
    );
    expect(attributeMatches('ranges', '10.5.50.0/24', '10.5.50.1-10.5.50.254')).toBe(false);
  });

  it('unparseable input fails closed — equality cannot be proven', () => {
    expect(attributeMatches('ranges', 'not-a-range', 'not-a-range')).toBe(false);
    expect(attributeMatches('ranges', '10.5.50.10-10.5.50.254', 'garbage')).toBe(false);
  });

  it('non-range attributes keep the plain trimmed comparison', () => {
    expect(attributeMatches('comment', 'SudaFi Pool', ' SudaFi Pool ')).toBe(true);
    expect(attributeMatches('comment', 'SudaFi Pool', 'Other')).toBe(false);
  });
});
