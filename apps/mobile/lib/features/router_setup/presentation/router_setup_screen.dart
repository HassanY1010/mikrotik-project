import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:share_plus/share_plus.dart';
import '../../../core/models/models.dart';
import '../../../core/models/router_provisioning_models.dart';
import '../../../core/providers.dart';
import '../../../core/services/mikrotik_discovery_service.dart';
import '../../../core/services/provisioning_verification.dart';
import '../../../core/services/router_provisioning_service.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/utils/whatsapp_helper.dart';
import '../../studio/presentation/card_studio_screen.dart';
import '../../inventory/presentation/cards_store_screen.dart';
import '../../pppoe/presentation/pppoe_management_screen.dart';

class RouterSetupScreen extends ConsumerStatefulWidget {
  final RouterDeviceModel? router;

  const RouterSetupScreen({super.key, this.router});

  @override
  ConsumerState<RouterSetupScreen> createState() => _RouterSetupScreenState();
}

class _RouterSetupScreenState extends ConsumerState<RouterSetupScreen> {
  // Stepper state (0 to 5)
  int _currentStep = 0;

  // Step 1: Router Connection & Auth
  final _connectionFormKey = GlobalKey<FormState>();
  late final TextEditingController _nameController;
  late final TextEditingController _hostController;
  late final TextEditingController _apiPortController;
  late final TextEditingController _restPortController;
  late final TextEditingController _userController;
  final _passController = TextEditingController();

  late String _rosVersion;
  late bool _useSsl;
  bool _obscurePassword = true;
  String? _selectedDeviceId;

  // Step 1: Mode Selection & Network Discovery
  // 'DISCOVERY' (البحث التلقائي) | 'MANUAL' (الإدخال اليدوي)
  String _setupMode = 'DISCOVERY';
  bool _isScanningNetwork = false;
  double _scanProgress = 0.0;
  String _scanStatusMessage = '';
  final List<DiscoveredRouterModel> _discoveredRouters = [];
  bool _scanHasRun = false;
  DiscoveredRouterModel? _selectedDiscoveredRouter;

  bool _isTesting = false;
  String? _testResult;
  bool? _testSuccess;
  int? _latencyMs;
  Map<String, dynamic>? _routerMetrics;
  bool _isSavingDevice = false;
  String? _saveError;
  bool _saveIsNetworkError = false;

  // Step 2: Discovery State
  bool _isDiscovering = false;
  String? _discoveryError;
  RouterDiscoverySnapshotModel? _discovery;

  // Step 3: Template & Service System & WAN Mode
  String _selectedTemplate = 'CLEAN_SETUP'; // 'CLEAN_SETUP' | 'HOTSPOT_ON_EXISTING' | 'CUSTOM'
  String _selectedServiceType = 'HOTSPOT'; // 'HOTSPOT' | 'PPPOE_SERVER' | 'USER_MANAGER'
  String _selectedWanMode = 'DHCP'; // 'DHCP' | 'PPPOE' | 'STATIC'
  final _pppoeUserController = TextEditingController();
  final _pppoePassController = TextEditingController();
  final _staticIpController = TextEditingController(text: '192.168.1.50/24');
  final _staticGatewayController = TextEditingController(text: '192.168.1.1');
  final _staticDnsController = TextEditingController(text: '8.8.8.8, 1.1.1.1');
  bool _enableNat = true;

  // Step 4: LAN & Hotspot Settings
  String? _selectedWanInterface;
  final Set<String> _selectedLanInterfaces = {};
  final _bridgeNameController = TextEditingController(text: 'bridge-hotspot');
  final _gatewayIpController = TextEditingController(text: '10.5.50.1/24');
  final _poolRangeController = TextEditingController(text: '10.5.50.10-10.5.50.254');
  final _dnsNameController = TextEditingController(text: 'login.sudafi.net');
  final _serverNameController = TextEditingController(text: 'hs-sudafi');
  final _profileNameController = TextEditingController(text: 'hsp-sudafi');

  // Security & Anti-Sharing Policies
  SecurityPoliciesConfigModel _securityPolicies = const SecurityPoliciesConfigModel();

  // EXPLICIT internet test destination (optional, never defaulted): the only
  // evidence used to prove internet availability after provisioning.
  final _internetProbeController = TextEditingController();

  // Step 5: Preview & Conflict State
  bool _isPreviewing = false;
  String? _previewError;
  ProvisionPreviewResponse? _preview;
  bool _cleanSetupConfirmed = false;
  bool _allowOverwrite = false;
  final bool _updateRouterHostIfChanged = true;
  String? _confirmedManagementHost;
  String? _confirmedManagementInterface;

  // Step 6: Execution (Apply) State
  bool _isApplying = false;
  String? _applyError;
  ProvisionApplyResult? _applyResult;

  bool _hasManuallySwitchedMode = false;

  @override
  void initState() {
    super.initState();
    final r = widget.router;
    final existingRouters = ref.read(routersProvider).asData?.value ?? [];
    final nextIndex = existingRouters.length + 1;

    RouterDeviceModel? targetRouter = r;
    if (targetRouter == null && existingRouters.isNotEmpty) {
      final activeId = ref.read(selectedRouterIdProvider);
      targetRouter = existingRouters.where((x) => x.id == activeId).firstOrNull ?? existingRouters.first;
    }

    _selectedDeviceId = targetRouter?.id;
    _setupMode = (targetRouter != null || existingRouters.isNotEmpty) ? 'ACCOUNT' : 'DISCOVERY';
    if (targetRouter != null) {
      _hasManuallySwitchedMode = true;
    }
    _nameController = TextEditingController(
      text: targetRouter?.name ?? (existingRouters.isEmpty ? 'راوتر البرج الرئيسي' : 'راوتر فرعي $nextIndex'),
    );
    _hostController = TextEditingController(text: targetRouter?.host ?? '192.168.88.1');
    _userController = TextEditingController(text: targetRouter?.username ?? 'admin');
    _rosVersion = (targetRouter?.rosVersion.toUpperCase().contains('V6') == true) ? 'V6' : 'V7';
    _useSsl = targetRouter?.useSsl ?? false;

    final defaultRest = _useSsl ? 443 : 80;
    int initialRest = targetRouter?.restPort ?? defaultRest;
    if (!_useSsl && initialRest == 443) initialRest = 80;
    if (_useSsl && initialRest == 80) initialRest = 443;
    _restPortController = TextEditingController(text: initialRest.toString());

    final defaultApi = _useSsl ? 8729 : 8728;
    int initialApi = targetRouter?.apiPort ?? defaultApi;
    if (!_useSsl && initialApi == 8729) initialApi = 8728;
    if (_useSsl && initialApi == 8728) initialApi = 8729;
    _apiPortController = TextEditingController(text: initialApi.toString());
  }

  @override
  void dispose() {
    _nameController.dispose();
    _hostController.dispose();
    _apiPortController.dispose();
    _restPortController.dispose();
    _userController.dispose();
    _passController.dispose();
    _pppoeUserController.dispose();
    _pppoePassController.dispose();
    _staticIpController.dispose();
    _staticGatewayController.dispose();
    _staticDnsController.dispose();
    _bridgeNameController.dispose();
    _gatewayIpController.dispose();
    _poolRangeController.dispose();
    _dnsNameController.dispose();
    _serverNameController.dispose();
    _profileNameController.dispose();
    _internetProbeController.dispose();
    super.dispose();
  }

  // ===========================================================================
  // Step 1 Handlers: Local Discovery & Router Setup
  // ===========================================================================

