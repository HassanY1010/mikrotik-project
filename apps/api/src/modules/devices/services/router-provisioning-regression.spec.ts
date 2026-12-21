import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { RouterProvisioningService } from './router-provisioning.service';
import { FakeRouterOs, FakeRouterOsOptions } from './router-provisioning-fake-router';
import { PrismaService } from '../../../core/database/prisma.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { EncryptionService } from '../../../core/security/encryption.service';
import { ProvisionApplyDto } from '../dto/provision-apply.dto';
import { ProvisioningApplyResult, ProvisioningCheck } from '../interfaces/provisioning.interface';
import {
  PROVISION_STATUS,
  evaluatePlanVerification,
  extractPlanExpectations,
  isSuccessState,
} from './provisioning-verification';

/**
 * بنود Regression الـ14 — جهة الـ API (المسار السحابي / Binary عبر runRawCommand).
 *
 * هذه النسخة هي التوأم لـ `apps/mobile/test/provisioning_regression_test.dart`
 * (16 اختباراً ناجحاً)؛ كلا الطرفين يشترك في نفس قواعد "ما هو نجاح".
 *
 * محاكاة فقط: كل استجابة RouterOS تأتي من FakeRouterOs في الذاكرة —
 * لا يوجد أي اتصال بأي راوتر حقيقي، ولا أي تعديل على إعدادات حقيقية.
 *
 * البنود:
 *  1  أمر مقبول دون ظهور لاحق ⇒ ليس VERIFIED (COMMAND_ACCEPTED ليس نجاحاً)
 *  2  رد !fatal ⇒ FAILED
 *  3  رد !trap ⇒ FAILED
 *  4  already exists + كائن مطابق ⇒ SKIPPED_VERIFIED (ونجاح كامل ممكن)
 *  5a already exists + كائن مختلف (غير مضطرب) ⇒ تحديث مثبت + إعادة قراءة
 *  5b كائن مضطرب مختلف + مستخدمون نشطون ⇒ FAILED (لا نجاح أعمى)
 *  6  إعداد موجود متحقق لا يُعمَّم على الخطة كلها
 *  7  لا عنوان IP على واجهة WAN في القراءة الحية ⇒ WAN غير متحقق
 *  8  المسار الافتراضي موجود لكن معطّل ⇒ ليس نشطاً
 *  9  قاعدة masquerade وحدها لا تثبت سياسات الحماية
 *  9b خطة بلا فحوص أمنية لا تدّعي تحقق السياسات (لا افتراض true)
 * 10  فشل Ping ⇒ لا نجاح ولا رسالة نجاح
 * 11  فشل قراءة أثناء التحقق ⇒ UNKNOWN ولا نجاح (الخطأ لا يُبتلع)
 * 12  خطة موقّعة على عنوان آخر ⇒ منع التنفيذ (PLAN_HOST_MISMATCH)
 * 13  تطابق كامل بعد التنفيذ ⇒ VERIFIED + success=true (الضابط الإيجابي)
 * 14  تكافؤ Flutter/API + REST/Binary في قراءة الصفوف وفي بوابات النجاح
 * 15  البوابة تصلح والفحص الخارجي يفشل ⇒ لا نجاح كاذب (البوابة ليست دليلاً على الإنترنت)
 * 16  الإنترنت مثبت بالفحص الخارجي وفشل فحص البوابة ⇒ نجاح كامل وملاحظة بوابة فقط
 * 17  بلا وجهة اختبار خارجية صريحة ⇒ UNKNOWN ولا VERIFIED_READY أبداً
 * 18  وجهة اختبار خاصة أو اسم نطاق ⇒ رفض و UNKNOWN (لا نجاح ولا فشل مؤكد)
 */
