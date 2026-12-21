import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/constants/api_endpoints.dart';
import 'package:mobile/core/models/models.dart';
import 'package:mobile/core/models/router_provisioning_models.dart';
import 'package:mobile/core/network/api_client.dart';
import 'package:mobile/core/providers.dart';
import 'package:mobile/core/services/mikrotik_discovery_service.dart';
import 'package:mobile/core/storage/local_storage.dart';
import 'package:mobile/features/auto_provisioning/models/auto_provisioning_models.dart';
import 'package:mobile/features/auto_provisioning/presentation/auto_provisioning_screen.dart';
import 'package:mobile/features/auto_provisioning/services/auto_provisioning_service.dart';
import 'package:mobile/features/auto_provisioning/widgets/provisioning_common_widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _MockRoutersNotifier extends RoutersNotifier {
  final List<RouterDeviceModel> _routers;
  _MockRoutersNotifier(this._routers);

  @override
  Future<List<RouterDeviceModel>> build() async => _routers;

  // Session password pre-seeded → the LOCAL apply path never prompts.
  @override
  String? getSessionPassword(String deviceId) => 'lab-router-password';
}

class _MockSelectedRouterNotifier extends SelectedRouterNotifier {
  final String? _id;
  _MockSelectedRouterNotifier(this._id);

  @override
  String? build() => _id;
}

class _FakeAutoProvisioningService extends AutoProvisioningService {
  final AutoProvisionDiscoveryReport report;
  final AutoProvisionPlanPreview preview;

  _FakeAutoProvisioningService({
    required this.report,
    required this.preview,
    required super.apiClient,
    this.applyResult,
  });

  @override
  Future<AutoProvisionDiscoveryReport> discoverRouter(
    String deviceId, {
    bool forceRefresh = false,
    Map<String, dynamic>? snapshot,
  }) async =>
      report;

  @override
  Future<AutoProvisionPlanPreview> buildPlanPreview(
    String deviceId,
    Map<String, dynamic> configPayload,
  ) async =>
      preview;

  /// Terminal operation returned by the sync (LOCAL apply path). Captured
  /// together with the payload so tests can assert what reached the backend.
  AutoProvisionOperationModel? applyResult;
  Map<String, dynamic>? lastApplyPayload;

  @override
  Future<AutoProvisionOperationModel> applyProvisioning(
    String deviceId,
    Map<String, dynamic> applyPayload, {
    bool syncExecution = false,
  }) async {
    lastApplyPayload = applyPayload;
    final result = applyResult;
    if (result == null) {
      throw StateError('applyProvisioning was not expected in this test.');
    }
    return result;
  }

  @override
  Future<List<AutoProvisionOperationModel>> listOperations(String deviceId) async => [
        const AutoProvisionOperationModel(
          id: 'op-hist-1',
          deviceId: 'dev-1',
          status: 'COMPLETED',
          template: 'CLEAN_SETUP',
          progressPercent: 100,
          totalSteps: 12,
          totalCommands: 15,
          succeededCommands: 15,
          failedCommands: 0,
          skippedCommands: 0,
          steps: [],
          commandLogs: [],
          backups: [],
        ),
      ];

  @override
  Future<List<AutoProvisionBackupItem>> listBackups(String deviceId) async => const [];
}

/// LOCAL execution stub: returns a fixed [ProvisionApplyResult] and records
/// what the screen passed in — especially `internetProbeTarget`, which must
/// NEVER be defaulted by the app (the operator supplies it explicitly).
class _FakeLocalDiscoveryService extends MikrotikDiscoveryService {
  final ProvisionApplyResult result;
  bool executed = false;
  String? lastProbeTarget;

  _FakeLocalDiscoveryService(this.result);