  Future<void> _startNetworkDiscovery() async {
    setState(() {
      _isScanningNetwork = true;
      _scanProgress = 0.05;
      _scanStatusMessage = 'جارِ فحص واجهات الشبكة والاستماع لبروتوكول MNDP...';
      _discoveredRouters.clear();
      _scanHasRun = true;
    });

    final service = ref.read(mikrotikDiscoveryServiceProvider);
    try {
      await for (final router in service.discoverStream(
        timeout: const Duration(seconds: 12),
        onProgress: (progress, status) {
          if (mounted) {
            setState(() {
              _scanProgress = progress;
              _scanStatusMessage = status;
            });
          }
        },
      )) {
        if (!mounted) break;
        setState(() {
          if (!_discoveredRouters.any((r) => r.ip == router.ip)) {
            _discoveredRouters.add(router);
          }
        });
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('حدث خطأ أثناء فحص الشبكة المحلية: $e'),
            backgroundColor: Colors.red.shade700,
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _isScanningNetwork = false;
          _scanProgress = 1.0;
          _scanStatusMessage = _discoveredRouters.isEmpty
              ? 'اكتمل الفحص: لم يتم العثور على أجهزة MikroTik نشطة'
              : 'اكتمل الفحص: تم العثور على ${_discoveredRouters.length} راوتر';
        });
      }
    }
  }

  void _stopNetworkDiscovery() {
    ref.read(mikrotikDiscoveryServiceProvider).stop();
    setState(() {
      _isScanningNetwork = false;
      _scanStatusMessage = 'تم إيقاف البحث بطلب من المستخدم';
    });
  }

  void _selectDiscoveredRouter(DiscoveredRouterModel router) {
    final existingRouters = ref.read(routersProvider).asData?.value ?? [];
    final matchedSaved = existingRouters
        .where((x) => x.host.trim() == router.ip.trim())
        .firstOrNull;

    setState(() {
      _hasManuallySwitchedMode = true;
      _selectedDiscoveredRouter = router;
      // Only bind to an existing account router if its saved IP matches this discovered router;
      // otherwise default to adding a new router instead of silently overwriting another device.
      _selectedDeviceId = matchedSaved?.id;
      _nameController.text = router.identity.isNotEmpty ? router.identity : 'MikroTik (${router.ip})';
      _hostController.text = router.ip;
      _rosVersion = router.rosVersion;

      // Prefer HTTP 80 unless port 80 is closed and only 443 is open
      if (router.openPorts.contains(80)) {
        _useSsl = false;
        _restPortController.text = '80';
      } else if (router.openPorts.contains(443)) {
        _useSsl = true;
        _restPortController.text = '443';
      } else {
        _useSsl = false;
        _restPortController.text = '80';
      }

      if (router.openPorts.contains(8728)) {
        _apiPortController.text = '8728';
      } else if (router.openPorts.contains(8729)) {
        _apiPortController.text = '8729';
        _useSsl = true;
      } else {
        _apiPortController.text = _useSsl ? '8729' : '8728';
      }

      // Switch to manual mode to complete credentials & verification
      _setupMode = 'MANUAL';
      _testResult = null;
      _testSuccess = null;
      _saveError = null;
      _saveIsNetworkError = false;
      _discovery = null;
      _discoveryError = null;
      _preview = null;
      _previewError = null;
      _allowOverwrite = false;
      _confirmedManagementHost = null;
      _confirmedManagementInterface = null;
    });

    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          matchedSaved != null
              ? 'تم اختيار [${router.identity}] (${router.ip}) — مرتبط بالراوتر المحفوظ.'
              : 'تم اختيار [${router.identity}] (${router.ip}) كراوتر جديد. أدخل كلمة المرور واضغط اختبار الاتصال.',
        ),
        backgroundColor: AppTheme.primary,
        duration: const Duration(seconds: 4),
      ),
    );
  }

  void _selectAccountRouter(RouterDeviceModel r) {
    setState(() {
      _selectedDiscoveredRouter = null;
      _selectedDeviceId = r.id;
      _nameController.text = r.name;
      _hostController.text = r.host;
      _rosVersion = (r.rosVersion.toUpperCase().contains('V6')) ? 'V6' : 'V7';
      _useSsl = r.useSsl;

      int apiP = r.apiPort;
      if (!_useSsl && apiP == 8729) apiP = 8728;
      if (_useSsl && apiP == 8728) apiP = 8729;
      _apiPortController.text = apiP.toString();

      int restP = r.restPort;
      if (!_useSsl && restP == 443) restP = 80;
      if (_useSsl && restP == 80) restP = 443;
      _restPortController.text = restP.toString();

      _userController.text = r.username;
      _testSuccess = null;
      _testResult = null;
      _latencyMs = null;
      _routerMetrics = null;
      _saveError = null;
      _saveIsNetworkError = false;
      _discovery = null;
      _discoveryError = null;
      _preview = null;
      _previewError = null;
      _allowOverwrite = false;
      _confirmedManagementHost = null;
      _confirmedManagementInterface = null;
    });
  }

  void _startNewRouterDraft() {
    setState(() {
      _hasManuallySwitchedMode = true;
      _selectedDeviceId = null;
      _testSuccess = null;
      _testResult = null;
      _latencyMs = null;
      _routerMetrics = null;
      _saveError = null;
      _saveIsNetworkError = false;
      _discovery = null;
      _discoveryError = null;
      _preview = null;
      _previewError = null;
      _allowOverwrite = false;
      _confirmedManagementHost = null;
      _confirmedManagementInterface = null;
    });
  }

  void _bindExistingRouter(RouterDeviceModel r) {
    setState(() {
      _hasManuallySwitchedMode = true;
      _selectedDeviceId = r.id;
      _saveError = null;
      _saveIsNetworkError = false;
    });
  }

  Future<void> _handleTestConnection() async {
    final host = _hostController.text.trim();
    final user = _userController.text.trim();
    final pass = _passController.text.trim();

    if (host.isEmpty || user.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('الرجاء إدخال عنوان IP واسم مستخدم الراوتر')),
      );
      return;
    }

    setState(() {
      _isTesting = true;
      _testResult = null;
      _testSuccess = null;
      _latencyMs = null;
      _routerMetrics = null;
      _saveError = null;
      _saveIsNetworkError = false;
    });

    final resolvedApiPort = int.tryParse(_apiPortController.text.trim()) ?? (_useSsl ? 8729 : 8728);
    final resolvedRestPort = int.tryParse(_restPortController.text.trim()) ?? (_useSsl ? 443 : 80);

    final isPrivateIp = RouterDeviceModel.isPrivateHost(host);
    final effectiveLocalPass = pass.isNotEmpty
        ? pass
        : (_selectedDeviceId != null
            ? (ref.read(routersProvider.notifier).getSessionPassword(_selectedDeviceId!) ?? '')
            : '');

    // 1. Local-First Check for Private LAN IPs when password is available locally or in session RAM
    if (isPrivateIp && effectiveLocalPass.isNotEmpty) {
      try {
        final localRes = await ref.read(mikrotikDiscoveryServiceProvider).verifyCredentialsLocally(
          host: host,
          username: user,
          password: effectiveLocalPass,
          apiPort: resolvedApiPort,
          restPort: resolvedRestPort,
          rosVersion: _rosVersion,
          useSsl: _useSsl,
        );

        if (!mounted) return;

        if (localRes['success'] == true) {
          final latency = localRes['latencyMs'] as int?;
          final info = localRes['routerInfo'] as Map<String, dynamic>?;
          final detectedVersion = info?['version']?.toString().trim() ?? '';

          setState(() {
            _isTesting = false;
            _testSuccess = true;
            _testResult =
                localRes['message']?.toString() ?? 'تم الاتصال والمصادقة محلياً من الهاتف بنجاح';
            _latencyMs = latency;
            _routerMetrics = info;
            if (detectedVersion.startsWith('6.')) {
              _rosVersion = 'V6';
            } else if (detectedVersion.startsWith('7.')) {
              _rosVersion = 'V7';
            }
          });

          await _handleSaveNewDeviceSilently();
          if (mounted && _selectedDeviceId != null) {
            final savedId = _selectedDeviceId!;
            ref.read(routersProvider.notifier).cacheSessionPassword(savedId, effectiveLocalPass);
            await ref.read(routersProvider.notifier).reportLocalTelemetry(
              deviceId: savedId,
              verificationResult: localRes,
              reportedHost: host,
              rosVersion: _rosVersion,
            );
          }
          return;
        } else if (localRes['code'] == 'INVALID_CREDENTIALS') {
          if (_selectedDeviceId != null) {
            await ref.read(routersProvider.notifier).reportLocalTelemetry(
              deviceId: _selectedDeviceId!,
              verificationResult: localRes,
              reportedHost: host,
              rosVersion: _rosVersion,
            );
          }
          if (!mounted) return;
          setState(() {
            _isTesting = false;
            _testSuccess = false;
            _testResult = localRes['message']?.toString() ??
                'بيانات تسجيل الدخول غير صحيحة (اسم المستخدم أو كلمة المرور خطأ في الراوتر)';
          });
          return;
        }

        // If local attempt failed to connect over Wi-Fi
        if (_selectedDeviceId != null) {
          await ref.read(routersProvider.notifier).reportLocalTelemetry(
            deviceId: _selectedDeviceId!,
            verificationResult: localRes,
            reportedHost: host,
            rosVersion: _rosVersion,
          );
        }
        if (!mounted) return;
        setState(() {
          _isTesting = false;
          _testSuccess = false;
          _testResult =
              'تعذر الوصول للراوتر ($host) عبر REST أو API ($resolvedApiPort). تأكد من اتصال هاتفك بشبكة الراوتر وتفعيل خدمة API أو WWW.';
        });
        return;
      } catch (e) {
        if (!mounted) return;
        setState(() {
          _isTesting = false;
          _testSuccess = false;
          _testResult =
              'تعذر الاتصال بالراوتر محلياً ($host): تأكد من اتصال هاتفك بشبكة واي فاي الراوتر مباشرة.';
        });
        return;
      }
    }

    final payload = {
      if (_selectedDeviceId != null) 'id': _selectedDeviceId,
      'host': host,
      'apiPort': resolvedApiPort,
      'restPort': resolvedRestPort,
      'username': user,
      if (pass.isNotEmpty) 'password': pass,
      'rosVersion': _rosVersion,
      'useSsl': _useSsl,
    };

    try {
      final result = await ref.read(routersProvider.notifier).testConnectionDirect(payload);
      if (!mounted) return;

      bool isOk = result['success'] == true;
      String msg = result['message']?.toString() ??
          (isOk ? 'تم الاتصال والمصادقة بنجاح مع الراوتر' : 'فشل الاتصال بالراوتر');
      int? latency = result['latencyMs'] is num ? (result['latencyMs'] as num).toInt() : null;
      Map<String, dynamic>? info = result['routerInfo'] is Map
          ? Map<String, dynamic>.from(result['routerInfo'] as Map)
          : null;

      if (!isOk && isPrivateIp && result['code'] == 'CLOUD_UNREACHABLE_PRIVATE_LAN') {
        final localProbe = await ref.read(mikrotikDiscoveryServiceProvider).probeLocalReachability(
              host: host,
              apiPort: resolvedApiPort,
              restPort: resolvedRestPort,
              useSsl: _useSsl,
            );
        if (!mounted) return;
        if (localProbe['reachable'] == true) {
          isOk = true;
          latency = localProbe['latencyMs'] as int?;
          msg =
              'تم الوصول لمنفذ الراوتر محلياً (${latency}ms). للتحقق الكامل وتحديث قراءات CPU/RAM أدخل كلمة مرور الراوتر.';
        } else {
          msg =
              'عنوان الراوتر ($host) محلي خاص لا يمكن اختباره من السحابة؛ أدخل كلمة مرور الراوتر واتصل بشبكة الواي فاي المحلية للفحص المباشر.';
        }
      }

      setState(() {
        _isTesting = false;
        _testSuccess = isOk;
        _testResult = msg;
        _latencyMs = latency;
        _routerMetrics = info;
      });

      if (isOk) {
        // Auto-save new device or synchronize host/port updates for existing device
        await _handleSaveNewDeviceSilently();
        await ref.read(routersProvider.notifier).refresh();
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isTesting = false;
        _testSuccess = false;
        _testResult = 'فشل الاتصال بالراوتر: ${e.toString().replaceFirst('Exception: ', '')}';
      });
    }
  }

  Future<bool> _handleSaveNewDeviceSilently() async {
    if (_isSavingDevice) return false;

    final host = _hostController.text.trim();
    final name = _nameController.text.trim();
    final user = _userController.text.trim();
    final pass = _passController.text.trim();
    final resolvedApiPort = int.tryParse(_apiPortController.text.trim()) ?? (_useSsl ? 8729 : 8728);
    final resolvedRestPort = int.tryParse(_restPortController.text.trim()) ?? (_useSsl ? 443 : 80);

    final existingRouters = ref.read(routersProvider).asData?.value ?? [];

    // Re-point to an existing saved device that already owns (host, apiPort) to prevent 409 Conflict
    final sameEndpoint = existingRouters
        .where((x) => x.host.trim() == host && x.apiPort == resolvedApiPort)
        .firstOrNull;
    if (sameEndpoint != null && _selectedDeviceId != sameEndpoint.id) {
      setState(() {
        _selectedDeviceId = sameEndpoint.id;
      });
    }

    String? targetId = _selectedDeviceId;
    if (targetId != null && _setupMode == 'ACCOUNT') {
      return true;
    }

    if (targetId != null) {
      final currentSaved = existingRouters.where((x) => x.id == targetId).firstOrNull;
      if (currentSaved != null) {
        final savedRos = currentSaved.rosVersion.toUpperCase().contains('V6') ? 'V6' : 'V7';
        int normalizedSavedRest = currentSaved.restPort;
        if (!currentSaved.useSsl && normalizedSavedRest == 443) normalizedSavedRest = 80;
        if (currentSaved.useSsl && normalizedSavedRest == 80) normalizedSavedRest = 443;
        int normalizedSavedApi = currentSaved.apiPort;
        if (!currentSaved.useSsl && normalizedSavedApi == 8729) normalizedSavedApi = 8728;
        if (currentSaved.useSsl && normalizedSavedApi == 8728) normalizedSavedApi = 8729;

        final hasChanges =
            host != currentSaved.host.trim() ||
            (name.isNotEmpty && name != currentSaved.name.trim()) ||
            resolvedApiPort != normalizedSavedApi ||
            resolvedRestPort != normalizedSavedRest ||
            user != currentSaved.username.trim() ||
            _rosVersion != savedRos ||
            _useSsl != currentSaved.useSsl ||
            pass.isNotEmpty;

        if (!hasChanges) {
          return true;
        }
      }
    }

    final payload = <String, dynamic>{
      if (name.isNotEmpty) 'name': name,
      'host': host,
      'apiPort': resolvedApiPort,
      'restPort': resolvedRestPort,
      'username': user,
      if (targetId == null || pass.isNotEmpty) 'password': pass,
      'rosVersion': _rosVersion,
      'useSsl': _useSsl,
    };

    setState(() {
      _isSavingDevice = true;
      _saveError = null;
      _saveIsNetworkError = false;
    });

    final saveRes = await ref.read(routersProvider.notifier).saveRouter(payload, id: targetId);
    if (!mounted) return false;

    if (saveRes['success'] == true) {
      final rawData = saveRes['data'];
      Map<String, dynamic>? dev;
      if (rawData is Map<String, dynamic>) {
        dev = rawData['data'] is Map<String, dynamic>
            ? rawData['data'] as Map<String, dynamic>
            : rawData;
      }
      String? resolvedId = dev?['id']?.toString() ?? targetId;
      if (resolvedId == null) {
        final refreshed = ref.read(routersProvider).asData?.value ?? [];
        resolvedId = refreshed
            .where((x) => x.host.trim() == host && x.apiPort == resolvedApiPort)
            .firstOrNull
            ?.id;
      }
      setState(() {
        _isSavingDevice = false;
        _selectedDeviceId = resolvedId;
        _saveError = null;
        _saveIsNetworkError = false;
      });
      return true;
    } else {
      final errorMsg = saveRes['message']?.toString() ?? 'فشل حفظ بيانات الراوتر في السيرفر';
      final isNetErr = saveRes['isNetworkError'] == true;
      // Preserve _testSuccess = true if router connectivity already passed so the user
      // clearly sees that router connection succeeded and only server saving needs attention.
      setState(() {
        _isSavingDevice = false;
        _saveError = errorMsg;
        _saveIsNetworkError = isNetErr;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(errorMsg),
          backgroundColor: Colors.red.shade700,
          duration: const Duration(seconds: 5),
        ),
      );
      return false;
    }
  }

  // ===========================================================================
  // Step 2 Handlers: Interface Discovery
  // ===========================================================================

  Future<void> _handleFetchDiscovery() async {
    if (_selectedDeviceId == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('الرجاء التأكد من فحص وحفظ الراوتر أولاً')),
      );
      return;
    }

    setState(() {
      _isDiscovering = true;
      _discoveryError = null;
    });

    try {
      final service = ref.read(routerProvisioningServiceProvider);
      RouterDiscoverySnapshotModel? snap;

      final host = _hostController.text.trim();
      final user = _userController.text.trim();
      var pass = _passController.text.trim();
      final isPrivateIp = host.startsWith('192.168.') ||
          host.startsWith('10.') ||
          host.startsWith('172.16.') ||
          host.startsWith('172.17.') ||
          host.startsWith('172.18.') ||
          host.startsWith('172.19.') ||
          host.startsWith('172.2') ||
          host.startsWith('172.3');

      // Check session memory and local-credentials if password field is currently blank
      if (pass.isEmpty && _selectedDeviceId != null) {
        final sessionPass = ref.read(routersProvider.notifier).getSessionPassword(_selectedDeviceId!);
        if (sessionPass != null && sessionPass.isNotEmpty) {
          pass = sessionPass;
          _passController.text = pass;
        } else {
          try {
            final credRes = await ref.read(apiClientProvider).get('/devices/$_selectedDeviceId/local-credentials');
            final credData = unwrapApiEnvelope(credRes.data);
            if (credData['password'] != null) {
              pass = credData['password'].toString();
              _passController.text = pass;
              ref.read(routersProvider.notifier).cacheSessionPassword(_selectedDeviceId!, pass);
            }
          } catch (_) {}
        }
      }

      // Prompt for password if still empty on private LAN router
      if (isPrivateIp && pass.isEmpty) {
        if (!mounted) return;
        final entered = await _showPasswordPromptDialog(context, host);
        if (entered != null && entered.trim().isNotEmpty) {
          pass = entered.trim();
          _passController.text = pass;
          if (_selectedDeviceId != null) {
            ref.read(routersProvider.notifier).cacheSessionPassword(_selectedDeviceId!, pass);
          }
        } else {
          throw Exception('الراوتر بعنوان شبكة محلية خاصة ($host)، يلزم توفر كلمة المرور لاستكشاف منافذه وشبكته محلياً عبر هاتفك.');
        }
      }

      // 1. If Private IP AND password is provided locally, discover from phone (supports REST & Binary API 8728)
      if (isPrivateIp && pass.isNotEmpty) {
        try {
          snap = await ref.read(mikrotikDiscoveryServiceProvider).discoverLocally(
            host: host,
            username: user,
            password: pass,
            apiPort: int.tryParse(_apiPortController.text.trim()) ?? (_useSsl ? 8729 : 8728),
            restPort: int.tryParse(_restPortController.text.trim()) ?? (_useSsl ? 443 : 80),
            rosVersion: _rosVersion,
            useSsl: _useSsl,
          );
          if (!snap.isComplete || snap.interfaces.isEmpty) {
            throw Exception('فحص الراوتر غير مكتمل: لم يتم قراءة جميع واجهات وإعدادات الشبكة الأساسية.');
          }
          // Await snapshot sync so backend holds fresh topology before advancing steps
          await service.syncSnapshot(_selectedDeviceId!, snap);
        } catch (localErr) {
          final localMsg = localErr.toString().replaceFirst('Exception: ', '');
          throw Exception('تعذر استكشاف الراوتر محلياً عبر الشبكة ($host): $localMsg');
        }
      } else {
        // 2. Otherwise (ACCOUNT saved device with empty local password, or Public IP), discover via backend
        try {
          snap = await service.discover(_selectedDeviceId!);
          if (!snap.isComplete || snap.interfaces.isEmpty) {
            throw Exception('بيانات الاستكشاف الواردة من الخادم غير مكتملة (لم تُقرأ الواجهات الأساسية).');
          }
        } catch (backendErr) {
          final backendErrorMsg = backendErr.toString().replaceFirst('Exception: ', '');
          throw Exception(backendErrorMsg);
        }
      }

      if (!mounted) return;

      final snapshot = snap;
      setState(() {
        _isDiscovering = false;
        _discovery = snapshot;

        final bridgeNames = _discoverBridgeNames(snapshot);
        final directMgmtIfaces = _discoverDirectManagementInterfaces(snapshot, bridgeNames);
        final nonBridgeIfaces = snapshot.interfaces.where((i) => !bridgeNames.contains(i.name)).toList();

        // Auto-select smart defaults if not set
        if (_selectedWanInterface == null && snapshot.interfaces.isNotEmpty) {
          final wanCandidates = nonBridgeIfaces.isNotEmpty ? nonBridgeIfaces : snapshot.interfaces;
          final ether1 = wanCandidates.firstWhere(
            (i) => i.name.toLowerCase() == 'ether1',
            orElse: () => wanCandidates.first,
          );
          _selectedWanInterface = ether1.name;
        }

        if (_selectedLanInterfaces.isEmpty && snapshot.interfaces.isNotEmpty) {
          final etherCandidates = snapshot.interfaces.where(
            (i) =>
                i.name != _selectedWanInterface &&
                !bridgeNames.contains(i.name) &&
                i.type == 'ether',
          ).toList();
          final safeCandidates = etherCandidates
              .where((i) => !directMgmtIfaces.contains(i.name))
              .toList();
          for (final iface in (safeCandidates.isNotEmpty ? safeCandidates : etherCandidates)) {
            _selectedLanInterfaces.add(iface.name);
          }
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isDiscovering = false;
        _discoveryError = e.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  Set<String> _discoverBridgeNames(RouterDiscoverySnapshotModel? snapshot) {
    if (snapshot == null) return const {};
    return <String>{
      ...snapshot.bridges,
      ...snapshot.interfaces
          .where((i) => i.type.toLowerCase() == 'bridge')
          .map((i) => i.name),
    };
  }

  Set<String> _discoverDirectManagementInterfaces(
    RouterDiscoverySnapshotModel? snapshot,
    Set<String> bridgeNames,
  ) {
    if (snapshot == null) return const {};
    final mgmtHost = _hostController.text.trim().split('/').first;
    if (mgmtHost.isEmpty) return const {};
    return <String>{
      for (final ip in snapshot.ipAddresses)
        if (ip.address.trim().split('/').first == mgmtHost &&
            !bridgeNames.contains(ip.interface))
          ip.interface,
    };
  }

  Future<void> _retryProvisioningFromFreshDiscovery() async {
    setState(() {
      _applyResult = null;
      _applyError = null;
      _preview = null;
      _previewError = null;
      _isPreviewing = true;
      _currentStep = 4;
    });

    await _handleFetchDiscovery();
    if (!mounted) return;
    if (_discoveryError != null) {
      setState(() {
        _isPreviewing = false;
        _previewError = _discoveryError;
      });
      return;
    }
    await _handleGeneratePreview();
  }

  // ===========================================================================
  // Step 5 Handlers: Preview & Conflict Generation
  // ===========================================================================

  Map<String, dynamic> _buildProvisioningPayload({bool forApply = false}) {
    return {
      'template': _selectedTemplate,
      'wan': {
        'interface': _selectedWanInterface ?? 'ether1',
        'mode': _selectedWanMode,
        if (_selectedWanMode == 'PPPOE') 'pppoeUser': _pppoeUserController.text.trim(),
        if (_selectedWanMode == 'PPPOE') 'pppoePassword': _pppoePassController.text.trim(),
        if (_selectedWanMode == 'STATIC') 'staticIp': _staticIpController.text.trim(),
        if (_selectedWanMode == 'STATIC') 'staticGateway': _staticGatewayController.text.trim(),
        if (_selectedWanMode == 'STATIC')
          'staticDns': _staticDnsController.text
              .split(',')
              .map((s) => s.trim())
              .where((s) => s.isNotEmpty)
              .toList(),
        'enableNat': _enableNat,
      },
      'lan': {
        'bridgeName': _bridgeNameController.text.trim().isNotEmpty
            ? _bridgeNameController.text.trim()
            : 'bridge-hotspot',
        'memberInterfaces': _selectedLanInterfaces.toList(),
        'gatewayIp': _gatewayIpController.text.trim(),
        'poolRange': _poolRangeController.text.trim(),
        'dhcpLeaseTime': '1h',
        'dnsServers': [_gatewayIpController.text.trim().split('/')[0], '8.8.8.8'],
      },
      'hotspot': {
        'serverName': _serverNameController.text.trim().isNotEmpty
            ? _serverNameController.text.trim()
            : 'hs-sudafi',
        'profileName': _profileNameController.text.trim().isNotEmpty
            ? _profileNameController.text.trim()
            : 'hsp-sudafi',
        'dnsName': _dnsNameController.text.trim().isNotEmpty
            ? _dnsNameController.text.trim()
            : 'login.sudafi.net',
        'htmlDirectory': 'hotspot',
        'loginBy': 'http-chap,http-pap',
        'defaultRateLimit': '2M/5M',
        'defaultSessionTimeout': '1d',
      },
      'securityPolicies': _securityPolicies.toJson(),
      if (_hostController.text.trim().isNotEmpty) 'connectedHost': _hostController.text.trim(),
      if (_confirmedManagementHost != null) 'confirmedManagementHost': _confirmedManagementHost,
      if (_confirmedManagementInterface != null) 'confirmedManagementInterface': _confirmedManagementInterface,
      if (_discovery != null) ...{
        'snapshot': _discovery!.toJson(),
        if (_discovery!.snapshotHash != null) 'snapshotHash': _discovery!.snapshotHash,
        if (_discovery!.discoveredAt != null) 'discoveredAt': _discovery!.discoveredAt!.toIso8601String(),
      },
      if (forApply) ...{
        'cleanSetupConfirmed': _cleanSetupConfirmed,
        'allowOverwrite': _allowOverwrite,
        'skipBackupOnError': false,
        'updateRouterHostIfChanged': _updateRouterHostIfChanged,
        // Explicit internet test destination — sent only when the operator
        // actually typed one. Never defaulted: empty means the backend keeps
        // the internet verdict at UNKNOWN.
        if (_internetProbeController.text.trim().isNotEmpty)
          'internetProbeTarget': _internetProbeController.text.trim(),
      },
    };
  }

  Future<void> _handleGeneratePreview() async {
    if (_selectedDeviceId == null) return;
    setState(() {
      _isPreviewing = true;
      _previewError = null;
      _preview = null;
    });

    try {
      final service = ref.read(routerProvisioningServiceProvider);
      final payload = _buildProvisioningPayload(forApply: false);
      final previewData = await service.preview(_selectedDeviceId!, payload);
      if (!mounted) return;

      setState(() {
        _isPreviewing = false;
        _preview = previewData;
        if (previewData.requiresCleanConfirmation) {
          _cleanSetupConfirmed = false;
        }
        if (!previewData.conflicts.any((c) => c.isOverridable)) {
          _allowOverwrite = false;
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isPreviewing = false;
        _previewError = e.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  // ===========================================================================
  // Step 6 Handlers: Apply Provisioning Execution
  // ===========================================================================

  Future<String?> _showPasswordPromptDialog(BuildContext context, String host) async {
    final ctrl = TextEditingController();
    bool obscure = true;
    return showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDlgState) => AlertDialog(
          title: Row(
            children: [
              const Icon(Icons.lock_outline, color: AppTheme.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  'كلمة مرور الراوتر ($host)',
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.bold),
                ),
              ),
            ],
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'الراوتر متصل بشبكة محلية (LAN). مطلوب إدخال كلمة المرور للاتصال المباشر بالراوتر عبر منفذ API (8728) وتنفيذ أوامر البرمجة وحفظ النسخة الاحتياطية بأمان.',
                style: TextStyle(fontSize: 12, height: 1.4),
              ),
              const SizedBox(height: 14),
              TextField(
                controller: ctrl,
                obscureText: obscure,
                decoration: InputDecoration(
                  labelText: 'كلمة مرور الراوتر (admin)',
                  hintText: 'أدخل كلمة المرور',
                  prefixIcon: const Icon(Icons.password),
                  suffixIcon: IconButton(
                    icon: Icon(obscure ? Icons.visibility : Icons.visibility_off),
                    onPressed: () => setDlgState(() => obscure = !obscure),
                  ),
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(10)),
                ),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, null),
              child: const Text('إلغاء'),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(ctx, ctrl.text),
              style: ElevatedButton.styleFrom(backgroundColor: AppTheme.primary),
              child: const Text('متابعة التنفيذ'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _handleApplyProvisioning() async {
    if (_selectedDeviceId == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('الرجاء اختيار الراوتر أولاً')),
      );
      return;
    }
    if (_preview == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('الرجاء توليد وفحص المعاينة في الخطوة 5 أولاً'),
          backgroundColor: Colors.orange,
        ),
      );
      setState(() => _currentStep = 4);
      return;
    }

    if (_preview!.requiresCleanConfirmation && !_cleanSetupConfirmed) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('يجب تأكيد الموافقة على Clean Setup للراوتر المستخدم مسبقاً'),
          backgroundColor: Colors.orange,
        ),
      );
      return;
    }

    if (_preview!.conflicts.isNotEmpty && !_allowOverwrite) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('توجد تعارضات شبكية. يجب تفعيل خيار تجاوز وتكييف الإعدادات'),
          backgroundColor: Colors.red,
        ),
      );
      return;
    }

    setState(() {
      _isApplying = true;
      _applyError = null;
      _applyResult = null;
    });

    try {
      final service = ref.read(routerProvisioningServiceProvider);
      final payload = _buildProvisioningPayload(forApply: true);

      final host = _hostController.text.trim();
      final user = _userController.text.trim();
      String pass = _passController.text.trim();
      final isPrivateIp = host.startsWith('192.168.') ||
          host.startsWith('10.') ||
          host.startsWith('172.16.') ||
          host.startsWith('172.17.') ||
          host.startsWith('172.18.') ||
          host.startsWith('172.19.') ||
          host.startsWith('172.2') ||
          host.startsWith('172.30.') ||
          host.startsWith('172.31.');

      // Try session password cache if textfield is empty
      if (pass.isEmpty && _selectedDeviceId != null) {
        pass = ref.read(routersProvider.notifier).getSessionPassword(_selectedDeviceId!) ?? '';
      }

      // If still empty on private IP, prompt user explicitly
      if (pass.isEmpty && isPrivateIp) {
        final entered = await _showPasswordPromptDialog(context, host);
        if (entered == null || entered.trim().isEmpty) {
          setState(() => _isApplying = false);
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(
                content: Text('تم إلغاء العملية: كلمة مرور الراوتر مطلوبة للتطبيق المباشر عبر الشبكة.'),
                backgroundColor: Colors.orange,
              ),
            );
          }
          return;
        }
        pass = entered.trim();
        _passController.text = pass;
        if (_selectedDeviceId != null) {
          ref.read(routersProvider.notifier).cacheSessionPassword(_selectedDeviceId!, pass);
        }
      }

      ProvisionApplyResult result;

      // Plan Token & Cryptographic Freshness Validation
      if (_preview?.planToken != null) {
        final token = _preview!.planToken!;
        // Expiry + device identity + signed-host binding: a signed plan may
        // only execute against the exact router (device + address) it targets.
        assertPlanTokenAllowsExecution(
          planToken: token,
          targetDeviceId: _selectedDeviceId ?? '',
          targetHost: host,
        );

        final canonical = token['canonicalPayload']?.toString();
        final sigHex = token['signature']?.toString();
        final pubKeyHex = token['publicKey']?.toString();
        if (canonical != null && sigHex != null && pubKeyHex != null) {
          final isSigValid = await MikrotikDiscoveryService.verifyEd25519PlanSignature(
            canonicalPayload: canonical,
            signatureHex: sigHex,
            publicKeyHex: pubKeyHex,
          );
          if (!isSigValid) {
            throw Exception('فشل التحقق التشفيري (Ed25519 Signature Invalid): تم تعديل الخطة أو التلاعب بها بعد التوقيع.');
          }
        }
      }

      if (isPrivateIp && pass.isNotEmpty && _preview != null && _preview!.generatedCommands.isNotEmpty) {
        // Local Execution Architecture:
        // Execute commands step-by-step from phone directly to router over LAN/Wi-Fi using Binary API
        final discoveryService = ref.read(mikrotikDiscoveryServiceProvider);
        final restPort = int.tryParse(_restPortController.text.trim()) ?? (_useSsl ? 443 : 80);
        final apiPort = int.tryParse(_apiPortController.text.trim()) ?? (_useSsl ? 8729 : 8728);

        final localResult = await discoveryService.executePlanLocally(
          host: host,
          apiPort: apiPort,
          restPort: restPort,
          username: user,
          password: pass,
          commands: _preview!.generatedCommands,
          rosVersion: _rosVersion,
          useSsl: _useSsl,
          internetProbeTarget: _internetProbeController.text.trim().isEmpty
              ? null
              : _internetProbeController.text.trim(),
        );

        // Synchronize execution result and update state in backend
        try {
          final syncPayload = {
            ...payload,
            'executionMode': 'LOCAL',
            if (_preview?.planToken != null) 'planToken': _preview!.planToken,
            'clientExecutionResult': localResult.toJson(),
          };
          result = await service.apply(_selectedDeviceId!, syncPayload);
        } catch (_) {
          // If backend sync fails (e.g. offline mobile), keep local execution result
          result = localResult;
        }
        // Refresh local hardware telemetry (CPU, RAM, Disk, Uptime) immediately after provisioning
        try {
          if (localResult.success && _selectedDeviceId != null) {
            final apiPort = int.tryParse(_apiPortController.text.trim()) ?? (_useSsl ? 8729 : 8728);
            final postRes = await discoveryService.verifyCredentialsLocally(
              host: host,
              username: user,
              password: pass,
              apiPort: apiPort,
              restPort: restPort,
              rosVersion: _rosVersion,
              useSsl: _useSsl,
            );
            ref.read(routersProvider.notifier).cacheSessionPassword(_selectedDeviceId!, pass);
            await ref.read(routersProvider.notifier).reportLocalTelemetry(
              deviceId: _selectedDeviceId!,
              verificationResult: postRes,
              reportedHost: host,
              rosVersion: _rosVersion,
            );
          }
        } catch (_) {}
      } else {
        // Standard Cloud Execution for Publicly accessible routers
        final cloudPayload = {
          ...payload,
          if (_preview?.planToken != null) 'planToken': _preview!.planToken,
        };
        result = await service.apply(_selectedDeviceId!, cloudPayload);
      }

      if (!mounted) return;

      setState(() {
        _isApplying = false;
        _applyResult = result;
      });

      // Refresh global routers provider
      ref.invalidate(routersProvider);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isApplying = false;
        _applyError = e.toString().replaceFirst('Exception: ', '');
      });
    }
  }

  Future<void> _confirmAndApply() async {
    if (_preview == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('الرجاء توليد وفحص المعاينة في الخطوة 5 أولاً'),
          backgroundColor: Colors.orange,
        ),
      );
      setState(() => _currentStep = 4);
      return;
    }

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        title: const Row(
          children: [
            Icon(Icons.warning_amber_rounded, color: Colors.orange, size: 26),
            SizedBox(width: 8),
            Text('تأكيد تطبيق البرمجة', style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold)),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('هل أنت متأكد من رغبتك في بدء برمجة الراوتر (${_nameController.text.trim()}) الآن؟'),
            const SizedBox(height: 12),
            const Text('• سيتم أخذ نسخة احتياطية (.backup) تلقائياً على الراوتر قبل أي تغيير.', style: TextStyle(fontSize: 12)),
            const SizedBox(height: 4),
            Text('• سيتم تنفيذ ${_preview?.generatedCommands.length ?? 0} أمراً وفق المعاينة المعتمدة.', style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 4),
            const Text('• يرجى عدم فصل الراوتر أو إيقاف تشغيله أثناء التهيئة.', style: TextStyle(fontSize: 12)),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('إلغاء'),
          ),
          ElevatedButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            style: ElevatedButton.styleFrom(
              backgroundColor: Colors.green.shade700,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
            ),
            child: const Text('نعم، ابدأ البرمجة الآن', style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold)),
          ),
        ],
      ),
    );

    if (confirmed == true) {
      if (_preview!.conflicts.isNotEmpty) {
        _allowOverwrite = true;
      }
      await _handleApplyProvisioning();
    }
  }

  Future<void> _showRestoreDirectDialog({
    required String deviceId,
    required String filename,
    required String routerName,
  }) async {
    final passController = TextEditingController();
    bool confirmed = false;
    bool isRestoring = false;
    String? localError;

    await showDialog(
      context: context,
      barrierDismissible: false,
      builder: (dialogCtx) {
        return StatefulBuilder(
          builder: (ctx, setDialogState) {
            return AlertDialog(
              backgroundColor: context.bgCard,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(16),
                side: const BorderSide(color: Color(0xFFEF4444), width: 1.5),
              ),
              title: const Row(
                children: [
                  Icon(Icons.warning_amber_rounded, color: Color(0xFFEF4444), size: 26),
                  SizedBox(width: 8),
                  Text('استعادة النسخة الاحتياطية', style: TextStyle(fontSize: 15, fontWeight: FontWeight.bold)),
                ],
              ),
              content: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('الجهاز: $routerName'),
                    const SizedBox(height: 4),
                    Text('الملف: $filename', style: const TextStyle(fontWeight: FontWeight.bold)),
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: Colors.red.withValues(alpha: 0.08),
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: const Text(
                        'تحذير: استعادة النسخة ستستبدل الإعدادات الحالية وتؤدي إلى إعادة تشغيل الراوتر فوراً.',
                        style: TextStyle(fontSize: 11, color: Colors.redAccent),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: passController,
                      obscureText: true,
                      decoration: const InputDecoration(
                        labelText: 'كلمة مرور النسخة (إن وجدت)',
                        hintText: 'اتركه فارغاً إذا لم تكن مشفرة',
                        isDense: true,
                      ),
                    ),
                    const SizedBox(height: 12),
                    InkWell(
                      onTap: isRestoring
                          ? null
                          : () => setDialogState(() => confirmed = !confirmed),
                      child: Row(
                        children: [
                          Checkbox(
                            value: confirmed,
                            activeColor: Colors.red,
                            onChanged: isRestoring
                                ? null
                                : (v) => setDialogState(() => confirmed = v ?? false),
                          ),
                          const Expanded(
                            child: Text(
                              'أؤكد رغبتي باستبدال الإعدادات وإعادة تشغيل الراوتر الآن.',
                              style: TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (localError != null) ...[
                      const SizedBox(height: 8),
                      Text(localError!, style: const TextStyle(color: Colors.red, fontSize: 11)),
                    ],
                  ],
                ),
              ),
              actions: [
                TextButton(
                  onPressed: isRestoring ? null : () => Navigator.pop(dialogCtx),
                  child: const Text('إلغاء'),
                ),
                ElevatedButton(
                  onPressed: (!confirmed || isRestoring)
                      ? null
                      : () async {
                          final passVal = passController.text.trim();
                          setDialogState(() {
                            isRestoring = true;
                            localError = null;
                          });

                          final res = await ref.read(routersProvider.notifier).restoreBackup(
                                deviceId,
                                filename,
                                password: passVal.isNotEmpty ? passVal : null,
                                confirmed: true,
                              );

                          if (!dialogCtx.mounted) return;

                          if (res['success'] == true) {
                            Navigator.pop(dialogCtx);
                            if (!mounted) return;
                            ScaffoldMessenger.of(context).showSnackBar(
                              SnackBar(
                                content: Text(res['message']?.toString() ?? 'تم إرسال أمر الاستعادة بنجاح، جاري إعادة تشغيل الراوتر'),
                                backgroundColor: Colors.orange,
                              ),
                            );
                            ref.invalidate(routersProvider);
                          } else {
                            setDialogState(() {
                              isRestoring = false;
                              localError = res['message']?.toString() ?? 'فشلت عملية الاستعادة';
                            });
                          }
                        },
                  style: ElevatedButton.styleFrom(
                    backgroundColor: Colors.red,
                    disabledBackgroundColor: Colors.grey.withValues(alpha: 0.3),
                  ),
                  child: Text(
                    isRestoring ? 'جارٍ الاستعادة...' : 'استعادة الآن',
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.bold),
                  ),
                ),
              ],
            );
          },
        );
      },
    );
  }

  // ===========================================================================
  // Build Methods
  // ===========================================================================


  @override
  Widget build(BuildContext context) {
    if (!_hasManuallySwitchedMode && _selectedDeviceId == null) {
      final routers = ref.watch(routersProvider).asData?.value;
      if (routers != null && routers.isNotEmpty) {
        final activeId = ref.read(selectedRouterIdProvider);
        final activeRouter = routers.where((x) => x.id == activeId).firstOrNull ?? routers.first;
        _selectedDeviceId = activeRouter.id;
        _setupMode = 'ACCOUNT';
        _nameController.text = activeRouter.name;
        _hostController.text = activeRouter.host;
        _apiPortController.text = activeRouter.apiPort.toString();
        _restPortController.text = activeRouter.restPort.toString();
        _userController.text = activeRouter.username;
        _rosVersion = (activeRouter.rosVersion.toUpperCase().contains('V6')) ? 'V6' : 'V7';
        _useSsl = activeRouter.useSsl;
      }
    }

    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: context.bgScaffold,
        appBar: AppBar(
          title: const Text(
            'معالج برمجة وإعداد الراوتر',
            style: TextStyle(fontWeight: FontWeight.bold, fontSize: 16),
          ),
          centerTitle: true,
          backgroundColor: context.bgScaffold,
          elevation: 0,
          leading: IconButton(
            icon: const Icon(Icons.arrow_forward_ios, size: 18),
            onPressed: () => Navigator.of(context).pop(),
          ),
          actions: [
            IconButton(
              icon: const Icon(Icons.help_outline, size: 22),
              tooltip: 'الدعم الفني',
              onPressed: () => WhatsAppHelper.openWhatsApp(
                type: WhatsAppActionType.support,
                featureName: 'معالج إعداد الراوتر',
                context: context,
              ),
            ),
            const SizedBox(width: 8),
          ],
        ),
        body: SafeArea(
          child: Column(
            children: [
              _buildStepIndicator(),
              Divider(height: 1, color: context.borderColor),
              Expanded(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(16),
                  child: _buildCurrentStepContent(),
                ),
              ),
              _buildBottomNavigation(),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildStepIndicator() {
    final steps = [
      {'title': 'الاتصال', 'icon': Icons.router},
      {'title': 'المنافذ', 'icon': Icons.hub},
      {'title': 'القالب', 'icon': Icons.dashboard_customize},
      {'title': 'الشبكة', 'icon': Icons.settings_ethernet},
      {'title': 'المعاينة', 'icon': Icons.preview},
      {'title': 'التنفيذ', 'icon': Icons.check_circle_outline},
    ];

    return Container(
      padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
      color: context.bgCard,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceAround,
        children: List.generate(steps.length, (index) {
          final isPassed = index < _currentStep;
          final isCurrent = index == _currentStep;

          Color itemColor = Colors.grey.shade500;
          if (isCurrent) {
            itemColor = AppTheme.primary;
          } else if (isPassed) {
            itemColor = Colors.green;
          }

          return InkWell(
            onTap: () {
              // Only allow jumping back or forward if allowed
              if (index < _currentStep) {
                setState(() => _currentStep = index);
              }
            },
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                CircleAvatar(
                  radius: 14,
                  backgroundColor: isCurrent
                      ? AppTheme.primary
                      : (isPassed ? Colors.green.withValues(alpha: 0.15) : Colors.transparent),
                  child: Icon(
                    isPassed ? Icons.check : (steps[index]['icon'] as IconData),
                    size: 14,
                    color: isCurrent ? Colors.white : itemColor,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  steps[index]['title'] as String,
                  style: TextStyle(
                    fontSize: 10,
                    fontWeight: isCurrent ? FontWeight.bold : FontWeight.normal,
                    color: isCurrent ? context.textPrimary : context.textSecondary,
                  ),
                ),
              ],
            ),
          );
        }),
      ),
    );
  }

  Widget _buildCurrentStepContent() {
    switch (_currentStep) {
      case 0:
        return _buildStep1Connection();
      case 1:
        return _buildStep2Discovery();
      case 2:
        return _buildStep3TemplatesAndWan();
      case 3:
        return _buildStep4LanAndHotspot();
      case 4:
        return _buildStep5PreviewAndConflicts();
      case 5:
        return _buildStep6ExecutionAndVerification();
      default:
        return const SizedBox();
    }
  }

  // ---------------------------------------------------------------------------
  // Step 1: Router Connection & Auth (Manual or Auto-Discovery)
  // ---------------------------------------------------------------------------
  Widget _buildStep1Connection() {
    return Form(
      key: _connectionFormKey,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _buildCardHeader(
            icon: Icons.cell_tower,
            title: '1. اختيار الراوتر والتحقق من الاتصال',
            subtitle: 'اختر الراوتر المرتبط بحسابك أو ابحث عنه تلقائياً في الشبكة للتحقق من الاتصال والمصادقة.',
          ),
          const SizedBox(height: 16),

          // Mode Selector Tabs (Account vs Discovery vs Manual)
          Container(
            padding: const EdgeInsets.all(4),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: context.borderColor),
            ),
            child: Row(
              children: [
                Expanded(
                  child: InkWell(
                    onTap: () => setState(() {
                      _hasManuallySwitchedMode = true;
                      _setupMode = 'ACCOUNT';
                    }),
                    borderRadius: BorderRadius.circular(10),
                    child: Container(
                      padding: const EdgeInsets.symmetric(vertical: 10),
                      decoration: BoxDecoration(
                        color: _setupMode == 'ACCOUNT' ? AppTheme.primary : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            Icons.dns_outlined,
                            size: 16,
                            color: _setupMode == 'ACCOUNT' ? Colors.white : context.textSecondary,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            'راوترات الحساب',
                            style: TextStyle(
                              color: _setupMode == 'ACCOUNT' ? Colors.white : context.textPrimary,
                              fontWeight: _setupMode == 'ACCOUNT' ? FontWeight.bold : FontWeight.normal,
                              fontSize: 11,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
                Expanded(
                  child: InkWell(
                    onTap: () => setState(() {
                      _hasManuallySwitchedMode = true;
                      _setupMode = 'DISCOVERY';
                    }),
                    borderRadius: BorderRadius.circular(10),
                    child: Container(
                      padding: const EdgeInsets.symmetric(vertical: 10),
                      decoration: BoxDecoration(
                        color: _setupMode == 'DISCOVERY' ? AppTheme.primary : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            Icons.radar,
                            size: 16,
                            color: _setupMode == 'DISCOVERY' ? Colors.white : context.textSecondary,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            'البحث التلقائي',
                            style: TextStyle(
                              color: _setupMode == 'DISCOVERY' ? Colors.white : context.textPrimary,
                              fontWeight: _setupMode == 'DISCOVERY' ? FontWeight.bold : FontWeight.normal,
                              fontSize: 11,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
                Expanded(
                  child: InkWell(
                    onTap: () => setState(() {
                      _hasManuallySwitchedMode = true;
                      _setupMode = 'MANUAL';
                    }),
                    borderRadius: BorderRadius.circular(10),
                    child: Container(
                      padding: const EdgeInsets.symmetric(vertical: 10),
                      decoration: BoxDecoration(
                        color: _setupMode == 'MANUAL' ? AppTheme.primary : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            Icons.tune,
                            size: 16,
                            color: _setupMode == 'MANUAL' ? Colors.white : context.textSecondary,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            'إدخال يدوي',
                            style: TextStyle(
                              color: _setupMode == 'MANUAL' ? Colors.white : context.textPrimary,
                              fontWeight: _setupMode == 'MANUAL' ? FontWeight.bold : FontWeight.normal,
                              fontSize: 11,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 18),

          // Render active mode
          if (_setupMode == 'ACCOUNT')
            _buildAccountRoutersSection()
          else if (_setupMode == 'DISCOVERY')
            _buildDiscoveryModeSection()
          else
            _buildManualModeSection(),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Option 1: Account Registered Routers Section
  // ---------------------------------------------------------------------------
  Widget _buildAccountRoutersSection() {
    final routersAsync = ref.watch(routersProvider);

    return routersAsync.when(
      loading: () => const Center(
        child: Padding(
          padding: EdgeInsets.all(32),
          child: Column(
            children: [
              CircularProgressIndicator(color: AppTheme.primary),
              SizedBox(height: 12),
              Text('جارِ جلب راوترات الحساب...'),
            ],
          ),
        ),
      ),
      error: (err, _) => Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: Colors.red.withValues(alpha: 0.1),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.redAccent),
        ),
        child: Column(
          children: [
            const Icon(Icons.error_outline, color: Colors.redAccent, size: 28),
            const SizedBox(height: 8),
            Text(
              'تعذر جلب قائمة الراوترات المرتبطة بحسابك:\n$err',
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 12),
            ),
            const SizedBox(height: 10),
            ElevatedButton.icon(
              onPressed: () => ref.refresh(routersProvider),
              icon: const Icon(Icons.refresh, size: 16),
              label: const Text('إعادة المحاولة'),
            ),
          ],
        ),
      ),
      data: (routers) {
        if (routers.isEmpty) {
          return Container(
            padding: const EdgeInsets.all(20),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              children: [
                const Icon(Icons.router_outlined, size: 40, color: Colors.grey),
                const SizedBox(height: 12),
                Text(
                  'لا توجد أجهزة راوتر مسجلة في حسابك حالياً',
                  style: TextStyle(
                    color: context.textPrimary,
                    fontWeight: FontWeight.bold,
                    fontSize: 13,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  'يمكنك البحث التلقائي عن الراوتر عبر الشبكة المحلية أو إدخال بيانات الربط يدوياً.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: context.textSecondary, fontSize: 11),
                ),
                const SizedBox(height: 16),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    OutlinedButton.icon(
                      onPressed: () => setState(() => _setupMode = 'DISCOVERY'),
                      icon: const Icon(Icons.radar, size: 16),
                      label: const Text('البحث في الشبكة'),
                    ),
                    const SizedBox(width: 10),
                    ElevatedButton.icon(
                      onPressed: () => setState(() => _setupMode = 'MANUAL'),
                      icon: const Icon(Icons.add, size: 16),
                      label: const Text('إدخال يدوي'),
                    ),
                  ],
                ),
              ],
            ),
          );
        }

        RouterDeviceModel? selectedRouter;
        if (_selectedDeviceId != null) {
          for (final r in routers) {
            if (r.id == _selectedDeviceId) {
              selectedRouter = r;
              break;
            }
          }
        }

        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'اختر الراوتر المراد برمجته (${routers.length}):',
              style: TextStyle(
                color: context.textPrimary,
                fontWeight: FontWeight.bold,
                fontSize: 13,
              ),
            ),
            const SizedBox(height: 8),

            ...routers.map((r) {
              final isSelected = _selectedDeviceId == r.id;
              final isConnected = r.status.toLowerCase() == 'connected' || r.status.toLowerCase() == 'online';

              return Container(
                margin: const EdgeInsets.only(bottom: 8),
                decoration: BoxDecoration(
                  color: isSelected
                      ? AppTheme.primary.withValues(alpha: 0.1)
                      : context.bgCard,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: isSelected ? AppTheme.primary : context.borderColor,
                    width: isSelected ? 1.5 : 1,
                  ),
                ),
                child: ListTile(
                  contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
                  onTap: () => _selectAccountRouter(r),
                  leading: CircleAvatar(
                    radius: 18,
                    backgroundColor: isSelected
                        ? AppTheme.primary
                        : (isConnected ? Colors.green.withValues(alpha: 0.15) : Colors.grey.withValues(alpha: 0.15)),
                    child: Icon(
                      Icons.router,
                      color: isSelected ? Colors.white : (isConnected ? Colors.green : Colors.grey),
                      size: 20,
                    ),
                  ),
                  title: Row(
                    children: [
                      Expanded(
                        child: Text(
                          r.name,
                          style: TextStyle(
                            color: context.textPrimary,
                            fontWeight: FontWeight.bold,
                            fontSize: 13,
                          ),
                        ),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        decoration: BoxDecoration(
                          color: isConnected
                              ? Colors.green.withValues(alpha: 0.15)
                              : Colors.grey.withValues(alpha: 0.15),
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text(
                          isConnected ? 'متصل' : 'غير متصل',
                          style: TextStyle(
                            fontSize: 10,
                            color: isConnected ? Colors.green : Colors.grey,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                    ],
                  ),
                  subtitle: Text(
                    '${r.host}:${r.apiPort} • RouterOS ${r.rosVersion}',
                    style: TextStyle(color: context.textSecondary, fontSize: 11),
                  ),
                  trailing: Icon(
                    isSelected ? Icons.radio_button_checked : Icons.radio_button_off,
                    color: isSelected ? AppTheme.primary : Colors.grey,
                    size: 20,
                  ),
                ),
              );
            }),

            const SizedBox(height: 16),

            // Connection Test & Verification Box for the selected router
            if (selectedRouter != null) ...[
              Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: context.bgCard,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: context.borderColor),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Icon(Icons.verified_user_outlined, size: 18, color: AppTheme.primary),
                        const SizedBox(width: 8),
                        Text(
                          'التحقق من الاتصال بالراوتر: [${selectedRouter.name}]',
                          style: TextStyle(
                            color: context.textPrimary,
                            fontWeight: FontWeight.bold,
                            fontSize: 12,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    Text(
                      'يجب اختبار الاتصال والمصادقة للتحقق من صلاحية الوصول وإصدار RouterOS قبل الانتقال لمرحلة استكشاف الشبكة.',
                      style: TextStyle(color: context.textSecondary, fontSize: 11),
                    ),
                    const SizedBox(height: 12),
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        onPressed: _isTesting ? null : _handleTestConnection,
                        style: OutlinedButton.styleFrom(
                          side: const BorderSide(color: AppTheme.primary),
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                        ),
                        icon: _isTesting
                            ? const SizedBox(
                                width: 16,
                                height: 16,
                                child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.primary),
                              )
                            : const Icon(Icons.network_check, color: AppTheme.primary, size: 18),
                        label: Text(
                          _isTesting ? 'جارِ فحص الاتصال واكتشاف القدرات...' : 'اختبار الاتصال والمصادقة الآن',
                          style: const TextStyle(color: AppTheme.primary, fontWeight: FontWeight.bold, fontSize: 12),
                        ),
                      ),
                    ),
                  ],
                ),
              ),

              // Diagnostics Result Banner
              if (_testResult != null) ...[
                const SizedBox(height: 12),
                _buildResultBanner(
                  isSuccess: _testSuccess == true,
                  title: _testSuccess == true ? 'تم الاتصال والمصادقة بنجاح' : 'فشل الاتصال بالراوتر',
                  message: _testResult!,
                  latencyMs: _latencyMs,
                  metrics: _routerMetrics,
                ),
              ],
              _buildServerSaveErrorBanner(),
            ],
          ],
        );
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Option 2: Automatic Network Discovery Mode Section
  // ---------------------------------------------------------------------------
  Widget _buildDiscoveryModeSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // Action Bar for Discovery
        if (!_isScanningNetwork) ...[
          SizedBox(
            width: double.infinity,
            height: 48,
            child: ElevatedButton.icon(
              onPressed: _startNetworkDiscovery,
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              icon: const Icon(Icons.radar, color: Colors.white),
              label: Text(
                _scanHasRun ? 'إعادة البحث عن راوترات MikroTik' : 'البحث عن راوترات MikroTik على الشبكة',
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 13),
              ),
            ),
          ),
        ] else ...[
          // Scanning progress card
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: AppTheme.primary),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Row(
                      children: [
                        const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.primary),
                        ),
                        const SizedBox(width: 10),
                        Text(
                          'جارِ مسح الشبكة المحلية...',
                          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
                        ),
                      ],
                    ),
                    TextButton.icon(
                      onPressed: _stopNetworkDiscovery,
                      icon: const Icon(Icons.stop, size: 16, color: Colors.red),
                      label: const Text('إيقاف', style: TextStyle(color: Colors.red, fontSize: 12)),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: LinearProgressIndicator(
                    value: _scanProgress.clamp(0.0, 1.0),
                    backgroundColor: Colors.grey.withValues(alpha: 0.2),
                    color: AppTheme.primary,
                    minHeight: 6,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  _scanStatusMessage,
                  style: TextStyle(color: context.textSecondary, fontSize: 11),
                ),
              ],
            ),
          ),
        ],

        const SizedBox(height: 16),

        // Discovered Devices List
        if (_discoveredRouters.isNotEmpty) ...[
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'الراوترات المكتشفة (${_discoveredRouters.length}):',
                style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
              ),
              if (!_isScanningNetwork)
                TextButton.icon(
                  onPressed: _startNetworkDiscovery,
                  icon: const Icon(Icons.refresh, size: 16),
                  label: const Text('تحديث القائمة', style: TextStyle(fontSize: 12)),
                ),
            ],
          ),
          const SizedBox(height: 10),
          ..._discoveredRouters.map((router) => _buildDiscoveredRouterCard(router)),
        ] else if (_scanHasRun && !_isScanningNetwork) ...[
          // Empty State with troubleshooting advice
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: Colors.amber.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: Colors.amber.shade400.withValues(alpha: 0.5)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(Icons.search_off, color: Colors.amber.shade700, size: 24),
                    const SizedBox(width: 8),
                    Text(
                      'لم يتم العثور على أجهزة MikroTik على الشبكة',
                      style: TextStyle(color: Colors.amber.shade900, fontWeight: FontWeight.bold, fontSize: 13),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Text(
                  'لم تتمكن عملية البحث من اكتشاف أي راوتر يستجيب لبروتوكول MNDP أو منافذ RouterOS على الشبكة الحالية.\n'
                  'خطوات مقترحة:\n'
                  '• تأكد من اتصال جهازك بنفس شبكة Wi-Fi المتصل بها الراوتر.\n'
                  '• تأكد من تفعيل خدمة Neighbor Discovery أو منفذ API (8728) في الراوتر.\n'
                  '• إذا كان الراوتر على عنوان IP مخصص أو شبكة أخرى، استخدم الإضافة اليدوية.',
                  style: TextStyle(color: context.textPrimary, fontSize: 11, height: 1.5),
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    OutlinedButton.icon(
                      onPressed: _startNetworkDiscovery,
                      icon: const Icon(Icons.refresh, size: 16),
                      label: const Text('إعادة البحث'),
                    ),
                    const SizedBox(width: 10),
                    ElevatedButton.icon(
                      onPressed: () => setState(() => _setupMode = 'MANUAL'),
                      style: ElevatedButton.styleFrom(backgroundColor: AppTheme.primary),
                      icon: const Icon(Icons.tune, size: 16, color: Colors.white),
                      label: const Text('الانتقال للإضافة اليدوية', style: TextStyle(color: Colors.white)),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ] else if (!_scanHasRun && !_isScanningNetwork) ...[
          // Initial prompt card
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: context.borderColor),
            ),
            child: Row(
              children: [
                CircleAvatar(
                  radius: 20,
                  backgroundColor: AppTheme.primary.withValues(alpha: 0.12),
                  child: const Icon(Icons.wifi_find, color: AppTheme.primary),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'اكتشاف سريع وتلقائي',
                        style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'اضغط على زر البحث أعلاه لمسح الشبكة واكتشاف هوية ومنافذ راوترات MikroTik تلقائيًا.',
                        style: TextStyle(color: context.textSecondary, fontSize: 11, height: 1.3),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildDiscoveredRouterCard(DiscoveredRouterModel router) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: context.borderColor),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              CircleAvatar(
                radius: 20,
                backgroundColor: AppTheme.primary.withValues(alpha: 0.15),
                child: const Icon(Icons.router, color: AppTheme.primary, size: 22),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            router.identity,
                            style: TextStyle(
                              color: context.textPrimary,
                              fontWeight: FontWeight.bold,
                              fontSize: 14,
                            ),
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: Colors.green.withValues(alpha: 0.15),
                            borderRadius: BorderRadius.circular(6),
                          ),
                          child: const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(Icons.circle, color: Colors.green, size: 8),
                              SizedBox(width: 4),
                              Text(
                                'متاح على الشبكة',
                                style: TextStyle(color: Colors.green, fontSize: 10, fontWeight: FontWeight.bold),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'عنوان IP: ${router.ip}',
                      style: const TextStyle(
                        color: AppTheme.primary,
                        fontWeight: FontWeight.bold,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Divider(height: 1, color: context.borderColor),
          const SizedBox(height: 10),

          // Metadata Chips: Model, ROS Version, MAC, Open Ports, Discovery Method
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              if (router.model != null)
                _buildInfoBadge(Icons.memory, 'الموديل: ${router.model}'),
              _buildInfoBadge(
                Icons.system_update_alt,
                'RouterOS: ${router.version ?? router.rosVersion}',
              ),
              if (router.macAddress != null)
                _buildInfoBadge(Icons.fingerprint, 'MAC: ${router.macAddress}'),
              if (router.openPorts.isNotEmpty)
                _buildInfoBadge(
                  Icons.numbers,
                  'المنافذ المفتوحة: ${router.openPorts.join(', ')}',
                  color: Colors.blueGrey,
                ),
              _buildInfoBadge(
                Icons.travel_explore,
                router.discoveryMethod == 'MNDP' ? 'بروتوكول MNDP' : 'فحص المنافذ',
                color: AppTheme.primary,
              ),
            ],
          ),

          const SizedBox(height: 14),

          // Selection button
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              onPressed: () => _selectDiscoveredRouter(router),
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                padding: const EdgeInsets.symmetric(vertical: 10),
              ),
              icon: const Icon(Icons.check_circle_outline, color: Colors.white, size: 18),
              label: const Text(
                'اختيار هذا الراوتر وإضافته',
                style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 12),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildInfoBadge(IconData icon, String text, {Color? color}) {
    final c = color ?? context.textSecondary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: context.bgScaffold,
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: context.borderColor),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 12, color: c),
          const SizedBox(width: 4),
          Text(text, style: TextStyle(color: context.textPrimary, fontSize: 10)),
        ],
      ),
    );
  }

  Widget _buildDeviceTargetModeBanner() {
    final existingRouters = ref.watch(routersProvider).asData?.value ?? [];
    if (existingRouters.isEmpty) return const SizedBox.shrink();

    final boundRouter = _selectedDeviceId != null
        ? existingRouters.where((r) => r.id == _selectedDeviceId).firstOrNull
        : null;

    final isUpdatingExisting = boundRouter != null;
    final bannerColor = isUpdatingExisting ? Colors.amber : AppTheme.primary;

    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: bannerColor.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: bannerColor.withValues(alpha: 0.45)),
      ),
      child: Row(
        children: [
          Icon(
            isUpdatingExisting ? Icons.edit_outlined : Icons.add_circle_outline,
            color: isUpdatingExisting ? Colors.amber.shade800 : AppTheme.primary,
            size: 18,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              isUpdatingExisting
                  ? 'سيتم تحديث الراوتر المحفوظ [${boundRouter.name}] (${boundRouter.host})'
                  : 'سيتم إضافة هذا الجهاز كراوتر جديد منفصل في الحساب',
              style: TextStyle(
                color: context.textPrimary,
                fontSize: 11,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          const SizedBox(width: 8),
          if (isUpdatingExisting)
            TextButton(
              onPressed: _startNewRouterDraft,
              style: TextButton.styleFrom(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                minimumSize: Size.zero,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text(
                'إضافة كراوتر جديد منفصل',
                style: TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
              ),
            )
          else
            PopupMenuButton<RouterDeviceModel>(
              tooltip: 'تحديث راوتر موجود بدلاً من الإضافة',
              onSelected: _bindExistingRouter,
              itemBuilder: (_) => existingRouters
                  .map(
                    (r) => PopupMenuItem<RouterDeviceModel>(
                      value: r,
                      child: Text(
                        'تحديث: ${r.name} (${r.host})',
                        style: const TextStyle(fontSize: 12),
                      ),
                    ),
                  )
                  .toList(),
              child: const Padding(
                padding: EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                child: Text(
                  'تحديث راوتر موجود',
                  style: TextStyle(
                    color: AppTheme.primary,
                    fontSize: 11,
                    fontWeight: FontWeight.bold,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildServerSaveErrorBanner() {
    if (_saveError == null) return const SizedBox.shrink();

    final isDark = Theme.of(context).brightness == Brightness.dark;
    final titleColor = isDark ? Colors.redAccent.shade100 : Colors.red.shade800;

    return Container(
      margin: const EdgeInsets.only(top: 12),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: Colors.red.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: Colors.red.shade400),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                _saveIsNetworkError ? Icons.wifi_off_rounded : Icons.cloud_off_rounded,
                color: titleColor,
                size: 20,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  _saveIsNetworkError
                      ? 'تعذر الوصول إلى السيرفر لحفظ الراوتر'
                      : 'رفض السيرفر حفظ بيانات الراوتر',
                  style: TextStyle(
                    color: titleColor,
                    fontWeight: FontWeight.bold,
                    fontSize: 12.5,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            _saveError!,
            style: TextStyle(color: context.textPrimary, fontSize: 11.5, height: 1.4),
          ),
          if (_saveIsNetworkError) ...[
            const SizedBox(height: 6),
            Text(
              'ملاحظة: فحص الراوتر المحلي نجح، لكن يلزم وجود إنترنت على الهاتف لتسجيل الراوتر في السيرفر.',
              style: TextStyle(color: context.textSecondary, fontSize: 11, height: 1.35),
            ),
          ],
          const SizedBox(height: 10),
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              onPressed: _isSavingDevice ? null : _handleSaveNewDeviceSilently,
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
              ),
              icon: _isSavingDevice
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                    )
                  : const Icon(Icons.refresh, color: Colors.white, size: 18),
              label: Text(
                _isSavingDevice ? 'جارِ حفظ الراوتر في السيرفر...' : 'إعادة محاولة الحفظ في السيرفر',
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 12),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Option 1: Manual Mode Section (Preserves all existing inputs)
  // ---------------------------------------------------------------------------
  Widget _buildManualModeSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildDeviceTargetModeBanner(),
        if (_selectedDiscoveredRouter != null) ...[
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: AppTheme.primary.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: AppTheme.primary),
            ),
            child: Row(
              children: [
                const Icon(Icons.check_circle, color: AppTheme.primary, size: 20),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'تم جلب بيانات [${_selectedDiscoveredRouter!.identity}] (${_selectedDiscoveredRouter!.ip}) تلقائيًا. الرجاء إدخال كلمة المرور واختبار الاتصال.',
                    style: TextStyle(color: context.textPrimary, fontSize: 11, fontWeight: FontWeight.bold),
                  ),
                ),
                TextButton(
                  onPressed: () => setState(() => _selectedDiscoveredRouter = null),
                  child: const Text('مسح', style: TextStyle(fontSize: 11)),
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),
        ],

        // Router Name
        _buildTextField(
          'اسم الراوتر في النظام',
          _nameController,
          Icons.label_outline,
          validator: (v) => (v == null || v.trim().isEmpty) ? 'مطلوب' : null,
        ),
        const SizedBox(height: 14),

        // IP Host & API Port Row
        Row(
          children: [
            Expanded(
              flex: 2,
              child: _buildTextField(
                'عنوان IP أو الدومين',
                _hostController,
                Icons.dns_outlined,
                hintText: '192.168.88.1',
                validator: (v) => (v == null || v.trim().isEmpty) ? 'مطلوب' : null,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _buildTextField(
                _rosVersion == 'V7'
                    ? 'منفذ REST (الافتراضي ${_useSsl ? 443 : 80})'
                    : 'منفذ API (الافتراضي ${_useSsl ? 8729 : 8728})',
                _rosVersion == 'V7' ? _restPortController : _apiPortController,
                Icons.numbers,
                keyboardType: TextInputType.number,
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),

        // RouterOS version toggle
        Row(
          children: [
            Expanded(
              child: _buildVersionChip('V7', 'RouterOS v7 (REST/API)', Icons.speed),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _buildVersionChip('V6', 'RouterOS v6 (Socket)', Icons.cable),
            ),
          ],
        ),
        const SizedBox(height: 14),

        // Username & Password Row
        Row(
          children: [
            Expanded(
              child: _buildTextField(
                'اسم مستخدم API',
                _userController,
                Icons.person_outline,
                validator: (v) => (v == null || v.trim().isEmpty) ? 'مطلوب' : null,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _buildTextField(
                'كلمة المرور',
                _passController,
                Icons.lock_outline,
                obscureText: _obscurePassword,
                suffixIcon: IconButton(
                  icon: Icon(
                    _obscurePassword ? Icons.visibility_off : Icons.visibility,
                    size: 18,
                    color: context.textSecondary,
                  ),
                  onPressed: () => setState(() => _obscurePassword = !_obscurePassword),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),

        // SSL Toggle
        SwitchListTile(
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
            side: BorderSide(color: context.borderColor),
          ),
          tileColor: context.bgCard,
          title: Text(
            'استخدام اتصال مشفر (SSL/TLS)',
            style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
          ),
          subtitle: Text(
            'تفعيل HTTPS لمنفذ REST (443) أو API-SSL (8729)',
            style: TextStyle(color: context.textSecondary, fontSize: 11),
          ),
          value: _useSsl,
          activeThumbColor: AppTheme.primary,
          onChanged: (v) {
            setState(() {
              _useSsl = v;
              if (v) {
                if (_apiPortController.text == '8728') _apiPortController.text = '8729';
                if (_restPortController.text == '80') _restPortController.text = '443';
              } else {
                if (_apiPortController.text == '8729') _apiPortController.text = '8728';
                if (_restPortController.text == '443') _restPortController.text = '80';
              }
            });
          },
        ),
        const SizedBox(height: 18),

        // Test Button
        SizedBox(
          width: double.infinity,
          child: OutlinedButton.icon(
            onPressed: _isTesting ? null : _handleTestConnection,
            style: OutlinedButton.styleFrom(
              side: const BorderSide(color: AppTheme.primary),
              padding: const EdgeInsets.symmetric(vertical: 14),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            icon: _isTesting
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2, color: AppTheme.primary),
                  )
                : const Icon(Icons.network_check, color: AppTheme.primary),
            label: Text(
              _isTesting ? 'جارِ فحص الاتصال ومصافحة الراوتر...' : 'اختبار الاتصال المباشر والمصادقة',
              style: const TextStyle(color: AppTheme.primary, fontWeight: FontWeight.bold),
            ),
          ),
        ),

        // Diagnostics Box
        if (_testResult != null) ...[
          const SizedBox(height: 14),
          _buildResultBanner(
            isSuccess: _testSuccess == true,
            title: _testSuccess == true ? 'تم الاتصال والمصادقة بنجاح' : 'فشل فحص الاتصال',
            message: _testResult!,
            latencyMs: _latencyMs,
            metrics: _routerMetrics,
          ),
        ],

        _buildServerSaveErrorBanner(),

        // Confirmation & Save Button
        if (_testSuccess == true && _selectedDeviceId == null && _saveError == null) ...[
          const SizedBox(height: 14),
          SizedBox(
            width: double.infinity,
            height: 48,
            child: ElevatedButton.icon(
              onPressed: _isSavingDevice ? null : _handleSaveNewDeviceSilently,
              style: ElevatedButton.styleFrom(
                backgroundColor: Colors.green,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              icon: _isSavingDevice
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                    )
                  : const Icon(Icons.save, color: Colors.white),
              label: Text(
                _isSavingDevice ? 'جارِ حفظ الراوتر في النظام...' : 'تأكيد وحفظ الراوتر في النظام',
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.bold),
              ),
            ),
          ),
        ],
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // Step 2: Discovery of Interfaces & Network
  // ---------------------------------------------------------------------------
  Widget _buildStep2Discovery() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildCardHeader(
          icon: Icons.hub_outlined,
          title: '2. فحص المنافذ واستكشاف الراوتر',
          subtitle: 'قراءة المنافذ الفيزيائية الحية وحالة التوصيل والجسور وعناوين IP القائمة.',
        ),
        const SizedBox(height: 14),

        if (_isDiscovering) ...[
          const Center(
            child: Padding(
              padding: EdgeInsets.all(32),
              child: Column(
                children: [
                  CircularProgressIndicator(color: AppTheme.primary),
                  SizedBox(height: 14),
                  Text('جارِ فحص منافذ الراوتر وقراءة الجسور والعناوين...'),
                ],
              ),
            ),
          ),
        ] else if (_discoveryError != null) ...[
          _buildResultBanner(
            isSuccess: false,
            title: 'تعذر استكشاف الراوتر',
            message: _discoveryError!,
          ),
          const SizedBox(height: 12),
          Center(
            child: ElevatedButton.icon(
              onPressed: _handleFetchDiscovery,
              icon: const Icon(Icons.refresh),
              label: const Text('إعادة المحاولة'),
            ),
          ),
        ] else if (_discovery != null) ...[
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'المنافذ المكتشفة (${_discovery!.interfaces.length}):',
                style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
              ),
              IconButton(
                icon: const Icon(Icons.refresh, size: 20),
                tooltip: 'تحديث المنافذ',
                onPressed: _handleFetchDiscovery,
              ),
            ],
          ),
          const SizedBox(height: 8),

          // Interface list
          ListView.separated(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            itemCount: _discovery!.interfaces.length,
            separatorBuilder: (context, index) => const SizedBox(height: 8),
            itemBuilder: (context, index) {
              final iface = _discovery!.interfaces[index];
              final isRunning = iface.running;

              return Container(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                decoration: BoxDecoration(
                  color: context.bgCard,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: context.borderColor),
                ),
                child: Row(
                  children: [
                    Icon(
                      iface.type == 'wlan' ? Icons.wifi : Icons.settings_ethernet,
                      color: isRunning ? Colors.green : Colors.grey,
                      size: 22,
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Text(
                                iface.name,
                                style: TextStyle(
                                  color: context.textPrimary,
                                  fontWeight: FontWeight.bold,
                                  fontSize: 14,
                                ),
                              ),
                              const SizedBox(width: 8),
                              Container(
                                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                decoration: BoxDecoration(
                                  color: isRunning
                                      ? Colors.green.withValues(alpha: 0.15)
                                      : Colors.grey.withValues(alpha: 0.15),
                                  borderRadius: BorderRadius.circular(6),
                                ),
                                child: Text(
                                  isRunning ? 'متصل (Link Up)' : 'غير متصل (Down)',
                                  style: TextStyle(
                                    fontSize: 10,
                                    color: isRunning ? Colors.green : Colors.grey,
                                    fontWeight: FontWeight.bold,
                                  ),
                                ),
                              ),
                            ],
                          ),
                          if (iface.macAddress != null) ...[
                            const SizedBox(height: 2),
                            Text(
                              'MAC: ${iface.macAddress}',
                              style: TextStyle(color: context.textSecondary, fontSize: 11),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
          const SizedBox(height: 16),

          // Existing IPs & Hotspots info
          if (_discovery!.ipAddresses.isNotEmpty) ...[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: AppTheme.primary.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: AppTheme.primary.withValues(alpha: 0.3)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Row(
                    children: [
                      Icon(Icons.info_outline, size: 16, color: AppTheme.primary),
                      SizedBox(width: 6),
                      Text(
                        'عناوين IP والخدمات المسجلة حالياً على الراوتر:',
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.bold, color: AppTheme.primary),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Wrap(
                    spacing: 8,
                    children: _discovery!.ipAddresses.map((ip) {
                      return Chip(
                        label: Text('${ip.address} (${ip.interface})', style: const TextStyle(fontSize: 11)),
                        backgroundColor: context.bgCard,
                        side: BorderSide(color: context.borderColor),
                      );
                    }).toList(),
                  ),
                ],
              ),
            ),
          ],
        ] else ...[
          Center(
            child: ElevatedButton.icon(
              onPressed: _handleFetchDiscovery,
              icon: const Icon(Icons.search),
              label: const Text('بدء استكشاف منافذ الراوتر'),
            ),
          ),
        ],
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // Step 3: Template & WAN Mode Selection
  // ---------------------------------------------------------------------------
  Widget _buildStep3TemplatesAndWan() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildCardHeader(
          icon: Icons.dashboard_customize_outlined,
          title: '3. اختيار قالب الإعداد ونوع اتصال الإنترنت',
          subtitle: 'حدد نوعية الإعداد المناسبة للراوتر وطريقة اتصاله بمزود الخدمة (WAN).',
        ),
        const SizedBox(height: 16),

        Text(
          'اختر قالب الإعداد المناسب:',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 8),

        // Template Options
        _buildTemplateCard(
          id: 'CLEAN_SETUP',
          title: 'إعداد راوتر جديد بالكامل (Clean & Complete Setup)',
          description:
              'الموصى به لراوتر جديد: يخصص منفذ 1 للإنترنت (WAN)، ويجمع بقية المنافذ في جسر هوتسبوت موحد (10.5.50.1/24) مع خادم DHCP وصفحة الدخول.',
          badge: 'الأكثر سهولة وموصى به',
          badgeColor: Colors.green,
        ),
        const SizedBox(height: 10),
        _buildTemplateCard(
          id: 'HOTSPOT_ON_EXISTING',
          title: 'تفعيل الهوتسبوت على شبكة قائمة (Add Hotspot)',
          description:
              'يحافظ على إعدادات الإنترنت والتوجيه الحالية كما هي، ويفعل خادم الهوتسبوت على المنافذ المختارة فقط دون أي تعارض.',
          badge: 'غير هدّام',
          badgeColor: AppTheme.primary,
        ),
        const SizedBox(height: 10),
        _buildTemplateCard(
          id: 'CUSTOM',
          title: 'إعداد مخصص بالكامل (Custom Advanced)',
          description: 'تخصيص كامل لكافة إعدادات WAN، والجسور، ونطاقات DHCP، والدومين يدوياً.',
          badge: 'للمتخصصين',
          badgeColor: Colors.orange,
        ),
        const SizedBox(height: 20),

        Divider(color: context.borderColor),
        const SizedBox(height: 10),

        Text(
          'نظام الخدمة والمشتركين المطلوب (Service System):',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 8),

        _buildServiceTypeCard(
          id: 'HOTSPOT',
          title: 'نظام الهوتسبوت وباقات الكروت (Hotspot Vouchers)',
          description: 'كروت شحن مسبقة الدفع، صفحة تسجيل دخول محلية، سياسات مكافحة مشاركة الإنترنت (Anti-Tethering) وربط مباشر بمطبعة واستوديو الكروت.',
          badge: 'مدعوم بالكامل (الأكثر شيوعاً)',
          badgeColor: Colors.green,
          icon: Icons.wifi,
        ),
        const SizedBox(height: 10),
        _buildServiceTypeCard(
          id: 'PPPOE_SERVER',
          title: 'نظام البرودباند المنزلي (PPPoE Server)',
          description: 'اشتراكات شهرية مخصصة، حسابات مستقلة (يوزر وباسورد)، وتحديد السرعات والحصص عبر شاشة اشتراكات PPPoE.',
          badge: 'مدعوم بالكامل',
          badgeColor: AppTheme.primary,
          icon: Icons.vpn_key,
        ),
        const SizedBox(height: 10),
        _buildServiceTypeCard(
          id: 'USER_MANAGER',
          title: 'نظام User Manager / RADIUS',
          description: 'نظام إدارة المشتركين الخاص بـ MikroTik (يتطلب تثبيت حزمة user-manager الرسمية المتوافقة مع إصدار الراوتر).',
          badge: 'فحص التوافق',
          badgeColor: Colors.orange,
          icon: Icons.manage_accounts,
        ),
        const SizedBox(height: 20),

        Divider(color: context.borderColor),
        const SizedBox(height: 10),

        Text(
          'طريقة اتصال الإنترنت (WAN Connection Mode):',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 8),

        Row(
          children: [
            Expanded(child: _buildWanModeChip('DHCP', 'DHCP Client (تلقائي)', Icons.auto_awesome)),
            const SizedBox(width: 8),
            Expanded(child: _buildWanModeChip('PPPOE', 'PPPoE (يوزر وباسورد)', Icons.vpn_key)),
            const SizedBox(width: 8),
            Expanded(child: _buildWanModeChip('STATIC', 'Static IP (ثابت)', Icons.pin)),
          ],
        ),
        const SizedBox(height: 14),

        // Extra WAN inputs if PPPOE
        if (_selectedWanMode == 'PPPOE') ...[
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              children: [
                _buildTextField('اسم مستخدم PPPoE', _pppoeUserController, Icons.person),
                const SizedBox(height: 10),
                _buildTextField('كلمة مرور PPPoE', _pppoePassController, Icons.lock),
              ],
            ),
          ),
        ],

        // Extra WAN inputs if STATIC
        if (_selectedWanMode == 'STATIC') ...[
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              children: [
                _buildTextField('عنوان IP مع القناع', _staticIpController, Icons.dns),
                const SizedBox(height: 10),
                _buildTextField('البوابة الافتراضية (Gateway)', _staticGatewayController, Icons.router),
                const SizedBox(height: 10),
                _buildTextField('خوادم DNS (مفصولة بفاصلة)', _staticDnsController, Icons.public),
              ],
            ),
          ),
        ],
        const SizedBox(height: 12),

        // NAT Checkbox
        CheckboxListTile(
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
            side: BorderSide(color: context.borderColor),
          ),
          tileColor: context.bgCard,
          title: Text(
            'تفعيل محول العناوين (NAT Masquerade)',
            style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
          ),
          subtitle: Text(
            'مطلوب لمشاركة الإنترنت من منفذ WAN إلى شبكة المشتركين',
            style: TextStyle(color: context.textSecondary, fontSize: 11),
          ),
          value: _enableNat,
          activeColor: AppTheme.primary,
          onChanged: (v) => setState(() => _enableNat = v ?? true),
        ),
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // Step 4: LAN Ports, Subnet, and Hotspot Setup
  // ---------------------------------------------------------------------------
  Widget _buildStep4LanAndHotspot() {
    final allIfaces = _discovery?.interfaces ?? const <RouterInterfaceModel>[];
    final bridgeNames = _discoverBridgeNames(_discovery);
    final directMgmtIfaces = _discoverDirectManagementInterfaces(_discovery, bridgeNames);
    final physicalIfaces = allIfaces
        .where((i) => !bridgeNames.contains(i.name))
        .map((i) => i.name)
        .toList();
    final availableIfaces = physicalIfaces.isNotEmpty
        ? physicalIfaces
        : (allIfaces.isNotEmpty
            ? allIfaces.map((i) => i.name).toList()
            : ['ether1', 'ether2', 'ether3', 'ether4', 'ether5']);
    final wanDropdownValue = availableIfaces.contains(_selectedWanInterface)
        ? _selectedWanInterface
        : null;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildCardHeader(
          icon: Icons.settings_ethernet,
          title: '4. شبكة المشتركين وخادم الهوتسبوت',
          subtitle: 'حدد منفذ الإنترنت الخارجي، ومنافذ توزيع المشتركين، وإعدادات شبكة الهوتسبوت.',
        ),
        const SizedBox(height: 16),

        // Select WAN interface
        Text(
          'منفذ دخول الإنترنت (WAN Interface):',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 6),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 14),
          decoration: BoxDecoration(
            color: context.bgCard,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: context.borderColor),
          ),
          child: DropdownButtonHideUnderline(
            child: DropdownButton<String>(
              isExpanded: true,
              value: wanDropdownValue,
              hint: const Text('اختر منفذ الإنترنت'),
              items: availableIfaces.map((name) {
                return DropdownMenuItem(
                  value: name,
                  child: Text(name, style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold)),
                );
              }).toList(),
              onChanged: (v) {
                setState(() {
                  _selectedWanInterface = v;
                  // Remove from LAN members if selected as WAN
                  if (v != null) _selectedLanInterfaces.remove(v);
                });
              },
            ),
          ),
        ),
        const SizedBox(height: 16),

        // Select LAN Member Interfaces
        Text(
          'منافذ خروج المشتركين (LAN Member Interfaces):',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 6),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: availableIfaces.map((port) {
            final isWan = port == _selectedWanInterface;
            final isMgmt = directMgmtIfaces.contains(port);
            final isSelected = _selectedLanInterfaces.contains(port);
            final chipSuffix = isWan
                ? ' (WAN)'
                : isMgmt
                    ? ' (إدارة حالية)'
                    : '';

            return FilterChip(
              label: Text('$port$chipSuffix'),
              selected: isSelected,
              selectedColor: AppTheme.primary.withValues(alpha: 0.25),
              checkmarkColor: AppTheme.primary,
              onSelected: isWan
                  ? null
                  : (selected) {
                      setState(() {
                        if (selected) {
                          _selectedLanInterfaces.add(port);
                        } else {
                          _selectedLanInterfaces.remove(port);
                        }
                      });
                    },
            );
          }).toList(),
        ),
        const SizedBox(height: 16),

        // Subnet and Gateway IP
        Row(
          children: [
            Expanded(
              child: _buildTextField(
                'عنوان بوابة الهوتسبوت',
                _gatewayIpController,
                Icons.router,
                hintText: '10.5.50.1/24',
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _buildTextField(
                'نطاق توزيع DHCP',
                _poolRangeController,
                Icons.alt_route,
                hintText: '10.5.50.10-10.5.50.254',
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),

        // Hotspot Domain and Server Name
        Row(
          children: [
            Expanded(
              child: _buildTextField(
                'دومين صفحة الدخول (DNS Name)',
                _dnsNameController,
                Icons.language,
                hintText: 'login.sudafi.net',
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _buildTextField(
                'اسم خادم الهوتسبوت',
                _serverNameController,
                Icons.tag,
                hintText: 'hs-sudafi',
              ),
            ),
          ],
        ),
        _buildSecurityPoliciesSection(),
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // Step 5: Preview & Conflict Checks
  // ---------------------------------------------------------------------------
  Widget _buildStep5PreviewAndConflicts() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildCardHeader(
          icon: Icons.preview_outlined,
          title: '5. المعاينة وفحص التعارضات والتحذيرات',
          subtitle: 'مراجعة دقيقة للتغييرات وقائمة أوامر RouterOS والتعارضات الشبكية قبل أي تعديل.',
        ),
        const SizedBox(height: 14),

        if (_isPreviewing) ...[
          const Center(
            child: Padding(
              padding: EdgeInsets.all(32),
              child: Column(
                children: [
                  CircularProgressIndicator(color: AppTheme.primary),
                  SizedBox(height: 12),
                  Text('جارِ تحليل الإعدادات وكشف التعارضات وتوليد الأوامر...'),
                ],
              ),
            ),
          ),
        ] else if (_previewError != null) ...[
          _buildResultBanner(
            isSuccess: false,
            title: 'فشل توليد المعاينة',
            message: _previewError!,
          ),
          const SizedBox(height: 14),
          Center(
            child: Wrap(
              spacing: 12,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: [
                ElevatedButton.icon(
                  onPressed: _isPreviewing ? null : _handleGeneratePreview,
                  icon: const Icon(Icons.refresh),
                  label: const Text('إعادة فحص المعاينة (مهلة 60 ثانية)'),
                ),
                if (_discovery != null && _selectedDeviceId != null)
                  OutlinedButton.icon(
                    onPressed: _isPreviewing
                        ? null
                        : () async {
                            try {
                              final service = ref.read(routerProvisioningServiceProvider);
                              await service.syncSnapshot(_selectedDeviceId!, _discovery!);
                              _handleGeneratePreview();
                            } catch (_) {
                              _handleGeneratePreview();
                            }
                          },
                    icon: const Icon(Icons.flash_on, color: AppTheme.primary, size: 16),
                    label: const Text('المعاينة السريعة من الكاش'),
                  ),
              ],
            ),
          ),
        ] else if (_preview != null) ...[
          // Conflicts Card (if any)
          if (_preview!.conflicts.isNotEmpty) ...[
            Builder(builder: (context) {
              final isDark = Theme.of(context).brightness == Brightness.dark;
              final conflictRed = isDark ? const Color(0xFFF87171) : const Color(0xFFB91C1C);
              final hasOverridableConflicts = _preview!.conflicts.any((c) => c.isOverridable);

              return Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: Colors.red.withValues(alpha: 0.08),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: conflictRed.withValues(alpha: 0.7)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(Icons.error_outline, color: conflictRed, size: 20),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            'تم اكتشاف تعارضات شبكية:',
                            style: TextStyle(color: conflictRed, fontWeight: FontWeight.bold, fontSize: 13),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    ..._preview!.conflicts.map((c) => Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '• ${c.details}',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: context.textPrimary,
                                  fontWeight: FontWeight.w600,
                                  height: 1.4,
                                ),
                              ),
                              if (c.existingValue.isNotEmpty || c.proposedValue.isNotEmpty) ...[
                                const SizedBox(height: 3),
                                Text(
                                  'الحالية: ${c.existingValue}  |  المطلوب: ${c.proposedValue}',
                                  style: TextStyle(fontSize: 10.5, color: context.textSecondary, height: 1.35),
                                ),
                              ],
                              if (c.resolutionOptions.isNotEmpty) ...[
                                const SizedBox(height: 8),
                                Text(
                                  'اختر مسار الإدارة المعتمد لإعادة الفحص:',
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.bold,
                                    color: context.textPrimary,
                                  ),
                                ),
                                const SizedBox(height: 6),
                                Wrap(
                                  spacing: 8,
                                  runSpacing: 6,
                                  children: c.resolutionOptions.map((opt) {
                                    return OutlinedButton.icon(
                                      onPressed: _isPreviewing
                                          ? null
                                          : () {
                                              setState(() {
                                                if (opt.type == 'SELECT_HOST' && (opt.host ?? '').isNotEmpty) {
                                                  _confirmedManagementHost = opt.host;
                                                  _confirmedManagementInterface = null;
                                                } else if ((opt.interfaceName ?? '').isNotEmpty) {
                                                  _confirmedManagementInterface = opt.interfaceName;
                                                  _confirmedManagementHost = null;
                                                }
                                              });
                                              _handleGeneratePreview();
                                            },
                                      style: OutlinedButton.styleFrom(
                                        foregroundColor: AppTheme.primary,
                                        backgroundColor: context.bgCard,
                                        side: BorderSide(color: AppTheme.primary.withValues(alpha: 0.6)),
                                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                                      ),
                                      icon: Icon(
                                        opt.type == 'SELECT_HOST' ? Icons.router_outlined : Icons.settings_ethernet,
                                        size: 15,
                                      ),
                                      label: Text(
                                        opt.label,
                                        style: const TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
                                      ),
                                    );
                                  }).toList(),
                                ),
                              ],
                            ],
                          ),
                        )),
                    if (hasOverridableConflicts) ...[
                      const SizedBox(height: 6),
                      SwitchListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(
                          'الموافقة على تجاوز وتكييف هذه التعارضات تلقائياً',
                          style: TextStyle(fontSize: 12, fontWeight: FontWeight.bold, color: context.textPrimary),
                        ),
                        value: _allowOverwrite,
                        activeThumbColor: conflictRed,
                        onChanged: (v) => setState(() => _allowOverwrite = v),
                      ),
                    ] else ...[
                      const SizedBox(height: 4),
                      Text(
                        _preview!.conflicts.any((c) => c.resolutionOptions.isNotEmpty)
                            ? 'تعارض حرج لحماية الراوتر من الانقطاع — لا يمكن تجاوزه تلقائياً ويجب حله أعلاه أو بتعديل المنافذ.'
                            : 'تعارض حرج لحماية الراوتر من الانقطاع — لا يمكن تجاوزه تلقائياً ويجب حله بتعديل المنافذ في الخطوة السابقة.',
                        style: TextStyle(fontSize: 10.5, color: conflictRed, fontWeight: FontWeight.w600),
                      ),
                    ],
                  ],
                ),
              );
            }),
            const SizedBox(height: 14),
          ],

          // Show failure banner only when preview actually failed to produce steps/commands (or blocked with no conflict details)
          if (_preview!.plannedSteps.isEmpty || _preview!.generatedCommands.isEmpty) ...[
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: Colors.red.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: Colors.redAccent, width: 1.5),
              ),
              child: const Row(
                children: [
                  Icon(Icons.error_outline, color: Colors.redAccent, size: 24),
                  SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'تعذر قراءة إعدادات الراوتر أو توليد الأوامر - لا يمكن المتابعة',
                      style: TextStyle(
                        color: Colors.redAccent,
                        fontWeight: FontWeight.bold,
                        fontSize: 13,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
          ] else if (!_preview!.canProceed && _preview!.conflicts.isEmpty) ...[
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: Colors.red.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: Colors.redAccent, width: 1.5),
              ),
              child: const Row(
                children: [
                  Icon(Icons.error_outline, color: Colors.redAccent, size: 24),
                  SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'لا يمكن المتابعة لتطبيق الإعداد في الحالة الحالية للراوتر',
                      style: TextStyle(
                        color: Colors.redAccent,
                        fontWeight: FontWeight.bold,
                        fontSize: 13,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
          ],

          // Clean Setup In-use confirmation Checkbox
          Builder(builder: (context) {
            final isProgrammedRouter = (_discovery?.bridges.isNotEmpty ?? false) ||
                (_discovery?.hotspotServers.isNotEmpty ?? false) ||
                (_discovery?.ipAddresses.length ?? 0) > 1;
            final needsConfirmation = _preview!.requiresCleanConfirmation ||
                (_selectedTemplate == 'CLEAN_SETUP' && isProgrammedRouter);

            if (!needsConfirmation) return const SizedBox.shrink();

            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: _cleanSetupConfirmed
                        ? Colors.green.withValues(alpha: 0.1)
                        : Colors.orange.withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(
                      color: _cleanSetupConfirmed ? Colors.green : Colors.orangeAccent,
                      width: 1.5,
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Row(
                        children: [
                          Icon(Icons.warning_amber_rounded, color: Colors.orangeAccent, size: 20),
                          SizedBox(width: 8),
                          Text(
                            'تأكيد إعداد الراوتر النشط (Clean Setup Required):',
                            style: TextStyle(color: Colors.orangeAccent, fontWeight: FontWeight.bold, fontSize: 13),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Text(
                        'الراوتر يحتوي على إعدادات سابقة قيد الاستخدام. اختيار Clean Setup سيقوم بإعادة تشكيل البنية التحتية لشبكة المشتركين.',
                        style: TextStyle(color: context.textSecondary, fontSize: 11),
                      ),
                      const SizedBox(height: 10),
                      InkWell(
                        onTap: () => setState(() => _cleanSetupConfirmed = !_cleanSetupConfirmed),
                        borderRadius: BorderRadius.circular(8),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 4),
                          child: Row(
                            children: [
                              Checkbox(
                                value: _cleanSetupConfirmed,
                                activeColor: AppTheme.primary,
                                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                onChanged: (v) => setState(() => _cleanSetupConfirmed = v ?? false),
                              ),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Text(
                                  'أوافق على مسح إعدادات الراوتر الحالي وتطبيق إعداد جديد (Clean Setup)',
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.bold,
                                    color: context.textPrimary,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),
              ],
            );
          }),

          // EXPLICIT internet test destination (optional, never defaulted) —
          // the only evidence used to prove internet availability.
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Row(
                  children: [
                    Icon(Icons.public, color: AppTheme.primary, size: 20),
                    SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'وجهة اختبار الإنترنت (اختياري):',
                        style: TextStyle(color: AppTheme.primary, fontWeight: FontWeight.bold, fontSize: 13),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  'إثبات وصول الإنترنت بعد البرمجة يتطلب وجهة اختبار خارجية صريحة (IPv4 عام) تُفحص من الراوتر. بلا قيمة افتراضية: بدونها يبقى إثبات الإنترنت UNKNOWN ولا يُعلن النجاح الكامل لخطط الاتصال.',
                  style: TextStyle(color: context.textSecondary, fontSize: 11),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _internetProbeController,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(
                    labelText: 'عنوان IPv4 عام لفحص الإنترنت',
                    hintText: 'اتركه فارغاً إذا كنت لا تملك وجهة اختبار',
                    helperMaxLines: 3,
                    helperText: 'العناوين الخاصة/الحلقة المحلية مرفوضة كدليل على الوصول للإنترنت.',
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),

          // Security Policies Report Card
          if (_preview!.securityPoliciesReport.isNotEmpty)
            _buildSecurityPoliciesReportCard(_preview!.securityPoliciesReport),

          // Planned Steps Overview
          Text(
            'مراحل التنفيذ المخططة (${_preview!.plannedSteps.length}):',
            style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
          ),
          const SizedBox(height: 8),

          ..._preview!.plannedSteps.map((step) => Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: context.bgCard,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: context.borderColor),
                ),
                child: Row(
                  children: [
                    const Icon(Icons.arrow_left, color: AppTheme.primary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(step.title, style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13)),
                          const SizedBox(height: 2),
                          Text(step.description, style: TextStyle(color: context.textSecondary, fontSize: 11)),
                        ],
                      ),
                    ),
                  ],
                ),
              )),
          const SizedBox(height: 14),

          // RouterOS Generated Commands preview (collapsible)
          Theme(
            data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
            child: ExpansionTile(
              tilePadding: EdgeInsets.zero,
              title: Text(
                'عرض أوامر RouterOS الفعلية (${_preview!.generatedCommands.length})',
                style: const TextStyle(color: AppTheme.primary, fontSize: 12, fontWeight: FontWeight.bold),
              ),
              children: [
                Container(
                  width: double.infinity,
                  decoration: BoxDecoration(
                    color: const Color(0xFF0F172A),
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: const Color(0xFF334155)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                        decoration: const BoxDecoration(
                          color: Color(0xFF1E293B),
                          borderRadius: BorderRadius.vertical(top: Radius.circular(9)),
                        ),
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            const Text(
                              'RouterOS Script',
                              style: TextStyle(
                                color: Color(0xFF94A3B8),
                                fontFamily: 'monospace',
                                fontSize: 10.5,
                                fontWeight: FontWeight.bold,
                              ),
                            ),
                            InkWell(
                              onTap: () async {
                                final messenger = ScaffoldMessenger.of(context);
                                final fullScript = _preview!.generatedCommands
                                    .map((c) => c.command)
                                    .join('\n');
                                await Clipboard.setData(ClipboardData(text: fullScript));
                                if (!mounted) return;
                                messenger.showSnackBar(
                                  const SnackBar(
                                    content: Text('تم نسخ أوامر RouterOS بنجاح'),
                                    duration: Duration(seconds: 2),
                                  ),
                                );
                              },
                              borderRadius: BorderRadius.circular(6),
                              child: const Padding(
                                padding: EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(Icons.copy_rounded, size: 13, color: Color(0xFF34D399)),
                                    SizedBox(width: 4),
                                    Text(
                                      'نسخ',
                                      style: TextStyle(
                                        color: Color(0xFF34D399),
                                        fontSize: 11,
                                        fontWeight: FontWeight.bold,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                      Directionality(
                        textDirection: TextDirection.ltr,
                        child: SingleChildScrollView(
                          scrollDirection: Axis.horizontal,
                          padding: const EdgeInsets.all(12),
                          child: SelectableText(
                            _preview!.generatedCommands.map((c) => c.command).join('\n'),
                            style: const TextStyle(
                              color: Color(0xFF34D399),
                              fontFamily: 'monospace',
                              fontSize: 11.5,
                              height: 1.5,
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ] else ...[
          Center(
            child: ElevatedButton.icon(
              onPressed: _handleGeneratePreview,
              icon: const Icon(Icons.preview),
              label: const Text('توليد فحص المعاينة الآن'),
            ),
          ),
        ],
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // Step 6: Execution & Diagnostics
  // ---------------------------------------------------------------------------
  Widget _buildStep6ExecutionAndVerification() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildCardHeader(
          icon: Icons.rocket_launch_outlined,
          title: '6. تنفيذ البرمجة والتشخيص المباشر',
          subtitle: 'تطبيق الأوامر تسلسلياً مع أخذ نسخة احتياطية فورية وفحص شامل لجاهزية الإنترنت والهوتسبوت.',
        ),
        const SizedBox(height: 16),

        if (_isApplying) ...[
          Center(
            child: Container(
              padding: const EdgeInsets.all(24),
              decoration: BoxDecoration(
                color: context.bgCard,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: AppTheme.primary),
              ),
              child: const Column(
                children: [
                  CircularProgressIndicator(color: AppTheme.primary),
                  SizedBox(height: 16),
                  Text(
                    'جارِ تطبيق الإعدادات على راوتر MikroTik...',
                    style: TextStyle(fontWeight: FontWeight.bold, fontSize: 14),
                  ),
                  SizedBox(height: 8),
                  Text(
                    'يتم أخذ نسخة احتياطية، وإنشاء الجسر، وضبط الإنترنت وخادم الهوتسبوت وفحص الاتصال.',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 11, color: Colors.grey),
                  ),
                ],
              ),
            ),
          ),
        ] else if (_applyError != null) ...[
          _buildResultBanner(
            isSuccess: false,
            title: 'فشل تنفيذ برمجة الراوتر',
            message: _applyError!,
          ),
          const SizedBox(height: 16),
          Center(
            child: ElevatedButton.icon(
              onPressed: _handleApplyProvisioning,
              icon: const Icon(Icons.replay),
              label: const Text('إعادة المحاولة بحذر'),
            ),
          ),
        ] else if (_applyResult != null) ...[
          _buildProvisionResultDetails(_applyResult!),
        ] else ...[
          // Pre-apply summary confirmation card
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Row(
                  children: [
                    Icon(Icons.shield_outlined, color: Colors.green),
                    SizedBox(width: 8),
                    Text(
                      'إجراءات السلامة المفعلة تلقائياً:',
                      style: TextStyle(fontWeight: FontWeight.bold, fontSize: 13),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                const Text('• سيتم إنشاء نسخة احتياطية (Backup) في ذاكرة الراوتر قبل البدء مباشرة.', style: TextStyle(fontSize: 11)),
                const SizedBox(height: 4),
                const Text('• سيتم فحص الإنترنت وخادم الهوتسبوت بعد التطبيق للتحقق من الجاهزية.', style: TextStyle(fontSize: 11)),
                const SizedBox(height: 4),
                const Text('• يتم حفظ بروفايل الهوتسبوت في حسابك لتتمكن من طباعة الكروت فوراً.', style: TextStyle(fontSize: 11)),
                const SizedBox(height: 20),

                SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: ElevatedButton.icon(
                    onPressed: _confirmAndApply,
                    style: ElevatedButton.styleFrom(
                      backgroundColor: Colors.green.shade700,
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                    icon: const Icon(Icons.play_arrow, color: Colors.white),
                    label: const Text(
                      'تأكيد وبدء برمجة الراوتر الآن',
                      style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 14),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }

  /// A failure raised by the verification stage (commands were executed but
  /// the live-state proof failed / was incomplete) is NOT a RouterOS command
  /// failure — the result banner must say so instead of a generic
  /// "provisioning failed" message.
  static bool _isVerificationStageFailure(String? stage) =>
      stage == 'VERIFICATION' || stage == 'ROUTER_VERIFICATION';

  /// Failure text for the result banner: the specific `failureReason` never
  /// hides the richer `diagnosticsMessage` — when both exist and differ, the
  /// diagnostics (which name the exact blocking checks) are appended instead
  /// of being dropped.
  static String _provisionFailureMessage(ProvisionApplyResult res) {
    final reason = res.failureReason?.trim() ?? '';
    final diag = res.verification.diagnosticsMessage.trim();
    if (reason.isEmpty) {
      return diag.isEmpty ? 'تعذر التحقق من إعدادات الراوتر بعد البرمجة.' : diag;
    }
    if (diag.isEmpty || reason == diag || reason.contains(diag)) return reason;
    return '$reason\n$diag';
  }

  Widget _buildProvisionResultDetails(ProvisionApplyResult res) {
    final verif = res.verification;
    final isSuccess = res.success;
    // Partial = commands ran but the live-state verification did not fully
    // match the signed plan. It is shown as a warning, never as success.
    final isPartial = !isSuccess && verif.overallStatus == 'PARTIALLY_VERIFIED';

    // ---- Tri-state derivation from the per-setting live checks ----
    List<ProvisionCheckModel> checksWhere(bool Function(ProvisionCheckModel) test) =>
        verif.checks.where(test).toList();

    String groupState(List<ProvisionCheckModel> matching) {
      if (matching.isEmpty) return 'UNKNOWN';
      if (matching.every((c) => c.isVerified)) return 'VERIFIED';
      if (matching.any((c) => c.isFailed)) return 'FAILED';
      return 'UNKNOWN';
    }

    String? bridgeName;
    for (final c in verif.checks) {
      if (c.key.startsWith('BRIDGE:')) {
        bridgeName = c.key.substring('BRIDGE:'.length);
        break;
      }
    }

    final wanChecks = checksWhere((c) =>
        c.key.startsWith('DHCP_CLIENT:') ||
        c.key.startsWith('PPPOE_CLIENT:') ||
        (c.key.startsWith('IP_ADDRESS:') &&
            c.key.substring('IP_ADDRESS:'.length) != bridgeName));
    final routeChecks = checksWhere((c) => c.key == 'DEFAULT_ROUTE');
    final hsChecks = checksWhere((c) => c.key.startsWith('HOTSPOT_'));
    final secChecks = checksWhere((c) =>
        c.key.startsWith('NAT:') ||
        c.key.startsWith('MANGLE:') ||
        c.key.startsWith('FILTER:'));

    final pingState = verif.pingStatus;
    final wanState = groupState(wanChecks);
    final routeState = groupState(routeChecks);
    final hsState = groupState(hsChecks);
    final secState = groupState(secChecks);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildResultBanner(
          isSuccess: isSuccess,
          isWarning: isPartial,
          title: isSuccess
              ? 'تمت برمجة الراوتر والتحقق الفعلي من حالتها!'
              : (isPartial
                  ? 'اكتمل تنفيذ الأوامر لكن التحقق من الحالة الفعلية غير مكتمل'
                  : _isVerificationStageFailure(res.failedStage) &&
                          verif.overallStatus != 'VERIFICATION_FAILED'
                      ? 'اكتمل تنفيذ الأوامر دون إثبات التحقق النهائي'
                      : _isVerificationStageFailure(res.failedStage)
                          ? 'فشل التحقق الفعلي من حالة الراوتر بعد التنفيذ'
                          : 'فشل تنفيذ البرمجة أو التحقق منها'),
          message: isSuccess
              ? 'تمت قراءة الحالة الفعلية للراوتر ومطابقتها للخطة الموقّعة — ${verif.diagnosticsMessage}'
              : _provisionFailureMessage(res),
        ),
        const SizedBox(height: 14),

        // Backup details
        if (res.backupFilename != null) ...[
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            decoration: BoxDecoration(
              color: AppTheme.primary.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: AppTheme.primary.withValues(alpha: 0.3)),
            ),
            child: Row(
              children: [
                const Icon(Icons.backup_outlined, size: 20, color: AppTheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'تم حفظ نسخة احتياطية مسبقة: ${res.backupFilename}',
                    style: const TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            child: ElevatedButton.icon(
              onPressed: () async {
                final discoveryService = ref.read(mikrotikDiscoveryServiceProvider);
                final host = _hostController.text.trim();
                final user = _userController.text.trim();
                final pass = _passController.text.trim();
                final apiPort = int.tryParse(_apiPortController.text.trim()) ?? 8728;
                final restPort = int.tryParse(_restPortController.text.trim()) ?? 80;
                final file = await discoveryService.downloadBackupToPhone(
                  host: host,
                  username: user,
                  password: pass,
                  backupFileName: res.backupFilename!,
                  apiPort: apiPort,
                  restPort: restPort,
                  useSsl: _useSsl,
                );
                if (file != null && mounted) {
                  try {
                    await Share.shareXFiles(
                      [XFile(file.path)],
                      text: 'نسخة احتياطية لراوتر MikroTik: ${res.backupFilename}',
                    );
                  } catch (_) {
                    if (mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(content: Text('تم حفظ النسخة الاحتياطية في الهاتف: ${file.path}')),
                      );
                    }
                  }
                } else if (mounted) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('تعذر تحميل ملف النسخة الاحتياطية من الراوتر')),
                  );
                }
              },
              icon: const Icon(Icons.download_rounded, size: 16),
              label: const Text('حفظ النسخة الاحتياطية على الهاتف'),
              style: ElevatedButton.styleFrom(
                backgroundColor: Colors.blueGrey.shade800,
                foregroundColor: Colors.white,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                padding: const EdgeInsets.symmetric(vertical: 10),
              ),
            ),
          ),
          const SizedBox(height: 14),
        ],

        // Recovery Instructions on failure
        if (!isSuccess && res.recoveryInstructions != null) ...[
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: Colors.orange.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: Colors.orange.withValues(alpha: 0.4)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Icon(Icons.build_circle_outlined, color: Colors.orange, size: 20),
                    const SizedBox(width: 8),
                    Text(
                      'إرشادات الاستعادة (المرحلة: ${res.failedStage ?? "غير محددة"}):',
                      style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12, color: Colors.orange),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  res.recoveryInstructions!,
                  style: TextStyle(fontSize: 11, color: context.textPrimary),
                ),
                if (!isSuccess && res.backupFilename != null && _selectedDeviceId != null) ...[
                  const SizedBox(height: 10),
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton.icon(
                      onPressed: () {
                        _showRestoreDirectDialog(
                          deviceId: _selectedDeviceId!,
                          filename: res.backupFilename!,
                          routerName: _nameController.text.trim(),
                        );
                      },
                      icon: const Icon(Icons.restore_page_outlined, color: Colors.orange, size: 16),
                      label: const Text(
                        'استعادة النسخة الاحتياطية المأخوذة فوراً',
                        style: TextStyle(color: Colors.orange, fontSize: 11, fontWeight: FontWeight.bold),
                      ),
                      style: OutlinedButton.styleFrom(
                        side: const BorderSide(color: Colors.orange),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 14),
        ],

        if (!isSuccess) ...[
          SizedBox(
            width: double.infinity,
            height: 46,
            child: ElevatedButton.icon(
              onPressed: _isDiscovering || _isPreviewing ? null : _retryProvisioningFromFreshDiscovery,
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              icon: const Icon(Icons.refresh_rounded, color: Colors.white, size: 18),
              label: const Text(
                'إعادة فحص الراوتر وتكرار المحاولة',
                style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 13),
              ),
            ),
          ),
          const SizedBox(height: 14),
        ],

        // Executed Stages Timeline Breakdown
        if (res.executedStages.isNotEmpty) ...[
          Text(
            'سجل المراحل المنفذة:',
            style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
          ),
          const SizedBox(height: 8),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              children: res.executedStages.map((stage) {
                final status = stage.status;
                final isVerified = status == 'VERIFIED' ||
                    status == 'SKIPPED_VERIFIED' ||
                    status == 'SUCCESS';
                final isAcceptedOnly = status == 'COMMAND_ACCEPTED' ||
                    status == 'COMMAND_SENT' ||
                    status == 'SKIPPED';
                final isUnknown = status == 'UNKNOWN';
                final IconData icon;
                final Color color;
                if (isVerified) {
                  icon = Icons.check_circle_outline;
                  color = Colors.green;
                } else if (isAcceptedOnly) {
                  icon = Icons.hourglass_bottom;
                  color = Colors.blueGrey;
                } else if (isUnknown) {
                  icon = Icons.help_outline;
                  color = Colors.orange;
                } else {
                  icon = Icons.highlight_off;
                  color = Colors.red;
                }
                final statusLabel = status == 'SKIPPED_VERIFIED'
                    ? 'متحقق (موجود مسبقاً)'
                    : status == 'VERIFIED'
                        ? 'متحقق'
                        : status == 'COMMAND_ACCEPTED'
                            ? 'مقبول — لم يُتحقق بعد'
                            : status == 'COMMAND_SENT'
                                ? 'أُرسل فقط'
                                : status == 'UNKNOWN'
                                    ? 'لم يتم التحقق'
                                    : status;
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(
                    children: [
                      Icon(
                        icon,
                        color: color,
                        size: 16,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              stage.stage,
                              style: const TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
                            ),
                            if (stage.command != null)
                              Text(
                                stage.command!,
                                style: TextStyle(fontSize: 9, color: context.textSecondary),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            if (stage.error != null)
                              Text(
                                stage.error!,
                                style: TextStyle(
                                  fontSize: 9,
                                  color: isVerified ? Colors.green : Colors.red,
                                ),
                              ),
                          ],
                        ),
                      ),
                      Text(
                        statusLabel,
                        style: TextStyle(
                          fontSize: 9,
                          fontWeight: FontWeight.bold,
                          color: color,
                        ),
                      ),
                    ],
                  ),
                );
              }).toList(),
            ),
          ),
          const SizedBox(height: 14),
        ],

        // Multi-point verification badges
        Text(
          'نتائج الفحص والتشخيص الميداني:',
          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
        ),
        const SizedBox(height: 8),

        Container(
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: context.bgCard,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: context.borderColor),
          ),
          child: Column(
            children: [
              _buildVerifItem(
                title: 'حالة وصول الإنترنت الخارجي (Ping)',
                isOk: pingState == 'VERIFIED',
                isUnknown: pingState == 'UNKNOWN',
                details: pingState == 'VERIFIED'
                    ? 'استجاب فحص Ping فعلياً من الراوتر (${verif.pingDetail})'
                    : pingState == 'FAILED'
                        ? 'فشل فحص Ping: ${verif.pingDetail}'
                        : 'لم يتم التحقق من الاتصال الخارجي: ${verif.pingDetail}',
              ),
              const Divider(height: 16),
              _buildVerifItem(
                title: 'تكوين منفذ الإنترنت (WAN)',
                isOk: wanState == 'VERIFIED',
                isUnknown: wanState == 'UNKNOWN',
                details: wanState == 'VERIFIED'
                    ? 'تم التحقق فعلياً من إعداد WAN المخطط على الراوتر'
                    : wanState == 'FAILED'
                        ? 'إعداد WAN المخطط غير مطابق للحالة الفعلية على الراوتر'
                        : wanChecks.isEmpty
                            ? 'لا يحتوي هذا التخطيط على إعدادات WAN للتحقق منها'
                            : 'لم يتم التحقق من حالة WAN (تعذر قراءتها)',
              ),
              const Divider(height: 16),
              _buildVerifItem(
                title: 'المسار الافتراضي (Default Route)',
                isOk: routeState == 'VERIFIED',
                isUnknown: routeState == 'UNKNOWN',
                details: routeState == 'VERIFIED'
                    ? 'تم التحقق فعلياً من المسار 0.0.0.0/0 وحالته على الراوتر'
                    : routeState == 'FAILED'
                        ? 'المسار الافتراضي غير موجود أو معطّل في القراءة الفعلية'
                        : 'لا يحتوي التخطيط على مسار افتراضي أو تعذر التحقق منه',
              ),
              const Divider(height: 16),
              _buildVerifItem(
                title: 'خادم الهوتسبوت (Hotspot Server)',
                isOk: hsState == 'VERIFIED',
                isUnknown: hsState == 'UNKNOWN',
                details: hsState == 'VERIFIED'
                    ? 'تم التحقق فعلياً من الخادم والبروفايل والإعدادات المخططة'
                    : hsState == 'FAILED'
                        ? 'إعدادات الهوتسبوت المخططة غير مطابقة للحالة الفعلية'
                        : 'لا يحتوي التخطيط على إعدادات هوتسبوت أو تعذر التحقق منها',
              ),
              const Divider(height: 16),
              _buildVerifItem(
                title: 'سياسات الحماية ومكافحة مشاركة الإنترنت',
                isOk: secState == 'VERIFIED',
                isUnknown: secState == 'UNKNOWN',
                details: secState == 'VERIFIED'
                    ? 'تم التحقق فعلياً من جميع قواعد الحماية المخططة (وليس مجرد masquerade)'
                    : secState == 'FAILED'
                        ? 'بعض قواعد الحماية المخططة غير مطابقة أو مفقودة على الراوتر'
                        : 'لا يحتوي التخطيط على قواعد حماية أو تعذر التحقق منها',
              ),
            ],
          ),
        ),

        // Per-setting verification breakdown (what was actually read)
        if (verif.checks.isNotEmpty) ...[
          const SizedBox(height: 14),
          Text(
            'تفاصيل التحقق من كل إعداد (قراءة فعلية من الراوتر):',
            style: TextStyle(
              color: context.textPrimary,
              fontWeight: FontWeight.bold,
              fontSize: 13,
            ),
          ),
          const SizedBox(height: 8),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              children: verif.checks.map((c) {
                final IconData icon;
                final Color color;
                if (c.isVerified) {
                  icon = Icons.check_circle_outline;
                  color = Colors.green;
                } else if (c.isFailed) {
                  icon = Icons.cancel_outlined;
                  color = Colors.red;
                } else {
                  icon = Icons.help_outline;
                  color = Colors.orange;
                }
                final stateLabel = c.isVerified
                    ? 'متحقق'
                    : c.isFailed
                        ? 'غير مطابق'
                        : 'لم يتم التحقق';
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(icon, color: color, size: 16),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              '${c.label} — $stateLabel',
                              style: TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.bold,
                                color: color,
                              ),
                            ),
                            if (c.detail.isNotEmpty)
                              Text(
                                c.detail,
                                style: TextStyle(
                                  fontSize: 9,
                                  color: context.textSecondary,
                                ),
                              ),
                          ],
                        ),
                      ),
                    ],
                  ),
                );
              }).toList(),
            ),
          ),
        ],
        const SizedBox(height: 20),

        // Next Steps Section (Post-Provisioning Action Hub)
        if (isSuccess) ...[
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              gradient: LinearGradient(
                colors: [
                  const Color(0xFF10B981).withValues(alpha: 0.15),
                  context.bgCard,
                ],
                begin: Alignment.topRight,
                end: Alignment.bottomLeft,
              ),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: const Color(0xFF10B981).withValues(alpha: 0.4)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Row(
                  children: [
                    Icon(Icons.stars_rounded, color: Color(0xFF10B981), size: 22),
                    SizedBox(width: 8),
                    Text(
                      'ماذا بعد اكتمال التجهيز؟ (الربط المباشر مع النظام)',
                      style: TextStyle(fontWeight: FontWeight.bold, fontSize: 13, color: Color(0xFF10B981)),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                const Text(
                  'تم حفظ بروفايل الشبكة في حسابك بنجاح. يمكنك الآن الانتقال مباشرة لتوليد باقات الكروت وطباعتها أو إدارة المشتركين:',
                  style: TextStyle(fontSize: 11),
                ),
                const SizedBox(height: 14),

                // Button 1: Card Studio & Printing
                SizedBox(
                  width: double.infinity,
                  height: 48,
                  child: ElevatedButton.icon(
                    onPressed: () {
                      if (_selectedDeviceId != null) {
                        ref.read(selectedRouterIdProvider.notifier).select(_selectedDeviceId);
                      }
                      ref.read(profilesProvider.notifier).fetchProfiles();
                      Navigator.push(
                        context,
                        MaterialPageRoute(
                          builder: (context) => const CardStudioScreen(),
                        ),
                      );
                    },
                    style: ElevatedButton.styleFrom(
                      backgroundColor: const Color(0xFF10B981),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                    icon: const Icon(Icons.print_outlined, color: Colors.white, size: 20),
                    label: const Text(
                      'فتح استوديو تصميم وطباعة الكروت',
                      style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 13),
                    ),
                  ),
                ),
                const SizedBox(height: 10),

                // Button 2 & 3 in a Row: Cards Store & PPPoE Management
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: () {
                          Navigator.push(
                            context,
                            MaterialPageRoute(
                              builder: (context) => const CardsStoreScreen(),
                            ),
                          );
                        },
                        style: OutlinedButton.styleFrom(
                          side: const BorderSide(color: AppTheme.primary),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                          padding: const EdgeInsets.symmetric(vertical: 10),
                        ),
                        icon: const Icon(Icons.inventory_2_outlined, color: AppTheme.primary, size: 16),
                        label: const Text(
                          'مخزن الكروت',
                          style: TextStyle(color: AppTheme.primary, fontSize: 11, fontWeight: FontWeight.bold),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: () {
                          Navigator.push(
                            context,
                            MaterialPageRoute(
                              builder: (context) => const PppoeManagementScreen(),
                            ),
                          );
                        },
                        style: OutlinedButton.styleFrom(
                          side: BorderSide(color: Colors.grey.shade600),
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                          padding: const EdgeInsets.symmetric(vertical: 10),
                        ),
                        icon: const Icon(Icons.vpn_key_outlined, size: 16),
                        label: const Text(
                          'إدارة PPPoE',
                          style: TextStyle(fontSize: 11, fontWeight: FontWeight.bold),
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),
        ],

        // Done button
        SizedBox(
          width: double.infinity,
          height: 48,
          child: OutlinedButton.icon(
            onPressed: () {
              Navigator.of(context).pop();
            },
            style: OutlinedButton.styleFrom(
              side: BorderSide(color: context.borderColor),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            icon: Icon(Icons.home_outlined, color: context.textPrimary),
            label: Text(
              'الانتهاء والعودة إلى لوحة التحكم',
              style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold),
            ),
          ),
        ),
      ],

    );
  }

  Widget _buildVerifItem({
    required String title,
    required bool isOk,
    required String details,
    bool isUnknown = false,
  }) {
    final IconData icon;
    final Color color;
    if (isUnknown) {
      icon = Icons.help_outline;
      color = Colors.orange;
    } else if (isOk) {
      icon = Icons.check_circle;
      color = Colors.green;
    } else {
      icon = Icons.cancel;
      color = Colors.red;
    }
    return Row(
      children: [
        Icon(
          icon,
          color: color,
          size: 18,
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(title, style: TextStyle(color: context.textPrimary, fontSize: 12, fontWeight: FontWeight.bold)),
              Text(details, style: TextStyle(color: context.textSecondary, fontSize: 10)),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildSecurityPoliciesSection() {
    return Container(
      margin: const EdgeInsets.only(top: 18),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppTheme.primary.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(6),
                decoration: BoxDecoration(
                  color: AppTheme.primary.withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(Icons.security, color: AppTheme.primary, size: 20),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'سياسات الحماية والحد من مشاركة الإنترنت',
                      style: TextStyle(
                        color: context.textPrimary,
                        fontWeight: FontWeight.bold,
                        fontSize: 13,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'التحكم المستقل بآليات كبح بث الهوتسبوت وعزل المشتركين وحماية المحاسبة',
                      style: TextStyle(color: context.textSecondary, fontSize: 10),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),

          // Policy 1: Anti-Tethering TTL Lock
          _buildPolicySwitch(
            title: 'كبح بث الهوتسبوت والمشاركة (Anti-Tethering / TTL Lock)',
            subtitle: 'تثبيت قيمة TTL=1 للمشتركين لمنع بث الهوتسبوت أو مشاركة USB/Bluetooth للأجهزة غير المروتة.',
            value: _securityPolicies.antiTethering,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(antiTethering: v)),
            icon: Icons.wifi_tethering_off,
          ),
          const Divider(height: 16),

          // Policy 2: Client Isolation
          _buildPolicySwitch(
            title: 'عزل أجهزة المشتركين (Client Port Isolation / Horizon)',
            subtitle: 'عزل منافذ جسر المشتركين لمنع برامج البروكسي المحلية وتبادل البيانات المباشر على الطبقة الثانية.',
            value: _securityPolicies.clientIsolation,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(clientIsolation: v)),
            icon: Icons.device_hub,
          ),
          const Divider(height: 16),

          // Policy 3: Management Protection
          _buildPolicySwitch(
            title: 'حماية منافذ إدارة الراوتر (Management Protection)',
            subtitle: 'حظر وصول المشتركين لمنافذ WinBox و SSH و Telnet و API مع بقاء صفحة تسجيل الدخول متاحة.',
            value: _securityPolicies.protectManagementAccess,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(protectManagementAccess: v)),
            icon: Icons.admin_panel_settings_outlined,
          ),
          const Divider(height: 16),

          // Policy 4: Force Router DNS
          _buildPolicySwitch(
            title: 'إلزام كاش الراوتر ومنع التلاعب بـ DNS (Force Router DNS)',
            subtitle: 'إعادة توجيه استعلامات DNS (منفذ 53) للراوتر لمنع تجاوز صفحة الدخول عند تعيين DNS يدوي.',
            value: _securityPolicies.forceRouterDns,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(forceRouterDns: v)),
            icon: Icons.dns,
          ),
          const Divider(height: 16),

          // Policy 5: Single Device per Card
          _buildPolicySwitch(
            title: 'قصر الكرت على جهاز واحد ومصادقة MAC (Single Device)',
            subtitle: 'منع استخدام الكرت الواحد على أكثر من جهاز في نفس اللحظة وحفظ الجلسة برمز MAC Cookie.',
            value: _securityPolicies.enforceSingleDevice,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(enforceSingleDevice: v)),
            icon: Icons.smartphone,
          ),
          const Divider(height: 16),

          // Policy 6: Block Unauthenticated Bypass
          _buildPolicySwitch(
            title: 'حظر التجاوز غير المصرح به وتدقيق Walled Garden',
            subtitle: 'ضمان مرور كافة حزم الإنترنت عبر سلاسل الهوتسبوت والمحاسبة لمنع تسرب البيانات المجانية.',
            value: _securityPolicies.blockUnauthenticatedBypass,
            onChanged: (v) => setState(() => _securityPolicies = _securityPolicies.copyWith(blockUnauthenticatedBypass: v)),
            icon: Icons.lock_outline,
          ),
        ],
      ),
    );
  }

  Widget _buildPolicySwitch({
    required String title,
    required String subtitle,
    required bool value,
    required ValueChanged<bool> onChanged,
    required IconData icon,
  }) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 20, color: value ? AppTheme.primary : Colors.grey),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                title,
                style: TextStyle(
                  color: context.textPrimary,
                  fontWeight: FontWeight.bold,
                  fontSize: 12,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                subtitle,
                style: TextStyle(color: context.textSecondary, fontSize: 10, height: 1.3),
              ),
            ],
          ),
        ),
        const SizedBox(width: 6),
        Switch(
          value: value,
          activeThumbColor: AppTheme.primary,
          onChanged: onChanged,
        ),
      ],
    );
  }

  Widget _buildSecurityPoliciesReportCard(List<SecurityPolicyReportItemModel> reports) {
    if (reports.isEmpty) return const SizedBox.shrink();

    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppTheme.primary.withValues(alpha: 0.3)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.shield_outlined, color: AppTheme.primary, size: 20),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  'تقرير سياسات الحماية والحدود الفنية للراوتر (${reports.length}):',
                  style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 13, color: AppTheme.primary),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          ...reports.map((r) {
            final isDark = Theme.of(context).brightness == Brightness.dark;
            final activeGreen = isDark ? const Color(0xFF4ADE80) : const Color(0xFF15803D);
            final proposedTeal = isDark ? const Color(0xFF2DD4BF) : AppTheme.primary;
            final disabledSlate = isDark ? const Color(0xFF94A3B8) : const Color(0xFF475569);
            final warnAmber = isDark ? const Color(0xFFFBBF24) : const Color(0xFFB45309);

            Color statusColor;
            String statusText;
            switch (r.status) {
              case 'ACTIVE_ON_ROUTER':
                statusColor = activeGreen;
                statusText = 'مفعلة على الراوتر';
                break;
              case 'PROPOSED':
                statusColor = proposedTeal;
                statusText = 'سيتم تطبيقها';
                break;
              case 'DISABLED':
                statusColor = disabledSlate;
                statusText = 'معطلة';
                break;
              default:
                statusColor = warnAmber;
                statusText = 'غير مدعومة';
            }

            return Container(
              margin: const EdgeInsets.only(bottom: 8),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: context.bgScaffold,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: context.borderColor),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(
                        child: Text(
                          r.name,
                          style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 11.5, height: 1.35),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                        decoration: BoxDecoration(
                          color: statusColor.withValues(alpha: 0.12),
                          borderRadius: BorderRadius.circular(5),
                          border: Border.all(color: statusColor.withValues(alpha: 0.85)),
                        ),
                        child: Text(
                          statusText,
                          style: TextStyle(color: statusColor, fontSize: 10, fontWeight: FontWeight.bold),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('• القدرة الواقعية: ', style: TextStyle(fontSize: 10.5, color: activeGreen, fontWeight: FontWeight.bold)),
                      Expanded(
                        child: Text(
                          r.realisticEffect,
                          style: TextStyle(fontSize: 10.5, color: context.textSecondary, height: 1.35),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('• الحدود التقنية: ', style: TextStyle(fontSize: 10.5, color: warnAmber, fontWeight: FontWeight.bold)),
                      Expanded(
                        child: Text(
                          r.knownLimitations,
                          style: TextStyle(fontSize: 10.5, color: context.textSecondary, height: 1.35),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            );
          }),
        ],
      ),
    );
  }

  // ===========================================================================
  // Step Navigation Controls
  // ===========================================================================
  Widget _buildBottomNavigation() {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      decoration: BoxDecoration(
        color: context.bgCard,
        border: Border(top: BorderSide(color: context.borderColor)),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          if (_currentStep > 0 && !_isApplying)
            OutlinedButton.icon(
              onPressed: () => setState(() {
                if (_currentStep == 5 && ((_applyResult != null && !_applyResult!.success) || _applyError != null)) {
                  _applyResult = null;
                  _applyError = null;
                }
                _currentStep--;
              }),
              icon: const Icon(Icons.arrow_forward, size: 16),
              label: const Text('السابق'),
            )
          else
            const SizedBox(),

          if (_currentStep == 0 && _testSuccess != true)
            Row(
              children: [
                Icon(Icons.info_outline, size: 14, color: Colors.amber.shade700),
                const SizedBox(width: 4),
                Text(
                  'اختبر الاتصال بالمصادقة للمتابعة',
                  style: TextStyle(fontSize: 11, color: Colors.amber.shade700),
                ),
              ],
            )
          else if (_currentStep == 0 && _selectedDeviceId == null)
            Row(
              children: [
                Icon(Icons.cloud_upload_outlined, size: 14, color: Colors.amber.shade700),
                const SizedBox(width: 4),
                Text(
                  'أكمل حفظ الراوتر في السيرفر للمتابعة',
                  style: TextStyle(fontSize: 11, color: Colors.amber.shade700),
                ),
              ],
            ),

          if (_currentStep < 5)
            ElevatedButton.icon(
              onPressed: _canAdvance() ? _handleNextStep : null,
              style: ElevatedButton.styleFrom(
                backgroundColor: AppTheme.primary,
                padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
              ),
              icon: const Icon(Icons.arrow_back, size: 16, color: Colors.white),
              label: const Text('التالي', style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold)),
            ),
        ],
      ),
    );
  }

  bool _canAdvance() {
    if (_currentStep == 0) {
      return _selectedDeviceId != null && _testSuccess == true;
    }
    if (_currentStep == 1) {
      return !_isDiscovering &&
          _discovery != null &&
          _discovery!.isComplete &&
          _discovery!.interfaces.isNotEmpty;
    }
    if (_currentStep == 3) {
      return _selectedWanInterface != null && _selectedLanInterfaces.isNotEmpty;
    }
    if (_currentStep == 4) {
      // Step 5: Preview
      if (_preview == null || _isPreviewing) return false;

      // Rule 1: If preview failed, commands are empty, or plannedSteps is 0 => CANNOT advance!
      if (!_preview!.canProceed || _preview!.plannedSteps.isEmpty || _preview!.generatedCommands.isEmpty) {
        return false;
      }

      // Rule 2: Clean Setup Checkbox MUST be checked on in-use / programmed router!
      final isProgrammedRouter = (_discovery?.bridges.isNotEmpty ?? false) ||
          (_discovery?.hotspotServers.isNotEmpty ?? false) ||
          (_discovery?.ipAddresses.length ?? 0) > 1;
      final needsConfirmation = _preview!.requiresCleanConfirmation ||
          (_selectedTemplate == 'CLEAN_SETUP' && isProgrammedRouter);

      if (needsConfirmation && !_cleanSetupConfirmed) {
        return false;
      }

      return true;
    }
    return true;
  }

  void _handleNextStep() async {
    if (_currentStep == 0) {
      if (_testSuccess != true) return;
      final saved = await _handleSaveNewDeviceSilently();
      if (!saved || _selectedDeviceId == null) return;
      if (!mounted) return;
      setState(() => _currentStep = 1);
      if (_discovery == null) {
        await _handleFetchDiscovery();
      }
    } else if (_currentStep == 1) {
      if (_isDiscovering ||
          _discovery == null ||
          !_discovery!.isComplete ||
          _discovery!.interfaces.isEmpty) {
        return;
      }
      setState(() => _currentStep = 2);
    } else if (_currentStep == 2) {
      setState(() => _currentStep = 3);
    } else if (_currentStep == 3) {
      setState(() => _currentStep = 4);
      _handleGeneratePreview();
    } else if (_currentStep == 4) {
      if (_preview == null) {
        _handleGeneratePreview();
        return;
      }
      if (!_preview!.canProceed || _preview!.plannedSteps.isEmpty || _preview!.generatedCommands.isEmpty) {
        final msg = (_preview!.plannedSteps.isNotEmpty && _preview!.generatedCommands.isNotEmpty && _preview!.conflicts.isNotEmpty)
            ? 'لا يمكن المتابعة قبل حل التعارضات المانعة أعلاه'
            : 'تعذر قراءة إعدادات الراوتر أو توليد الأوامر - لا يمكن المتابعة';
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(msg),
            backgroundColor: Colors.redAccent,
          ),
        );
        return;
      }
      final isProgrammedRouter = (_discovery?.bridges.isNotEmpty ?? false) ||
          (_discovery?.hotspotServers.isNotEmpty ?? false) ||
          (_discovery?.ipAddresses.length ?? 0) > 1;
      final needsConfirmation = _preview!.requiresCleanConfirmation ||
          (_selectedTemplate == 'CLEAN_SETUP' && isProgrammedRouter);

      if (needsConfirmation && !_cleanSetupConfirmed) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('يجب تأشير الموافقة على مسح إعدادات الراوتر الحالي وتطبيق إعداد جديد (Clean Setup)'),
            backgroundColor: Colors.orangeAccent,
          ),
        );
        return;
      }
      setState(() => _currentStep = 5);
    }
  }

  // ===========================================================================
  // Shared Components & Helpers
  // ===========================================================================

  Widget _buildCardHeader({
    required IconData icon,
    required String title,
    required String subtitle,
  }) {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: context.borderColor),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          CircleAvatar(
            radius: 18,
            backgroundColor: AppTheme.primary.withValues(alpha: 0.15),
            child: Icon(icon, color: AppTheme.primary, size: 20),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: TextStyle(
                    color: context.textPrimary,
                    fontWeight: FontWeight.bold,
                    fontSize: 14,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  subtitle,
                  style: TextStyle(
                    color: context.textSecondary,
                    fontSize: 11,
                    height: 1.3,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTextField(
    String label,
    TextEditingController controller,
    IconData icon, {
    String? hintText,
    TextInputType? keyboardType,
    bool obscureText = false,
    Widget? suffixIcon,
    String? Function(String?)? validator,
  }) {
    return TextFormField(
      controller: controller,
      keyboardType: keyboardType,
      obscureText: obscureText,
      validator: validator,
      style: TextStyle(color: context.textPrimary, fontSize: 13),
      decoration: InputDecoration(
        labelText: label,
        hintText: hintText,
        prefixIcon: Icon(icon, size: 18, color: context.textSecondary),
        suffixIcon: suffixIcon,
        filled: true,
        fillColor: context.bgCard,
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
        enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
        focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: AppTheme.primary, width: 1.5)),
      ),
    );
  }

  Widget _buildVersionChip(String version, String title, IconData icon) {
    final isSelected = _rosVersion == version;
    return InkWell(
      onTap: () {
        setState(() {
          _rosVersion = version;
          if (version == 'V7') {
            if (_restPortController.text.trim().isEmpty || (_restPortController.text.trim() == '443' && !_useSsl)) {
              _restPortController.text = _useSsl ? '443' : '80';
            }
          } else {
            if (_apiPortController.text.trim().isEmpty || (_apiPortController.text.trim() == '8729' && !_useSsl)) {
              _apiPortController.text = _useSsl ? '8729' : '8728';
            }
          }
        });
      },
      borderRadius: BorderRadius.circular(10),
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 12),
        decoration: BoxDecoration(
          color: isSelected ? AppTheme.primary : context.bgCard,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: isSelected ? AppTheme.primary : context.borderColor),
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(icon, size: 16, color: isSelected ? Colors.white : context.textSecondary),
            const SizedBox(width: 6),
            Text(
              title,
              style: TextStyle(
                color: isSelected ? Colors.white : context.textPrimary,
                fontWeight: FontWeight.bold,
                fontSize: 11,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTemplateCard({
    required String id,
    required String title,
    required String description,
    required String badge,
    required Color badgeColor,
  }) {
    final isSelected = _selectedTemplate == id;

    return InkWell(
      onTap: () => setState(() => _selectedTemplate = id),
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: isSelected ? AppTheme.primary.withValues(alpha: 0.1) : context.bgCard,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(
            color: isSelected ? AppTheme.primary : context.borderColor,
            width: isSelected ? 1.5 : 1,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  isSelected ? Icons.radio_button_checked : Icons.radio_button_off,
                  color: isSelected ? AppTheme.primary : Colors.grey,
                  size: 18,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 13),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  decoration: BoxDecoration(
                    color: badgeColor.withValues(alpha: 0.15),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    badge,
                    style: TextStyle(color: badgeColor, fontSize: 10, fontWeight: FontWeight.bold),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              description,
              style: TextStyle(color: context.textSecondary, fontSize: 11, height: 1.3),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildServiceTypeCard({
    required String id,
    required String title,
    required String description,
    required String badge,
    required Color badgeColor,
    required IconData icon,
  }) {
    final isSelected = _selectedServiceType == id;

    return InkWell(
      onTap: () => setState(() => _selectedServiceType = id),
      borderRadius: BorderRadius.circular(12),
      child: Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: isSelected ? AppTheme.primary.withValues(alpha: 0.1) : context.bgCard,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(
            color: isSelected ? AppTheme.primary : context.borderColor,
            width: isSelected ? 1.5 : 1,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(icon, size: 20, color: isSelected ? AppTheme.primary : context.textSecondary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(
                      color: context.textPrimary,
                      fontWeight: FontWeight.bold,
                      fontSize: 13,
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  decoration: BoxDecoration(
                    color: badgeColor.withValues(alpha: 0.15),
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(color: badgeColor.withValues(alpha: 0.3)),
                  ),
                  child: Text(
                    badge,
                    style: TextStyle(fontSize: 10, color: badgeColor, fontWeight: FontWeight.bold),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              description,
              style: TextStyle(color: context.textSecondary, fontSize: 11, height: 1.4),
            ),
            if (id == 'USER_MANAGER' && isSelected) ...[
              const SizedBox(height: 8),
              Container(
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: Colors.orange.withValues(alpha: 0.1),
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: Colors.orange.withValues(alpha: 0.3)),
                ),
                child: const Row(
                  children: [
                    Icon(Icons.info_outline, size: 16, color: Colors.orange),
                    SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        'تنبيه فني: يتطلب User Manager تثبيت حزمة user-manager الرسمية المتوافقة مع إصدار RouterOS. نظام SudaFi يوفر تكاملاً فائق السرعة عبر محرك Hotspot ومحرك PPPoE المباشر بدون الحاجة لأي حزم خارجية.',
                        style: TextStyle(fontSize: 10, color: Colors.orange),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildWanModeChip(String mode, String label, IconData icon) {
    final isSelected = _selectedWanMode == mode;
    return InkWell(
      onTap: () => setState(() => _selectedWanMode = mode),
      borderRadius: BorderRadius.circular(10),
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 4),
        decoration: BoxDecoration(
          color: isSelected ? AppTheme.primary : context.bgCard,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: isSelected ? AppTheme.primary : context.borderColor),
        ),
        child: Column(
          children: [
            Icon(icon, size: 16, color: isSelected ? Colors.white : context.textSecondary),
            const SizedBox(height: 4),
            Text(
              label,
              textAlign: TextAlign.center,
              style: TextStyle(
                color: isSelected ? Colors.white : context.textPrimary,
                fontSize: 10,
                fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildResultBanner({
    required bool isSuccess,
    required String title,
    required String message,
    int? latencyMs,
    Map<String, dynamic>? metrics,
    bool isWarning = false,
  }) {
    final accent = isSuccess
        ? Colors.green
        : isWarning
            ? Colors.orange
            : Colors.red;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: accent),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                isSuccess
                    ? Icons.check_circle
                    : isWarning
                        ? Icons.warning_amber_outlined
                        : Icons.error_outline,
                color: accent,
                size: 20,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    color: isSuccess
                        ? Colors.greenAccent
                        : isWarning
                            ? Colors.orangeAccent
                            : Colors.redAccent,
                    fontWeight: FontWeight.bold,
                    fontSize: 13,
                  ),
                ),
              ),
              if (latencyMs != null)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  decoration: BoxDecoration(color: Colors.black26, borderRadius: BorderRadius.circular(6)),
                  child: Text('${latencyMs}ms', style: const TextStyle(color: AppTheme.primary, fontSize: 11)),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Text(message, style: TextStyle(color: context.textPrimary, fontSize: 11, height: 1.3)),
          if (metrics != null) ...[
            const SizedBox(height: 8),
            Wrap(
              spacing: 12,
              runSpacing: 4,
              children: [
                if (metrics['model'] != null)
                  Text('الموديل: ${metrics['model']}', style: TextStyle(fontSize: 11, color: context.textPrimary)),
                if (metrics['version'] != null)
                  Text('الإصدار: ${metrics['version']}', style: TextStyle(fontSize: 11, color: context.textSecondary)),
                if (metrics['cpuLoad'] != null)
                  Text('المعالج: ${metrics['cpuLoad']}%', style: const TextStyle(fontSize: 11, color: Colors.green)),
              ],
            ),
          ],
        ],
      ),
    );
  }
}