describe('RouterProvisioningService — Provisioning Reliability Regression (18 بنداً)', () => {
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
      version: '7.24.6',
      cpuLoad: 5,
      freeMemory: 120000000,
      totalMemory: 256000000,
      freeHdd: 30000000,
      totalHdd: 64000000,
      boardName: 'hAP ac2',
    }),
    listInterfaces: jest.fn(),
    listBridges: jest.fn(),
    listBridgePorts: jest.fn(),
    listIpAddresses: jest.fn(),
    listDhcpClients: jest.fn(),
    listDhcpServers: jest.fn(),
    listNatRules: jest.fn(),
    listRoutes: jest.fn(),
    listHotspotServers: jest.fn(),
    listHotspotProfiles: jest.fn(),
    listMangleRules: jest.fn(),
    listFilterRules: jest.fn(),
    listDhcpLeases: jest.fn(),
    listActiveSessions: jest.fn(),
    executeCommand: jest.fn(),
    createBackup: jest.fn(),
    runRawCommand: jest.fn(),
    pingHost: jest.fn(),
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

  /** الخطة المرجعية (مطابقة لـ applyDto في spec الرئيسي — مسار نجاح مثبت). */
  const baseDto: ProvisionApplyDto = {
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
    // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية) —
    // بدونها يبقى إثبات الإنترنت UNKNOWN ولا يُعلن VERIFIED_READY.
    internetProbeTarget: '9.9.9.9',
  };

  /** خطة WAN ثابتة — تُستخدم لاختبار عنوان WAN والمسار الافتراضي حرفياً. */
  const staticDto = (overrides: Partial<ProvisionApplyDto> = {}): ProvisionApplyDto => ({
    ...baseDto,
    wan: {
      interface: 'ether1',
      mode: 'STATIC',
      staticIp: '192.168.100.10/24',
      staticGateway: '192.168.100.1',
      staticDns: ['8.8.8.8'],
      enableNat: true,
    },
    ...overrides,
  });

  const ttlRule = {
    chain: 'postrouting',
    action: 'change-ttl',
    comment: 'SudaFi_Anti_Tethering_TTL',
    disabled: false,
  };
  const adminDropRule = {
    chain: 'input',
    action: 'drop',
    comment: 'SudaFi_Drop_Subscriber_Admin_Ports',
    disabled: false,
  };
  const portalFiles = [
    { type: '!re', attributes: { name: 'hotspot/login.html', size: '4096' } },
    { type: '!re', attributes: { name: 'hotspot/alogin.html', size: '1024' } },
  ];

  /** يركّب محاكي RouterOS في الذاكرة كقناة runRawCommand الوحيدة. */
  const useFakeRouter = (options: FakeRouterOsOptions = {}): FakeRouterOs => {
    const fake = new FakeRouterOs(options);
    mockMikrotikClient.runRawCommand = jest.fn(fake.runRawCommand);
    return fake;
  };

  const apply = (dto: ProvisionApplyDto = baseDto): Promise<ProvisioningApplyResult> =>
    service.apply('tenant-001', 'dev-001', dto, 'user-01');

  const stageOf = (result: ProvisioningApplyResult, stage: string) =>
    result.executedStages.find((s) => s.stage === stage);

  const checksOf = (result: ProvisioningResultLike): ProvisioningCheck[] =>
    result.verification.checks ?? [];

  const checkOf = (result: ProvisioningResultLike, key: string): ProvisioningCheck | undefined =>
    checksOf(result).find((c) => c.key === key);

  const checkStarting = (
    result: ProvisioningResultLike,
    prefix: string,
  ): ProvisioningCheck | undefined => checksOf(result).find((c) => c.key.startsWith(prefix));

  type ProvisioningResultLike = Pick<ProvisioningApplyResult, 'verification'>;

  const codeOf = (err: any): string | undefined => {
    const body = typeof err?.getResponse === 'function' ? err.getResponse() : err?.response;
    return body?.code ?? err?.code;
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    // قنوات القراءة الحية (طريقة العميل المكتوبة) — قيم افتراضية صحّية.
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
    mockMikrotikClient.listInterfaces = jest.fn().mockResolvedValue([
      { name: 'ether1', type: 'ether', running: true, disabled: false },
      { name: 'ether2', type: 'ether', running: true, disabled: false },
      { name: 'ether3', type: 'ether', running: false, disabled: false },
      { name: 'ether4', type: 'ether', running: false, disabled: false },
      { name: 'ether5', type: 'ether', running: false, disabled: false },
    ]);
    mockMikrotikClient.listBridges = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listBridgePorts = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listIpAddresses = jest.fn().mockResolvedValue([
      { address: '192.168.88.1/24', interface: 'ether2', disabled: false },
    ]);
    mockMikrotikClient.listDhcpClients = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listDhcpServers = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listNatRules = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listRoutes = jest.fn().mockResolvedValue([
      {
        dstAddress: '0.0.0.0/0',
        gateway: '192.168.1.1',
        // يُستخدم لاشتقاق واجهة الخروج الفعلية للمسار الافتراضي (State Drift).
        'gateway-status': '192.168.1.1 reachable via ether1',
        active: true,
        disabled: false,
      },
    ]);
    mockMikrotikClient.listHotspotServers = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listHotspotProfiles = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listDhcpLeases = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listActiveSessions = jest.fn().mockResolvedValue([]);
    // قراءة سياسات الحماية + ملفات البوابة: افتراضيّاً مثبتة (تُستبدل في اختباري 9/9b).
    mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([ttlRule]);
    mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([adminDropRule]);
    mockMikrotikClient.executeCommand = jest.fn().mockResolvedValue(portalFiles);

    mockPrisma.mikroTikDevice.findFirst.mockResolvedValue(sampleDevice);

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

  it('البند 1: أمر مقبول لكن العنصر لا يظهر في القراءة اللاحقة ⇒ ليس VERIFIED', async () => {
    // الراوتر يرد `!done` لكنه لا يُخزِّن الجسر أبداً.
    const fake = useFakeRouter({ swallow: ['/interface/bridge/add'] });

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');

    const bridgeStage = stageOf(result, 'BRIDGE_SETUP');
    expect(bridgeStage?.status).toBe(PROVISION_STATUS.commandAccepted);
    expect(isSuccessState(bridgeStage!.status)).toBe(false);

    // القراءة الفعلية لا تجد الجسر ⇒ فشل مطابقة، لا نجاح جزئي معلن.
    expect(checkOf(result, 'BRIDGE:bridge-hotspot')?.state).toBe('FAILED');
    expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    expect(result.verification.allRequiredVerified).toBe(false);
    expect(result.verification.diagnosticsMessage).toContain('غير مطابق');
    expect(result.verification.diagnosticsMessage).not.toContain('تمت قراءة الحالة الفعلية');
    expect(fake.hasRow('/interface/bridge', { name: 'bridge-hotspot' })).toBe(false);
  });

  it('البند 2: رد !fatal صريح من الراوتر ⇒ FAILED ولا نجاح', async () => {
    useFakeRouter({ trapOn: { '/ip/pool/add': 'failure: scripted fatal session kill' } });

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('DHCP_POOL');
    const poolStage = stageOf(result, 'DHCP_POOL');
    expect(poolStage?.status).toBe(PROVISION_STATUS.failed);
    expect(poolStage?.error).toContain('scripted fatal session kill');
    expect(result.failureReason).toContain('scripted fatal session kill');
    expect(isSuccessState(PROVISION_STATUS.failed)).toBe(false);
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
  });

  it('البند 3: رد !trap من الراوتر ⇒ FAILED ولا نجاح', async () => {
    // العميل الحقيقي (routeros-api.client.ts) يحوّل !trap و !fatal معاً إلى
    // وعد مرفوض (reject) — والمحرك يعامل الرفض كفشل أمر صريح.
    useFakeRouter({ trapOn: { '/ip/pool/add': '!trap: input does not match any value (4)' } });

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('DHCP_POOL');
    const poolStage = stageOf(result, 'DHCP_POOL');
    expect(poolStage?.status).toBe(PROVISION_STATUS.failed);
    expect(poolStage?.error).toContain('input does not match any value');
    expect(result.failureReason).toContain('input does not match any value');
    expect(isSuccessState(PROVISION_STATUS.failed)).toBe(false);
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
  });

  it('البند 4: already exists مع كائن مطابق ⇒ SKIPPED_VERIFIED ونجاح كامل ممكن', async () => {
    const fake = useFakeRouter({
      seed: {
        '/interface/bridge': [{ name: 'bridge-hotspot', comment: 'SudaFi Hotspot Bridge' }],
      },
    });

    const result = await apply();

    expect(result.success).toBe(true);
    expect(result.failedStage).toBeUndefined();

    const bridgeStage = stageOf(result, 'BRIDGE_SETUP');
    expect(bridgeStage?.status).toBe(PROVISION_STATUS.skippedVerified);
    expect(bridgeStage?.action).toBe('MATCHED_EXISTING');
    expect(bridgeStage?.verified).toBe(true);
    expect(isSuccessState(bridgeStage!.status)).toBe(true);

    expect(checkOf(result, 'BRIDGE:bridge-hotspot')?.state).toBe('VERIFIED');
    expect(result.verification.overallStatus).toBe('VERIFIED_READY');
    expect(result.verification.diagnosticsMessage).toContain('تمت قراءة الحالة الفعلية');
    // لا تعديل أعمى: لا يُرسل أي set لأن المطابقة أُثبتت بالقراءة.
    expect(fake.commandLog.some((words) => words[0] === '/interface/bridge/set')).toBe(false);
  });

  it('البند 5a: already exists مع كائن مختلف (غير مضطرب) ⇒ تحديث مثبت بالقراءة', async () => {
    const fake = useFakeRouter({
      seed: {
        '/interface/bridge': [{ name: 'bridge-hotspot', comment: 'Legacy Vendor Setup' }],
      },
    });

    const result = await apply();

    // النجاح مسموح فقط بعد تحديث فعلي ثم إعادة قراءة الإعداد.
    expect(result.success).toBe(true);
    const bridgeStage = stageOf(result, 'BRIDGE_SETUP');
    expect(bridgeStage?.status).toBe(PROVISION_STATUS.verified);
    expect(bridgeStage?.action).toBe('UPDATED');
    expect(bridgeStage?.verified).toBe(true);

    expect(
      fake.hasRow('/interface/bridge', {
        name: 'bridge-hotspot',
        comment: 'SudaFi Hotspot Bridge',
      }),
    ).toBe(true);
    expect(checkOf(result, 'BRIDGE:bridge-hotspot')?.state).toBe('VERIFIED');
    expect(result.verification.overallStatus).toBe('VERIFIED_READY');
  });

  it('البند 5b: كائن مضطرب مختلف مع مستخدمين نشطين ⇒ FAILED (لا نجاح أعمى)', async () => {
    // تأجير نشط واحد يمنع أي تعديل مزعج على النطاق.
    mockMikrotikClient.listDhcpLeases = jest.fn().mockResolvedValue([
      { address: '10.5.50.10', macAddress: '00:11:22:33:44:55', status: 'bound' },
    ]);
    const fake = useFakeRouter({
      seed: {
        '/ip/pool': [
          {
            name: 'hs-pool-sudafi',
            ranges: '10.5.50.20-10.5.50.200',
            comment: 'Legacy Vendor Pool',
          },
        ],
      },
    });

    const result = await apply({
      ...baseDto,
      allowOverwrite: false,
      lan: { ...baseDto.lan, poolRange: '10.5.50.10-10.5.50.254' },
    });

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('DHCP_POOL');
    const poolStage = stageOf(result, 'DHCP_POOL');
    expect(poolStage?.status).toBe(PROVISION_STATUS.failed);
    expect(result.failureReason).toContain('تعارض في IP Pool');
    expect(result.failureReason).toContain('10.5.50.20-10.5.50.200');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    // النطاق لم يُعدَّل بصمت.
    expect(
      fake.hasRow('/ip/pool', { name: 'hs-pool-sudafi', ranges: '10.5.50.20-10.5.50.200' }),
    ).toBe(true);
  });

  it('البند 6: إعداد موجود ومتحقق لا يُعمَّم على الخطة كلها', async () => {
    // الجسر موجود ومطابق (سيُتحقق منه) لكن النطاق مقبول ثم لا يظهر أبداً.
    useFakeRouter({
      seed: {
        '/interface/bridge': [{ name: 'bridge-hotspot', comment: 'SudaFi Hotspot Bridge' }],
      },
      swallow: ['/ip/pool/add'],
    });

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(checkOf(result, 'BRIDGE:bridge-hotspot')?.state).toBe('VERIFIED');
    expect(checkOf(result, 'POOL:hs-pool-sudafi')?.state).toBe('FAILED');
    expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
  });

  it('البند 7: لا عنوان IP على واجهة WAN في القراءة الحية ⇒ WAN غير متحقق', async () => {
    // أمر العنوان مقبول لكنه لا يظهر في /ip/address إطلاقاً.
    useFakeRouter({ swallow: ['/ip/address/add'] });

    const result = await apply(staticDto());

    const wanCheck = checkOf(result, 'IP_ADDRESS:ether1');
    expect(wanCheck?.state).toBe('FAILED');
    expect(result.verification.wanConfigured).toBe(false);
    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    expect(result.verification.diagnosticsMessage).toContain('غير مطابق');
  });

  it('البند 8: المسار الافتراضي موجود لكنه معطّل في القراءة الحية ⇒ ليس نشطاً', async () => {
    useFakeRouter({
      seed: {
        '/ip/route': [
          {
            'dst-address': '0.0.0.0/0',
            gateway: '192.168.100.1',
            comment: 'SudaFi Default Route',
            disabled: 'yes',
            active: 'no',
          },
        ],
      },
      swallow: ['/ip/route/add'],
    });

    const result = await apply(staticDto());

    const routeCheck = checkOf(result, 'DEFAULT_ROUTE');
    expect(routeCheck?.state).toBe('FAILED');
    expect(routeCheck?.detail).toContain('disabled');
    expect(result.verification.defaultRouteActive).toBe(false);
    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
  });

  it('البند 9: قاعدة masquerade وحدها لا تثبت سياسات الحماية', async () => {
    // قراءة السياسات (Mangle/Filter) لا تُثبت أي قاعدة حماية…
    mockMikrotikClient.listMangleRules = jest.fn().mockResolvedValue([]);
    mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
    // …والقواعد الأمنية نفسها لم تُخزَّن على الراوتر (مقبولة فقط).
    useFakeRouter({
      swallow: ['/ip/firewall/mangle/add', '/ip/firewall/filter/add'],
    });

    const result = await apply();

    // قاعدة الترجمة (NAT) نفسها مثبتة بالقراءة الفعلية…
    expect(checkOf(result, 'NAT:SudaFi NAT Masquerade')?.state).toBe('VERIFIED');
    // …لكنها ليست سياسة حماية، وقواعد الحماية لم تُثبت.
    expect(checkStarting(result, 'MANGLE:')?.state).toBe('FAILED');
    expect(checkOf(result, 'SECURITY_POLICIES')?.state).toBe('FAILED');
    expect(result.verification.securityPoliciesVerified).toBe(false);
    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.diagnosticsMessage).toContain('سياسات الحماية');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
  });

  it('البند 9b: خطة بلا فحوص أمنية لا تدّعي تحقق السياسات', async () => {
    useFakeRouter();

    const result = await apply({
      ...baseDto,
      securityPolicies: { antiTethering: false, protectManagementAccess: false },
    });

    // لا فحص أمني في الخطة ⇒ لا يجوز تقرير تحقق السياسات افتراضياً.
    expect(result.verification.securityPoliciesVerified).toBe(false);
    expect(checkOf(result, 'SECURITY_POLICIES')).toBeUndefined();
  });

  it('البند 10: فشل Ping ⇒ لا نجاح ولا رسالة نجاح', async () => {
    mockMikrotikClient.pingHost = jest.fn().mockResolvedValue({
      host: '8.8.8.8',
      packetsSent: 3,
      packetsReceived: 0,
      packetLossPercent: 100,
      isReachable: false,
    });
    useFakeRouter();

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.pingStatus).toBe('FAILED');
    expect(result.verification.internetReachable).toBe(false);
    // إعدادات الراطار نفسها مثبتة — الفشل مصدره Ping وحده.
    expect(checkStarting(result, 'DHCP_CLIENT:')?.state).toBe('VERIFIED');
    const diag = result.verification.diagnosticsMessage;
    expect(diag).toContain('تعذر إعلان نجاح كامل');
    expect(diag).toContain('فحص الاتصال الخارجي (Ping) فشل');
    expect(diag).not.toContain('تمت قراءة الحالة الفعلية');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    expect(result.failureReason).toBe(diag);
  });

  it('البند 11: فشل قراءة أثناء التحقق ⇒ UNKNOWN ولا نجاح (الخطأ لا يُبتلع)', async () => {
    // الاكتشاف يثبت غياب قواعد الفلتر (تُخطط إضافتها) — لقطة الاختبار
    // القديمة كانت تُظهر القاعدة موجودة بينما كان المسار القديم يعيد
    // إضافتها رغم ذلك (سلوكيات التكرار المُصلَحة). الآن: قائمة مقروءة
    // وفارغة ⇒ إضافة مخططة ⇒ فشل قراءة التحقق يظهر كـUNKNOWN.
    mockMikrotikClient.listFilterRules = jest.fn().mockResolvedValue([]);
    // الراوتر يقطع الجلسة عند قراءة جدول الفلاتر.
    useFakeRouter({
      failPrintOn: { '/ip/firewall/filter': 'failure: timeout while waiting for socket' },
    });

    const result = await apply();

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    const filterCheck = checkStarting(result, 'FILTER:');
    expect(filterCheck?.state).toBe('UNKNOWN');
    expect(filterCheck?.detail).toContain('/ip/firewall/filter');
    expect(filterCheck?.detail).toContain('تعذر قراءة');
    expect(result.verification.diagnosticsMessage).toContain('لم يتم التحقق');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    expect(result.verification.allRequiredVerified).toBe(false);
  });

  it('البند 12: خطة موقّعة على عنوان آخر ⇒ منع التنفيذ (PLAN_HOST_MISMATCH)', async () => {
    const fake = useFakeRouter();

    // (أ) عنوان مُعلن يختلف عن عنوان الراوتر المستهدف.
    let declaredThrown: any = null;
    try {
      await apply({ ...baseDto, targetHost: '10.0.0.55' });
    } catch (e) {
      declaredThrown = e;
    }
    expect(declaredThrown).toBeInstanceOf(BadRequestException);
    expect(codeOf(declaredThrown)).toBe('PLAN_HOST_MISMATCH');

    // (ب) رمز خطة (planToken) وُقّع على عنوان آخر — وضع التنفيذ المحلي.
    const preview = await service.preview('tenant-001', 'dev-001', baseDto);
    const signedToken = (preview as any).planToken;
    expect(signedToken?.host).toBe('192.168.88.1');

    let tokenThrown: any = null;
    try {
      await apply({
        ...baseDto,
        executionMode: 'LOCAL',
        sessionId: 'sess-regression-12',
        planToken: { ...signedToken, host: '10.0.0.55' },
      });
    } catch (e) {
      tokenThrown = e;
    }
    expect(tokenThrown).toBeInstanceOf(ConflictException);
    expect(codeOf(tokenThrown)).toBe('PLAN_HOST_MISMATCH');

    // في الحالتين: لم يصل أي أمر تعديل إلى الراوتر.
    const mutating = fake.commandLog.filter((words) =>
      /\/(add|set|remove|delete)$/.test(words[0]),
    );
    expect(mutating).toEqual([]);
  });

  it('البند 13: تطابق كامل بعد التنفيذ ⇒ VERIFIED + success=true (الضابط الإيجابي)', async () => {
    const fake = useFakeRouter();

    const result = await apply();

    expect(result.success).toBe(true);
    expect(result.failedStage).toBeUndefined();
    expect(result.backupFilename).toBe('pre-sudafi-backup.backup');
    expect(result.verification.overallStatus).toBe('VERIFIED_READY');
    expect(result.verification.allRequiredVerified).toBe(true);
    expect(result.verification.pingStatus).toBe('VERIFIED');
    expect(result.verification.internetReachable).toBe(true);
    expect(result.verification.diagnosticsMessage).toContain('تمت قراءة الحالة الفعلية');

    // كل إعداد مخطط أُثبت بقراءة فعلية.
    expect(checksOf(result).filter((c) => c.state !== 'VERIFIED')).toEqual([]);
    // لا مرحلة فاشلة أو مجهولة أو "أُرسل فقط" في سجل التنفيذ.
    const unprovenStages = result.executedStages.filter(
      (s) =>
        s.status === PROVISION_STATUS.failed ||
        s.status === PROVISION_STATUS.unknown ||
        s.status === PROVISION_STATUS.commandSent,
    );
    expect(unprovenStages).toEqual([]);
    expect(fake.commandLog.length).toBeGreaterThan(0);
  });

  it('البند 14: تكافؤ Flutter/API و REST/Binary في القراءة وفي بوابات النجاح', async () => {
    const bridgeRow = {
      '.id': '*1',
      name: 'bridge-hotspot',
      comment: 'SudaFi Hotspot Bridge',
      'protocol-mode': 'stp',
    };

    // (أ) قناة Binary تُرجع جمل !re وقناة REST تُرجع كائنات خام — والنتيجة متطابقة.
    const binaryClient = {
      runRawCommand: jest.fn().mockResolvedValue([{ type: '!re', attributes: { ...bridgeRow } }]),
    };
    const restClient = {
      runRawCommand: jest.fn().mockResolvedValue([{ ...bridgeRow }]),
    };

    const binaryRows = await (service as any).readCollectionRows(binaryClient, '/interface/bridge');
    const restRows = await (service as any).readCollectionRows(restClient, '/interface/bridge');
    expect(binaryRows).toEqual(restRows);
    expect(binaryRows).toEqual([bridgeRow]);

    // (ب) نفس التوقعات + نفس الصفوف ⇒ نفس الحكم على الطرفين.
    const expectations = extractPlanExpectations([
      { command: '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge' },
    ]);
    const ping = { state: 'VERIFIED' as const, packetsReceived: 3, packetsSent: 3, detail: 'ok' };
    const fromBinary = evaluatePlanVerification({
      expectations,
      liveRows: { '/interface/bridge': binaryRows },
      readErrors: {},
      ping,
    });
    const fromRest = evaluatePlanVerification({
      expectations,
      liveRows: { '/interface/bridge': restRows },
      readErrors: {},
      ping,
    });
    expect(fromBinary.overallStatus).toBe('VERIFIED_READY');
    expect(fromRest.overallStatus).toBe(fromBinary.overallStatus);
    expect(fromRest.canDeclareFullSuccess).toBe(fromBinary.canDeclareFullSuccess);
    expect(fromRest.checks.map((c) => c.state)).toEqual(
      fromBinary.checks.map((c) => c.state),
    );

    // (ج) بوابات النجاح تتطابق مع ثوابت Flutter (ProvisionStatus/isSuccessState).
    expect(PROVISION_STATUS).toEqual({
      commandSent: 'COMMAND_SENT',
      commandAccepted: 'COMMAND_ACCEPTED',
      verified: 'VERIFIED',
      skippedVerified: 'SKIPPED_VERIFIED',
      failed: 'FAILED',
      unknown: 'UNKNOWN',
      skipped: 'SKIPPED',
      legacySuccess: 'SUCCESS',
    });
    const successStates = [
      PROVISION_STATUS.verified,
      PROVISION_STATUS.skippedVerified,
      PROVISION_STATUS.skipped,
      PROVISION_STATUS.legacySuccess,
    ];
    const nonSuccessStates = [
      PROVISION_STATUS.commandSent,
      PROVISION_STATUS.commandAccepted,
      PROVISION_STATUS.failed,
      PROVISION_STATUS.unknown,
    ];
    for (const state of successStates) {
      expect(isSuccessState(state)).toBe(true);
    }
    for (const state of nonSuccessStates) {
      expect(isSuccessState(state)).toBe(false);
    }
  });

  it('البند 15: البوابة تصلح والفحص الخارجي يفشل ⇒ لا نجاح كاذب (البوابة ليست دليلاً على الإنترنت)', async () => {
    // فشل يستهدف الوجهة الخارجية وحدها — القفزة الأولى (البوابة) سليمة.
    mockMikrotikClient.pingHost = jest.fn().mockImplementation(async (host: string) =>
      host === '9.9.9.9'
        ? { host, packetsSent: 3, packetsReceived: 0, packetLossPercent: 100, isReachable: false }
        : { host, packetsSent: 3, packetsReceived: 3, packetLossPercent: 0, avgRttMs: 5, isReachable: true },
    );
    useFakeRouter();

    const result = await apply();

    // إعدادات الراوتر مثبتة بالقراءة، لكن إثبات الإنترنت فشل فعلياً.
    expect(checkStarting(result, 'DHCP_CLIENT:')?.state).toBe('VERIFIED');
    expect(result.verification.pingStatus).toBe('FAILED');
    expect(result.verification.internetReachable).toBe(false);
    // البوابة تصلح (GATEWAY_REACHABLE) ولا تُعلَّم كنجاح إنترنت.
    expect(result.verification.gatewayPingStatus).toBe('VERIFIED');
    expect(result.verification.gatewayReachable).toBe(true);

    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.overallStatus).toBe('PARTIALLY_VERIFIED');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    const diag = result.verification.diagnosticsMessage;
    expect(diag).toContain('تعذر إعلان نجاح كامل');
    expect(diag).toContain('فحص الاتصال الخارجي (Ping) فشل');
    expect(diag).not.toContain('تمت قراءة الحالة الفعلية');
  });

  it('البند 16: الإنترنت مثبت بالفحص الخارجي وفشل فحص البوابة ⇒ نجاح كامل وملاحظة بوابة فقط', async () => {
    // الوجهة الخارجية تستجيب؛ أي هدف آخر (أي البوابة) لا يستجيب.
    mockMikrotikClient.pingHost = jest.fn().mockImplementation(async (host: string) =>
      host === '9.9.9.9'
        ? { host, packetsSent: 3, packetsReceived: 3, packetLossPercent: 0, avgRttMs: 12, isReachable: true }
        : { host, packetsSent: 3, packetsReceived: 0, packetLossPercent: 100, isReachable: false },
    );
    useFakeRouter();

    const result = await apply();

    expect(result.success).toBe(true);
    expect(result.failedStage).toBeUndefined();
    expect(result.verification.overallStatus).toBe('VERIFIED_READY');
    expect(result.verification.pingStatus).toBe('VERIFIED');
    expect(result.verification.internetReachable).toBe(true);
    // فشل البوابة مسجَّل كفحص بوابة فقط — لا يمنع النجاح ولا يُبلَّغ كفشل اتصال.
    expect(result.verification.gatewayPingStatus).toBe('FAILED');
    expect(result.verification.gatewayReachable).toBe(false);
    const diag = result.verification.diagnosticsMessage;
    expect(diag).toContain('GATEWAY_REACHABLE');
    expect(diag).not.toContain('تعذر إعلان نجاح كامل');
    expect(diag).not.toContain('فحص الاتصال الخارجي (Ping) فشل');
  });

  it('البند 17: بلا وجهة اختبار خارجية صريحة ⇒ إثبات الإنترنت UNKNOWN ولا VERIFIED_READY أبداً', async () => {
    useFakeRouter();

    const withoutTarget: ProvisionApplyDto = { ...baseDto };
    delete (withoutTarget as { internetProbeTarget?: string }).internetProbeTarget;
    const result = await apply(withoutTarget);

    expect(result.verification.pingStatus).toBe('UNKNOWN');
    expect(result.verification.internetReachable).toBe(false);
    expect(result.success).toBe(false);
    expect(result.failedStage).toBe('VERIFICATION');
    expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    expect(result.verification.diagnosticsMessage).toContain('تعذر إثبات الاتصال الخارجي (Ping)');
    expect(result.verification.diagnosticsMessage).not.toContain('تمت قراءة الحالة الفعلية');
  });

  it('البند 18: وجهة اختبار خاصة أو اسم نطاق ⇒ رفض و UNKNOWN (لا نجاح ولا فشل مؤكد)', async () => {
    const invalidTargets = ['192.168.1.1', '10.0.0.8', '127.0.0.1', '100.64.0.9', 'example.com'];
    for (const bad of invalidTargets) {
      useFakeRouter();
      const result = await apply({ ...baseDto, internetProbeTarget: bad });
      // مرفوض كدليل على الوصول للإنترنت — يبقى UNKNOWN (لا VERIFIED ولا FAILED).
      expect(result.verification.pingStatus).toBe('UNKNOWN');
      expect(result.verification.internetReachable).toBe(false);
      expect(result.success).toBe(false);
      expect(result.verification.overallStatus).not.toBe('VERIFIED_READY');
    }
  });
});