  @override
  Future<RouterDiscoverySnapshotModel> discoverLocally({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    int restPort = 80,
    String rosVersion = 'V7',
    bool useSsl = false,
  }) async =>
      // No real network in widget tests: an empty local snapshot; the fake
      // AutoProvisioningService supplies the actual discovery report.
      const RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
      );

  @override
  Future<ProvisionApplyResult> executePlanLocally({
    required String host,
    int apiPort = 8728,
    int restPort = 80,
    required String username,
    required String password,
    required List<GeneratedCommandModel> commands,
    required String rosVersion,
    bool useSsl = false,
    String? customBackupName,
    String? customBackupPassword,
    String? internetProbeTarget,
    void Function(String stage, int current, int total)? onProgress,
  }) async {
    executed = true;
    lastProbeTarget = internetProbeTarget;
    return result;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late LocalStorage storage;
  late ApiClient apiClient;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    storage = LocalStorage(prefs);
    apiClient = ApiClient(localStorage: storage);
  });

  final testRouter = RouterDeviceModel(
    id: 'dev-1',
    name: 'راوتر المختبر',
    host: '100.64.0.1',
    apiPort: 8728,
    restPort: 443,
    rosVersion: 'V7',
    useSsl: false,
    username: 'admin',
    status: 'connected',
  );

  AutoProvisionDiscoveryReport makeReport({required bool hasWifi}) {
    return AutoProvisionDiscoveryReport(
      deviceId: 'dev-1',
      deviceName: 'راوتر المختبر',
      host: '192.168.88.1',
      identity: 'SudaFi-Lab',
      uptime: '2d4h',
      freeMemoryBytes: 200 * 1024 * 1024,
      totalMemoryBytes: 256 * 1024 * 1024,
      freeHddBytes: 32 * 1024 * 1024,
      totalHddBytes: 64 * 1024 * 1024,
      capabilities: AutoProvisionCapabilities(
        osFamily: 'ROS7',
        version: '7.15.2',
        majorVersion: 7,
        minorVersion: 15,
        boardName: hasWifi ? 'hAP ax2' : 'RB750Gr3',
        model: hasWifi ? 'hAP ax2' : 'hEX',
        architecture: hasWifi ? 'arm64' : 'mmips',
        supportsHotspot: true,
        wirelessStack: hasWifi ? 'WIFI_QCOM' : 'NONE',
        supportsWireless: false,
        supportsWifi: hasWifi,
        ntpStack: 'NTP_V7',
        supportsNtpServersTable: true,
        supportsQueueTypes: true,
        supportsScheduler: true,
        supportsNetwatch: true,
        supportsRscExport: true,
        supportsBinaryBackup: true,
        supportsRestApi: true,
        supportsSafeModeInCurrentSession: false,
        safeModeReason: 'الحماية عبر النسخ الاحتياطي والتراجع التتبعي',
        hasEnoughDiskForBackup: true,
        freeHddBytes: 32 * 1024 * 1024,
        ethernetPorts: const ['ether1', 'ether2', 'ether3', 'ether4', 'ether5'],
        sfpPorts: const [],
        totalPhysicalPorts: 5,
        wirelessInterfaceNames: const [],
        wifiInterfaceNames: hasWifi ? const ['wifi1'] : const [],
        compatibilityStatus: 'COMPATIBLE',
        compatibilitySummary: 'متوافق بالكامل',
        warnings: const [],
      ),
      interfacesAssessment: const [
        DiscoveredInterfaceAssessment(
          name: 'ether1',
          type: 'ether',
          enabled: true,
          running: true,
          hasIp: false,
          ipAddresses: [],
          bridged: false,
          role: 'WAN',
          confidence: 'CONFIRMED',
          isWanCandidate: true,
          isLanCandidate: false,
          isManagementPath: false,
          hasExistingConfig: true,
          reasons: ['Default route egress'],
        ),
        DiscoveredInterfaceAssessment(
          name: 'ether2',
          type: 'ether',
          enabled: true,
          running: true,
          hasIp: false,
          ipAddresses: [],
          bridged: false,
          role: 'LAN',
          confidence: 'INFERRED',
          isWanCandidate: false,
          isLanCandidate: true,
          isManagementPath: false,
          hasExistingConfig: false,
          reasons: [],
        ),
        DiscoveredInterfaceAssessment(
          name: 'ether5',
          type: 'ether',
          enabled: true,
          running: true,
          hasIp: true,
          ipAddresses: ['192.168.88.1/24'],
          bridged: false,
          role: 'MANAGEMENT',
          confidence: 'CONFIRMED',
          isWanCandidate: false,
          isLanCandidate: false,
          isManagementPath: true,
          hasExistingConfig: true,
          reasons: ['Active management session'],
        ),
      ],
      wanRoleAmbiguous: false,
      suggestedWanInterface: 'ether1',
      suggestedLanInterfaces: const ['ether2'],
      managementInterface: 'ether5',
      snapshotHash: 'abc123',
      discoveredAt: '2026-11-11T00:00:00Z',
      bridges: const [],
      hotspotServers: const [],
      ipAddresses: const [],
    );
  }

  const fakePreview = AutoProvisionPlanPreview(
    planId: 'plan-1',
    planHash: 'hash-1',
    osFamily: 'ROS7',
    rosVersion: '7.15.2',
    canProceed: true,
    wanConfirmationRequired: false,
    wanConfirmationReasons: [],
    managementSevered: false,
    blockedReasons: [],
    warnings: [],
    currentSettings: ['ether1 DHCP'],
    newSettings: ['إنشاء جسر bridge-hotspot', 'تفعيل هوتسبوت hs-sudafi'],
    riskNotes: [],
    stages: [
      PlannedProvisionStageModel(
        stepOrder: 1,
        stage: 'WAN',
        title: 'إعداد بوابة الإنترنت',
        description: 'DHCP on ether1',
        status: 'PLANNED',
        expectedResult: 'WAN up',
        riskLevel: 'LOW',
        addedItems: ['DHCP Client'],
        changedItems: [],
        skippedItems: [],
        commandPreviews: ['/ip dhcp-client add interface=ether1'],
      ),
    ],
    totalPlannedCommands: 1,
    planToken: {'canonicalPayload': 'SUDAFI', 'signature': 'sig'},
  );

  test('API endpoints match backend /mikrotik-provisioning routes accurately', () {
    expect(ApiEndpoints.autoProvisionDiscover('dev-1'), '/mikrotik-provisioning/devices/dev-1/discover');
    expect(ApiEndpoints.autoProvisionApply('dev-1'), '/mikrotik-provisioning/devices/dev-1/apply');
    expect(ApiEndpoints.autoProvisionBackupDownload('bk-1'), '/mikrotik-provisioning/backups/bk-1/download');
    expect(ApiEndpoints.autoProvisionOperationCancel('op-1'), '/mikrotik-provisioning/operations/op-1/cancel');
  });

  testWidgets('Screen 1 -> Screen 2 filters out WiFi controls on wired-only router and transitions to Preview (Screen 3)', (tester) async {
    final wiredReport = makeReport(hasWifi: false);
    final fakeSvc = _FakeAutoProvisioningService(
      report: wiredReport,
      preview: fakePreview,
      apiClient: apiClient,
    );

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          localStorageProvider.overrideWithValue(storage),
          routersProvider.overrideWith(() => _MockRoutersNotifier([testRouter])),
          selectedRouterIdProvider.overrideWith(() => _MockSelectedRouterNotifier('dev-1')),
          autoProvisioningServiceProvider.overrideWithValue(fakeSvc),
        ],
        child: MaterialApp(
          home: AutoProvisioningScreen(initialRouter: testRouter),
        ),
      ),
    );

    await tester.pumpAndSettle();

    // Screen 1 shows discovered hardware & wired-only badge
    expect(find.text('برمجة MikroTik تلقائياً'), findsOneWidget);
    expect(find.textContaining('hEX'), findsOneWidget);
    expect(find.textContaining('بدون بث لاسلكي'), findsOneWidget);

    // Navigate to Screen 2 (Settings)
    await tester.ensureVisible(find.text('متابعة لإعدادات البرمجة'));
    await tester.tap(find.text('متابعة لإعدادات البرمجة'));
    await tester.pumpAndSettle();

    // Wired-only model hides WiFi SSID input & shows clear info banner
    await tester.ensureVisible(find.textContaining('بث WiFi غير متاح'));
    expect(find.textContaining('بث WiFi غير متاح'), findsOneWidget);
    expect(find.text('اسم الشبكة (SSID)'), findsNothing);

    // Generate Plan Preview (Screen 3)
    await tester.ensureVisible(find.text('توليد ومعاينة خطة البرمجة'));
    await tester.tap(find.text('توليد ومعاينة خطة البرمجة'));
    await tester.pumpAndSettle();

    expect(find.textContaining('ملخص التغييرات'), findsOneWidget);
    expect(find.text('تطبيق البرمجة الآن بأمان'), findsOneWidget);
  });

  testWidgets('Screen 2 shows WiFi controls when discovered router supports wifi-qcom', (tester) async {
    final wifiReport = makeReport(hasWifi: true);
    final fakeSvc = _FakeAutoProvisioningService(
      report: wifiReport,
      preview: fakePreview,
      apiClient: apiClient,
    );

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          localStorageProvider.overrideWithValue(storage),
          routersProvider.overrideWith(() => _MockRoutersNotifier([testRouter])),
          selectedRouterIdProvider.overrideWith(() => _MockSelectedRouterNotifier('dev-1')),
          autoProvisioningServiceProvider.overrideWithValue(fakeSvc),
        ],
        child: MaterialApp(
          home: AutoProvisioningScreen(initialRouter: testRouter),
        ),
      ),
    );

    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('متابعة لإعدادات البرمجة'));
    await tester.tap(find.text('متابعة لإعدادات البرمجة'));
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.textContaining('WIFI_QCOM'));
    expect(find.textContaining('WIFI_QCOM'), findsOneWidget);
    expect(find.text('اسم الشبكة (SSID)'), findsOneWidget);
  });

  // ===========================================================================
  // EXECUTION vs VERIFICATION separation on the LOCAL apply path (req 1–4, 6)
  // ===========================================================================

  /// PRIVATE-IP router → the screen takes the direct LOCAL execution path
  /// (Binary API on LAN), the only path where this split matters on-device.
  RouterDeviceModel localRouter({String host = '192.168.88.1'}) =>
      RouterDeviceModel(
        id: 'dev-1',
        name: 'راوتر المختبر',
        host: host,
        apiPort: 8728,
        restPort: 443,
        rosVersion: 'V7',
        useSsl: false,
        username: 'admin',
        status: 'connected',
      );

  /// Drives screens 1 → 2 → 3 and confirms the apply dialog.
  Future<void> navigateToApplyAndConfirm(WidgetTester tester) async {
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('متابعة لإعدادات البرمجة'));
    await tester.tap(find.text('متابعة لإعدادات البرمجة'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('توليد ومعاينة خطة البرمجة'));
    await tester.tap(find.text('توليد ومعاينة خطة البرمجة'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('تطبيق البرمجة الآن بأمان'));
    await tester.tap(find.text('تطبيق البرمجة الآن بأمان'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('بدء التطبيق الآن'));
    await tester.pumpAndSettle();
  }

  testWidgets(
    'LOCAL apply + verification-only gap (no internet target): NO execution-failure abort — syncs the split and renders the tri-state result',
    (tester) async {
      final fakeDiscovery = _FakeLocalDiscoveryService(
        const ProvisionApplyResult(
          success: false,
          executionCompleted: true, // commands completed on the router
          deviceId: '192.168.88.1',
          deviceName: 'L009UiGS-RM',
          failedStage: 'VERIFICATION',
          failureReason:
              'تعذر إثبات الاتصال الخارجي (Ping): لم يُحدد هدف فحص خارجي صريح.',
          executedStages: [
            ExecutedStageLogModel(
              stage: 'PRE_BACKUP',
              status: 'SUCCESS',
              timestamp: '2026-12-21T00:00:00Z',
            ),
            ExecutedStageLogModel(
              stage: 'WAN',
              status: 'VERIFIED',
              timestamp: '2026-12-21T00:00:05Z',
            ),
          ],
          verification: ProvisionVerificationResultModel(
            internetReachable: false,
            wanConfigured: true,
            defaultRouteActive: true,
            hotspotOperational: true,
            overallStatus: 'PARTIALLY_VERIFIED',
            diagnosticsMessage:
                'تعذر إعلان نجاح كامل: إثبات الإنترنت يبقى UNKNOWN دون فحص خارجي موثوق.',
            pingStatus: 'UNKNOWN',
            pingDetail: 'لم يُحدد هدف فحص خارجي صريح (وجهة اختبار الإنترنت).',
          ),
        ),
      );

      final fakeSvc = _FakeAutoProvisioningService(
        report: makeReport(hasWifi: false),
        preview: fakePreview,
        apiClient: apiClient,
        applyResult: AutoProvisionOperationModel(
          id: 'op-local-gap',
          deviceId: 'dev-1',
          // EXECUTION state: COMPLETED (the commands ran), never FAILED.
          status: 'COMPLETED',
          template: 'CLEAN_SETUP',
          progressPercent: 100,
          totalSteps: 1,
          totalCommands: 1,
          succeededCommands: 1,
          failedCommands: 0,
          skippedCommands: 0,
          // failureReason stays NULL → the banner falls back to the honest
          // diagnostics message of the verification verdict.
          failureReason: null,
          verificationResult: const {
            'overallStatus': 'PARTIALLY_VERIFIED',
            'pingStatus': 'UNKNOWN',
            'internetReachable': false,
            'wanConfigured': true,
            'defaultRouteActive': true,
            'hotspotOperational': true,
            'diagnosticsMessage':
                'تعذر إعلان نجاح كامل: إثبات الإنترنت يبقى UNKNOWN دون فحص خارجي موثوق.',
          },
          steps: const [],
          commandLogs: const [],
          backups: const [],
        ),
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            localStorageProvider.overrideWithValue(storage),
            routersProvider.overrideWith(() => _MockRoutersNotifier([localRouter()])),
            selectedRouterIdProvider.overrideWith(() => _MockSelectedRouterNotifier('dev-1')),
            autoProvisioningServiceProvider.overrideWithValue(fakeSvc),
            mikrotikDiscoveryServiceProvider.overrideWithValue(fakeDiscovery),
          ],
          child: MaterialApp(
            home: AutoProvisioningScreen(initialRouter: localRouter()),
          ),
        ),
      );

      await navigateToApplyAndConfirm(tester);

      // The LOCAL execution ran, with NO default internet destination.
      expect(fakeDiscovery.executed, isTrue);
      expect(
        fakeDiscovery.lastProbeTarget,
        isNull,
        reason: 'the app must never invent an internet test destination',
      );

      // The sync payload carries the split explicitly (execution vs verdict).
      expect(fakeSvc.lastApplyPayload?['executionMode'], 'LOCAL');
      final clientRes =
          fakeSvc.lastApplyPayload?['clientExecutionResult'] as Map<String, dynamic>?;
      expect(clientRes, isNotNull);
      expect(clientRes!['success'], isFalse, reason: 'the verdict stays partial');
      expect(clientRes['executionCompleted'], isTrue, reason: 'the execution record is carried to the backend');

      // NO red execution-failure banner («تنبيه») — the flow did not abort.
      expect(find.text('تنبيه'), findsNothing);

      // The tri-state result screen rendered with the honest partial verdict.
      expect(find.textContaining('النتيجة النهائية'), findsOneWidget);
      expect(find.text('الإنترنت غير مثبتة (بلا فحص خارجي)'), findsOneWidget);
      expect(find.text('بوابة المسار غير مفحوصة'), findsOneWidget);
      // Banner message = diagnostics (failureReason is null), never a
      // command-failure wording.
      expect(find.textContaining('إثبات الإنترنت يبقى UNKNOWN'), findsOneWidget);

      // The result banner shows the COMPLETED (execution) state…
      final banner =
          tester.widget<ProvisioningAlertBanner>(find.byType(ProvisioningAlertBanner));
      expect(banner.icon, Icons.check_circle_outline_rounded);
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );

  testWidgets(
    'LOCAL apply + REAL command failure: still aborts with the red «تنبيه» banner and never reaches the result screen (req 6)',
    (tester) async {
      final fakeDiscovery = _FakeLocalDiscoveryService(
        const ProvisionApplyResult(
          success: false,
          executionCompleted: false, // no completion claim on a real failure
          deviceId: '192.168.88.1',
          deviceName: 'L009UiGS-RM',
          failedStage: 'IP_POOL',
          failureReason: 'failure: input does not match any value (4)',
          executedStages: [
            ExecutedStageLogModel(
              stage: 'IP_POOL',
              status: 'FAILED',
              error: 'failure: input does not match any value (4)',
              timestamp: '2026-12-21T00:00:00Z',
            ),
          ],
          verification: ProvisionVerificationResultModel(
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقفت العملية قبل إكمال التحقق.',
            pingStatus: 'UNKNOWN',
          ),
        ),
      );

      final fakeSvc = _FakeAutoProvisioningService(
        report: makeReport(hasWifi: false),
        preview: fakePreview,
        apiClient: apiClient,
        // No applyResult: the flow must fail BEFORE any sync happens.
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            localStorageProvider.overrideWithValue(storage),
            routersProvider.overrideWith(() => _MockRoutersNotifier([localRouter()])),
            selectedRouterIdProvider.overrideWith(() => _MockSelectedRouterNotifier('dev-1')),
            autoProvisioningServiceProvider.overrideWithValue(fakeSvc),
            mikrotikDiscoveryServiceProvider.overrideWithValue(fakeDiscovery),
          ],
          child: MaterialApp(
            home: AutoProvisioningScreen(initialRouter: localRouter()),
          ),
        ),
      );

      await navigateToApplyAndConfirm(tester);

      expect(fakeDiscovery.executed, isTrue);
      // A real failure aborts BEFORE the sync — no payload was ever sent.
      expect(fakeSvc.lastApplyPayload, isNull);

      // Red «تنبيه» banner carrying the REAL command failure reason.
      expect(find.text('تنبيه'), findsOneWidget);
      expect(
        find.textContaining('failure: input does not match any value (4)'),
        findsOneWidget,
      );
      // The result screen (tri-state verdict) is never shown for a real failure.
      expect(find.textContaining('النتيجة النهائية'), findsNothing);
      expect(find.text('الإنترنت غير مثبتة (بلا فحص خارجي)'), findsNothing);
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
