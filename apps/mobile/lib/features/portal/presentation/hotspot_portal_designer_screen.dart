// ignore_for_file: deprecated_member_use
import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import '../../../core/constants/api_endpoints.dart';
import '../../../core/providers.dart';
import '../../../core/services/mikrotik_discovery_service.dart';
import '../../../core/storage/local_storage.dart';
import '../../../core/theme/app_theme.dart';
import '../../../core/widgets/router_password_prompt_dialog.dart';
import '../services/hotspot_portal_validator.dart';
import 'portal_publish_status_dialog.dart';

enum PortalViewMode {
  twoOptions, // Initial screen displaying ONLY the 2 choices
  readyMade, // Option 1: Ready-made templates viewer & deployer
  imported, // Option 2: Import custom portal from phone storage
}

class HotspotPortalDesignerScreen extends ConsumerStatefulWidget {
  const HotspotPortalDesignerScreen({super.key});

  @override
  ConsumerState<HotspotPortalDesignerScreen> createState() => _HotspotPortalDesignerScreenState();
}

class _HotspotPortalDesignerScreenState extends ConsumerState<HotspotPortalDesignerScreen> {
  PortalViewMode _currentMode = PortalViewMode.twoOptions;

  // Selected preset for Ready-Made templates
  String _selectedPresetKey = 'MODERN_DARK';
  String? _selectedRouterId;
  // Explicit client-network interface chosen by the operator (empty = leave
  // the unified resolver to discover it). NEVER guessed from the management
  // connection: an empty value simply means "no pin", and an ambiguous set of
  // servers is refused by the resolver instead of silently resolved.
  late final TextEditingController _clientInterfaceController;
  bool _isInspecting = false;
  bool _isPublishing = false;

  // Customization fields for Ready-Made templates
  late final TextEditingController _networkNameController;
  String _loginMethod = 'VOUCHER'; // 'VOUCHER' (PIN only) or 'USER_PASS' (User + Pass)

  // Presets Definition
  final Map<String, Map<String, dynamic>> _presets = {
    'MODERN_DARK': {
      'name': 'الوضع الداكن العصري (Modern Dark)',
      'network': 'شبكة ستارلينك الفضائية',
      'title': 'مرحباً بكم في شبكتنا',
      'subtitle': 'أدخل كود كرت الإنترنت لبدء التصفح الفوري',
      'primary': const Color(0xFF0EA5E9),
      'accent': const Color(0xFF10B981),
      'bg': const Color(0xFF0F172A),
      'card': const Color(0xFF1E293B),
      'text': const Color(0xFFF8FAFC),
      'footer': 'مدعوم بواسطة منصة SudaFi',
      'badge': 'الأكثر شعبية',
    },
    'STARLINK_CYAN': {
      'name': 'أزرق ستارلينك الفضائي (Starlink Cyan)',
      'network': 'Starlink Satellite High-Speed',
      'title': 'بوابة الاتصال بالإنترنت',
      'subtitle': 'إنترنت فضائي فائق السرعة عبر شبكة Starlink',
      'primary': const Color(0xFF06B6D4),
      'accent': const Color(0xFF3B82F6),
      'bg': const Color(0xFF082F49),
      'card': const Color(0xFF0C4A6E),
      'text': const Color(0xFFF0FDFA),
      'footer': 'Powered by Starlink & SudaFi',
      'badge': 'اتصال فضائي',
    },
    'SUNSET_GOLD': {
      'name': 'غروب الشمس الذهبي (Sunset Gold)',
      'network': 'شبكة الأفق الذهبية',
      'title': 'سجل دخولك الآن',
      'subtitle': 'إنترنت سريع واستقرار عالي لكافة الاستخدامات',
      'primary': const Color(0xFFF59E0B),
      'accent': const Color(0xFFEF4444),
      'bg': const Color(0xFF1C1917),
      'card': const Color(0xFF292524),
      'text': const Color(0xFFFEF3C7),
      'footer': 'شبكة الإنترنت المعتمدة — SudaFi',
      'badge': 'ألوان دافئة',
    },
    'MINIMAL_LIGHT': {
      'name': 'النمط الأبيض الهادئ (Minimal Clean)',
      'network': 'شبكة المدينة للإنترنت',
      'title': 'أهلاً بك',
      'subtitle': 'أدخل رقم الكرت لبدء التصفح المباشر',
      'primary': AppTheme.primary,
      'accent': const Color(0xFF10B981),
      'bg': const Color(0xFFF8FAFC),
      'card': const Color(0xFFFFFFFF),
      'text': const Color(0xFF0F172A),
      'footer': 'جميع الحقوق محفوظة © SudaFi',
      'badge': 'نمط كلاسيكي',
    },
  };

  // Imported bundle state
  ImportedPortalBundle? _importedBundle;
  bool _isProcessingFile = false;

  LocalStorage? _getLocalStorage() {
    try {
      return ref.read(localStorageProvider);
    } catch (_) {
      return null;
    }
  }

  @override
  void initState() {
    super.initState();
    final storage = _getLocalStorage();
    final savedPreset = storage?.getHotspotPreset();
    if (savedPreset != null && _presets.containsKey(savedPreset)) {
      _selectedPresetKey = savedPreset;
    }

    final savedNetwork = storage?.getHotspotNetworkName();
    final defaultNetwork = _presets[_selectedPresetKey]?['network'] as String? ?? 'شبكة الواي فاي';
    _networkNameController = TextEditingController(
      text: (savedNetwork != null && savedNetwork.trim().isNotEmpty) ? savedNetwork : defaultNetwork,
    );
    _clientInterfaceController = TextEditingController(text: '');

    final savedMethod = storage?.getHotspotLoginMethod();
    if (savedMethod != null && (savedMethod == 'VOUCHER' || savedMethod == 'USER_PASS' || savedMethod == 'BOTH')) {
      _loginMethod = savedMethod;
    }

    // Auto-select first router if available
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final routers = ref.read(routersProvider).value ?? [];
      if (routers.isNotEmpty && _selectedRouterId == null) {
        setState(() => _selectedRouterId = routers.first.id);
      }
    });
  }

  @override
  void dispose() {
    _networkNameController.dispose();
    _clientInterfaceController.dispose();
    super.dispose();
  }

  // Back button handling: returns to the 2-option home if inside a sub-flow
  void _handleBack() {
    if (_currentMode != PortalViewMode.twoOptions) {
      setState(() => _currentMode = PortalViewMode.twoOptions);
    } else {
      Navigator.of(context).pop();
    }
  }

  // ---------------------------------------------------------------------------
  // Option 2: File Picker & Validator Handler
  // ---------------------------------------------------------------------------
  Future<void> _pickFileFromPhone() async {
    setState(() => _isProcessingFile = true);
    try {
      final result = await FilePicker.pickFiles(
        type: FileType.custom,
        allowedExtensions: ['html', 'htm', 'zip'],
        withData: true,
      );

      if (!mounted) return;

      if (result == null || result.files.isEmpty) {
        setState(() => _isProcessingFile = false);
        return;
      }

      final file = result.files.first;
      final bytes = file.bytes;
      if (bytes == null || bytes.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('تعذر قراءة محتوى الملف المحدد من ذاكرة الهاتف.'),
            backgroundColor: Color(0xFFEF4444),
          ),
        );
        setState(() => _isProcessingFile = false);
        return;
      }

      final ext = file.name.split('.').last.toLowerCase();
      ImportedPortalBundle bundle;
      if (ext == 'zip') {
        bundle = HotspotPortalValidator.processZipArchive(
          zipFilename: file.name,
          zipBytes: bytes,
          loginMethod: _loginMethod,
        );
      } else {
        bundle = HotspotPortalValidator.processSingleHtml(
          filename: file.name,
          bytes: bytes,
          loginMethod: _loginMethod,
        );
      }

      setState(() {
        _importedBundle = bundle;
        _currentMode = PortalViewMode.imported;
        _isProcessingFile = false;
      });
    } catch (e) {
      setState(() => _isProcessingFile = false);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('حدث خطأ أثناء معالجة الملف: $e'),
            backgroundColor: const Color(0xFFEF4444),
          ),
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Publishing Engine: Dynamic Directory Discovery, Overwrite Protection, Verify
  // ---------------------------------------------------------------------------
  Future<void> _deployPortalToRouter({
    required bool isReadyMade,
    bool forceOverwrite = false,
  }) async {
    final routers = ref.read(routersProvider).value ?? [];
    if (routers.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('لا يوجد راوتر مرتبط بحسابك. يرجى إضافة راوتر أولاً.'),
          backgroundColor: Color(0xFFEF4444),
        ),
      );
      return;
    }

    final targetId = _selectedRouterId ?? routers.first.id;
    final selectedRouter = routers.firstWhere((r) => r.id == targetId, orElse: () => routers.first);

    setState(() => _isPublishing = true);

    try {
      final apiClient = ref.read(apiClientProvider);

      // 1. Inspect router HotSpot directory first if not forced
      if (!forceOverwrite) {
        setState(() => _isInspecting = true);
        try {
          final inspectRes = await apiClient.get(ApiEndpoints.portalInspectHotspot(targetId));
          final raw = inspectRes.data;
          final inspectData = (raw is Map && raw['data'] != null) ? raw['data'] : raw;

          final existingCount = inspectData is Map ? (inspectData['existingFilesCount'] ?? 0) : 0;
          final activeDir = inspectData is Map ? (inspectData['activeDirectory'] ?? 'hotspot') : 'hotspot';

          if (existingCount is int && existingCount > 0) {
            setState(() {
              _isInspecting = false;
              _isPublishing = false;
            });
            // Show overwrite warning dialog
            final confirmed = await _showOverwriteWarningDialog(
              routerName: selectedRouter.name,
              directoryName: activeDir.toString(),
              existingFilesCount: existingCount,
            );
            if (!confirmed) return;
            // Retry with forceOverwrite
            return _deployPortalToRouter(isReadyMade: isReadyMade, forceOverwrite: true);
          }
        } catch (_) {
          // Proceed if inspect endpoint is unavailable
        } finally {
          if (mounted) setState(() => _isInspecting = false);
        }
      }

      final isLocalOnly = selectedRouter.isPrivateLan && selectedRouter.cloudStatus != 'ONLINE';

      // 2. Prepare payload
      // applyToProfile is intentionally ABSENT (empty = discovery): the unified
      // resolver targets the profile bound to the ENABLED Hotspot server and
      // fails explicitly when none exists — no hardcoded profile name (such as
      // the non-existent "hsprof1") is ever assumed to exist on the router.
      final Map<String, dynamic> payload = {
        'directoryName': 'hotspot',
        'overwriteConfirmed': forceOverwrite,
        if (isLocalOnly) 'compileOnly': true,
      };

      // Explicit operator selection of the client-facing interface. It is sent
      // ONLY when the operator typed it: nothing here ever guesses an
      // interface from the management connection, and the resolver refuses an
      // ambiguous server set instead of silently picking one.
      final pinnedInterface = _clientInterfaceController.text.trim();
      if (pinnedInterface.isNotEmpty) {
        payload['clientInterface'] = pinnedInterface;
      }

      if (isReadyMade) {
        final currentPreset = _presets[_selectedPresetKey] ?? _presets['MODERN_DARK']!;
        final customNetName = _networkNameController.text.trim().isNotEmpty
            ? _networkNameController.text.trim()
            : (currentPreset['network'] as String);

        payload['themePreset'] = _selectedPresetKey;
        payload['networkName'] = customNetName;
        payload['loginMethod'] = _loginMethod;
        payload['title'] = currentPreset['title'];
        payload['subtitle'] = currentPreset['subtitle'];
        payload['footerText'] = currentPreset['footer'];
      } else {
        if (_importedBundle == null || _importedBundle!.files.isEmpty) {
          throw Exception('لا توجد ملفات صالحة للرفع.');
        }
        payload['files'] = _importedBundle!.files.map((f) => f.toJson()).toList();
      }

      // 3. Send upload request to backend.
      //
      // SMART LEGACY RECONCILIATION: when the backend cannot prove ownership
      // of the resolved target (or the plan needs an explicit approval for the
      // html-directory switch) it stops with TARGET_SELECTION_REQUIRED BEFORE
      // writing anything. The dialog below then offers exactly three choices:
      // "use the suggested target" / "pick another" / "cancel" — nothing is
      // ever auto-modified without that answer.
      Response<dynamic>? res;
      _TargetSelectionDecision? decision;
      for (var attempt = 0; attempt < 3; attempt++) {
        if (decision != null) {
          if (decision.approveHtmlDirectory) {
            payload['htmlDirectoryConfirmed'] = true;
            // APPROVAL BINDING: echo the plan's authoritative binding so the
            // backend can verify the consent still matches the live target.
            if (decision.approvalBinding != null) {
              payload['htmlDirectoryApproval'] = decision.approvalBinding;
            }
          }
          if (decision.server != null) {
            payload['applyToServer'] = decision.server;
          }
        }
        try {
          res = await apiClient.post(
            ApiEndpoints.portalPublish(targetId),
            data: payload,
          );
          break;
        } on DioException catch (err) {
          final pending = _extractTargetSelection(err);
          // Not a target-selection stop (or already asked twice) → original
          // error propagates untouched.
          if (pending == null || attempt == 2) rethrow;
          if (mounted) setState(() => _isPublishing = false);
          final next = await _showTargetSelectionDialog(
            routerName: selectedRouter.name,
            request: pending,
          );
          if (next == null) {
            // Cancel: the backend already stopped before any write.
            if (mounted) {
              setState(() {
                _isPublishing = false;
                _isInspecting = false;
              });
            }
            return;
          }
          if (mounted) setState(() => _isPublishing = true);
          decision = next;
        }
      }
      if (res == null) {
        if (mounted) {
          setState(() {
            _isPublishing = false;
            _isInspecting = false;
          });
        }
        return;
      }

      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      var msg = data is Map
          ? (data['message'] ?? 'اكتمل إجراء النشر دون رسالة من الخادم — راجع مراحل التحقق قبل اعتبار البوابة تعمل.')
          : 'اكتمل إجراء النشر دون نتيجة من الخادم — راجع مراحل التحقق قبل اعتبار البوابة تعمل.';
      var stagingDir = data is Map ? data['stagingDirectory']?.toString() : null;
      var origDir = data is Map ? data['originalHtmlDirectory']?.toString() : null;
      var origProf = data is Map ? data['originalProfileName']?.toString() : null;
      // Evidence-driven dialog state. `verification` is NEVER discarded: the
      // success dialog derives its title/colour/count from it (and from the
      // publish outcome), never from the mere fact that a call returned.
      Map<String, dynamic>? verificationMap;
      String? publishOutcome = data is Map ? data['publishOutcome']?.toString() : null;
      String? apiStatus = data is Map ? data['status']?.toString() : null;
      int? verifiedFilesCount = data is Map ? _asInt(data['filesVerified']) : null;
      if (data is Map) {
        verificationMap = _asMap(data['verification']);
      }

      if (data is Map &&
          (data['status'] == 'LOCAL_DEPLOY_REQUIRED' || data['requiresLocalExecution'] == true)) {
        final files = (data['files'] as List?) ?? [];
        String? sessionPassword = ref.read(routersProvider.notifier).getSessionPassword(targetId);

        if (sessionPassword == null && mounted) {
          final entered = await showRouterPasswordPromptDialog(
            context: context,
            currentRouter: selectedRouter,
            operationLabel: 'رفع صفحة الهوتسبوت',
          );
          if (entered != null) {
            ref.read(routersProvider.notifier).cacheSessionPassword(targetId, entered);
            sessionPassword = entered;
          } else {
            throw Exception('تم إلغاء عملية الرفع؛ يلزم إدخال كلمة مرور الراوتر للمتابعة.');
          }
        }

        final discovery = ref.read(mikrotikDiscoveryServiceProvider);
        Map<String, dynamic>? localRes;
        // Same disambiguation contract as the backend path: the local LAN
        // publish also stops with TARGET_SELECTION_REQUIRED before writing and
        // waits for "use suggested" / "pick another" / "cancel".
        _TargetSelectionDecision? localDecision;
        for (var attempt = 0; attempt < 3; attempt++) {
          try {
            localRes = await discovery.publishPortalLocally(
              host: selectedRouter.host,
              username: selectedRouter.username.isNotEmpty ? selectedRouter.username : 'admin',
              password: sessionPassword!,
              files: files,
              directoryName: 'hotspot',
              // Empty target = unified discovery (profile bound to the enabled
              // Hotspot server); a hardcoded name would be silently rejected.
              applyToProfile: '',
              // Same explicit selection as the backend payload — it must reach
              // `resolveHotspotTarget` on the local path too.
              clientInterface: pinnedInterface.isEmpty ? null : pinnedInterface,
              applyToServer: localDecision?.server,
              htmlDirectoryConfirmed: localDecision?.approveHtmlDirectory ?? false,
              htmlDirectoryApproval: localDecision?.approvalBinding,
              apiPort: selectedRouter.apiPort,
              useSsl: selectedRouter.useSsl,
              overwriteConfirmed: forceOverwrite,
            );
            break;
          } on PortalPublishException catch (ex) {
            // Explicit consent is mandatory: when the service reports existing
            // staging files, ask the user. Dismissing the dialog is NOT consent,
            // and nothing is overwritten without a positive answer.
            if (ex.code == 'OVERWRITE_CONFIRMATION_REQUIRED' && !forceOverwrite) {
              setState(() {
                _isPublishing = false;
                _isInspecting = false;
              });
              final confirmed = await _showOverwriteWarningDialog(
                routerName: selectedRouter.name,
                directoryName: ex.directory ?? 'hotspot-staging',
                existingFilesCount: ex.existingFilesCount ?? 0,
              );
              if (!confirmed) return;
              return _deployPortalToRouter(isReadyMade: isReadyMade, forceOverwrite: true);
            }

            if (ex.code != 'TARGET_SELECTION_REQUIRED' || attempt == 2) rethrow;

            setState(() => _isPublishing = false);
            final next = await _showTargetSelectionDialog(
              routerName: selectedRouter.name,
              request: _TargetSelectionRequest.fromPortalException(ex),
            );
            if (next == null) {
              setState(() {
                _isPublishing = false;
                _isInspecting = false;
              });
              return;
            }
            setState(() => _isPublishing = true);
            localDecision = next;
          }
        }
        if (localRes == null) {
          setState(() {
            _isPublishing = false;
            _isInspecting = false;
          });
          return;
        }

        msg = localRes['message']?.toString() ??
            'تم رفع ملفات الصفحة محلياً — راجع مراحل التحقق قبل اعتبار البوابة تعمل.';
        stagingDir = localRes['stagingDirectory']?.toString();
        origProf = localRes['profileUpdated']?.toString();
        // The local result carries the SAME staged verification object as the
        // backend — it must reach the dialog instead of being thrown away.
        verificationMap = _asMap(localRes['verification']);
        publishOutcome = localRes['publishOutcome']?.toString();
        apiStatus = 'COMPLETED';
        verifiedFilesCount = _asInt(localRes['filesVerified']) ?? verifiedFilesCount;
      }

      // Persist active hotspot login method for cross-feature compatibility
      final storage = _getLocalStorage();
      if (isReadyMade) {
        storage?.setHotspotLoginMethod(_loginMethod);
      } else {
        final hasPw = _importedBundle?.report.hotspotFeatures['hasPassword'] ?? false;
        storage?.setHotspotLoginMethod(hasPw ? 'USER_PASS' : 'VOUCHER');
      }

      if (mounted) {
        _showSuccessDialog(
          routerName: selectedRouter.name,
          routerId: targetId,
          message: msg.toString(),
          // The verified file count comes from the publish result — the old
          // hardcoded `isReadyMade ? 3` claim is gone.
          filesCount: verifiedFilesCount,
          verification: verificationMap,
          apiStatus: apiStatus,
          publishOutcome: publishOutcome,
          stagingDirectory: stagingDir,
          originalHtmlDirectory: origDir,
          profileName: origProf,
        );
      }
    } catch (e) {
      if (mounted) {
        // Portal publish failures (override rejection, size verification,
        // verified rollback) must reach the user with their real details —
        // never collapsed into a generic message that hides the cause.
        final String message = e is PortalPublishException
            ? e.message
            : parseApiError(
                e,
                fallback: 'فشل رفع صفحة الهوتسبوت',
                networkMessage:
                    'تعذر الاتصال بالخادم لنشر صفحة الهوتسبوت — يرجى التأكد من توفر اتصال بالإنترنت',
              ).message;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(message),
            backgroundColor: const Color(0xFFEF4444),
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _isPublishing = false;
          _isInspecting = false;
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Smart Legacy Reconciliation: target-selection disambiguation
  // ---------------------------------------------------------------------------
  /// Extracts the structured `TARGET_SELECTION_REQUIRED` payload from the
  /// backend (NestJS HttpExceptionFilter → `error.code` + `error.details`).
  /// Returns null for every other failure so it can never swallow an error.
  static _TargetSelectionRequest? _extractTargetSelection(DioException err) {
    final raw = err.response?.data;
    Map<String, dynamic>? map;
    if (raw is Map) {
      map = Map<String, dynamic>.from(raw);
    } else if (raw is String && raw.trim().isNotEmpty) {
      try {
        final decoded = jsonDecode(raw);
        if (decoded is Map) map = Map<String, dynamic>.from(decoded);
      } catch (_) {
        return null;
      }
    }
    if (map == null) return null;

    final error = map['error'];
    final code = error is Map
        ? error['code']?.toString()
        : (map['code']?.toString() ?? error?.toString());
    if (code != 'TARGET_SELECTION_REQUIRED') return null;

    final details = (error is Map ? error['details'] : null) ?? map['details'];
    final detailsMap = details is Map ? Map<String, dynamic>.from(details) : const <String, dynamic>{};
    return _TargetSelectionRequest(
      message: (error is Map ? error['message'] : null)?.toString() ??
          map['message']?.toString() ??
          'تعذر تحديد الهدف المطلوب للنشر تلقائياً.',
      profileName: detailsMap['profileName']?.toString() ?? map['profileName']?.toString(),
      ownership: detailsMap['ownership']?.toString(),
      ownershipReason: detailsMap['ownershipReason']?.toString(),
      plan: detailsMap['plan'] is Map ? Map<String, dynamic>.from(detailsMap['plan'] as Map) : null,
      candidates: _candidateList(detailsMap['candidates'] ?? map['candidates']),
    );
  }

  /// The context binding the backend attached to the plan
  /// (`plan.approvalBinding`) — echoed back verbatim on approval so the
  /// server can verify the consent still matches the live target.
  static Map<String, dynamic>? _approvalBindingOf(_TargetSelectionRequest request) {
    final raw = request.plan?['approvalBinding'];
    if (raw is Map) return Map<String, dynamic>.from(raw);
    return null;
  }

  static List<Map<String, String>> _candidateList(dynamic raw) {
    if (raw is! List) return const [];
    return raw
        .whereType<Map>()
        .map((c) => Map<String, String>.from(
              c.map((k, v) => MapEntry(k.toString(), v?.toString() ?? '')),
            ))
        .toList();
  }

  /// Arabic disambiguation dialog: shows the suggested server / profile /
  /// interface / html-directory / ownership state + reason and a warning, and
  /// offers exactly: use suggested / pick another / cancel.
  Future<_TargetSelectionDecision?> _showTargetSelectionDialog({
    required String routerName,
    required _TargetSelectionRequest request,
  }) async {
    final plan = request.plan ?? const <String, dynamic>{};
    final suggestedServer =
        (plan['serverName']?.toString() ?? request.candidates.firstOrNull?['server'] ?? '')
            .trim();
    final suggestedProfile =
        (plan['profileName']?.toString() ?? request.profileName ?? '').trim();
    final suggestedInterface = (plan['interfaceName']?.toString() ?? '').trim();
    final htmlFrom = (plan['htmlDirectoryFrom']?.toString() ?? '').trim();
    final htmlTo = (plan['htmlDirectoryTo']?.toString() ?? '').trim();
    final reason = (plan['reason']?.toString() ?? '').trim();
    final ownership = (request.ownership ?? 'UNKNOWN').trim();

    final ownershipLabel = switch (ownership) {
      'APP_CANONICAL' => 'مثبتة (تعليق إدارة التطبيق)',
      'APP_CONFIGURED' => 'مثبتة (سجل تزويد التطبيق)',
      'APP_LOGGED' => 'مثبتة (سجل أوامر التطبيق)',
      _ => 'غير مثبتة (مورد قديم/غير معروف)',
    };

    // Dialog state lives OUTSIDE the StatefulBuilder so a rebuild (e.g. after
    // ticking a radio) keeps the user's in-progress choice.
    var showPicker = false;
    var pickedServer = suggestedServer;

    return showDialog<_TargetSelectionDecision>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) {
          return AlertDialog(
            backgroundColor: ctx.bgCard,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(18),
              side: const BorderSide(color: Color(0xFFF59E0B), width: 1.5),
            ),
            title: Row(
              children: [
                const Icon(Icons.rule_rounded, color: Color(0xFFF59E0B), size: 24),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'تحديد هدف النشر يدوياً',
                    style: TextStyle(
                        color: ctx.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
                  ),
                ),
              ],
            ),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    request.message,
                    style: TextStyle(color: ctx.textSecondary, fontSize: 13, height: 1.5),
                  ),
                  const SizedBox(height: 12),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: ctx.bgCard,
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: const Color(0xFFF59E0B).withOpacity(0.35)),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        _kv(ctx, 'الراوتر', routerName),
                        _kv(ctx, 'الخادم المقترح', suggestedServer.isEmpty ? '—' : suggestedServer),
                        _kv(ctx, 'البروفايل', suggestedProfile.isEmpty ? '—' : suggestedProfile),
                        _kv(ctx, 'الواجهة', suggestedInterface.isEmpty ? '—' : suggestedInterface),
                        _kv(ctx, 'html-directory الحالي', htmlFrom.isEmpty ? '—' : htmlFrom),
                        if (htmlTo.isNotEmpty) _kv(ctx, 'html-directory بعد النشر', htmlTo),
                        _kv(ctx, 'حالة الملكية', ownershipLabel),
                        if (reason.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 6),
                            child: Text(
                              'السبب: $reason',
                              style: TextStyle(color: ctx.textSecondary, fontSize: 12, height: 1.4),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 12),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: const Color(0xFFF59E0B).withOpacity(0.12),
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: const Color(0xFFF59E0B).withOpacity(0.3)),
                    ),
                    child: const Text(
                      'تحذير: لن يتغيّر أي إعداد على الراوتر قبل اختيارك. الاختيار "المقترح" يغيّر html-directory على البروفايل الظاهر أعلاه فقط، ولا يحذف أي خادم أو بروفايل أو واجهة.',
                      style: TextStyle(color: Color(0xFFF59E0B), fontSize: 12, height: 1.4),
                    ),
                  ),
                  if (showPicker) ...[
                    const SizedBox(height: 12),
                    Text(
                      'اختر خادماً آخر من المرشحين:',
                      style: TextStyle(color: ctx.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
                    ),
                    const SizedBox(height: 6),
                    for (final c in request.candidates)
                      RadioListTile<String>(
                        dense: true,
                        value: c['server'] ?? '',
                        groupValue: pickedServer,
                        onChanged: (v) => setDialogState(() => pickedServer = v ?? ''),
                        title: Text(
                          '${c['server'] ?? '?'} — بروفايل ${c['profile'] ?? '?'} — واجهة ${c['interface'] ?? '-'}',
                          style: TextStyle(color: ctx.textSecondary, fontSize: 12),
                        ),
                        subtitle: Text(
                          'ملكية: ${c['ownership'] ?? 'UNKNOWN'}',
                          style: TextStyle(color: ctx.textSecondary, fontSize: 11),
                        ),
                      ),
                  ],
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: Text('إلغاء', style: TextStyle(color: ctx.textSecondary)),
              ),
              if (request.candidates.isNotEmpty)
                TextButton(
                  onPressed: () =>
                      setDialogState(() => showPicker = !showPicker),
                  child: Text(
                    showPicker ? 'إخفاء القائمة' : 'اختيار خادم آخر',
                    style: const TextStyle(color: Color(0xFF3B82F6)),
                  ),
                ),
              ElevatedButton(
                onPressed: () => Navigator.of(ctx).pop(
                  showPicker && pickedServer.isNotEmpty && pickedServer != suggestedServer
                      ? _TargetSelectionDecision(approveHtmlDirectory: false, server: pickedServer)
                      : _TargetSelectionDecision(
                          approveHtmlDirectory: true,
                          server: null,
                          // Echo the backend's authoritative binding verbatim:
                          // the approval is only valid for THIS router, tenant,
                          // device, server, profile and both directory values.
                          approvalBinding: _approvalBindingOf(request),
                        ),
                ),
                style: ElevatedButton.styleFrom(
                  backgroundColor: const Color(0xFF10B981),
                  foregroundColor: Colors.white,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                ),
                child: const Text('استخدام المقترح'),
              ),
            ],
          );
        },
      ),
    );
  }

  static Widget _kv(BuildContext ctx, String k, String v) => Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('$k: ',
                style: TextStyle(color: ctx.textSecondary, fontSize: 12, fontWeight: FontWeight.bold)),
            Expanded(
              child: Text(v, style: TextStyle(color: ctx.textPrimary, fontSize: 12, height: 1.4)),
            ),
          ],
        ),
      );

  // ---------------------------------------------------------------------------
  // Dialogs: Overwrite Warning & Deployment Success
  // ---------------------------------------------------------------------------
  Future<bool> _showOverwriteWarningDialog({
    required String routerName,
    required String directoryName,
    required int existingFilesCount,
  }) async {
    final result = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) => AlertDialog(
        backgroundColor: ctx.bgCard,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(18),
          side: const BorderSide(color: Color(0xFFF59E0B), width: 1.5),
        ),
        title: Row(
          children: [
            const Icon(Icons.warning_amber_rounded, color: Color(0xFFF59E0B), size: 24),
            const SizedBox(width: 8),
            Text(
              'تأكيد استبدال الصفحة الحالية',
              style: TextStyle(color: ctx.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
            ),
          ],
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'المجلد ($directoryName) على الراوتر «$routerName» يحتوي بالفعل على ($existingFilesCount) ملفات لصفحة هوتسبوت سابقة.',
              style: TextStyle(color: ctx.textSecondary, fontSize: 13, height: 1.5),
            ),
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: const Color(0xFFF59E0B).withOpacity(0.12),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: const Color(0xFFF59E0B).withOpacity(0.3)),
              ),
              child: const Text(
                'تنبيه: متابعة الرفع ستستبدل ملفات صفحة تسجيل الدخول الحالية فوراً. تأكد من أنك أخذت نسخة احتياطية من إعدادات الراوتر أولاً.',
                style: TextStyle(color: Color(0xFFF59E0B), fontSize: 12, height: 1.4),
              ),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: Text('إلغاء', style: TextStyle(color: ctx.textSecondary)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFFEF4444),
              foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
            ),
            child: const Text('نعم، استبدل الصفحة الآن'),
          ),
        ],
      ),
    );
    return result ?? false;
  }

  /// Explicit "client network interface" field. It is intentionally FREE
  /// TEXT and never pre-filled: the interface must come from the operator (or
  /// from a future picker fed by a router read), never be guessed from the
  /// interface used to manage the router. Empty = discovery path.
  Widget _buildClientInterfaceField(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'واجهة شبكة العملاء (اختياري):',
          style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
        ),
        const SizedBox(height: 6),
        TextFormField(
          key: const Key('clientInterfaceField'),
          controller: _clientInterfaceController,
          onChanged: (_) => setState(() {}),
          decoration: InputDecoration(
            hintText: 'مثال: bridge-local — اتركها فارغة للاكتشاف التلقائي',
            hintStyle: const TextStyle(fontSize: 12, color: Color(0xFF94A3B8)),
            helperText:
                'تُستخدم لتأكيد الواجهة التي يخدمها خادم الهوتسبوت عند وجود عدة خوادم؛ لا يُشتق القيمة من واجهة الإدارة أبداً.',
            helperMaxLines: 2,
            filled: true,
            fillColor: context.bgScaffold,
            border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
            enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
            contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          ),
          style: const TextStyle(fontSize: 13),
        ),
      ],
    );
  }

  void _showSuccessDialog({
    required String routerName,
    required String routerId,
    required String message,
    int? filesCount,
    Map<String, dynamic>? verification,
    String? apiStatus,
    String? publishOutcome,
    String? stagingDirectory,
    String? originalHtmlDirectory,
    String? profileName,
  }) {
    // Evidence-driven rendering (see portal_publish_status_dialog.dart): the
    // title, icon, colour, message and file count all come from the actual
    // verification object — a PENDING or upload-only result can never be
    // displayed as a verified working portal.
    showPortalPublishStatusDialog(
      context: context,
      routerName: routerName,
      message: message,
      verification: verification,
      apiStatus: apiStatus,
      outcome: publishOutcome,
      verifiedFilesCount: filesCount,
      stagingDirectory: stagingDirectory,
      originalHtmlDirectory: originalHtmlDirectory,
      profileName: profileName,
      onDone: () => setState(() => _currentMode = PortalViewMode.twoOptions),
      onRollback: (String prof, String dir) async {
        try {
          final apiClient = ref.read(apiClientProvider);
          await apiClient.post(
            ApiEndpoints.portalRollbackProfile(routerId),
            data: {
              'profileName': prof,
              'htmlDirectory': dir,
            },
          );
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text('تم التراجع بنجاح وإعادة البروفايل ($prof) إلى ($dir).'),
                backgroundColor: const Color(0xFF10B981),
              ),
            );
          }
        } catch (e) {
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text('فشل أمر التراجع: $e'),
                backgroundColor: const Color(0xFFEF4444),
              ),
            );
          }
        }
      },
    );
  }

  /// Normalises a backend `verification` payload into a dialog-ready map.
  static Map<String, dynamic>? _asMap(dynamic value) {
    if (value is Map) return Map<String, dynamic>.from(value);
    return null;
  }

  /// Length of a `filesVerified` array (null when absent/not a list).
  static int? _asInt(dynamic value) {
    if (value is List) return value.length;
    if (value is int) return value;
    return null;
  }

  // ---------------------------------------------------------------------------
  // MAIN BUILD METHOD
  // ---------------------------------------------------------------------------
  @override
  Widget build(BuildContext context) {
    return WillPopScope(
      onWillPop: () async {
        _handleBack();
        return false;
      },
      child: Scaffold(
        backgroundColor: context.bgScaffold,
        appBar: AppBar(
          backgroundColor: context.bgCard,
          elevation: 0,
          leading: IconButton(
            icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 20),
            onPressed: _handleBack,
          ),
          title: Text(
            _getAppBarTitle(),
            style: TextStyle(color: context.textPrimary, fontWeight: FontWeight.bold, fontSize: 16),
          ),
        ),
        body: _buildCurrentView(),
      ),
    );
  }

  String _getAppBarTitle() {
    switch (_currentMode) {
      case PortalViewMode.twoOptions:
        return 'مصمم صفحات الهوتسبوت';
      case PortalViewMode.readyMade:
        return 'الصفحات الجاهزة';
      case PortalViewMode.imported:
        return 'استيراد صفحة من الهاتف';
    }
  }

  Widget _buildCurrentView() {
    switch (_currentMode) {
      case PortalViewMode.twoOptions:
        return _buildTwoOptionsHome();
      case PortalViewMode.readyMade:
        return _buildReadyMadeTemplatesView();
      case PortalViewMode.imported:
        return _buildImportedPortalView();
    }
  }

  // ===========================================================================
  // SCREEN 1: THE TWO DIRECT OPTIONS (HOME)
  // ===========================================================================
  Widget _buildTwoOptionsHome() {
    return SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Header Banner
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              gradient: const LinearGradient(
                colors: [Color(0xFF0F172A), Color(0xFF1E293B)],
                begin: Alignment.topRight,
                end: Alignment.bottomLeft,
              ),
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: AppTheme.primary.withOpacity(0.2)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: const Color(0xFF0EA5E9).withOpacity(0.15),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: const Icon(Icons.wifi_tethering_rounded, color: AppTheme.primary, size: 26),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'بوابة تسجيل دخول MikroTik',
                            style: TextStyle(color: context.textPrimary, fontSize: 16, fontWeight: FontWeight.bold),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            'اختر الطريقة المناسبة لإضافة صفحة تسجيل الدخول لشبكتك',
                            style: TextStyle(color: context.textSecondary, fontSize: 12),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(height: 24),

          // Option 1: Ready-Made Templates
          _buildOptionCard(
            title: 'إضافة صفحة من الصفحات الجاهزة',
            badgeText: 'قوالب جاهزة ومتوافقة',
            badgeColor: const Color(0xFF10B981),
            icon: Icons.palette_rounded,
            iconColor: AppTheme.primary,
            description:
                'اختر من بين نماذج تسجيل الدخول العصرية المصممة مسبقاً، عاين شكلها فورياً، وأضفها لراوترك بضغطة زر مع رفع كافة الموارد المتوافقة.',
            bulletPoints: [
              'نماذج عصرية (داكن، ستارلينك، ذهبي، وأبيض هادئ)',
              'معاينة حية وتفاعلية قبل الاعتماد',
              'متوافقة 100% مع متغيرات MikroTik Hotspot',
              'رفع تلقائي دون الحاجة لأي تعديل يدوي',
            ],
            buttonText: 'استعراض الصفحات الجاهزة ←',
            buttonColor: const Color(0xFF0EA5E9),
            onTap: () {
              setState(() => _currentMode = PortalViewMode.readyMade);
            },
          ),
          const SizedBox(height: 20),

          // Option 2: Import from Phone
          _buildOptionCard(
            title: 'استيراد صفحة من الهاتف',
            badgeText: 'يدعم HTML و ZIP',
            badgeColor: const Color(0xFFF59E0B),
            icon: Icons.folder_zip_rounded,
            iconColor: const Color(0xFFF59E0B),
            description:
                'استورد صفحة تسجيل دخول مصممة مسبقاً محفوظة على هاتفك (ملف HTML منفرد أو ملف ZIP كامل بموارده)، مع فحص الروابط والموارد ورفعها للراوتر.',
            bulletPoints: [
              'استيراد ملف HTML أو أرشيف ZIP كامل',
              'الحفاظ على بنية المجلدات (CSS، JS، الصور والخطوط)',
              'فحص سلامة الموارد وتنبيهك في حال وجود ملفات مفقودة',
              'تنبيهك للموارد الخارجية التي تحتاج Walled Garden',
            ],
            buttonText: _isProcessingFile ? 'جاري قراءة الملف...' : 'استيراد صفحة من الهاتف ←',
            buttonColor: const Color(0xFFF59E0B),
            isLoading: _isProcessingFile,
            onTap: _isProcessingFile ? null : _pickFileFromPhone,
          ),
        ],
      ),
    );
  }

  Widget _buildOptionCard({
    required String title,
    required String badgeText,
    required Color badgeColor,
    required IconData icon,
    required Color iconColor,
    required String description,
    required List<String> bulletPoints,
    required String buttonText,
    required Color buttonColor,
    required VoidCallback? onTap,
    bool isLoading = false,
  }) {
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: context.borderColor),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withOpacity(0.15),
            blurRadius: 10,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          borderRadius: BorderRadius.circular(18),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: iconColor.withOpacity(0.15),
                        borderRadius: BorderRadius.circular(14),
                      ),
                      child: Icon(icon, color: iconColor, size: 28),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  title,
                                  style: TextStyle(
                                    color: context.textPrimary,
                                    fontSize: 16,
                                    fontWeight: FontWeight.bold,
                                  ),
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                            decoration: BoxDecoration(
                              color: badgeColor.withOpacity(0.15),
                              borderRadius: BorderRadius.circular(6),
                              border: Border.all(color: badgeColor.withOpacity(0.3)),
                            ),
                            child: Text(
                              badgeText,
                              style: TextStyle(color: badgeColor, fontSize: 11, fontWeight: FontWeight.bold),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),
                Text(
                  description,
                  style: TextStyle(color: context.textSecondary, fontSize: 13, height: 1.5),
                ),
                const SizedBox(height: 14),
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: context.bgScaffold.withOpacity(0.7),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Column(
                    children: bulletPoints
                        .map(
                          (pt) => Padding(
                            padding: const EdgeInsets.symmetric(vertical: 3),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Icon(Icons.check_circle_outline_rounded, size: 15, color: Color(0xFF10B981)),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    pt,
                                    style: TextStyle(color: context.textPrimary.withOpacity(0.85), fontSize: 12),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        )
                        .toList(),
                  ),
                ),
                const SizedBox(height: 18),
                SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: ElevatedButton(
                    onPressed: onTap,
                    style: ElevatedButton.styleFrom(
                      backgroundColor: buttonColor,
                      foregroundColor: Colors.white,
                      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                      elevation: 0,
                    ),
                    child: isLoading
                        ? const SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                          )
                        : Text(
                            buttonText,
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              fontWeight: FontWeight.bold,
                              fontSize: 15,
                              height: 1.25,
                              color: Colors.white,
                            ),
                          ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  // ===========================================================================
  // SCREEN 2: READY-MADE TEMPLATES VIEWER & DEPLOYER
  // ===========================================================================
  Widget _buildReadyMadeTemplatesView() {
    final currentPreset = _presets[_selectedPresetKey] ?? _presets['MODERN_DARK']!;
    final routers = ref.watch(routersProvider).value ?? [];

    return SingleChildScrollView(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Selector header
          Text('اختر نموذج الصفحة الجاهزة:', style: TextStyle(color: context.textPrimary, fontSize: 14, fontWeight: FontWeight.bold)),
          const SizedBox(height: 10),

          // Horizontal Preset Selector
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: _presets.entries.map((entry) {
                final isSelected = entry.key == _selectedPresetKey;
                final data = entry.value;
                final primaryCol = data['primary'] as Color;
                return GestureDetector(
                  onTap: () {
                    final oldPreset = _presets[_selectedPresetKey];
                    final oldDefaultNet = oldPreset?['network'] as String? ?? '';
                    setState(() {
                      _selectedPresetKey = entry.key;
                      // Update network name if user hasn't customized it to something else
                      if (_networkNameController.text.trim().isEmpty || _networkNameController.text.trim() == oldDefaultNet) {
                        _networkNameController.text = data['network'] as String;
                      }
                    });
                    _getLocalStorage()?.setHotspotPreset(entry.key);
                  },
                  child: Container(
                    margin: const EdgeInsets.only(left: 10),
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                    decoration: BoxDecoration(
                      color: isSelected ? primaryCol.withOpacity(0.15) : context.bgCard,
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(
                        color: isSelected ? primaryCol : context.borderColor,
                        width: isSelected ? 1.8 : 1,
                      ),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Container(
                          width: 14,
                          height: 14,
                          decoration: BoxDecoration(
                            color: primaryCol,
                            shape: BoxShape.circle,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Text(
                          data['name'] as String,
                          style: TextStyle(
                            color: isSelected ? primaryCol : context.textPrimary,
                            fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                            fontSize: 12,
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              }).toList(),
            ),
          ),
          const SizedBox(height: 20),

          // Customization Controls Section (Network Name & Card Display Mode)
          _buildCustomizationControls(currentPreset),
          const SizedBox(height: 20),

          // Live Interactive Preview
          Text('معاينة حية لتصميم الصفحة:', style: TextStyle(color: context.textPrimary, fontSize: 14, fontWeight: FontWeight.bold)),
          const SizedBox(height: 10),
          _buildPhonePreviewFrame(currentPreset),
          const SizedBox(height: 20),

          // Target Router Selection & Deployment
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('الراوتر المستهدف لإضافة الصفحة:', style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold)),
                const SizedBox(height: 8),
                if (routers.isEmpty)
                  Text('لا توجد راوترات مضافة في حسابك حالياً.', style: TextStyle(color: context.textSecondary, fontSize: 12))
                else
                  DropdownButtonFormField<String>(
                    isExpanded: true,
                    value: _selectedRouterId ?? routers.first.id,
                    dropdownColor: context.bgCard,
                    style: TextStyle(color: context.textPrimary, fontSize: 13),
                    decoration: InputDecoration(
                      filled: true,
                      fillColor: context.bgScaffold,
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
                      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
                      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                    ),
                    items: routers.map((r) {
                      return DropdownMenuItem(
                        value: r.id,
                        child: Text('${r.name} (${r.host})', overflow: TextOverflow.ellipsis),
                      );
                    }).toList(),
                    onChanged: (val) {
                      if (val != null) setState(() => _selectedRouterId = val);
                    },
                  ),
                const SizedBox(height: 16),
                _buildClientInterfaceField(context),
                const SizedBox(height: 16),

                // Deploy Button
                SizedBox(
                  width: double.infinity,
                  height: 48,
                  child: ElevatedButton.icon(
                    onPressed: _isPublishing ? null : () => _deployPortalToRouter(isReadyMade: true),
                    icon: _isPublishing
                        ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                        : const Icon(Icons.cloud_upload_rounded),
                    label: Text(
                      _isPublishing ? (_isInspecting ? 'جاري فحص الراوتر...' : 'جاري الرفع والتحقق...') : 'إضافة الصفحة إلى الراوتر المحدد',
                      style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 14),
                    ),
                    style: ElevatedButton.styleFrom(
                      backgroundColor: const Color(0xFF0EA5E9),
                      foregroundColor: Colors.white,
                      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildCustomizationControls(Map<String, dynamic> currentPreset) {
    final primaryCol = currentPreset['primary'] as Color;

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: context.borderColor),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: primaryCol.withOpacity(0.12),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Icon(Icons.tune_rounded, color: primaryCol, size: 18),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'تعديل بيانات صفحة الدخول:',
                      style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      'خصص اسم الشبكة وطريقة تسجيل الدخول وستظهر مباشرة في المعاينة',
                      style: TextStyle(color: context.textSecondary, fontSize: 11),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),

          // 1. تعديل اسم الشبكة
          Text(
            '1. اسم الشبكة داخل صفحة الدخول (SSID):',
            style: TextStyle(color: context.textPrimary, fontSize: 12, fontWeight: FontWeight.bold),
          ),
          const SizedBox(height: 6),
          TextField(
            controller: _networkNameController,
            style: TextStyle(color: context.textPrimary, fontSize: 13),
            decoration: InputDecoration(
              hintText: currentPreset['network'] as String,
              hintStyle: TextStyle(color: context.textSecondary.withOpacity(0.6), fontSize: 12),
              prefixIcon: Icon(Icons.wifi_rounded, color: primaryCol, size: 18),
              suffixIcon: _networkNameController.text.trim().isNotEmpty &&
                      _networkNameController.text.trim() != (currentPreset['network'] as String)
                  ? IconButton(
                      icon: const Icon(Icons.refresh_rounded, size: 16),
                      tooltip: 'استعادة الاسم الافتراضي للنموذج',
                      onPressed: () {
                        setState(() {
                          _networkNameController.text = currentPreset['network'] as String;
                        });
                        _getLocalStorage()?.setHotspotNetworkName(currentPreset['network'] as String);
                      },
                    )
                  : null,
              filled: true,
              fillColor: context.bgScaffold,
              contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: BorderSide(color: context.borderColor),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: BorderSide(color: context.borderColor),
              ),
              focusedBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(10),
                borderSide: BorderSide(color: primaryCol, width: 1.5),
              ),
            ),
            onChanged: (val) {
              setState(() {});
              _getLocalStorage()?.setHotspotNetworkName(val.trim());
            },
          ),
          const SizedBox(height: 16),

          // 2. تحديد طريقة عرض بيانات الكرت
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                '2. طريقة عرض بيانات الكرت وتسجيل الدخول:',
                style: TextStyle(color: context.textPrimary, fontSize: 12, fontWeight: FontWeight.bold),
              ),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                decoration: BoxDecoration(
                  color: primaryCol.withOpacity(0.12),
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  _loginMethod == 'VOUCHER'
                      ? 'كود الكرت فقط'
                      : (_loginMethod == 'USER_PASS' ? 'مستخدم + باسورد' : 'الوضع المزدوج'),
                  style: TextStyle(color: primaryCol, fontSize: 10, fontWeight: FontWeight.bold),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Column(
            children: [
              // Option A: رقم الكرت فقط
              _buildLoginMethodOption(
                id: 'VOUCHER',
                title: 'اسم مستخدم فقط (كود الكرت / PIN)',
                subtitle: 'يظهر حقل واحد فقط لكود الكرت (يتطابق تلقائياً مع كلمة المرور)',
                icon: Icons.pin_rounded,
                activeColor: primaryCol,
                isSelected: _loginMethod == 'VOUCHER',
              ),
              const SizedBox(height: 8),
              // Option B: اسم مستخدم وكلمة مرور
              _buildLoginMethodOption(
                id: 'USER_PASS',
                title: 'اسم مستخدم وكلمة مرور منفصلين',
                subtitle: 'يظهر حقل اسم المستخدم وحقل مستقل لكلمة المرور للدخول',
                icon: Icons.badge_rounded,
                activeColor: primaryCol,
                isSelected: _loginMethod == 'USER_PASS',
              ),
              const SizedBox(height: 8),
              // Option C: الوضع المزدوج الذكي
              _buildLoginMethodOption(
                id: 'BOTH',
                title: 'الوضع المزدوج الذكي (يدعم النوعين معاً)',
                subtitle: 'يسمح بتسجيل الدخول بكود الكرت فقط أو باسم مستخدم وباسورد',
                icon: Icons.sync_alt_rounded,
                activeColor: primaryCol,
                isSelected: _loginMethod == 'BOTH',
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildLoginMethodOption({
    required String id,
    required String title,
    required String subtitle,
    required IconData icon,
    required Color activeColor,
    required bool isSelected,
  }) {
    return GestureDetector(
      onTap: () {
        setState(() => _loginMethod = id);
        _getLocalStorage()?.setHotspotLoginMethod(id);
      },
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 180),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
        decoration: BoxDecoration(
          color: isSelected ? activeColor.withOpacity(0.12) : context.bgScaffold,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(
            color: isSelected ? activeColor : context.borderColor,
            width: isSelected ? 1.6 : 1,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  icon,
                  size: 16,
                  color: isSelected ? activeColor : context.textSecondary,
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(
                      color: isSelected ? activeColor : context.textPrimary,
                      fontSize: 12,
                      fontWeight: isSelected ? FontWeight.bold : FontWeight.w600,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Icon(
                  isSelected ? Icons.check_circle_rounded : Icons.radio_button_unchecked_rounded,
                  size: 15,
                  color: isSelected ? activeColor : context.textSecondary.withOpacity(0.5),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              subtitle,
              style: TextStyle(
                color: context.textSecondary,
                fontSize: 10,
                height: 1.3,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPhonePreviewFrame(Map<String, dynamic> data) {
    final bgColor = data['bg'] as Color;
    final cardColor = data['card'] as Color;
    final primaryColor = data['primary'] as Color;
    final textColor = data['text'] as Color;
    final customNetwork = _networkNameController.text.trim();
    final networkName = customNetwork.isNotEmpty ? customNetwork : (data['network'] as String);

    return Center(
      child: Container(
        width: 320,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: bgColor,
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: Colors.white.withOpacity(0.15), width: 2),
          boxShadow: [
            BoxShadow(
              color: primaryColor.withOpacity(0.2),
              blurRadius: 18,
              offset: const Offset(0, 6),
            ),
          ],
        ),
        child: Column(
          children: [
            // Speaker notch
            Container(
              width: 50,
              height: 4,
              decoration: BoxDecoration(
                color: Colors.white.withOpacity(0.3),
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            const SizedBox(height: 14),

            // Network Logo / Name
            Text(
              networkName,
              style: TextStyle(color: textColor, fontSize: 15, fontWeight: FontWeight.bold),
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 12),

            // Card
            Container(
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: cardColor,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: Colors.white.withOpacity(0.08)),
              ),
              child: Column(
                children: [
                  Icon(Icons.wifi_rounded, color: primaryColor, size: 36),
                  const SizedBox(height: 8),
                  Text(
                    data['title'] as String,
                    style: TextStyle(color: textColor, fontSize: 15, fontWeight: FontWeight.bold),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    data['subtitle'] as String,
                    textAlign: TextAlign.center,
                    style: TextStyle(color: textColor.withOpacity(0.7), fontSize: 11),
                  ),
                  const SizedBox(height: 14),

                  // Login Inputs depending on _loginMethod
                  if (_loginMethod == 'USER_PASS') ...[
                    // Username Field
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: Colors.black.withOpacity(0.25),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: Colors.white.withOpacity(0.1)),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.person_outline_rounded, color: primaryColor, size: 16),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'اسم المستخدم (المطبوع على الكرت)',
                              style: TextStyle(color: textColor.withOpacity(0.6), fontSize: 11),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 8),
                    // Password Field
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: Colors.black.withOpacity(0.25),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: Colors.white.withOpacity(0.1)),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.lock_outline_rounded, color: primaryColor, size: 16),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'كلمة المرور (••••••••)',
                              style: TextStyle(color: textColor.withOpacity(0.6), fontSize: 11),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ] else if (_loginMethod == 'BOTH') ...[
                    // Dual mode: Username or PIN with optional password
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: Colors.black.withOpacity(0.25),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: Colors.white.withOpacity(0.1)),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.person_outline_rounded, color: primaryColor, size: 16),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'اسم المستخدم أو كود الكرت',
                              style: TextStyle(color: textColor.withOpacity(0.6), fontSize: 11),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 8),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: Colors.black.withOpacity(0.25),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: Colors.white.withOpacity(0.1)),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.lock_outline_rounded, color: primaryColor, size: 16),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'كلمة المرور (اتركها فارغة لكروت الـ PIN)',
                              style: TextStyle(color: textColor.withOpacity(0.4), fontSize: 10),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ] else ...[
                    // Voucher Single Input box
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      decoration: BoxDecoration(
                        color: Colors.black.withOpacity(0.25),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: Colors.white.withOpacity(0.1)),
                      ),
                      child: Row(
                        children: [
                          Icon(Icons.credit_card, color: primaryColor, size: 16),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'أدخل كود كرت الإنترنت (PIN)',
                              style: TextStyle(color: textColor.withOpacity(0.6), fontSize: 11),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                  const SizedBox(height: 12),

                  // Submit button
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(vertical: 10),
                    decoration: BoxDecoration(
                      color: primaryColor,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    alignment: Alignment.center,
                    child: const Text(
                      'تسجيل الدخول والاتصال',
                      style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 12),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 10),
            Text(
              data['footer'] as String,
              style: TextStyle(color: textColor.withOpacity(0.4), fontSize: 10),
            ),
          ],
        ),
      ),
    );
  }

  // ===========================================================================
  // SCREEN 3: IMPORTED PORTAL FROM PHONE (VALIDATION, ASSETS, DEPLOY)
  // ===========================================================================
  Widget _buildImportedPortalView() {
    final bundle = _importedBundle;
    final routers = ref.watch(routersProvider).value ?? [];

    if (bundle == null) {
      return Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.file_upload_outlined, size: 48, color: Color(0xFFF59E0B)),
            const SizedBox(height: 12),
            Text('لم يتم اختيار ملف بعد', style: TextStyle(color: context.textPrimary, fontSize: 16)),
            const SizedBox(height: 8),
            ElevatedButton(
              onPressed: _pickFileFromPhone,
              child: const Text('اختيار ملف صفحة (HTML أو ZIP)'),
            ),
          ],
        ),
      );
    }

    final report = bundle.report;

    return SingleChildScrollView(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Re-pick button header
          Row(
            children: [
              Expanded(
                child: Text(
                  'تفاصيل الحزمة المستوردة: ${bundle.bundleName}',
                  style: TextStyle(color: context.textPrimary, fontSize: 14, fontWeight: FontWeight.bold),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              TextButton.icon(
                onPressed: _pickFileFromPhone,
                icon: const Icon(Icons.replay_rounded, size: 16),
                label: const Text('تغيير الملف'),
              ),
            ],
          ),
          const SizedBox(height: 12),

          // Summary Stats Cards
          Row(
            children: [
              _buildStatBadge(
                title: 'إجمالي الملفات',
                value: '${bundle.files.length} ملف',
                icon: Icons.folder_rounded,
                color: AppTheme.primary,
              ),
              const SizedBox(width: 10),
              _buildStatBadge(
                title: 'الحجم الكلي',
                value: '${(bundle.totalBytes / 1024).toStringAsFixed(1)} KB',
                icon: Icons.data_usage_rounded,
                color: const Color(0xFF10B981),
              ),
              const SizedBox(width: 10),
              _buildStatBadge(
                title: 'حالة الفحص',
                value: report.isValid ? 'سليم وجاهز' : 'توجد أخطاء',
                icon: report.isValid ? Icons.verified_rounded : Icons.error_outline_rounded,
                color: report.isValid ? const Color(0xFF10B981) : const Color(0xFFEF4444),
              ),
            ],
          ),
          const SizedBox(height: 16),

          // Safety & Compatibility Report Box
          _buildValidationReportCard(report),
          const SizedBox(height: 16),

          // File List Preview
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Icon(Icons.list_alt_rounded, size: 18, color: Color(0xFF0EA5E9)),
                    const SizedBox(width: 8),
                    Text('الملفات المتضمنة في الحزمة:', style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold)),
                  ],
                ),
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: bundle.files.map((f) {
                    final isMain = f.path.toLowerCase() == (bundle.mainHtmlPath?.toLowerCase() ?? '');
                    return Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                      decoration: BoxDecoration(
                        color: isMain ? const Color(0xFF0EA5E9).withOpacity(0.15) : context.bgScaffold,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: isMain ? const Color(0xFF0EA5E9) : context.borderColor),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            isMain ? Icons.star_rounded : (f.isBinary ? Icons.image_outlined : Icons.code_rounded),
                            size: 14,
                            color: isMain ? const Color(0xFF0EA5E9) : context.textSecondary,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            f.path,
                            style: TextStyle(
                              color: isMain ? const Color(0xFF0EA5E9) : context.textPrimary,
                              fontSize: 11,
                              fontWeight: isMain ? FontWeight.bold : FontWeight.normal,
                            ),
                          ),
                        ],
                      ),
                    );
                  }).toList(),
                ),
              ],
            ),
          ),
          const SizedBox(height: 20),

          // Target Router Selection & Deployment
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: context.bgCard,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: context.borderColor),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('الراوتر المستهدف لرفع الصفحة:', style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold)),
                const SizedBox(height: 8),
                if (routers.isEmpty)
                  Text('لا توجد راوترات مضافة في حسابك حالياً.', style: TextStyle(color: context.textSecondary, fontSize: 12))
                else
                  DropdownButtonFormField<String>(
                    isExpanded: true,
                    value: _selectedRouterId ?? routers.first.id,
                    dropdownColor: context.bgCard,
                    style: TextStyle(color: context.textPrimary, fontSize: 13),
                    decoration: InputDecoration(
                      filled: true,
                      fillColor: context.bgScaffold,
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
                      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: BorderSide(color: context.borderColor)),
                      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                    ),
                    items: routers.map((r) {
                      return DropdownMenuItem(
                        value: r.id,
                        child: Text('${r.name} (${r.host})', overflow: TextOverflow.ellipsis),
                      );
                    }).toList(),
                    onChanged: (val) {
                      if (val != null) setState(() => _selectedRouterId = val);
                    },
                  ),
                const SizedBox(height: 16),
                _buildClientInterfaceField(context),
                const SizedBox(height: 16),

                // Deploy Button
                SizedBox(
                  width: double.infinity,
                  height: 48,
                  child: ElevatedButton.icon(
                    onPressed: (_isPublishing || !report.isValid)
                        ? null
                        : () => _deployPortalToRouter(isReadyMade: false),
                    icon: _isPublishing
                        ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                        : const Icon(Icons.cloud_upload_rounded),
                    label: Text(
                      _isPublishing
                          ? (_isInspecting ? 'جاري فحص الراوتر...' : 'جاري الرفع والتحقق...')
                          : 'نشر الصفحة إلى الراوتر المحدد',
                      style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 14),
                    ),
                    style: ElevatedButton.styleFrom(
                      backgroundColor: const Color(0xFFF59E0B),
                      foregroundColor: Colors.white,
                      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildStatBadge({
    required String title,
    required String value,
    required IconData icon,
    required Color color,
  }) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 8),
        decoration: BoxDecoration(
          color: color.withOpacity(0.12),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: color.withOpacity(0.3)),
        ),
        child: Column(
          children: [
            Icon(icon, color: color, size: 20),
            const SizedBox(height: 4),
            Text(title, style: TextStyle(color: context.textSecondary, fontSize: 10)),
            const SizedBox(height: 2),
            Text(value, style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.bold), maxLines: 1, overflow: TextOverflow.ellipsis),
          ],
        ),
      ),
    );
  }

  Widget _buildValidationReportCard(PortalValidationReport report) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: context.bgCard,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: report.errors.isNotEmpty ? const Color(0xFFEF4444) : (report.warnings.isNotEmpty ? const Color(0xFFF59E0B) : const Color(0xFF10B981))),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                report.errors.isNotEmpty
                    ? Icons.cancel_rounded
                    : (report.warnings.isNotEmpty ? Icons.warning_rounded : Icons.check_circle_rounded),
                color: report.errors.isNotEmpty
                    ? const Color(0xFFEF4444)
                    : (report.warnings.isNotEmpty ? const Color(0xFFF59E0B) : const Color(0xFF10B981)),
                size: 20,
              ),
              const SizedBox(width: 8),
              Text(
                'تقرير الفحص التلقائي لسلامة الصفحة:',
                style: TextStyle(color: context.textPrimary, fontSize: 13, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          const SizedBox(height: 10),

          // Errors
          if (report.errors.isNotEmpty) ...[
            ...report.errors.map(
              (err) => Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(Icons.close, color: Color(0xFFEF4444), size: 14),
                    const SizedBox(width: 6),
                    Expanded(child: Text(err, style: const TextStyle(color: Color(0xFFEF4444), fontSize: 11, height: 1.4))),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 6),
          ],

          // Warnings
          if (report.warnings.isNotEmpty) ...[
            ...report.warnings.map(
              (warn) => Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Icon(Icons.info_outline, color: Color(0xFFF59E0B), size: 14),
                    const SizedBox(width: 6),
                    Expanded(child: Text(warn, style: const TextStyle(color: Color(0xFFF59E0B), fontSize: 11, height: 1.4))),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 6),
          ],

          // Feature checklist
          Divider(color: context.borderColor),
          Wrap(
            spacing: 12,
            runSpacing: 6,
            children: [
              _buildFeatureCheck(label: 'فورم تسجيل الدخول', isPresent: report.hotspotFeatures['hasLoginForm'] ?? false),
              _buildFeatureCheck(label: 'حقل اسم المستخدم/الكرت', isPresent: report.hotspotFeatures['hasUsername'] ?? false),
              _buildFeatureCheck(label: 'حقل كلمة المرور (password)', isPresent: report.hotspotFeatures['hasPassword'] ?? false),
              _buildFeatureCheck(label: 'متغير الخطأ \$(error)', isPresent: report.hotspotFeatures['hasErrorVariable'] ?? false),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildFeatureCheck({required String label, required bool isPresent}) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(
          isPresent ? Icons.check_circle_rounded : Icons.radio_button_unchecked_rounded,
          size: 13,
          color: isPresent ? const Color(0xFF10B981) : context.textSecondary,
        ),
        const SizedBox(width: 4),
        Text(
          label,
          style: TextStyle(
            color: isPresent ? const Color(0xFF10B981) : context.textSecondary,
            fontSize: 11,
          ),
        ),
      ],
    );
  }
}

/// Structured `TARGET_SELECTION_REQUIRED` payload coming from either the
/// backend (NestJS exception filter) or the local LAN publish service.
class _TargetSelectionRequest {
  const _TargetSelectionRequest({
    required this.message,
    this.profileName,
    this.ownership,
    this.ownershipReason,
    this.plan,
    this.candidates = const [],
  });

  final String message;
  final String? profileName;
  final String? ownership;
  final String? ownershipReason;
  final Map<String, dynamic>? plan;
  final List<Map<String, String>> candidates;

  /// Builds the same request from the local `PortalPublishException`, which
  /// already carries `plan` + `candidates` (see hotspot_reconciliation.dart).
  factory _TargetSelectionRequest.fromPortalException(PortalPublishException ex) {
    return _TargetSelectionRequest(
      message: ex.message,
      profileName: ex.profileName,
      ownership: ex.ownership ?? 'UNKNOWN',
      ownershipReason: ex.ownershipReason,
      plan: ex.plan,
      candidates: (ex.candidates ?? const <Map<String, String>>[]),
    );
  }
}

/// The user's answer to the disambiguation dialog.
class _TargetSelectionDecision {
  const _TargetSelectionDecision({
    required this.approveHtmlDirectory,
    this.server,
    this.approvalBinding,
  });

  /// "use the suggested target" ? approve the html-directory switch.
  final bool approveHtmlDirectory;

  /// "pick another" ? explicit server name narrowing hint.
  final String? server;

  /// Context binding echoed from `plan.approvalBinding`: the approval only
  /// applies to that exact router/tenant/device/server/profile/directory set.
  /// A changed target or value on retry voids it (the backend stops again
  /// with TARGET_SELECTION_REQUIRED and the dialog is shown anew).
  final Map<String, dynamic>? approvalBinding;
}
