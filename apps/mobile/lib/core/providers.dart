import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:dio/dio.dart';
import 'models/models.dart';
import 'network/api_client.dart';
import 'storage/local_storage.dart';
import 'sync/offline_sync_manager.dart';
import 'constants/api_endpoints.dart';
import 'services/backup_downloader.dart';
import 'services/card_template_import_service.dart';
import 'services/card_pdf_archive_service.dart';
import 'services/mikrotik_discovery_service.dart';
import '../features/auto_provisioning/services/auto_provisioning_service.dart';

/// Unwraps NestJS TransformInterceptor envelopes (`{ success, data: ... }`) safely
/// without ever treating HTTP 200 alone as operation success.
Map<String, dynamic> unwrapApiEnvelope(dynamic raw) {
  if (raw is! Map) {
    return <String, dynamic>{};
  }
  final outer = Map<String, dynamic>.from(raw);
  final inner = outer['data'];
  if (inner is Map) {
    final unwrapped = Map<String, dynamic>.from(inner);
    if (!unwrapped.containsKey('success') && outer.containsKey('success')) {
      unwrapped['success'] = outer['success'];
    }
    if (!unwrapped.containsKey('message') && outer.containsKey('message')) {
      unwrapped['message'] = outer['message'];
    }
    return unwrapped;
  }
  return outer;
}

class ApiErrorDetails {
  final String message;
  final bool isNetworkError;
  final int? statusCode;

  const ApiErrorDetails({
    required this.message,
    this.isNetworkError = false,
    this.statusCode,
  });
}

String? _normalizeErrorField(dynamic val) {
  if (val is List) {
    final joined = val
        .map((item) => item.toString().trim())
        .where((s) => s.isNotEmpty)
        .join(' | ');
    return joined.isNotEmpty ? joined : null;
  }
  if (val != null) {
    final str = val.toString().trim();
    if (str.isNotEmpty) return str;
  }
  return null;
}

/// Extracts human-readable Arabic/server error messages from NestJS `{ message }`
/// or `{ error: { code, message } }` payloads, distinguishing offline/network failures.
ApiErrorDetails parseApiError(
  Object e, {
  required String fallback,
  String? networkMessage,
}) {
  if (e is DioException) {
    final statusCode = e.response?.statusCode;
    dynamic raw = e.response?.data;

    if (raw is String && raw.trim().isNotEmpty) {
      try {
        raw = jsonDecode(raw);
      } catch (_) {}
    }

    if (raw is Map) {
      final map = Map<String, dynamic>.from(raw);
      String? extracted = _normalizeErrorField(map['message']);
      if (extracted == null && map['error'] is Map) {
        extracted = _normalizeErrorField((map['error'] as Map)['message']);
      } else if (extracted == null && map['error'] != null) {
        extracted = _normalizeErrorField(map['error']);
      }

      if (extracted != null) {
        return ApiErrorDetails(message: extracted, statusCode: statusCode);
      }
      if (statusCode == 401) {
        return ApiErrorDetails(
          message: 'انتهت جلسة تسجيل الدخول. يرجى إعادة تسجيل الدخول مجدداً.',
          statusCode: statusCode,
        );
      }
      return ApiErrorDetails(message: fallback, statusCode: statusCode);
    }

    if (e.type == DioExceptionType.receiveTimeout) {
      return ApiErrorDetails(
        message: 'انتهت مهلة استلام البيانات من الخادم (Receive Timeout). يرجى التحقق من اتصال الشبكة بالراوتر.',
        isNetworkError: true,
      );
    }

    if (e.response == null &&
        (e.type == DioExceptionType.connectionTimeout ||
            e.type == DioExceptionType.sendTimeout ||
            e.type == DioExceptionType.connectionError ||
            e.type == DioExceptionType.unknown)) {
      return ApiErrorDetails(
        message: networkMessage ??
            'تعذر الوصول إلى سيرفر النظام — تأكد من توفر اتصال بالإنترنت على الهاتف وحاول مجدداً.',
        isNetworkError: true,
      );
    }

    return ApiErrorDetails(message: fallback, statusCode: statusCode);
  }
  return ApiErrorDetails(message: fallback);
}

// Initialized at main startup
final localStorageProvider = Provider<LocalStorage>((ref) {
  throw UnimplementedError();
});

// App Theme Mode Notifier (supports 'dark', 'light', 'system', defaults to 'system')
class ThemeModeNotifier extends Notifier<ThemeMode> {
  @override
  ThemeMode build() {
    final storage = ref.watch(localStorageProvider);
    final saved = storage.getThemeMode();
    switch (saved) {
      case 'light':
        return ThemeMode.light;
      case 'dark':
        return ThemeMode.dark;
      case 'system':
      default:
        return ThemeMode.system;
    }
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    state = mode;
    final storage = ref.read(localStorageProvider);
    final str = mode == ThemeMode.light
        ? 'light'
        : mode == ThemeMode.system
            ? 'system'
            : 'dark';
    await storage.setThemeMode(str);
  }

  Future<void> toggleTheme() async {
    if (state == ThemeMode.light) {
      await setThemeMode(ThemeMode.dark);
    } else if (state == ThemeMode.dark) {
      await setThemeMode(ThemeMode.light);
    } else {
      // In system mode: toggle to opposite of current system brightness
      final brightness = WidgetsBinding.instance.platformDispatcher.platformBrightness;
      if (brightness == Brightness.dark) {
        await setThemeMode(ThemeMode.light);
      } else {
        await setThemeMode(ThemeMode.dark);
      }
    }
  }
}

final themeModeProvider = NotifierProvider<ThemeModeNotifier, ThemeMode>(ThemeModeNotifier.new);

final apiClientProvider = Provider<ApiClient>((ref) {
  final storage = ref.watch(localStorageProvider);
  return ApiClient(
    localStorage: storage,
    onSessionExpired: () {
      ref.read(currentUserProvider.notifier).setUser(null);
    },
  );
});

final syncManagerProvider = Provider<OfflineSyncManager>((ref) {
  final apiClient = ref.watch(apiClientProvider);
  final storage = ref.watch(localStorageProvider);
  return OfflineSyncManager(apiClient: apiClient, localStorage: storage);
});

final cardPdfArchiveServiceProvider = Provider<CardPdfArchiveService>((ref) {
  final apiClient = ref.watch(apiClientProvider);
  return CardPdfArchiveService(apiClient: apiClient);
});

final autoProvisioningServiceProvider = Provider<AutoProvisioningService>((ref) {
  final apiClient = ref.watch(apiClientProvider);
  return AutoProvisioningService(apiClient: apiClient);
});

// Auth user state notifier
class CurrentUserNotifier extends Notifier<AuthUser?> {
  @override
  AuthUser? build() {
    final storage = ref.watch(localStorageProvider);
    return storage.getUser();
  }

  void setUser(AuthUser? user) {
    state = user;
    if (user == null) {
      RoutersNotifier.clearSessionPasswords();
      ref.invalidate(tenantQuotaProvider);
    }
  }

  Future<void> fetchMe() async {
    final apiClient = ref.read(apiClientProvider);
    final storage = ref.read(localStorageProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.authMe);
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      if (data is Map<String, dynamic>) {
        final updatedUser = AuthUser.fromJson(data);
        await storage.setUser(updatedUser);
        state = updatedUser;
        ref.read(tenantQuotaProvider.notifier).fetchFresh(updatedUser.tenantId);
      }
    } catch (_) {}
  }

  Future<Map<String, dynamic>> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.changePassword,
        data: {
          'currentPassword': currentPassword,
          'newPassword': newPassword,
        },
      );
      final raw = res.data;
      if (raw is Map<String, dynamic>) {
        return raw;
      }
      return {'success': true, 'message': 'تم تغيير كلمة المرور بنجاح'};
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'كلمة المرور الحالية غير صحيحة',
        networkMessage: 'تعذر الاتصال بالخادم لتغيير كلمة المرور',
      );
      return {'success': false, 'message': details.message};
    }
  }

  Future<Map<String, dynamic>> deleteAccount({
    required String password,
    String? reason,
    bool? confirmDeleteOrganization,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.delete(
        ApiEndpoints.deleteAccount,
        data: {
          'password': password,
          if (reason != null && reason.trim().isNotEmpty) 'reason': reason.trim(),
          if (confirmDeleteOrganization == true) 'confirmDeleteOrganization': true,
        },
      );
      final raw = res.data;
      if (raw is Map<String, dynamic>) {
        return raw;
      }
      return {'success': true, 'message': 'تم حذف الحساب بنجاح'};
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'فشل حذف الحساب',
        networkMessage: 'تعذر الاتصال بالخادم لحذف الحساب',
      );
      return {'success': false, 'message': details.message};
    }
  }
}

final currentUserProvider = NotifierProvider<CurrentUserNotifier, AuthUser?>(
  CurrentUserNotifier.new,
);

// Online / Offline mode state notifier
class IsOnlineModeNotifier extends Notifier<bool> {
  @override
  bool build() => true;

  void setMode(bool isOnline) {
    state = isOnline;
  }

  Future<bool> checkHealth() async {
    final syncManager = ref.read(syncManagerProvider);
    final isHealthy = await syncManager.checkServerHealth();
    state = isHealthy;
    return isHealthy;
  }
}

final isOnlineModeProvider = NotifierProvider<IsOnlineModeNotifier, bool>(
  IsOnlineModeNotifier.new,
);

// Reserved Cards list state notifier
class OfflineCardsNotifier extends Notifier<List<OfflineCardModel>> {
  @override
  List<OfflineCardModel> build() {
    final storage = ref.watch(localStorageProvider);
    return storage.getOfflineCards();
  }

  void refresh() {
    final storage = ref.read(localStorageProvider);
    state = storage.getOfflineCards();
  }

  void updateStatus(String cardId, String status) {
    final storage = ref.read(localStorageProvider);
    storage.updateCardStatus(cardId, status);
    refresh();
  }
}

final offlineCardsProvider = NotifierProvider<OfflineCardsNotifier, List<OfflineCardModel>>(
  OfflineCardsNotifier.new,
);

// Server available cards count state notifier
class ServerAvailableCardsNotifier extends Notifier<int> {
  @override
  int build() {
    final storage = ref.watch(localStorageProvider);
    return storage.getServerAvailableCards();
  }

  void refresh() {
    final storage = ref.read(localStorageProvider);
    state = storage.getServerAvailableCards();
  }

  void setCount(int count) {
    final storage = ref.read(localStorageProvider);
    storage.setServerAvailableCards(count);
    state = count;
  }
}

final serverAvailableCardsProvider = NotifierProvider<ServerAvailableCardsNotifier, int>(
  ServerAvailableCardsNotifier.new,
);

// Pending mutations list state notifier
class PendingMutationsNotifier extends Notifier<List<OfflineMutationModel>> {
  @override
  List<OfflineMutationModel> build() {
    final storage = ref.watch(localStorageProvider);
    return storage.getMutations();
  }

  void refresh() {
    final storage = ref.read(localStorageProvider);
    state = storage.getMutations();
  }
}

final pendingMutationsProvider = NotifierProvider<PendingMutationsNotifier, List<OfflineMutationModel>>(
  PendingMutationsNotifier.new,
);

// Cached profiles list state notifier (router-isolated + stale-response guarded)
class CachedProfilesNotifier extends Notifier<List<HotspotProfileModel>> {
  int _activeRequestId = 0;

  @override
  List<HotspotProfileModel> build() {
    final storage = ref.watch(localStorageProvider);
    final selectedId = ref.watch(selectedRouterIdProvider);
    return storage.getCachedProfiles(deviceId: selectedId);
  }

  Future<void> fetchProfiles({String? deviceId}) async {
    final apiClient = ref.read(apiClientProvider);
    final storage = ref.read(localStorageProvider);
    final targetDeviceId = deviceId ?? ref.read(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;

    try {
      final endpoint = (targetDeviceId != null && targetDeviceId.isNotEmpty)
          ? '/devices/$targetDeviceId/hotspot/profiles'
          : ApiEndpoints.hotspotProfiles;
      final response = await apiClient.get(endpoint);
      if (reqId != _activeRequestId ||
          (deviceId == null && ref.read(selectedRouterIdProvider) != targetDeviceId)) {
        return;
      }
      final raw = response.data;
      final payload = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      List list = [];
      if (payload is List) {
        list = payload;
      } else if (raw is List) {
        list = raw;
      }

      final profiles = list
          .map((p) => HotspotProfileModel.fromJson(p as Map<String, dynamic>))
          .where((p) => targetDeviceId == null || p.deviceId == targetDeviceId)
          .toList();
      await storage.saveCachedProfiles(profiles, deviceId: targetDeviceId);
      if (reqId == _activeRequestId &&
          (deviceId != null || ref.read(selectedRouterIdProvider) == targetDeviceId)) {
        state = profiles;
      }
      return;
    } catch (_) {}

    if (reqId == _activeRequestId) {
      state = storage.getCachedProfiles(deviceId: targetDeviceId);
    }
  }

  void refreshFromStorage() {
    final storage = ref.read(localStorageProvider);
    final selectedId = ref.read(selectedRouterIdProvider);
    state = storage.getCachedProfiles(deviceId: selectedId);
  }

  Future<List<String>> fetchIpPools(String deviceId) async {
    try {
      final apiClient = ref.read(apiClientProvider);
      final res = await apiClient.get('/devices/$deviceId/hotspot/pools');
      final raw = res.data;
      final list = raw is List ? raw : (raw is Map && raw['data'] is List ? raw['data'] as List : []);
      return list
          .map((e) => e is Map ? (e['name']?.toString() ?? '') : e.toString())
          .where((n) => n.isNotEmpty)
          .toList();
    } catch (_) {
      return [];
    }
  }

  Future<Map<String, dynamic>> createProfile({
    required String name,
    required String deviceId,
    String? displayName,
    String? rateLimit,
    String? sessionTimeout,
    String? idleTimeout,
    String? keepaliveTimeout,
    String? validity,
    double? price,
    int? sharedUsers,
    String? addressPool,
    bool? addMacCookie,
    String? macCookieTimeout,
    String? onLogin,
    String? onLoginMode,
    double? dataLimitGb,
    double? dataLimitMb,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    final routers = ref.read(routersProvider).asData?.value ?? [];
    final router = routers.where((r) => r.id == deviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan && router.cloudStatus != 'ONLINE';

    try {
      final res = await apiClient.post(
        ApiEndpoints.hotspotProfiles,
        data: {
          'name': name.trim(),
          'deviceId': deviceId,
          if (displayName != null && displayName.isNotEmpty) 'displayName': displayName.trim(),
          if (rateLimit != null) 'rateLimit': rateLimit.trim(),
          if (sessionTimeout != null) 'sessionTimeout': sessionTimeout.trim(),
          if (idleTimeout != null) 'idleTimeout': idleTimeout.trim(),
          if (keepaliveTimeout != null) 'keepaliveTimeout': keepaliveTimeout.trim(),
          'validity': validity != null && validity.isNotEmpty ? validity.trim() : null,
          if (price != null) 'price': price,
          if (sharedUsers != null) 'sharedUsers': sharedUsers,
          if (addressPool != null) 'addressPool': addressPool.trim(),
          if (addMacCookie != null) 'addMacCookie': addMacCookie,
          if (macCookieTimeout != null) 'macCookieTimeout': macCookieTimeout.trim(),
          if (onLogin != null) 'onLogin': onLogin,
          if (onLoginMode != null) 'onLoginMode': onLoginMode,
          if (dataLimitMb != null) 'dataLimitMb': dataLimitMb,
          if (dataLimitMb == null && dataLimitGb != null) 'dataLimitGb': dataLimitGb,
          if (dataLimitMb == null && dataLimitGb == null) 'dataLimitGb': null,
          if (isLocalOnly) 'syncToRouter': false,
        },
      );
      await fetchProfiles();

      // If Private LAN router, push profile directly over Wi-Fi LAN if local session password is known
      bool localSynced = false;
      if (isLocalOnly) {
        final sessionPassword = ref.read(routersProvider.notifier).getSessionPassword(deviceId);
        if (sessionPassword != null) {
          try {
            final discovery = ref.read(mikrotikDiscoveryServiceProvider);
            localSynced = await discovery.createHotspotProfileLocally(
              host: router.host,
              username: router.username.isNotEmpty ? router.username : 'admin',
              password: sessionPassword,
              profileName: name.trim(),
              rateLimit: rateLimit?.trim(),
              sessionTimeout: sessionTimeout?.trim() ?? validity?.trim(),
              sharedUsers: sharedUsers ?? 1,
              apiPort: router.apiPort,
              restPort: router.restPort,
              useSsl: router.useSsl,
              rosVersion: router.rosVersion,
            );
          } catch (_) {}
        }
      }

      final raw = res.data;
      if (raw is Map<String, dynamic>) {
        return {
          'success': true,
          ...raw,
          if (isLocalOnly && localSynced) 'message': 'تم إنشاء البروفايل ومزامنته محلياً على الراوتر بنجاح',
        };
      }
      return {
        'success': true,
        'message': isLocalOnly && localSynced
            ? 'تم إنشاء البروفايل ومزامنته محلياً على الراوتر بنجاح'
            : 'تم إنشاء البروفايل وحفظه بنجاح',
      };
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'فشل إنشاء البروفايل على الراوتر',
        networkMessage: 'تعذر الاتصال بالخادم لإنشاء البروفايل',
      );
      return {'success': false, 'message': details.message};
    }
  }

  Future<Map<String, dynamic>> updateProfile({
    required String id,
    required String name,
    String? displayName,
    String? rateLimit,
    String? sessionTimeout,
    String? idleTimeout,
    String? keepaliveTimeout,
    String? validity,
    double? price,
    int? sharedUsers,
    String? addressPool,
    bool? addMacCookie,
    String? macCookieTimeout,
    String? onLogin,
    String? onLoginMode,
    double? dataLimitGb,
    double? dataLimitMb,
    bool updateDataLimit = false,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    final targetProfile = state.where((p) => p.id == id).firstOrNull;
    final targetDeviceId = targetProfile?.deviceId ?? '';
    final routers = ref.read(routersProvider).asData?.value ?? [];
    final router = routers.where((r) => r.id == targetDeviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan;

    try {
      final res = await apiClient.patch(
        ApiEndpoints.hotspotProfileItem(id),
        data: {
          'name': name.trim(),
          if (displayName != null) 'displayName': displayName.trim(),
          if (rateLimit != null) 'rateLimit': rateLimit.trim(),
          if (sessionTimeout != null) 'sessionTimeout': sessionTimeout.trim(),
          if (idleTimeout != null) 'idleTimeout': idleTimeout.trim(),
          if (keepaliveTimeout != null) 'keepaliveTimeout': keepaliveTimeout.trim(),
          'validity': validity != null && validity.isNotEmpty ? validity.trim() : null,
          if (price != null) 'price': price,
          if (sharedUsers != null) 'sharedUsers': sharedUsers,
          if (addressPool != null) 'addressPool': addressPool.trim(),
          if (addMacCookie != null) 'addMacCookie': addMacCookie,
          if (macCookieTimeout != null) 'macCookieTimeout': macCookieTimeout.trim(),
          if (onLogin != null) 'onLogin': onLogin,
          if (onLoginMode != null) 'onLoginMode': onLoginMode,
          if (updateDataLimit) ...{
            if (dataLimitMb != null) 'dataLimitMb': dataLimitMb,
            if (dataLimitMb == null) 'dataLimitGb': dataLimitGb,
          },
        },
      );

      // If local private LAN router, propagate update to the physical router directly over LAN
      if (isLocalOnly) {
        var sessionPassword = ref.read(routersProvider.notifier).getSessionPassword(targetDeviceId);
        if (sessionPassword == null || sessionPassword.isEmpty) {
          try {
            final credRes = await apiClient.get('/devices/$targetDeviceId/local-credentials');
            final credData = unwrapApiEnvelope(credRes.data);
            if (credData['password'] != null) {
              sessionPassword = credData['password'].toString();
              ref.read(routersProvider.notifier).cacheSessionPassword(targetDeviceId, sessionPassword);
            }
          } catch (_) {}
        }
        if (sessionPassword != null && sessionPassword.isNotEmpty) {
          try {
            final discovery = ref.read(mikrotikDiscoveryServiceProvider);
            await discovery.createHotspotProfileLocally(
              host: router.host,
              username: router.username.isNotEmpty ? router.username : 'admin',
              password: sessionPassword,
              profileName: name.trim(),
              rateLimit: rateLimit?.trim(),
              sessionTimeout: sessionTimeout?.trim() ?? validity?.trim(),
              sharedUsers: sharedUsers ?? 1,
              apiPort: router.apiPort,
              restPort: router.restPort,
              useSsl: router.useSsl,
              rosVersion: router.rosVersion,
            );
          } catch (_) {}
        }
      }

      await fetchProfiles();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم تعديل البروفايل بنجاح'};
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'فشل تعديل البروفايل',
        networkMessage: 'تعذر الاتصال بالخادم',
      );
      return {'success': false, 'message': details.message};
    }
  }

  Future<Map<String, dynamic>> deleteProfile(
    String id, {
    String? profileName,
    String? deviceId,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    final targetProfile = state.where((p) => p.id == id).firstOrNull;
    final targetName = (profileName != null && profileName.isNotEmpty)
        ? profileName
        : (targetProfile?.name ?? '');
    final targetDeviceId = (deviceId != null && deviceId.isNotEmpty)
        ? deviceId
        : (targetProfile?.deviceId ?? '');

    final routers = ref.read(routersProvider).asData?.value ?? [];
    final router = routers.where((r) => r.id == targetDeviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan;

    if (isLocalOnly) {
      // 1. Obtain local router credentials
      var sessionPassword = ref.read(routersProvider.notifier).getSessionPassword(targetDeviceId);
      if (sessionPassword == null || sessionPassword.isEmpty) {
        try {
          final credRes = await apiClient.get('/devices/$targetDeviceId/local-credentials');
          final credData = unwrapApiEnvelope(credRes.data);
          if (credData['password'] != null) {
            sessionPassword = credData['password'].toString();
            ref.read(routersProvider.notifier).cacheSessionPassword(targetDeviceId, sessionPassword);
          }
        } catch (_) {}
      }

      if (sessionPassword == null || sessionPassword.isEmpty) {
        return {
          'success': false,
          'message': 'تعذر استرجاع كلمة مرور الراوتر للاتصال المحلي؛ يرجى تسجيل الدخول إلى الراوتر أولاً.',
        };
      }

      // 2. Check local network connectivity to router
      final discovery = ref.read(mikrotikDiscoveryServiceProvider);
      final connCheck = await discovery.checkDirectLanConnection(
        host: router.host,
        port: router.apiPort,
        user: router.username.isNotEmpty ? router.username : 'admin',
        password: sessionPassword,
        useSsl: router.useSsl,
      );

      if (!connCheck.isReachable) {
        return {
          'success': false,
          'message': 'تعذر الوصول إلى الراوتر (${router.host}) عبر الشبكة المحلية. يرجى التأكد من اتصال الهاتف بنفس شبكة Wi-Fi للراوتر. لم يتم حذف البروفايل من التطبيق لضمان التطابق.',
        };
      }

      if (!connCheck.isAuthValid) {
        return {
          'success': false,
          'message': 'بيانات تسجيل الدخول للراوتر غير صحيحة. لم يتم حذف البروفايل من التطبيق لضمان التطابق.',
        };
      }

      // 3. Send delete command to MikroTik router directly via Binary API and verify removal
      try {
        final deletedLocally = await discovery.deleteHotspotProfileLocally(
          host: router.host,
          username: router.username.isNotEmpty ? router.username : 'admin',
          password: sessionPassword,
          profileName: targetName,
          apiPort: router.apiPort,
          useSsl: router.useSsl,
        );

        if (!deletedLocally) {
          return {
            'success': false,
            'message': 'فشل تأكيد حذف البروفايل من ذاكرة راوتر MikroTik. تم إلغاء العملية ولم يُحذف البروفايل من التطبيق لضمان التطابق.',
          };
        }
      } catch (e) {
        return {
          'success': false,
          'message': 'حدث خطأ أثناء إرسال أمر الحذف إلى الراوتر ($e). لم يتم حذف البروفايل من التطبيق.',
        };
      }

      // 4. Once physical router deletion is confirmed 100%, delete from backend DB
      try {
        await apiClient.delete(
          ApiEndpoints.hotspotProfileItem(id),
          queryParameters: {'syncToRouter': 'false'},
        );
      } catch (e) {
        // Even if DB sync call has issues, removal on router is already verified
      }
    } else {
      // Cloud router: backend handles deletion with strict router confirmation
      try {
        await apiClient.delete(ApiEndpoints.hotspotProfileItem(id));
      } catch (e) {
        final details = parseApiError(
          e,
          fallback: 'فشل حذف البروفايل من الراوتر',
          networkMessage: 'تعذر الاتصال بالخادم أو الراوتر لحذف البروفايل',
        );
        return {'success': false, 'message': details.message};
      }
    }

    // 5. Update local cache, app state, and trigger refresh
    state = state.where((p) => p.id != id).toList();
    final storage = ref.read(localStorageProvider);
    await storage.saveCachedProfiles(state, deviceId: ref.read(selectedRouterIdProvider));
    await fetchProfiles();

    return {
      'success': true,
      'message': 'تم حذف البروفايل بنجاح من الراوتر والتطبيق',
    };
  }

  Future<Map<String, dynamic>> syncProfilesWithRouter(String deviceId) async {
    final apiClient = ref.read(apiClientProvider);
    final routers = ref.read(routersProvider).asData?.value ?? [];
    final router = routers.where((r) => r.id == deviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan;

    try {
      List<Map<String, dynamic>>? localProfiles;

      if (isLocalOnly) {
        var sessionPassword = ref.read(routersProvider.notifier).getSessionPassword(deviceId);
        if (sessionPassword == null || sessionPassword.isEmpty) {
          try {
            final credRes = await apiClient.get('/devices/$deviceId/local-credentials');
            final credData = unwrapApiEnvelope(credRes.data);
            if (credData['password'] != null) {
              sessionPassword = credData['password'].toString();
              ref.read(routersProvider.notifier).cacheSessionPassword(deviceId, sessionPassword);
            }
          } catch (_) {}
        }

        if (sessionPassword != null && sessionPassword.isNotEmpty) {
          final discovery = ref.read(mikrotikDiscoveryServiceProvider);
          try {
            localProfiles = await discovery.fetchHotspotUserProfilesLocally(
              host: router.host,
              username: router.username.isNotEmpty ? router.username : 'admin',
              password: sessionPassword,
              apiPort: router.apiPort,
              useSsl: router.useSsl,
            );
          } catch (_) {}
        }
      }

      final res = await apiClient.post(
        '/devices/$deviceId/hotspot/profiles/sync',
        data: localProfiles != null ? {'profiles': localProfiles, 'complete': true} : null,
      );
      await fetchProfiles(deviceId: deviceId);
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تمت مزامنة البروفايلات مع الراوتر بنجاح في الاتجاهين'};
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'فشل مزامنة البروفايلات',
        networkMessage: 'تعذر الاتصال بالخادم لمزامنة الراوتر',
      );
      return {'success': false, 'message': details.message};
    }
  }
}

final profilesProvider = NotifierProvider<CachedProfilesNotifier, List<HotspotProfileModel>>(
  CachedProfilesNotifier.new,
);

// Selected Router ID state notifier
class SelectedRouterNotifier extends Notifier<String?> {
  @override
  String? build() {
    final storage = ref.watch(localStorageProvider);
    return storage.getSelectedRouterId();
  }

  void select(String? id) {
    state = id;
    final storage = ref.read(localStorageProvider);
    storage.setSelectedRouterId(id);
  }
}

final selectedRouterIdProvider = NotifierProvider<SelectedRouterNotifier, String?>(
  SelectedRouterNotifier.new,
);

/// In-memory diagnostic counters & monotonic timing snapshot for CPU polling.
class CpuTelemetryDiagSnapshot {
  int skippedOverlaps = 0;
  int deferredRuns = 0;
  int coalescedDefers = 0;
  int successCount = 0;
  int failureCount = 0;
  int timeoutCount = 0;
  int? lastRttMs;
  int? lastDeltaMs;
  int? lastSampleMonotonicMs;
  int? lastCpuLoad;

  CpuTelemetryDiagSnapshot copy() => CpuTelemetryDiagSnapshot()
    ..skippedOverlaps = skippedOverlaps
    ..deferredRuns = deferredRuns
    ..coalescedDefers = coalescedDefers
    ..successCount = successCount
    ..failureCount = failureCount
    ..timeoutCount = timeoutCount
    ..lastRttMs = lastRttMs
    ..lastDeltaMs = lastDeltaMs
    ..lastSampleMonotonicMs = lastSampleMonotonicMs
    ..lastCpuLoad = lastCpuLoad;
}

/// Per-router synchronization lock and monotonic sequence/timestamp fence preventing duplicate sockets and stale data
class RouterSyncCoordinator {
  static final Map<String, bool> _activeLocks = {};
  static final Map<String, bool> _pendingDeferredReruns = {};
  static final Map<String, int> _lastCompletedTimestamps = {};
  static final Map<String, int> _seqCounters = {};
  static final Map<String, int> _lastCompletedSeq = {};
  static final Stopwatch _monotonicClock = Stopwatch()..start();
  static final Map<String, CpuTelemetryDiagSnapshot> _diagnostics = {};
  static const int maxDiagBatchSize = 20;
  static final Map<String, List<Map<String, dynamic>>> _pendingDiagLogs = {};

  static int currentMonotonicMs() => _monotonicClock.elapsedMilliseconds;

  static CpuTelemetryDiagSnapshot getDiagnostics(String deviceId) =>
      (_diagnostics[deviceId] ?? CpuTelemetryDiagSnapshot()).copy();

  static void resetDiagnostics([String? deviceId]) {
    if (deviceId != null) {
      _diagnostics.remove(deviceId);
      _pendingDiagLogs.remove(deviceId);
      _pendingDeferredReruns.remove(deviceId);
    } else {
      _diagnostics.clear();
      _pendingDiagLogs.clear();
      _pendingDeferredReruns.clear();
    }
  }

  static void _enqueueDiagLog(String deviceId, Map<String, dynamic> entry) {
    final queue = _pendingDiagLogs.putIfAbsent(deviceId, () => []);
    if (queue.length >= maxDiagBatchSize) {
      queue.removeAt(0);
    }
    queue.add(entry);
  }

  static List<Map<String, dynamic>> drainDiagLogs(String deviceId, {int maxCount = maxDiagBatchSize}) {
    final queue = _pendingDiagLogs[deviceId];
    if (queue == null || queue.isEmpty) return const [];
    final takeCount = queue.length > maxCount ? maxCount : queue.length;
    final batch = List<Map<String, dynamic>>.from(queue.take(takeCount));
    queue.clear();
    return batch;
  }

  static void recordSkippedOverlap(String deviceId) {
    final diag = _diagnostics.putIfAbsent(deviceId, CpuTelemetryDiagSnapshot.new);
    diag.skippedOverlaps++;
    final nowMono = _monotonicClock.elapsedMilliseconds;
    _enqueueDiagLog(deviceId, {
      'seq': _seqCounters[deviceId] ?? 0,
      'timestamp': DateTime.now().toUtc().toIso8601String(),
      'status': 'SKIP_OVERLAP',
      'ok': diag.successCount,
      'fail': diag.failureCount,
      'timeout': diag.timeoutCount,
      'skippedOverlaps': diag.skippedOverlaps,
    });
    debugPrint(
      '[CpuTelemetryDiag] device=$deviceId event=SKIP_OVERLAP '
      'monotonicMs=$nowMono skippedOverlaps=${diag.skippedOverlaps}',
    );
  }

  /// A monitoring cycle arrived while another was in flight and was DEFERRED
  /// (exactly one pending rerun) instead of being silently lost.
  static void recordDeferredRerun(String deviceId) {
    final diag = _diagnostics.putIfAbsent(deviceId, CpuTelemetryDiagSnapshot.new);
    diag.deferredRuns++;
    final nowMono = _monotonicClock.elapsedMilliseconds;
    _enqueueDiagLog(deviceId, {
      'seq': _seqCounters[deviceId] ?? 0,
      'timestamp': DateTime.now().toUtc().toIso8601String(),
      'status': 'DEFER_RERUN',
      'ok': diag.successCount,
      'fail': diag.failureCount,
      'timeout': diag.timeoutCount,
      'skippedOverlaps': diag.skippedOverlaps,
      'deferredRuns': diag.deferredRuns,
    });
    debugPrint(
      '[CpuTelemetryDiag] device=$deviceId event=DEFER_RERUN '
      'monotonicMs=$nowMono deferredRuns=${diag.deferredRuns} '
      'coalescedDefers=${diag.coalescedDefers}',
    );
  }

  /// Additional overlapping cycles beyond the single deferred one: counted and folded
  /// into the already-pending rerun (bounded — never a growing queue).
  static void recordCoalescedDefer(String deviceId) {
    final diag = _diagnostics.putIfAbsent(deviceId, CpuTelemetryDiagSnapshot.new);
    diag.coalescedDefers++;
    debugPrint(
      '[CpuTelemetryDiag] device=$deviceId event=DEFER_COALESCED '
      'monotonicMs=${_monotonicClock.elapsedMilliseconds} '
      'deferredRuns=${diag.deferredRuns} coalescedDefers=${diag.coalescedDefers}',
    );
  }

  static void recordTelemetrySample({
    required String deviceId,
    required int seq,
    required int rttMs,
    required bool success,
    bool isTimeout = false,
    int? cpuLoad,
  }) {
    final diag = _diagnostics.putIfAbsent(deviceId, CpuTelemetryDiagSnapshot.new);
    final nowMono = _monotonicClock.elapsedMilliseconds;
    final prevMono = diag.lastSampleMonotonicMs;
    final deltaMs = prevMono != null ? (nowMono - prevMono) : null;
    diag.lastSampleMonotonicMs = nowMono;
    diag.lastRttMs = rttMs;
    diag.lastDeltaMs = deltaMs;
    if (success) {
      diag.successCount++;
      diag.lastCpuLoad = cpuLoad;
    } else {
      diag.failureCount++;
      if (isTimeout) {
        diag.timeoutCount++;
      }
    }
    final status = success ? 'OK' : (isTimeout ? 'TIMEOUT' : 'FAIL');
    _enqueueDiagLog(deviceId, {
      'seq': seq,
      'timestamp': DateTime.now().toUtc().toIso8601String(),
      'status': status,
      if (cpuLoad != null) 'cpuLoad': cpuLoad,
      'rttMs': rttMs,
      if (deltaMs != null) 'deltaMs': deltaMs,
      'ok': diag.successCount,
      'fail': diag.failureCount,
      'timeout': diag.timeoutCount,
      'skippedOverlaps': diag.skippedOverlaps,
    });
    debugPrint(
      '[CpuTelemetryDiag] device=$deviceId seq=$seq status=$status '
      'cpu=${cpuLoad ?? '-'} rttMs=$rttMs deltaMs=${deltaMs ?? 'first'} '
      'monotonicMs=$nowMono ok=${diag.successCount} fail=${diag.failureCount} '
      'timeout=${diag.timeoutCount} skippedOverlaps=${diag.skippedOverlaps}',
    );
  }

  static bool isLocked(String deviceId) => _activeLocks[deviceId] == true;

  static int nextSeq(String deviceId) {
    final next = (_seqCounters[deviceId] ?? 0) + 1;
    _seqCounters[deviceId] = next;
    return next;
  }

  static bool isSeqStale(String deviceId, int seq) {
    final last = _lastCompletedSeq[deviceId];
    if (last == null) return false;
    return seq < last;
  }

  static void recordSeq(String deviceId, int seq) {
    final prev = _lastCompletedSeq[deviceId] ?? 0;
    if (seq > prev) {
      _lastCompletedSeq[deviceId] = seq;
    }
  }

  /// Runs [action] under a per-device lock so at most one operation per device is
  /// ever in flight (no duplicate sockets, no interleaved writes).
  ///
  /// With `deferIfBusy: true` (CPU monitoring path), an overlapping cycle is NOT
  /// silently lost: exactly ONE deferred rerun is registered (further overlaps are
  /// coalesced into it — bounded, never a queue) and executed, still serialized,
  /// right after the in-flight action completes. Without `deferIfBusy`, the legacy
  /// SKIP_OVERLAP behavior is preserved unchanged for other sync operations.
  static Future<T?> runLocked<T>(
    String deviceId,
    Future<T?> Function() action, {
    bool deferIfBusy = false,
  }) async {
    if (_activeLocks[deviceId] == true) {
      if (deferIfBusy) {
        if (_pendingDeferredReruns[deviceId] != true) {
          _pendingDeferredReruns[deviceId] = true;
          recordDeferredRerun(deviceId);
        } else {
          recordCoalescedDefer(deviceId);
        }
        return null;
      }
      recordSkippedOverlap(deviceId);
      return null;
    }
    _activeLocks[deviceId] = true;
    try {
      return await action();
    } finally {
      _activeLocks[deviceId] = false;
      if (deferIfBusy && _pendingDeferredReruns[deviceId] == true) {
        // Execute the single deferred monitoring cycle — still serialized (the lock
        // is re-acquired synchronously below), still seq-ordered (the rerun allocates
        // a fresh, higher seq inside the action).
        _pendingDeferredReruns[deviceId] = false;
        await runLocked(deviceId, action, deferIfBusy: true);
      }
    }
  }

  static void recordCompleted(String deviceId, int timestampMs) {
    _lastCompletedTimestamps[deviceId] = timestampMs;
  }

  static bool isStale(String deviceId, int startedAtMs) {
    final last = _lastCompletedTimestamps[deviceId];
    if (last == null) return false;
    return startedAtMs < last;
  }

  static bool hasRecentLiveSample(String deviceId, {int maxAgeMs = 10000}) {
    final last = _lastCompletedTimestamps[deviceId];
    if (last == null) return false;
    return (DateTime.now().millisecondsSinceEpoch - last) <= maxAgeMs;
  }
}

// Routers List AsyncNotifier
class RoutersNotifier extends AsyncNotifier<List<RouterDeviceModel>> {
  bool _isUsingCachedData = false;
  bool get isUsingCachedData => _isUsingCachedData;

  @override
  Future<List<RouterDeviceModel>> build() async {
    return _fetch();
  }

  Future<List<RouterDeviceModel>> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    final storage = ref.read(localStorageProvider);
    final cached = storage.getCachedRouters();

    try {
      final res = await apiClient.get(ApiEndpoints.devices);
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List) {
        final devices = list.map((d) => RouterDeviceModel.fromJson(d as Map<String, dynamic>)).toList();
        await storage.saveCachedRouters(devices);
        _isUsingCachedData = false;

        // Reconcile active router selection
        final currentSelectedId = ref.read(selectedRouterIdProvider);
        if (devices.isNotEmpty) {
          final hasMatch = currentSelectedId != null && devices.any((d) => d.id == currentSelectedId);
          if (!hasMatch) {
            ref.read(selectedRouterIdProvider.notifier).select(devices.first.id);
          }
        } else if (devices.isEmpty && currentSelectedId != null) {
          ref.read(selectedRouterIdProvider.notifier).select(null);
        }

        return devices;
      }
    } catch (e) {
      // If it's a 401/403 Unauthorized, rethrow so session/auth handler processes it
      if (e is DioException && (e.response?.statusCode == 401 || e.response?.statusCode == 403)) {
        rethrow;
      }
      // If network or server error occurs, fallback to cached routers if present
      if (cached.isNotEmpty) {
        _isUsingCachedData = true;
        return cached;
      }
      rethrow;
    }
    _isUsingCachedData = false;
    return cached;
  }

  Future<void> refresh() async {
    try {
      final previousById = <String, RouterDeviceModel>{
        for (final r in (state.asData?.value ?? const <RouterDeviceModel>[])) r.id: r,
      };
      final fresh = await _fetch();
      // Preserve fresher live CPU/resource telemetry if polled recently (never overwrite with stale DB CPU)
      final merged = fresh.map((item) {
        final prev = previousById[item.id];
        if (prev != null &&
            prev.cpuLoad != null &&
            RouterSyncCoordinator.hasRecentLiveSample(item.id, maxAgeMs: 10000)) {
          return item.copyWith(
            cpuLoad: prev.cpuLoad,
            memoryUsagePercent: prev.memoryUsagePercent ?? item.memoryUsagePercent,
            diskUsagePercent: prev.diskUsagePercent ?? item.diskUsagePercent,
            uptime: prev.uptime ?? item.uptime,
            isOnline: prev.isOnline,
            status: prev.status,
            connectivityState: prev.connectivityState,
          );
        }
        return item;
      }).toList();
      state = AsyncValue.data(merged);
    } catch (e, st) {
      // If we already hold routers, preserve them non-destructively
      if (state.hasValue && state.value!.isNotEmpty) {
        // preserve current state without wiping out
      } else {
        state = AsyncValue.error(e, st);
      }
    }
  }

  static final Map<String, String> _sessionRouterPasswords = <String, String>{};

  void cacheSessionPassword(String deviceId, String password) {
    if (deviceId.isNotEmpty) {
      _sessionRouterPasswords[deviceId] = password;
    }
  }

  bool hasSessionPassword(String deviceId) => _sessionRouterPasswords.containsKey(deviceId);

  String? getSessionPassword(String deviceId) => _sessionRouterPasswords[deviceId];

  static void clearSessionPasswords() {
    _sessionRouterPasswords.clear();
  }

  Future<Map<String, dynamic>> testConnectionDirect(Map<String, dynamic> data) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(ApiEndpoints.deviceTestConnection, data: data);
      final unwrapped = unwrapApiEnvelope(res.data);
      if (unwrapped.isNotEmpty) {
        return unwrapped;
      }
      return {'success': false, 'message': 'استجابة غير مكتملة من الخادم عند فحص الاتصال'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        return unwrapApiEnvelope(e.response!.data);
      }
      return {
        'success': false,
        'message': 'تعذر الاتصال بالخادم لاختبار الراوتر (${e.toString()})',
      };
    }
  }

  Future<Map<String, dynamic>> saveRouter(Map<String, dynamic> data, {String? id}) async {
    final apiClient = ref.read(apiClientProvider);
    final rawPassword = data['password']?.toString();
    final Response<dynamic> res;
    try {
      res = id != null
          ? await apiClient.patch(ApiEndpoints.deviceItem(id), data: data)
          : await apiClient.post(ApiEndpoints.devices, data: data);
    } catch (e) {
      final details = parseApiError(
        e,
        fallback: 'فشل حفظ بيانات الراوتر في السيرفر',
        networkMessage:
            'تعذر الوصول إلى سيرفر النظام لحفظ الراوتر — تأكد من توفر إنترنت على الهاتف ثم أعد المحاولة.',
      );
      return {
        'success': false,
        'message': details.message,
        'isNetworkError': details.isNetworkError,
      };
    }

    // Update cached state optimistically first so a transient refresh failure
    // never rolls back or marks a successful save as failed.
    final raw = res.data;
    Map<String, dynamic>? savedMap;
    if (raw is Map) {
      final outer = Map<String, dynamic>.from(raw);
      if (outer['data'] is Map) {
        savedMap = Map<String, dynamic>.from(outer['data'] as Map);
      } else if (outer['id'] != null) {
        savedMap = outer;
      }
    }

    if (savedMap != null && (savedMap['id']?.toString().isNotEmpty ?? false)) {
      if (rawPassword != null && rawPassword.isNotEmpty) {
        cacheSessionPassword(savedMap['id'].toString(), rawPassword);
      }
      try {
        final savedModel = RouterDeviceModel.fromJson(savedMap);
        final currentList = List<RouterDeviceModel>.from(state.asData?.value ?? const []);
        final idx = currentList.indexWhere((r) => r.id == savedModel.id);
        if (idx >= 0) {
          currentList[idx] = savedModel;
        } else {
          currentList.insert(0, savedModel);
        }
        state = AsyncValue.data(currentList);
        await ref.read(localStorageProvider).saveCachedRouters(currentList);
      } catch (_) {
        // Optimistic cache update must not mask a successful server response.
      }
    }

    try {
      await refresh();
    } catch (_) {
      // Refresh is best-effort; save already succeeded on the server.
    }

    return {'success': true, 'data': res.data};
  }

  Future<Map<String, dynamic>> deleteRouter(String id) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.delete(
        ApiEndpoints.deviceItem(id),
        options: Options(
          sendTimeout: const Duration(seconds: 10),
          receiveTimeout: const Duration(seconds: 10),
        ),
      );

      // Remove from memory and cache optimistically
      final currentList = List<RouterDeviceModel>.from(state.asData?.value ?? const []);
      currentList.removeWhere((r) => r.id == id);
      state = AsyncValue.data(currentList);
      await ref.read(localStorageProvider).saveCachedRouters(currentList);

      // If deleted router was selected, switch to first remaining router or null
      final selectedId = ref.read(selectedRouterIdProvider);
      if (selectedId == id) {
        if (currentList.isNotEmpty) {
          ref.read(selectedRouterIdProvider.notifier).select(currentList.first.id);
        } else {
          ref.read(selectedRouterIdProvider.notifier).select(null);
        }
      }

      try {
        await refresh();
      } catch (_) {}

      return {'success': true, 'message': 'تم حذف الراوتر بنجاح'};
    } catch (e) {
      final details = parseApiError(e, fallback: 'فشل حذف الراوتر من السيرفر');
      return {'success': false, 'message': details.message};
    }
  }

  /// Syncs locally-verified router status and real resource telemetry (CPU, RAM, Disk, Uptime)
  /// to the protected backend `/devices/:id/local-telemetry` endpoint and updates in-memory/local cache.
  Future<RouterDeviceModel?> reportLocalTelemetry({
    required String deviceId,
    required Map<String, dynamic> verificationResult,
    required String reportedHost,
    String? rosVersion,
    int? seq,
    bool skipDiskCache = false,
    bool skipCloudSync = false,
  }) async {
    if (seq != null && RouterSyncCoordinator.isSeqStale(deviceId, seq)) {
      return null;
    }
    final isSuccess = verificationResult['success'] == true;
    final routerInfo = (verificationResult['routerInfo'] is Map)
        ? Map<String, dynamic>.from(verificationResult['routerInfo'] as Map)
        : <String, dynamic>{};

    int? toInt(dynamic v) {
      if (v == null) return null;
      if (v is int) return v;
      if (v is num) return v.round();
      return int.tryParse(v.toString());
    }

    final payload = <String, dynamic>{
      'isOnline': isSuccess,
      'status': isSuccess
          ? 'ONLINE'
          : (verificationResult['code'] == 'INVALID_CREDENTIALS' ? 'ERROR' : 'OFFLINE'),
      'verifiedAt': verificationResult['verifiedAt']?.toString() ?? DateTime.now().toUtc().toIso8601String(),
      'reportedHost': reportedHost.trim(),
      if (verificationResult['latencyMs'] != null) 'latencyMs': toInt(verificationResult['latencyMs']),
      if (isSuccess && routerInfo['cpuLoad'] != null) 'cpuLoad': toInt(routerInfo['cpuLoad']),
      if (isSuccess && routerInfo['memoryFree'] != null) 'memoryFree': toInt(routerInfo['memoryFree']),
      if (isSuccess && routerInfo['memoryTotal'] != null) 'memoryTotal': toInt(routerInfo['memoryTotal']),
      if (isSuccess && routerInfo['diskFree'] != null) 'diskFree': toInt(routerInfo['diskFree']),
      if (isSuccess && routerInfo['diskTotal'] != null) 'diskTotal': toInt(routerInfo['diskTotal']),
      if (isSuccess && routerInfo['memoryUsagePercent'] != null)
        'memoryUsagePercent': toInt(routerInfo['memoryUsagePercent']),
      if (isSuccess && routerInfo['diskUsagePercent'] != null)
        'diskUsagePercent': toInt(routerInfo['diskUsagePercent']),
      if (isSuccess && routerInfo['uptime'] != null) 'uptime': routerInfo['uptime'].toString(),
      if (isSuccess && (routerInfo['modelName'] ?? routerInfo['model']) != null)
        'modelName': (routerInfo['modelName'] ?? routerInfo['model']).toString(),
      if (routerInfo['rosVersion'] != null || rosVersion != null)
        'rosVersion': (routerInfo['rosVersion'] ?? rosVersion).toString(),
      if (isSuccess && routerInfo['version'] != null) 'versionString': routerInfo['version'].toString(),
      if (isSuccess && routerInfo['activeHotspotSessions'] != null)
        'activeHotspotSessions': toInt(routerInfo['activeHotspotSessions']),
      if (routerInfo['protocol'] != null) 'protocol': routerInfo['protocol'].toString(),
      if (!isSuccess && verificationResult['code'] != null)
        'errorCode': verificationResult['code'].toString(),
      if (!isSuccess && verificationResult['message'] != null)
        'lastError': verificationResult['message'].toString(),
    };

    // 1. Optimistic immediate local state update so Flutter UI never blocks on cloud round-trip
    final existingList = List<RouterDeviceModel>.from(state.asData?.value ?? const []);
    final idx = existingList.indexWhere((r) => r.id == deviceId);
    RouterDeviceModel? localUpdatedModel;
    if (idx >= 0) {
      final existing = existingList[idx];
      final memFree = toInt(routerInfo['memoryFree']);
      final memTotal = toInt(routerInfo['memoryTotal']);
      final diskFree = toInt(routerInfo['diskFree']);
      final diskTotal = toInt(routerInfo['diskTotal']);
      int? calculatedMemPct = toInt(routerInfo['memoryUsagePercent']);
      if (calculatedMemPct == null && memTotal != null && memFree != null && memTotal > 0) {
        calculatedMemPct = (((memTotal - memFree) / memTotal) * 100).round().clamp(0, 100);
      }
      int? calculatedDiskPct = toInt(routerInfo['diskUsagePercent']);
      if (calculatedDiskPct == null && diskTotal != null && diskFree != null && diskTotal > 0) {
        calculatedDiskPct = (((diskTotal - diskFree) / diskTotal) * 100).round().clamp(0, 100);
      }
      localUpdatedModel = existing.copyWith(
        isOnline: isSuccess,
        status: isSuccess
            ? 'ONLINE'
            : (verificationResult['code'] == 'INVALID_CREDENTIALS' ? 'ERROR' : 'OFFLINE'),
        connectivityState: isSuccess
            ? 'ONLINE'
            : (verificationResult['code'] == 'INVALID_CREDENTIALS' ? 'ERROR' : 'OFFLINE'),
        localStatus: isSuccess
            ? 'ONLINE'
            : (verificationResult['code'] == 'INVALID_CREDENTIALS' ? 'ERROR' : 'OFFLINE'),
        lastVerifiedSource: isSuccess ? 'LOCAL_LAN' : existing.lastVerifiedSource,
        lastVerifiedAt: isSuccess ? payload['verifiedAt']?.toString() : existing.lastVerifiedAt,
        localCheckedAt: payload['verifiedAt']?.toString(),
        cpuLoad: isSuccess ? (toInt(routerInfo['cpuLoad']) ?? existing.cpuLoad) : null,
        memoryUsagePercent: isSuccess ? (calculatedMemPct ?? existing.memoryUsagePercent) : null,
        diskUsagePercent: isSuccess ? (calculatedDiskPct ?? existing.diskUsagePercent) : null,
        memoryFree: isSuccess ? (memFree ?? existing.memoryFree) : null,
        memoryTotal: isSuccess ? (memTotal ?? existing.memoryTotal) : null,
        diskFree: isSuccess ? (diskFree ?? existing.diskFree) : null,
        diskTotal: isSuccess ? (diskTotal ?? existing.diskTotal) : null,
        memoryFreeMb: isSuccess && memFree != null ? (memFree / (1024 * 1024)).round() : (isSuccess ? existing.memoryFreeMb : null),
        memoryTotalMb: isSuccess && memTotal != null ? (memTotal / (1024 * 1024)).round() : (isSuccess ? existing.memoryTotalMb : null),
        diskFreeMb: isSuccess && diskFree != null ? (diskFree / (1024 * 1024)).round() : (isSuccess ? existing.diskFreeMb : null),
        diskTotalMb: isSuccess && diskTotal != null ? (diskTotal / (1024 * 1024)).round() : (isSuccess ? existing.diskTotalMb : null),
        uptime: isSuccess ? (routerInfo['uptime']?.toString() ?? existing.uptime) : 'غير متصل',
        modelName: isSuccess
            ? ((routerInfo['modelName'] ?? routerInfo['model'])?.toString() ?? existing.modelName)
            : existing.modelName,
        activeHotspotSessions: isSuccess
            ? (toInt(routerInfo['activeHotspotSessions']) ?? existing.activeHotspotSessions)
            : 0,
        lastError: isSuccess ? null : verificationResult['message']?.toString(),
        clearLastError: isSuccess,
        clearMetrics: !isSuccess,
      );
      existingList[idx] = localUpdatedModel;
      if (seq != null) {
        RouterSyncCoordinator.recordSeq(deviceId, seq);
      }
      state = AsyncValue.data(existingList);
      if (!skipDiskCache) {
        ref.read(localStorageProvider).saveCachedRouters(existingList);
      }
    }

    // 2. Non-blocking asynchronous cloud sync (fire & sync without stalling UI)
    if (!skipCloudSync && _cloudSyncInFlight[deviceId] != true) {
      final diagBatch = RouterSyncCoordinator.drainDiagLogs(deviceId);
      if (diagBatch.isNotEmpty) {
        payload['cpuDiagnostics'] = diagBatch;
      }
      _cloudSyncInFlight[deviceId] = true;
      Future.microtask(() async {
        try {
          final apiClient = ref.read(apiClientProvider);
          await apiClient.post(
            ApiEndpoints.deviceLocalTelemetry(deviceId),
            data: payload,
            options: Options(
              sendTimeout: const Duration(seconds: 10),
              receiveTimeout: const Duration(seconds: 10),
            ),
          );
        } catch (_) {
          // Ignored: local telemetry is already authoritatively persisted on phone
        } finally {
          _cloudSyncInFlight[deviceId] = false;
        }
      });
    }

    return localUpdatedModel;
  }

  static final Map<String, int> _lastCloudSyncMs = {};
  static final Map<String, bool> _cloudSyncInFlight = {};

  static bool _isTimeoutError(Object e) {
    if (e is TimeoutException) return true;
    if (e is DioException) {
      return e.type == DioExceptionType.connectionTimeout ||
          e.type == DioExceptionType.receiveTimeout ||
          e.type == DioExceptionType.sendTimeout;
    }
    final msg = e.toString().toLowerCase();
    return msg.contains('timeout') || msg.contains('timed out');
  }

  static bool _isTimeoutResult(Map<String, dynamic> res) {
    final code = (res['code'] ?? '').toString().toUpperCase();
    if (code.contains('TIMEOUT')) return true;
    final msg = (res['message'] ?? '').toString().toLowerCase();
    return msg.contains('timeout') || msg.contains('timed out') || msg.contains('انتهت مهلة');
  }

  /// Polls router telemetry (CPU, RAM, DISK, Uptime, Active Sessions) periodically.
  /// For private LAN routers, directly probes the router on the local network using fast CPU/resource path.
  /// For cloud-connected routers, queries the diagnostics endpoint.
  Future<RouterDeviceModel?> pollRouterTelemetry(String deviceId) async {
    return RouterSyncCoordinator.runLocked(deviceId, () async {
      final startedAtMs = DateTime.now().millisecondsSinceEpoch;
      final seq = RouterSyncCoordinator.nextSeq(deviceId);
      final routers = state.asData?.value ?? const <RouterDeviceModel>[];
      final targetDevice = routers.cast<RouterDeviceModel?>().firstWhere(
            (r) => r?.id == deviceId,
            orElse: () => null,
          );
      if (targetDevice == null) return null;

      final apiClient = ref.read(apiClientProvider);
      final discovery = ref.read(mikrotikDiscoveryServiceProvider);

      // 1. If private LAN router, probe directly on local network / Wi-Fi
      if (targetDevice.isPrivateLan) {
        var pwd = _sessionRouterPasswords[deviceId];
        if (pwd == null || pwd.isEmpty) {
          try {
            final credRes = await apiClient.get('/devices/$deviceId/local-credentials');
            final credData = unwrapApiEnvelope(credRes.data);
            if (credData['password'] != null) {
              pwd = credData['password'].toString();
              cacheSessionPassword(deviceId, pwd);
            }
          } catch (_) {}
        }

        if (pwd != null && pwd.isNotEmpty) {
          final rttWatch = Stopwatch()..start();
          try {
            final localRes = await discovery.fetchLiveCpuAndResourcesLocally(
              host: targetDevice.host,
              username: targetDevice.username,
              password: pwd,
              apiPort: targetDevice.apiPort,
              restPort: targetDevice.restPort,
              rosVersion: targetDevice.rosVersion,
              useSsl: targetDevice.useSsl,
            );
            rttWatch.stop();

            if (RouterSyncCoordinator.isSeqStale(deviceId, seq) ||
                RouterSyncCoordinator.isStale(deviceId, startedAtMs)) {
              return null;
            }

            final isSuccess = localRes['success'] == true;
            final newCpuRaw = localRes['routerInfo'] is Map
                ? (localRes['routerInfo'] as Map)['cpuLoad']
                : null;
            final newCpuInt = newCpuRaw is num
                ? newCpuRaw.toInt()
                : int.tryParse(newCpuRaw?.toString() ?? '');
            RouterSyncCoordinator.recordTelemetrySample(
              deviceId: deviceId,
              seq: seq,
              rttMs: rttWatch.elapsedMilliseconds,
              success: isSuccess,
              isTimeout: !isSuccess && _isTimeoutResult(localRes),
              cpuLoad: isSuccess ? newCpuInt : null,
            );

            final nowMs = DateTime.now().millisecondsSinceEpoch;
            final lastCloud = _lastCloudSyncMs[deviceId] ?? 0;
            final shouldSyncCloud = (nowMs - lastCloud) >= 10000 ||
                isSuccess != targetDevice.isEffectiveOnline;
            if (shouldSyncCloud) {
              _lastCloudSyncMs[deviceId] = nowMs;
            }

            final cpuUnchanged = newCpuRaw == targetDevice.cpuLoad &&
                isSuccess == targetDevice.isEffectiveOnline;

            final updated = await reportLocalTelemetry(
              deviceId: deviceId,
              verificationResult: localRes,
              reportedHost: targetDevice.host,
              rosVersion: targetDevice.rosVersion,
              seq: seq,
              skipDiskCache: cpuUnchanged && !shouldSyncCloud,
              skipCloudSync: !shouldSyncCloud,
            );

            if (isSuccess) {
              ref.read(radarLastUpdatedProvider.notifier).update(DateTime.now());
            }

            RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
            return updated;
          } catch (e) {
            rttWatch.stop();
            debugPrint('Local LAN telemetry poll error for ${targetDevice.name}: $e');
            if (RouterSyncCoordinator.isSeqStale(deviceId, seq) ||
                RouterSyncCoordinator.isStale(deviceId, startedAtMs)) {
              return null;
            }
            final isTimeout = _isTimeoutError(e);
            RouterSyncCoordinator.recordTelemetrySample(
              deviceId: deviceId,
              seq: seq,
              rttMs: rttWatch.elapsedMilliseconds,
              success: false,
              isTimeout: isTimeout,
            );
            final updated = await reportLocalTelemetry(
              deviceId: deviceId,
              verificationResult: {
                'success': false,
                'code': isTimeout ? 'TIMEOUT' : 'OFFLINE',
                'message': isTimeout
                    ? 'انتهت مهلة الاتصال بالراوتر'
                    : 'انقطع الاتصال بالراوتر (الجهاز مطفأ أو مفصول عن الشبكة)',
              },
              reportedHost: targetDevice.host,
              rosVersion: targetDevice.rosVersion,
              seq: seq,
            );
            RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
            return updated;
          }
        } else {
          // If password is not stored in session, perform lightweight reachability check
          try {
            final probe = await discovery.probeLocalReachability(
              host: targetDevice.host,
              apiPort: targetDevice.apiPort,
              restPort: targetDevice.restPort,
              useSsl: targetDevice.useSsl,
            );
            if (RouterSyncCoordinator.isStale(deviceId, startedAtMs)) return null;
            if (probe['reachable'] == true) {
              RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
              return targetDevice;
            } else {
              final updated = await reportLocalTelemetry(
                deviceId: deviceId,
                verificationResult: {
                  'success': false,
                  'code': 'OFFLINE',
                  'message': 'تعذر الوصول إلى عنوان الراوتر على الشبكة المحلية',
                },
                reportedHost: targetDevice.host,
                rosVersion: targetDevice.rosVersion,
              );
              RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
              return updated;
            }
          } catch (e) {
            if (RouterSyncCoordinator.isStale(deviceId, startedAtMs)) return null;
            final updated = await reportLocalTelemetry(
              deviceId: deviceId,
              verificationResult: {
                'success': false,
                'code': 'OFFLINE',
                'message': 'انقطع الاتصال بالراوتر',
              },
              reportedHost: targetDevice.host,
              rosVersion: targetDevice.rosVersion,
            );
            RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
            return updated;
          }
        }
      }

      // 2. If cloud-connected router, call diagnostics endpoint
      final cloudRttWatch = Stopwatch()..start();
      try {
        final res = await apiClient.get(
          ApiEndpoints.deviceDiagnostics(deviceId),
          options: Options(
            sendTimeout: const Duration(seconds: 10),
            receiveTimeout: const Duration(seconds: 10),
          ),
        );
        cloudRttWatch.stop();
        final data = unwrapApiEnvelope(res.data);
        final isLive = data['isLive'] == true;
        if (RouterSyncCoordinator.isSeqStale(deviceId, seq) ||
            RouterSyncCoordinator.isStale(deviceId, startedAtMs)) {
          return null;
        }
        final cloudCpu = isLive && data['cpuLoad'] is num ? (data['cpuLoad'] as num).toInt() : null;
        RouterSyncCoordinator.recordTelemetrySample(
          deviceId: deviceId,
          seq: seq,
          rttMs: cloudRttWatch.elapsedMilliseconds,
          success: isLive,
          cpuLoad: cloudCpu,
        );
        RouterSyncCoordinator.recordSeq(deviceId, seq);
        final existingList = List<RouterDeviceModel>.from(state.asData?.value ?? const []);
        final idx = existingList.indexWhere((r) => r.id == deviceId);
        if (idx >= 0) {
          final existing = existingList[idx];
          final updated = existing.copyWith(
            isOnline: isLive,
            status: isLive ? 'ONLINE' : 'OFFLINE',
            connectivityState: isLive ? 'ONLINE' : 'OFFLINE',
            cloudStatus: isLive ? 'ONLINE' : 'OFFLINE',
            cpuLoad: isLive && data['cpuLoad'] is num ? (data['cpuLoad'] as num).toInt() : null,
            memoryUsagePercent: isLive && data['memoryUsagePercent'] is num
                ? (data['memoryUsagePercent'] as num).toInt()
                : (isLive ? existing.memoryUsagePercent : null),
            diskUsagePercent: isLive && data['diskUsagePercent'] is num
                ? (data['diskUsagePercent'] as num).toInt()
                : (isLive ? existing.diskUsagePercent : null),
            memoryFree: isLive && data['memoryFree'] is num ? (data['memoryFree'] as num).toInt() : (isLive ? existing.memoryFree : null),
            memoryTotal: isLive && data['memoryTotal'] is num ? (data['memoryTotal'] as num).toInt() : (isLive ? existing.memoryTotal : null),
            diskFree: isLive && data['diskFree'] is num ? (data['diskFree'] as num).toInt() : (isLive ? existing.diskFree : null),
            diskTotal: isLive && data['diskTotal'] is num ? (data['diskTotal'] as num).toInt() : (isLive ? existing.diskTotal : null),
            memoryFreeMb: isLive && data['freeMemoryMb'] is num ? (data['freeMemoryMb'] as num).toInt() : (isLive ? existing.memoryFreeMb : null),
            memoryTotalMb: isLive && data['totalMemoryMb'] is num ? (data['totalMemoryMb'] as num).toInt() : (isLive ? existing.memoryTotalMb : null),
            diskFreeMb: isLive && data['diskFreeMb'] is num ? (data['diskFreeMb'] as num).toInt() : (isLive ? existing.diskFreeMb : null),
            diskTotalMb: isLive && data['diskTotalMb'] is num ? (data['diskTotalMb'] as num).toInt() : (isLive ? existing.diskTotalMb : null),
            uptime: isLive ? (data['uptime']?.toString() ?? existing.uptime) : 'غير متصل',
            activeHotspotSessions: isLive && data['activeHotspotSessions'] is num
                ? (data['activeHotspotSessions'] as num).toInt()
                : 0,
            lastVerifiedAt: isLive ? DateTime.now().toUtc().toIso8601String() : existing.lastVerifiedAt,
            cloudCheckedAt: DateTime.now().toUtc().toIso8601String(),
            lastError: isLive ? null : (data['message']?.toString() ?? 'تعذر الوصول للراوتر عبر السحابة'),
            clearLastError: isLive,
            clearMetrics: !isLive,
          );
          existingList[idx] = updated;
          state = AsyncValue.data(existingList);
          await ref.read(localStorageProvider).saveCachedRouters(existingList);
          RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
          return updated;
        }
      } catch (e) {
        cloudRttWatch.stop();
        debugPrint('Cloud router diagnostics poll error for $deviceId: $e');
        if (RouterSyncCoordinator.isSeqStale(deviceId, seq) ||
            RouterSyncCoordinator.isStale(deviceId, startedAtMs)) {
          return null;
        }
        RouterSyncCoordinator.recordTelemetrySample(
          deviceId: deviceId,
          seq: seq,
          rttMs: cloudRttWatch.elapsedMilliseconds,
          success: false,
          isTimeout: _isTimeoutError(e),
        );
        final existingList = List<RouterDeviceModel>.from(state.asData?.value ?? const []);
        final idx = existingList.indexWhere((r) => r.id == deviceId);
        if (idx >= 0) {
          final existing = existingList[idx];
          final updated = existing.copyWith(
            isOnline: false,
            status: 'OFFLINE',
            connectivityState: 'OFFLINE',
            cloudStatus: 'OFFLINE',
            cloudCheckedAt: DateTime.now().toUtc().toIso8601String(),
            lastError: 'انقطع الاتصال بالراوتر',
            clearMetrics: true,
          );
          existingList[idx] = updated;
          state = AsyncValue.data(existingList);
          await ref.read(localStorageProvider).saveCachedRouters(existingList);
          RouterSyncCoordinator.recordCompleted(deviceId, startedAtMs);
          return updated;
        }
      }
      return null;
    }, deferIfBusy: true);
  }

  Future<Map<String, dynamic>> toggleEmergencyLock(String deviceId, bool lock) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.deviceEmergencyLock(deviceId),
        data: {'locked': lock, 'lock': lock},
      );
      await refresh();
      final resData = res.data;
      final msg = (resData is Map && resData['message'] != null)
          ? resData['message'].toString()
          : (lock ? 'تم تفعيل قفل الطوارئ بنجاح' : 'تم إلغاء قفل الطوارئ بنجاح');
      return {'success': true, 'message': msg};
    } catch (e) {
      String msg = 'فشل تطبيق قفل الطوارئ على الراوتر';
      if (e is DioException) {
        final d = e.response?.data;
        if (d is Map) {
          if (d['message'] != null) {
            msg = d['message'].toString();
          } else if (d['error'] != null) {
            msg = d['error'].toString();
          }
        }
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> toggleAntiTethering(String deviceId, bool enable) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.deviceAntiTethering(deviceId),
        data: {'enabled': enable, 'enable': enable},
      );
      await refresh();
      final resData = res.data;
      final msg = (resData is Map && resData['message'] != null)
          ? resData['message'].toString()
          : (enable ? 'تم تفعيل حظر البث (TTL=1) بنجاح' : 'تم تعطيل حظر البث بنجاح');
      return {'success': true, 'message': msg};
    } catch (e) {
      String msg = 'فشل تطبيق قاعدة حظر البث على الراوتر';
      if (e is DioException) {
        final d = e.response?.data;
        if (d is Map) {
          if (d['message'] != null) {
            msg = d['message'].toString();
          } else if (d['error'] != null) {
            msg = d['error'].toString();
          }
        }
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> testConnection(
    String deviceId, {
    String? passwordOverride,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    final discovery = ref.read(mikrotikDiscoveryServiceProvider);
    final routers = state.asData?.value ?? const <RouterDeviceModel>[];
    final targetDevice = routers.cast<RouterDeviceModel?>().firstWhere(
          (r) => r?.id == deviceId,
          orElse: () => null,
        );

    final effectivePassword = (passwordOverride != null && passwordOverride.isNotEmpty)
        ? passwordOverride
        : _sessionRouterPasswords[deviceId];

    // Constraint #1 & #2: For private LAN routers with an authenticated local password
    // in session memory, the phone performs the authoritative local LAN check directly
    // and syncs real telemetry rather than trusting cloud-to-LAN failure.
    if (targetDevice != null &&
        targetDevice.isPrivateLan &&
        effectivePassword != null &&
        effectivePassword.isNotEmpty) {
      // Allocate a monotonic seq BEFORE probing so a slow manual test result can never
      // overwrite a newer polling reading — same ordering fence as the polling path.
      final seq = RouterSyncCoordinator.nextSeq(deviceId);
      try {
        final localRes = await discovery.verifyCredentialsLocally(
          host: targetDevice.host,
          username: targetDevice.username,
          password: effectivePassword,
          apiPort: targetDevice.apiPort,
          restPort: targetDevice.restPort,
          rosVersion: targetDevice.rosVersion,
          useSsl: targetDevice.useSsl,
        );

        await reportLocalTelemetry(
          deviceId: deviceId,
          verificationResult: localRes,
          reportedHost: targetDevice.host,
          rosVersion: targetDevice.rosVersion,
          seq: seq,
        );

        return {
          ...localRes,
          'source': 'LOCAL_LAN',
          'isPrivateLan': true,
        };
      } catch (e) {
        final errRes = {
          'success': false,
          'code': 'OFFLINE',
          'message': 'تعذر الاتصال بالراوتر محلياً ($e). تأكد من تشغيل الجهاز واتصال هاتفك بنفس الشبكة.',
        };
        await reportLocalTelemetry(
          deviceId: deviceId,
          verificationResult: errRes,
          reportedHost: targetDevice.host,
          rosVersion: targetDevice.rosVersion,
          seq: seq,
        );
        return {
          ...errRes,
          'source': 'LOCAL_LAN',
          'isPrivateLan': true,
        };
      }
    }

    // Fallback or Public IP: invoke backend test-connection and unwrap envelope strictly
    try {
      final res = await apiClient.post(ApiEndpoints.deviceTest(deviceId));
      final payload = unwrapApiEnvelope(res.data);
      final isSuccess = payload['success'] == true;
      final code = payload['code']?.toString();

      if (!isSuccess &&
          code == 'CLOUD_UNREACHABLE_PRIVATE_LAN' &&
          targetDevice != null &&
          targetDevice.isPrivateLan) {
        final localProbe = await discovery.probeLocalReachability(
          host: targetDevice.host,
          apiPort: targetDevice.apiPort,
          restPort: targetDevice.restPort,
          useSsl: targetDevice.useSsl,
        );
        await refresh();

        if (localProbe['reachable'] == true) {
          final latency = localProbe['latencyMs'];
          return {
            'success': true,
            'source': 'LOCAL_REACHABILITY',
            'isPrivateLan': true,
            'localPreserved': true,
            'latencyMs': latency,
            'message':
                'الراوتر متصل محلياً على شبكتك (${latency}ms). الفحص السحابي غير متاح لعناوين الشبكة المحلية الخاصة.',
          };
        }

        return {
          'success': false,
          'code': code,
          'source': 'CLOUD',
          'isPrivateLan': true,
          'localPreserved': payload['localPreserved'] == true || targetDevice.isEffectiveOnline,
          'message': payload['message']?.toString() ??
              'تعذر الوصول للراوتر سحابياً لأن عنوانه محلي خاص (${targetDevice.host}) ولم يستجب محلياً حالياً.',
        };
      }

      await refresh();
      return {
        'success': isSuccess,
        if (code != null) 'code': code,
        'source': isSuccess ? 'CLOUD' : 'CLOUD',
        'isPrivateLan': payload['isPrivateLan'] == true,
        'localPreserved': payload['localPreserved'] == true,
        'message': payload['message']?.toString() ??
            (isSuccess ? 'تم الاتصال بالراوتر بنجاح' : 'فشل فحص الاتصال بالراوتر'),
        if (payload['latencyMs'] != null) 'latencyMs': payload['latencyMs'],
        if (payload['routerInfo'] != null) 'routerInfo': payload['routerInfo'],
      };
    } catch (e) {
      String msg = 'تعذر الاتصال بالخادم لاختبار الراوتر';
      if (e is DioException && e.response?.data is Map) {
        final d = unwrapApiEnvelope(e.response!.data);
        msg = d['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> createBackup(
    String deviceId, {
    String? backupName,
    String? password,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    final router = state.asData?.value.where((r) => r.id == deviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan && router.cloudStatus != 'ONLINE';

    if (isLocalOnly) {
      final sessionPassword = getSessionPassword(deviceId);
      if (sessionPassword == null || sessionPassword.isEmpty) {
        return {
          'success': false,
          'needsPassword': true,
          'message': 'الراوتر متصل محلياً؛ يلزم إدخال كلمة مرور الراوتر لإتمام النسخ عبر الشبكة المحلية.',
        };
      }

      final discovery = ref.read(mikrotikDiscoveryServiceProvider);
      try {
        final localRes = await discovery.createLocalBackup(
          host: router.host,
          username: router.username.isNotEmpty ? router.username : 'admin',
          password: sessionPassword,
          backupName: backupName,
          backupPassword: password,
          apiPort: router.apiPort,
          useSsl: router.useSsl,
        );

        if (localRes['success'] == true) {
          try {
            await apiClient.post(
              ApiEndpoints.deviceBackupRecordLocal(deviceId),
              data: {
                'filename': localRes['filename'],
                'size': localRes['size'],
                'creationTime': localRes['creationTime'],
              },
            );
          } catch (_) {}

          return {
            'success': true,
            'message': localRes['message'] ?? 'تم إنشاء النسخة الاحتياطية بنجاح على الراوتر',
            'backup': {
              'filename': localRes['filename'],
              'size': localRes['size'],
              'creationTime': localRes['creationTime'],
            },
          };
        }
      } catch (err) {
        final errText = err.toString().replaceFirst('Exception: ', '');
        return {
          'success': false,
          'message': 'تعذر إنشاء النسخة محلياً على الراوتر: $errText',
        };
      }
    }

    try {
      final payload = <String, dynamic>{};
      if (backupName != null && backupName.trim().isNotEmpty) {
        payload['name'] = backupName.trim();
      }
      if (password != null && password.trim().isNotEmpty) {
        payload['password'] = password.trim();
      }

      final res = await apiClient.post(
        ApiEndpoints.deviceBackup(deviceId),
        data: payload,
      );

      final data = res.data;
      final isSuccess = (data is Map && data['success'] == true) ||
          res.statusCode == 200 ||
          res.statusCode == 201;
      final msg = (data is Map && data['message'] != null)
          ? data['message'].toString()
          : (isSuccess ? 'تم إنشاء النسخة الاحتياطية بنجاح' : 'فشل إنشاء النسخة الاحتياطية');
      final backupInfo = (data is Map && data['backup'] is Map)
          ? Map<String, dynamic>.from(data['backup'] as Map)
          : null;

      return {
        'success': isSuccess,
        'message': msg,
        'backup': backupInfo,
      };
    } catch (e) {
      final details = parseApiError(e, fallback: 'فشل إنشاء النسخة الاحتياطية للراوتر');
      return {'success': false, 'message': details.message};
    }
  }

  Future<List<Map<String, dynamic>>> listBackups(String deviceId) async {
    final router = state.asData?.value.where((r) => r.id == deviceId).firstOrNull;
    final isLocalOnly = router != null && router.isPrivateLan && router.cloudStatus != 'ONLINE';

    if (isLocalOnly) {
      final sessionPassword = getSessionPassword(deviceId);
      if (sessionPassword != null && sessionPassword.isNotEmpty) {
        try {
          final discovery = ref.read(mikrotikDiscoveryServiceProvider);
          return await discovery.listLocalBackups(
            host: router.host,
            username: router.username.isNotEmpty ? router.username : 'admin',
            password: sessionPassword,
            apiPort: router.apiPort,
            useSsl: router.useSsl,
          );
        } catch (_) {}
      }
    }

    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.deviceBackups(deviceId));
      final data = res.data;
      final list = (data is Map && data['data'] is List)
          ? data['data'] as List
          : (data is List ? data : []);
      return list.map((item) => Map<String, dynamic>.from(item as Map)).toList();
    } catch (e) {
      return [];
    }
  }

  Future<Map<String, dynamic>> downloadBackup(
    String deviceId,
    String filename,
  ) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.dio.get<List<int>>(
        ApiEndpoints.deviceBackupDownload(deviceId, filename),
        options: Options(responseType: ResponseType.bytes),
      );
      final bytes = res.data;
      if (bytes != null && bytes.isNotEmpty) {
        final savedPath = await saveBackupLocally(filename, bytes);
        return {
          'success': true,
          'bytes': bytes,
          'filename': filename,
          'path': savedPath,
          'size': bytes.length,
          'message': savedPath.contains('المتصفح')
              ? 'تم بدء تنزيل النسخة في المتصفح (${(bytes.length / 1024).toStringAsFixed(1)} KB)'
              : 'تم حفظ النسخة محليًا على الجهاز (${(bytes.length / 1024).toStringAsFixed(1)} KB)',
        };
      }
      return {
        'success': false,
        'message': 'ملف النسخة الاحتياطية فارغ أو لم يتم العثور عليه',
      };
    } catch (e) {
      String msg = 'تعذر تنزيل ملف النسخة الاحتياطية من الراوتر';
      if (e is DioException) {
        final d = e.response?.data;
        if (d is Map && d['message'] != null) {
          msg = d['message'].toString();
        } else if (e.response?.statusCode == 401) {
          msg = 'فشل المصادقة مع الراوتر: تحقق من اسم المستخدم وكلمة المرور';
        } else if (e.response?.statusCode == 403) {
          msg = 'تم رفض الوصول: المستخدم لا يمتلك صلاحيات إدارة النسخ (sensitive)';
        } else if (e.response?.statusCode == 404) {
          msg = 'الملف غير موجود على الراوتر';
        } else if (e.message != null && e.message!.isNotEmpty) {
          msg = e.message!;
        }
      } else {
        msg = e.toString().replaceFirst('Exception: ', '');
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> restoreBackup(
    String deviceId,
    String filename, {
    String? password,
    required bool confirmed,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.deviceBackupRestore(deviceId),
        data: {
          'filename': filename,
          if (password != null && password.isNotEmpty) 'password': password,
          'confirmed': confirmed,
        },
      );
      final payload = unwrapApiEnvelope(res.data);
      final restored = payload['success'] == true;
      if (restored) {
        await refresh();
      }
      return {
        'success': restored,
        'message': payload['message']?.toString() ??
            'تم إرسال أمر استعادة النسخة الاحتياطية بنجاح، جاري إعادة تشغيل الراوتر',
        'rebootTriggered': payload['rebootTriggered'] == true,
      };
    } catch (e) {
      String msg = 'تعذر استعادة النسخة الاحتياطية على الراوتر';
      if (e is DioException) {
        final d = e.response?.data;
        if (d is Map && d['message'] != null) {
          msg = d['message'].toString();
        } else if (e.response?.statusCode == 409) {
          msg = 'توجد عملية جارية حالياً على هذا الراوتر، يرجى الانتظار';
        } else if (e.response?.statusCode == 400) {
          msg = 'بيانات الاستعادة غير صالحة أو لم يتم تأكيد الاستبدال الصريح';
        } else if (e.message != null && e.message!.isNotEmpty) {
          msg = e.message!;
        }
      } else {
        msg = e.toString().replaceFirst('Exception: ', '');
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<void> shareDownloadedBackup(String filePath, String filename) async {
    await shareBackupFile(filePath, filename);
  }
}

final routersProvider = AsyncNotifierProvider<RoutersNotifier, List<RouterDeviceModel>>(
  RoutersNotifier.new,
);

// Radar Last Updated and Router Status Providers
class RadarLastUpdatedNotifier extends Notifier<DateTime?> {
  @override
  DateTime? build() => null;
  void update(DateTime? dt) => state = dt;
}

final radarLastUpdatedProvider = NotifierProvider<RadarLastUpdatedNotifier, DateTime?>(
  RadarLastUpdatedNotifier.new,
);

class RadarRouterStatusesNotifier extends Notifier<List<RouterConnectionStatus>> {
  @override
  List<RouterConnectionStatus> build() => [];
  void update(List<RouterConnectionStatus> list) => state = list;
}

final radarRouterStatusesProvider = NotifierProvider<RadarRouterStatusesNotifier, List<RouterConnectionStatus>>(
  RadarRouterStatusesNotifier.new,
);

// Active Sessions AsyncNotifier (Radar)
class ActiveSessionsNotifier extends AsyncNotifier<List<ActiveSessionModel>> {
  int _activeRequestId = 0;

  @override
  Future<List<ActiveSessionModel>> build() async {
    final selectedId = ref.watch(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    final fresh = await _fetch(selectedId, reqId);
    if (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != selectedId) {
      return const [];
    }
    return fresh;
  }

  Future<List<ActiveSessionModel>> _fetch(String? deviceId, [int? reqId]) async {
    if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
      return const [];
    }

    try {
      final routers = ref.read(routersProvider).asData?.value ?? const <RouterDeviceModel>[];
      final targetRouter = deviceId != null
          ? routers.cast<RouterDeviceModel?>().firstWhere((r) => r?.id == deviceId, orElse: () => null)
          : (routers.isNotEmpty ? routers.first : null);

      if (targetRouter == null) return const [];

      // Fast direct local LAN fetch for private LAN router (prevents 20s cloud timeout hangs)
      if (targetRouter.isPrivateLan) {
        final pwd = ref.read(routersProvider.notifier).getSessionPassword(targetRouter.id);
        if (pwd != null && pwd.isNotEmpty) {
          try {
            final localRaw = await ref
                .read(mikrotikDiscoveryServiceProvider)
                .fetchLocalActiveSessions(device: targetRouter, password: pwd);
            if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
              return const [];
            }
            ref.read(radarLastUpdatedProvider.notifier).update(DateTime.now());
            ref.read(radarRouterStatusesProvider.notifier).update([
              RouterConnectionStatus(
                id: targetRouter.id,
                name: targetRouter.name,
                status: 'online',
              ),
            ]);
            return localRaw.map((s) => ActiveSessionModel.fromJson(s)).toList();
          } catch (_) {
            return const [];
          }
        }
        return const [];
      }

      final apiClient = ref.read(apiClientProvider);
      final url = deviceId != null
          ? '${ApiEndpoints.hotspotSessions}?deviceId=$deviceId'
          : ApiEndpoints.hotspotSessions;
      final res = await apiClient.get(
        url,
        options: Options(
          sendTimeout: const Duration(seconds: 12),
          receiveTimeout: const Duration(seconds: 12),
        ),
      );
      if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
        return const [];
      }
      final raw = res.data;

      // Extract metadata if available
      if (raw is Map && raw['meta'] != null) {
        final meta = raw['meta'];
        if (meta is Map) {
          if (meta['lastUpdated'] != null) {
            final parsedDate = DateTime.tryParse(meta['lastUpdated'].toString());
            if (parsedDate != null) {
              ref.read(radarLastUpdatedProvider.notifier).update(parsedDate);
            }
          }
          if (meta['routers'] is List) {
            final routerList = (meta['routers'] as List)
                .map((r) => RouterConnectionStatus.fromJson(r as Map<String, dynamic>))
                .toList();
            ref.read(radarRouterStatusesProvider.notifier).update(routerList);
          }
        }
      } else {
        ref.read(radarLastUpdatedProvider.notifier).update(DateTime.now());
      }

      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List && list.isNotEmpty) {
        return list.map((s) => ActiveSessionModel.fromJson(s as Map<String, dynamic>)).toList();
      }

      if (list is List) {
        return list.map((s) => ActiveSessionModel.fromJson(s as Map<String, dynamic>)).toList();
      }
      return const [];
    } catch (e) {
      return const [];
    }
  }

  Future<void> refresh({bool showLoading = false}) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    if (showLoading) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch(selectedId, reqId);
      if (reqId == _activeRequestId && ref.read(selectedRouterIdProvider) == selectedId) {
        state = AsyncValue.data(fresh);
      }
    } catch (e, st) {
      if (reqId == _activeRequestId) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  void updateSessionsLocally(List<ActiveSessionModel> sessions) {
    state = AsyncValue.data(sessions);
  }

  Future<Map<String, dynamic>> kickSession(
    String sessionId, {
    String? deviceId,
    String? username,
    String? ipAddress,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final payload = <String, dynamic>{};
      if (deviceId != null) payload['deviceId'] = deviceId;
      if (username != null) payload['username'] = username;
      if (ipAddress != null) payload['ipAddress'] = ipAddress;
      final res = await apiClient.post(ApiEndpoints.hotspotKick(sessionId), data: payload);
      await refresh();
      final resData = res.data;
      final msg = (resData is Map && resData['message'] != null)
          ? resData['message'].toString()
          : 'تم فصل المستخدم بنجاح من شبكة الهوتسبوت';
      return {'success': true, 'message': msg};
    } catch (e) {
      String msg = 'فشل فصل المستخدم من الراوتر';
      if (e is DioException) {
        final d = e.response?.data;
        if (d is Map && d['error'] != null) {
          final errObj = d['error'];
          msg = (errObj is Map && errObj['message'] != null)
              ? errObj['message'].toString()
              : errObj.toString();
        } else if (d is Map && d['message'] != null) {
          msg = d['message'].toString();
        } else if (e.message != null && e.message!.isNotEmpty) {
          msg = e.message!;
        }
      } else {
        msg = e.toString();
      }
      return {'success': false, 'message': msg};
    }
  }
}

final activeSessionsProvider = AsyncNotifierProvider<ActiveSessionsNotifier, List<ActiveSessionModel>>(
  ActiveSessionsNotifier.new,
);

/// Live Hotspot cards stored in MikroTik router memory (/ip/hotspot/user/print)
class RouterHotspotCardsNotifier extends AsyncNotifier<List<Map<String, dynamic>>> {
  int _activeRequestId = 0;

  @override
  Future<List<Map<String, dynamic>>> build() async {
    final selectedId = ref.watch(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    final fresh = await _fetch(selectedId, reqId);
    if (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != selectedId) {
      return const [];
    }
    return fresh;
  }

  Future<List<Map<String, dynamic>>> _fetch(String? deviceId, [int? reqId]) async {
    if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
      return const [];
    }

    final routers = ref.read(routersProvider).asData?.value ?? const <RouterDeviceModel>[];
    final targetRouter = deviceId != null
        ? routers.cast<RouterDeviceModel?>().firstWhere((r) => r?.id == deviceId, orElse: () => null)
        : (routers.isNotEmpty ? routers.first : null);

    if (targetRouter == null) return const [];

    final discoveryService = ref.read(mikrotikDiscoveryServiceProvider);
    final routersNotifier = ref.read(routersProvider.notifier);
    final pwd = routersNotifier.getSessionPassword(targetRouter.id) ?? '';

    // If private LAN router, query count or users safely without blocking UI
    if (targetRouter.isPrivateLan) {
      if (pwd.isNotEmpty) {
        try {
          if (!_loadFullDetails) {
            // Fast count query (<5ms)
            final count = await discoveryService.fetchRouterHotspotUsersCountLocally(
              host: targetRouter.host,
              username: targetRouter.username,
              password: pwd,
              port: targetRouter.apiPort,
              useSsl: targetRouter.useSsl,
            );
            if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
              return const [];
            }
            return List.filled(count, const <String, dynamic>{'_placeholder': true});
          } else {
            // Full user list when explicitly requested in store
            final users = await discoveryService.fetchRouterHotspotUsersLocally(
              host: targetRouter.host,
              username: targetRouter.username,
              password: pwd,
              port: targetRouter.apiPort,
              useSsl: targetRouter.useSsl,
              maxLimit: _maxLimit,
              searchQuery: _searchQuery,
            );
            if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
              return const [];
            }
            // Fetch active sessions and DB cards for this device to compare source & online status
            Set<String> activeUsernames = {};
            try {
              final sessions = await discoveryService.fetchLocalActiveSessions(
                device: targetRouter,
                password: pwd,
              );
              activeUsernames = sessions.map((s) => (s['user'] ?? '').toString()).where((u) => u.isNotEmpty).toSet();
            } catch (_) {}

            final Map<String, Map<String, dynamic>> dbCardsByUsername = {};
            try {
              final apiClient = ref.read(apiClientProvider);
              final dbRes = await apiClient.get(
                ApiEndpoints.cards,
                queryParameters: {'deviceId': targetRouter.id, 'limit': 200, 'page': 1},
              );
              final rawDb = dbRes.data;
              final list = (rawDb is Map && rawDb['data'] is Map && rawDb['data']['data'] is List)
                  ? rawDb['data']['data'] as List
                  : (rawDb is Map && rawDb['data'] is List ? rawDb['data'] as List : []);
              for (final item in list) {
                if (item is Map) {
                  final uname = item['username']?.toString();
                  if (uname != null && uname.isNotEmpty) {
                    dbCardsByUsername[uname] = Map<String, dynamic>.from(item);
                  }
                }
              }
            } catch (_) {}

            final routerUsernames = <String>{};
            final compared = users.map((u) {
              final name = u['name'] ?? '';
              routerUsernames.add(name);
              final routerDisabled = u['disabled'] == 'true';
              final dbCard = dbCardsByUsername[name];
              final isOnline = activeUsernames.contains(name);
              String source = 'ROUTER_ONLY';
              String syncState = 'ROUTER_ONLY';
              String? dbStatus;
              String? dbProfileName;
              if (dbCard != null) {
                source = 'APP';
                dbStatus = dbCard['status']?.toString();
                final profMap = dbCard['profile'] as Map?;
                dbProfileName = profMap?['name']?.toString();
                final dbDisabled = dbStatus == 'DISABLED' || dbStatus == 'EXPIRED';
                if (dbDisabled != routerDisabled) {
                  syncState = 'MISMATCH_STATUS';
                } else if (dbProfileName != null && (u['profile'] ?? '').isNotEmpty && dbProfileName != u['profile']) {
                  syncState = 'MISMATCH_PROFILE';
                } else {
                  syncState = 'SYNCED';
                }
              }
              return <String, dynamic>{
                ...u,
                'disabled': routerDisabled,
                'isOnline': isOnline,
                'source': source,
                'syncState': syncState,
                'dbCardId': dbCard?['id']?.toString(),
                'dbStatus': dbStatus,
                'dbProfileName': dbProfileName,
              };
            }).toList();

            final missingFromRouter = dbCardsByUsername.entries
                .where((e) => !routerUsernames.contains(e.key))
                .map((e) {
              final dbCard = e.value;
              final dbStatus = dbCard['status']?.toString();
              final profMap = dbCard['profile'] as Map?;
              final dbProfileName = profMap?['name']?.toString() ?? '';
              return <String, dynamic>{
                'name': e.key,
                'profile': dbProfileName,
                'comment': 'مفقود من الراوتر',
                'disabled': dbStatus == 'DISABLED' || dbStatus == 'EXPIRED',
                'isOnline': false,
                'source': 'DB_ONLY',
                'syncState': 'DB_ONLY_MISSING_ON_ROUTER',
                'dbCardId': dbCard['id']?.toString(),
                'dbStatus': dbStatus,
                'dbProfileName': dbProfileName,
              };
            }).toList();

            return [...compared, ...missingFromRouter];
          }
        } catch (e) {
          if (_loadFullDetails) rethrow;
          return const [];
        }
      }
      return const [];
    }

    // Cloud query
    try {
      final apiClient = ref.read(apiClientProvider);
      final res = await apiClient.get(
        ApiEndpoints.deviceRouterUsers(targetRouter.id),
        options: Options(
          sendTimeout: const Duration(seconds: 15),
          receiveTimeout: const Duration(seconds: 15),
        ),
      );
      if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
        return const [];
      }
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List) {
        return list.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
      return const [];
    } catch (e) {
      if (_loadFullDetails) rethrow;
      return const [];
    }
  }

  bool _loadFullDetails = false;
  String? _searchQuery;
  int _maxLimit = 500;

  Future<void> refresh({
    bool showLoading = false,
    bool fullDetails = false,
    String? searchQuery,
    int? maxLimit,
  }) async {
    _loadFullDetails = fullDetails;
    if (searchQuery != null) _searchQuery = searchQuery;
    if (maxLimit != null) _maxLimit = maxLimit;
    final selectedId = ref.read(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    if (showLoading) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch(selectedId, reqId);
      if (reqId == _activeRequestId && ref.read(selectedRouterIdProvider) == selectedId) {
        state = AsyncValue.data(fresh);
      }
    } catch (e, st) {
      if (reqId == _activeRequestId) {
        state = AsyncValue.error(e, st);
      }
    }
  }
}

final routerHotspotCardsProvider = AsyncNotifierProvider<RouterHotspotCardsNotifier, List<Map<String, dynamic>>>(
  RouterHotspotCardsNotifier.new,
);

final routerCardsCountProvider = Provider<int>((ref) {
  final users = ref.watch(routerHotspotCardsProvider).asData?.value ?? [];
  return users.length;
});

// Reports Period Filter
class ReportsPeriodFilterNotifier extends Notifier<String> {
  @override
  String build() => 'all_time';

  void setPeriod(String period) => state = period;
}

final reportsPeriodFilterProvider = NotifierProvider<ReportsPeriodFilterNotifier, String>(
  ReportsPeriodFilterNotifier.new,
);

class ReportsCustomDateRangeNotifier extends Notifier<DateTimeRange?> {
  @override
  DateTimeRange? build() => null;

  void setRange(DateTimeRange? range) => state = range;
}

final reportsCustomDateRangeProvider = NotifierProvider<ReportsCustomDateRangeNotifier, DateTimeRange?>(
  ReportsCustomDateRangeNotifier.new,
);

// Financial Report AsyncNotifier
class FinancialReportNotifier extends AsyncNotifier<FinancialReportModel> {
  @override
  Future<FinancialReportModel> build() async {
    final period = ref.watch(reportsPeriodFilterProvider);
    final customRange = ref.watch(reportsCustomDateRangeProvider);
    return _fetch(period: period, customRange: customRange);
  }

  Future<FinancialReportModel> _fetch({String? period, DateTimeRange? customRange}) async {
    final apiClient = ref.read(apiClientProvider);
    final p = period ?? ref.read(reportsPeriodFilterProvider);
    final range = customRange ?? ref.read(reportsCustomDateRangeProvider);

    String url = '${ApiEndpoints.financialReport}?period=$p';
    if (p == 'custom' && range != null) {
      final s = range.start.toIso8601String().split('T')[0];
      final e = range.end.toIso8601String().split('T')[0];
      url += '&startDate=$s&endDate=$e';
    }

    final res = await apiClient.get(url);
    final raw = res.data;
    final data = (raw is Map && raw['data'] != null)
        ? raw['data'] as Map<String, dynamic>
        : raw as Map<String, dynamic>;
    return FinancialReportModel.fromJson(data);
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }
}

final financialReportProvider = AsyncNotifierProvider<FinancialReportNotifier, FinancialReportModel>(
  FinancialReportNotifier.new,
);

// Expenses AsyncNotifier
class ExpensesNotifier extends AsyncNotifier<List<ExpenseItemModel>> {
  @override
  Future<List<ExpenseItemModel>> build() async {
    return _fetch();
  }

  Future<List<ExpenseItemModel>> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get('${ApiEndpoints.expenses}?limit=100');
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null)
          ? (raw['data'] is Map && raw['data']['data'] != null
              ? raw['data']['data'] as List
              : raw['data'] as List)
          : (raw is List ? raw : []);
      return list.map((e) => ExpenseItemModel.fromJson(e as Map<String, dynamic>)).toList();
    } catch (_) {
      return [];
    }
  }

  Future<bool> createExpense({
    required String title,
    required String category,
    required double amount,
    String? currency,
    String? vendor,
    String? description,
    String? expenseDate,
    String? paymentMethod,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.post(ApiEndpoints.expenses, data: {
        'title': title,
        'category': category,
        'amount': amount,
        if (currency != null) 'currency': currency,
        if (vendor != null) 'vendor': vendor,
        if (description != null) 'description': description,
        if (expenseDate != null) 'expenseDate': expenseDate,
        if (paymentMethod != null) 'paymentMethod': paymentMethod,
      });
      await ref.read(financialReportProvider.notifier).refresh();
      state = await AsyncValue.guard(() => _fetch());
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> deleteExpense(String id) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.delete(ApiEndpoints.expenseItem(id));
      await ref.read(financialReportProvider.notifier).refresh();
      state = await AsyncValue.guard(() => _fetch());
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }
}

final expensesProvider = AsyncNotifierProvider<ExpensesNotifier, List<ExpenseItemModel>>(
  ExpensesNotifier.new,
);

// Sales Transactions AsyncNotifier
class SalesTransactionsNotifier extends AsyncNotifier<List<Map<String, dynamic>>> {
  @override
  Future<List<Map<String, dynamic>>> build() async {
    return _fetch();
  }

  Future<List<Map<String, dynamic>>> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get('${ApiEndpoints.salesTransactions}?limit=50');
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null)
          ? (raw['data'] is Map && raw['data']['data'] != null
              ? raw['data']['data'] as List
              : raw['data'] as List)
          : (raw is List ? raw : []);
      return List<Map<String, dynamic>>.from(list);
    } catch (_) {
      return [];
    }
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }
}

final salesTransactionsProvider = AsyncNotifierProvider<SalesTransactionsNotifier, List<Map<String, dynamic>>>(
  SalesTransactionsNotifier.new,
);

// Card Templates AsyncNotifier
class CardTemplatesNotifier extends AsyncNotifier<List<CardTemplateModel>> {
  @override
  Future<List<CardTemplateModel>> build() async {
    return _fetch();
  }

  Future<List<CardTemplateModel>> _fetch() async {
    final storage = ref.read(localStorageProvider);
    final localCustom = storage.getCustomTemplates();

    // Built-in catalog is the foundation: always present and never lost
    final List<CardTemplateModel> templates = List.from(CardTemplateImportService.getBuiltInCatalog());
    final apiClient = ref.read(apiClientProvider);

    try {
      final res = await apiClient.get(ApiEndpoints.cardTemplates);
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List && list.isNotEmpty) {
        for (final t in list) {
          if (t is Map<String, dynamic>) {
            final serverTpl = CardTemplateModel.fromJson(t);
            final idx = templates.indexWhere((existing) =>
                (serverTpl.id.isNotEmpty && existing.id == serverTpl.id) ||
                existing.name == serverTpl.name);
            if (idx == -1) {
              templates.add(serverTpl);
            } else {
              templates[idx] = serverTpl;
            }
          }
        }
      }
    } catch (_) {}

    // Merge persistent local custom/imported templates without duplicates
    for (final custom in localCustom) {
      final idx = templates.indexWhere((t) => (custom.id.isNotEmpty && t.id == custom.id) || t.name == custom.name);
      if (idx == -1) {
        templates.add(custom);
      } else {
        // If the local template has a custom background and the server copy doesn't, preserve local background
        if (custom.hasCustomBackground && !templates[idx].hasCustomBackground) {
          final mergedLayout = Map<String, dynamic>.from(templates[idx].layoutConfig);
          mergedLayout['backgroundImageBase64'] = custom.backgroundImageBase64;
          mergedLayout['backgroundFit'] = custom.backgroundFit;
          mergedLayout['isImageBackground'] = custom.isImageBackground;
          mergedLayout['isPdfBackground'] = custom.isPdfBackground;
          templates[idx] = templates[idx].copyWith(
            layoutConfig: mergedLayout,
            backgroundDesign: custom.backgroundDesign,
            backgroundImageBytes: custom.backgroundImageBytes,
          );
        } else {
          templates[idx] = custom;
        }
      }
    }

    final pinnedId = storage.getPinnedTemplateId();
    if (pinnedId != null && pinnedId.isNotEmpty) {
      for (int i = 0; i < templates.length; i++) {
        final matches = templates[i].id == pinnedId;
        templates[i] = templates[i].copyWith(isDefault: matches);
      }
    }

    return templates;
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  Future<Map<String, dynamic>> setTemplateAsDefault(String templateId) async {
    final storage = ref.read(localStorageProvider);
    await storage.setTemplateAsDefault(templateId);

    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.patch(
        ApiEndpoints.cardTemplateItem(templateId),
        data: {'isDefault': true},
      );
    } catch (_) {}

    await refresh();
    return {
      'success': true,
      'message': 'تم تثبيت القالب كقالب افتراضي لطباعة الكروت بنجاح',
    };
  }

  Future<Map<String, dynamic>> createTemplate(CardTemplateModel tpl) async {
    final storage = ref.read(localStorageProvider);
    final effectiveId = tpl.id.isNotEmpty ? tpl.id : 'tpl-${DateTime.now().millisecondsSinceEpoch}';
    final savedTpl = tpl.copyWith(id: effectiveId);

    // Save locally first for guaranteed persistence across app restarts
    await storage.saveCustomTemplate(savedTpl);

    final apiClient = ref.read(apiClientProvider);
    var returnTpl = savedTpl;
    try {
      final res = await apiClient.post(
        ApiEndpoints.cardTemplates,
        data: savedTpl.toPayload(),
      );
      final raw = res.data;
      if (raw is Map<String, dynamic>) {
        final serverId = raw['id']?.toString() ??
            (raw['data'] is Map ? raw['data']['id']?.toString() : null);
        if (serverId != null && serverId.isNotEmpty && serverId != effectiveId) {
          final syncedTpl = savedTpl.copyWith(id: serverId);
          await storage.deleteCustomTemplate(effectiveId);
          await storage.saveCustomTemplate(syncedTpl);
          returnTpl = syncedTpl;
          if (tpl.isDefault) {
            await storage.setPinnedTemplateId(serverId);
          }
        }
      }
      await refresh();
      final resMap = (raw is Map<String, dynamic>) ? raw : <String, dynamic>{};
      return {'success': true, 'message': 'تم حفظ القالب بنجاح', ...resMap, 'template': returnTpl};
    } catch (e) {
      await refresh();
      // Even if server request failed (offline / network error), the template is securely saved locally!
      return {
        'success': true,
        'message': 'تم حفظ القالب محلياً بنجاح في جهازك',
        'template': savedTpl,
      };
    }
  }

  Future<Map<String, dynamic>> updateTemplate(CardTemplateModel tpl) async {
    final storage = ref.read(localStorageProvider);
    await storage.saveCustomTemplate(tpl);

    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.patch(
        ApiEndpoints.cardTemplateItem(tpl.id),
        data: tpl.toPayload(),
      );
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم تعديل القالب بنجاح'};
    } catch (e) {
      await refresh();
      return {'success': true, 'message': 'تم تعديل القالب محلياً بنجاح'};
    }
  }

  Future<Map<String, dynamic>> deleteTemplate(String id) async {
    final storage = ref.read(localStorageProvider);
    await storage.deleteCustomTemplate(id);

    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.delete(ApiEndpoints.cardTemplateItem(id));
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم حذف القالب بنجاح'};
    } catch (e) {
      await refresh();
      return {'success': true, 'message': 'تم حذف القالب بنجاح'};
    }
  }
}

final cardTemplatesProvider = AsyncNotifierProvider<CardTemplatesNotifier, List<CardTemplateModel>>(
  CardTemplatesNotifier.new,
);

// Tenant Users AsyncNotifier
class TenantUsersNotifier extends AsyncNotifier<List<UserModel>> {
  @override
  Future<List<UserModel>> build() async {
    return _fetch();
  }

  Future<List<UserModel>> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.users);
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List) {
        return list.map((u) => UserModel.fromJson(u as Map<String, dynamic>)).toList();
      }
    } catch (_) {}
    return [];
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  Future<Map<String, dynamic>> createUser({
    required String fullName,
    required String email,
    required String password,
    String? phone,
    required String role,
    List<String>? assignedDeviceIds,
    List<String>? permissionCodes,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.users,
        data: {
          'fullName': fullName.trim(),
          'email': email.trim().toLowerCase(),
          'password': password,
          if (phone != null && phone.isNotEmpty) 'phone': phone.trim(),
          'roleName': role,
          if (assignedDeviceIds != null) 'assignedDeviceIds': assignedDeviceIds,
          if (permissionCodes != null) 'permissionCodes': permissionCodes,
        },
      );
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم إنشاء المستخدم بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل إنشاء المستخدم (قد يكون البريد مسجلاً مسبقاً)',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم لإنشاء المستخدم'};
    }
  }

  Future<Map<String, dynamic>> toggleUserStatus(String id, String currentStatus) async {
    final newStatus = currentStatus.toUpperCase() == 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.patch(
        ApiEndpoints.userItem(id),
        data: {'status': newStatus},
      );
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {
        'success': true,
        'message': newStatus == 'ACTIVE' ? 'تم تنشيط حساب الموظف' : 'تم تعطيل حساب الموظف وإبطال جلساته',
      };
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل تعديل حالة الموظف',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }

  Future<Map<String, dynamic>> assignDevices(String id, List<String> deviceIds) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.put(
        ApiEndpoints.userDevices(id),
        data: {'deviceIds': deviceIds},
      );
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم تحديث الأجهزة المخصصة للموظف بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل تخصيص الأجهزة للموظف',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }

  Future<Map<String, dynamic>> assignPermissions(String id, List<String> permissionCodes) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.put(
        ApiEndpoints.userPermissions(id),
        data: {'permissionCodes': permissionCodes},
      );
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم تحديث صلاحيات الموظف بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل تخصيص الصلاحيات للموظف',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }

  Future<Map<String, dynamic>> createInvitation({
    required String fullName,
    required String email,
    String? phone,
    required String role,
    List<String>? assignedDeviceIds,
    List<String>? permissionCodes,
  }) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.userInvitations,
        data: {
          'fullName': fullName.trim(),
          'email': email.trim().toLowerCase(),
          if (phone != null && phone.isNotEmpty) 'phone': phone.trim(),
          'roleName': role,
          if (assignedDeviceIds != null) 'assignedDeviceIds': assignedDeviceIds,
          if (permissionCodes != null) 'permissionCodes': permissionCodes,
        },
      );
      ref.invalidate(staffInvitationsProvider);
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم إنشاء دعوة الانضمام بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل إنشاء الدعوة',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }

  Future<Map<String, dynamic>> deleteUser(String id) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.delete(ApiEndpoints.userItem(id));
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم حذف المستخدم بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل حذف المستخدم',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }
}

final tenantUsersProvider = AsyncNotifierProvider<TenantUsersNotifier, List<UserModel>>(
  TenantUsersNotifier.new,
);

class StaffInvitationsNotifier extends AsyncNotifier<List<StaffInvitationModel>> {
  @override
  Future<List<StaffInvitationModel>> build() async {
    return _fetch();
  }

  Future<List<StaffInvitationModel>> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.userInvitations);
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List) {
        return list.map((i) => StaffInvitationModel.fromJson(i as Map<String, dynamic>)).toList();
      }
    } catch (_) {}
    return [];
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  Future<Map<String, dynamic>> resend(String id) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(ApiEndpoints.userInvitationResend(id));
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تمت إعادة إرسال الدعوة بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل إعادة إرسال الدعوة',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }

  Future<Map<String, dynamic>> cancel(String id) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.delete(ApiEndpoints.userInvitationItem(id));
      await refresh();
      final raw = res.data;
      if (raw is Map<String, dynamic>) return {'success': true, ...raw};
      return {'success': true, 'message': 'تم إلغاء الدعوة بنجاح'};
    } catch (e) {
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        return {
          'success': false,
          'message': err['message']?.toString() ?? 'فشل إلغاء الدعوة',
        };
      }
      return {'success': false, 'message': 'تعذر الاتصال بالخادم'};
    }
  }
}

final staffInvitationsProvider = AsyncNotifierProvider<StaffInvitationsNotifier, List<StaffInvitationModel>>(
  StaffInvitationsNotifier.new,
);

// Cloud Wallet AsyncNotifier
class WalletNotifier extends AsyncNotifier<WalletDataModel> {
  @override
  Future<WalletDataModel> build() async {
    return _fetch();
  }

  Future<WalletDataModel> _fetch() async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.wallet);
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null)
          ? raw['data'] as Map<String, dynamic>
          : raw as Map<String, dynamic>;

      List<WalletTransactionModel> txList = [];
      if (data['recentTransactions'] != null && data['recentTransactions'] is List) {
        txList = (data['recentTransactions'] as List)
            .map((item) => WalletTransactionModel.fromJson(item as Map<String, dynamic>))
            .toList();
      } else {
        try {
          final txRes = await apiClient.get(
            ApiEndpoints.walletTransactions,
            queryParameters: {'limit': 5},
          );
          final rawTx = txRes.data;
          final txData = (rawTx is Map && rawTx['data'] != null)
              ? rawTx['data'] as List
              : (rawTx is List ? rawTx : []);
          txList = txData
              .map((item) => WalletTransactionModel.fromJson(item as Map<String, dynamic>))
              .toList();
        } catch (_) {}
      }

      final wallet = WalletDataModel.fromJson(data);
      return wallet.copyWith(transactions: txList);
    } catch (_) {
      return WalletDataModel(
        walletBalance: 0.0,
        loyaltyPoints: 0,
        allowAdminCards: false,
        currency: 'SDG',
        transactions: [],
      );
    }
  }

  Future<bool> recharge(double amount, String reason) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.post(ApiEndpoints.walletRecharge, data: {
        'amount': amount,
        'notes': reason,
      });
      state = const AsyncValue.loading();
      state = await AsyncValue.guard(() => _fetch());
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> updateSettings(bool allowAdminCards) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.patch(ApiEndpoints.walletSettings, data: {
        'allowAdminCards': allowAdminCards,
      });
      state.whenData((current) {
        state = AsyncValue.data(current.copyWith(allowAdminCards: allowAdminCards));
      });
      final refreshed = await _fetch();
      state = AsyncValue.data(refreshed);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> redeemPoints(int points) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.post(ApiEndpoints.walletRedeemPoints, data: {
        'points': points,
      });
      state = const AsyncValue.loading();
      state = await AsyncValue.guard(() => _fetch());
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> refresh({bool showLoading = false}) async {
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch();
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }
}

final walletProvider = AsyncNotifierProvider<WalletNotifier, WalletDataModel>(
  WalletNotifier.new,
);

// Cards Inventory State Notifier & Provider
class CardsInventoryNotifier extends Notifier<CardsInventoryState> {
  String _searchQuery = '';
  String _selectedStatus = 'ALL';
  int _currentPage = 1;
  int _activeRequestId = 0;
  static const int _limit = 50;

  String get currentSearch => _searchQuery;
  String get currentStatus => _selectedStatus;
  int get currentPage => _currentPage;

  @override
  CardsInventoryState build() {
    final selectedId = ref.watch(selectedRouterIdProvider);
    _currentPage = 1;
    _activeRequestId++;
    if (selectedId == null || selectedId.isEmpty) {
      return CardsInventoryState(
        cards: const [],
        totalMatching: 0,
        totalInventory: 0,
        isLoading: false,
        errorMessage: 'لم يتم اختيار راوتر نشط',
      );
    }
    Future.microtask(() => loadInventory(isRefresh: true));
    return CardsInventoryState(
      cards: const [],
      totalMatching: 0,
      totalInventory: 0,
      isLoading: true,
    );
  }

  Future<void> loadInventory({
    String? search,
    String? status,
    int? page,
    bool isRefresh = false,
  }) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null || selectedId.isEmpty) {
      state = CardsInventoryState(
        cards: const [],
        totalMatching: 0,
        totalInventory: 0,
        isLoading: false,
        errorMessage: 'لم يتم اختيار راوتر نشط',
      );
      return;
    }

    final bool statusChanged = status != null && status != _selectedStatus;
    final bool searchChanged = search != null && search != _searchQuery;

    if (search != null) _searchQuery = search;
    if (status != null) _selectedStatus = status;
    if (page != null) {
      _currentPage = page;
    } else if (statusChanged || searchChanged) {
      _currentPage = 1;
    }

    final reqId = ++_activeRequestId;

    // Clear stale cards when switching categories or doing a full refresh
    state = state.copyWith(
      cards: (statusChanged || isRefresh) ? const [] : state.cards,
      isLoading: true,
      errorMessage: null,
      page: _currentPage,
    );

    final apiClient = ref.read(apiClientProvider);

    try {
      final queryParams = <String, dynamic>{
        'deviceId': selectedId,
        'source': 'router',
        'page': _currentPage,
        'limit': _limit,
      };
      if (_searchQuery.trim().isNotEmpty) {
        queryParams['search'] = _searchQuery.trim();
      }
      if (_selectedStatus != 'ALL' && _selectedStatus != 'ROUTER') {
        queryParams['status'] = _selectedStatus;
      }

      final response = await apiClient.get(
        ApiEndpoints.cards,
        queryParameters: queryParams,
      );

      if (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != selectedId) return;

      final rawData = response.data;
      Map<String, dynamic> dataMap = {};
      if (rawData is Map<String, dynamic>) {
        if (rawData['data'] is Map<String, dynamic>) {
          dataMap = rawData['data'] as Map<String, dynamic>;
        } else {
          dataMap = rawData;
        }
      }

      List<CardModel> loadedCards = [];
      int totalMatching = 0;
      int totalInventory = 0;
      int availableCount = 0;
      int soldCount = 0;
      int activeCount = 0;
      int disabledCount = 0;
      int totalPages = 1;

      if (dataMap.containsKey('data') && dataMap['data'] is List) {
        final rawCards = dataMap['data'] as List;
        loadedCards = rawCards
            .map((c) => CardModel.fromJson(c as Map<String, dynamic>))
            .toList();
        totalMatching = dataMap['total'] as int? ?? loadedCards.length;
        totalPages = dataMap['totalPages'] as int? ?? 1;

        if (dataMap['counts'] is Map) {
          final c = dataMap['counts'] as Map;
          totalInventory = (c['totalInventory'] as int?) ?? (c['total'] as int?) ?? totalMatching;
          availableCount = c['available'] as int? ?? 0;
          soldCount = c['sold'] as int? ?? 0;
          activeCount = c['active'] as int? ?? 0;
          disabledCount = c['disabled'] as int? ?? 0;
        } else {
          totalInventory = totalMatching;
        }
      } else if (rawData is List) {
        loadedCards = rawData
            .map((c) => CardModel.fromJson(c as Map<String, dynamic>))
            .toList();
        totalMatching = loadedCards.length;
        totalInventory = loadedCards.length;
      }

      state = CardsInventoryState(
        cards: loadedCards,
        totalMatching: totalMatching,
        totalInventory: totalInventory,
        availableCount: availableCount,
        soldCount: soldCount,
        activeCount: activeCount,
        disabledCount: disabledCount,
        isLoading: false,
        errorMessage: null,
        page: _currentPage,
        totalPages: totalPages,
      );
    } catch (e) {
      if (reqId != _activeRequestId) return;
      String errMsg = 'تعذر الاتصال بالخادم لجلب بيانات الكروت. يرجى التحقق من الشبكة وإعادة المحاولة.';
      if (e is DioException && e.response?.data is Map) {
        final d = e.response!.data as Map;
        if (d['message'] != null) {
          errMsg = d['message'].toString();
        }
      }
      state = state.copyWith(
        cards: (statusChanged || isRefresh) ? const [] : state.cards,
        isLoading: false,
        errorMessage: errMsg,
      );
    }
  }

  Future<Map<String, dynamic>> updateCardStatusDetailed(String cardId, String newStatus) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.patch(
        ApiEndpoints.cardStatus(cardId),
        data: {'status': newStatus},
      );
      await loadInventory(isRefresh: true);
      return {'success': true};
    } catch (e) {
      String msg = 'فشل تعديل حالة الكرت على الراوتر أو الخادم';
      if (e is DioException && e.response?.data is Map) {
        final d = e.response!.data as Map;
        if (d['message'] != null) msg = d['message'].toString();
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<bool> updateCardStatus(String cardId, String newStatus) async {
    final res = await updateCardStatusDetailed(cardId, newStatus);
    return res['success'] == true;
  }

  Future<List<String>> fetchAllMatchingCardIds({String? search, String? status}) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(
        ApiEndpoints.cardsMatchingIds,
        queryParameters: {
          if (search != null && search.trim().isNotEmpty) 'search': search.trim(),
          if (status != null && status != 'ALL') 'status': status,
        },
      );
      final raw = res.data;
      if (raw is Map && raw['cardIds'] is List) {
        return (raw['cardIds'] as List).map((id) => id.toString()).toList();
      }
      return [];
    } catch (_) {
      // Offline fallback: try reading from offline storage
      final storage = ref.read(localStorageProvider);
      final offline = storage.getOfflineCards();
      final query = (search ?? '').trim().toLowerCase();
      final filtered = offline.where((c) {
        if (status != null && status != 'ALL' && c.status != status) return false;
        if (query.isNotEmpty) {
          return c.username.toLowerCase().contains(query) ||
              c.serialNumber.toLowerCase().contains(query) ||
              c.profileName.toLowerCase().contains(query);
        }
        return true;
      });
      return filtered.map((c) => c.id).toList();
    }
  }

  Future<Map<String, dynamic>> bulkDeleteCards(List<String> cardIds) async {
    if (cardIds.isEmpty) {
      return {'success': false, 'message': 'لم يتم تحديد أي كروت للحذف'};
    }

    final apiClient = ref.read(apiClientProvider);
    const chunkSize = 250;
    int totalDeleted = 0;
    int totalPending = 0;
    int totalSkipped = 0;
    int totalFailed = 0;
    final List<dynamic> skippedDetails = [];
    final List<dynamic> failedDetails = [];
    String lastMsg = '';

    try {
      for (var i = 0; i < cardIds.length; i += chunkSize) {
        final chunk = cardIds.sublist(
          i,
          i + chunkSize > cardIds.length ? cardIds.length : i + chunkSize,
        );

        final res = await apiClient.post(
          ApiEndpoints.cardsBulkDelete,
          data: {'cardIds': chunk},
        );

        final raw = res.data;
        if (raw is Map<String, dynamic>) {
          totalDeleted += (raw['deletedCount'] as num?)?.toInt() ?? 0;
          totalPending += (raw['pendingCount'] as num?)?.toInt() ?? 0;
          totalSkipped += (raw['skippedCount'] as num?)?.toInt() ?? 0;
          totalFailed += (raw['failedCount'] as num?)?.toInt() ?? 0;
          if (raw['details'] is Map) {
            final d = raw['details'] as Map;
            if (d['skipped'] is List) skippedDetails.addAll(d['skipped'] as List);
            if (d['failed'] is List) failedDetails.addAll(d['failed'] as List);
          }
          if (raw['message'] != null) {
            lastMsg = raw['message'].toString();
          }
        }
      }

      await loadInventory(isRefresh: true);

      final hasSuccess = totalFailed == 0 && totalPending == 0 && (totalDeleted > 0 || totalSkipped > 0);
      String finalMsg = lastMsg;
      if (totalDeleted > 0) {
        finalMsg = 'تم حذف $totalDeleted كرت بنجاح من قاعدة البيانات والراوتر';
        if (totalSkipped > 0) {
          finalMsg += '، وتم استثناء $totalSkipped كرت مباع لحماية السجلات المالية';
        }
        if (totalPending > 0) {
          finalMsg += '، وتعذر حذف $totalPending كرت من الراوتر وتم تعطيلها';
        }
        if (totalFailed > 0) {
          finalMsg += '، وفشل $totalFailed كرت';
        }
      } else if (totalPending > 0) {
        finalMsg = 'تعذر الاتصال بالراوتر لحذف $totalPending كرت، تم تعطيلها في النظام لحين عودة الاتصال';
      } else if (totalSkipped > 0) {
        finalMsg = 'تم استثناء $totalSkipped كرت مباع لحماية السجلات المالية والمحاسبية';
      }

      return {
        'success': hasSuccess,
        'deletedCount': totalDeleted,
        'pendingCount': totalPending,
        'skippedCount': totalSkipped,
        'failedCount': totalFailed,
        'details': {
          'skipped': skippedDetails,
          'failed': failedDetails,
        },
        'message': finalMsg.isNotEmpty ? finalMsg : 'تمت عملية الحذف بنجاح',
      };
    } catch (e) {
      String msg = 'فشل حذف الكروت المحددة';
      if (e is DioException && e.response?.data is Map) {
        final d = e.response!.data as Map;
        msg = d['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> deleteCard(String cardId) async {
    return bulkDeleteCards([cardId]);
  }

  Future<Map<String, dynamic>> bulkActivateCards(List<String> cardIds) async {
    if (cardIds.isEmpty) {
      return {'success': false, 'message': 'لم يتم تحديد أي كروت للتفعيل'};
    }

    final apiClient = ref.read(apiClientProvider);
    const chunkSize = 250;
    int totalActivated = 0;
    int totalAlreadyActive = 0;
    int totalFailed = 0;
    final List<dynamic> activatedDetails = [];
    final List<dynamic> alreadyActiveDetails = [];
    final List<dynamic> failedDetails = [];
    String lastMsg = '';

    try {
      for (var i = 0; i < cardIds.length; i += chunkSize) {
        final chunk = cardIds.sublist(
          i,
          i + chunkSize > cardIds.length ? cardIds.length : i + chunkSize,
        );

        final res = await apiClient.post(
          ApiEndpoints.cardsBulkActivate,
          data: {'cardIds': chunk},
        );

        final raw = res.data;
        if (raw is Map<String, dynamic>) {
          totalActivated += (raw['activatedCount'] as num?)?.toInt() ?? 0;
          totalAlreadyActive += (raw['alreadyActiveCount'] as num?)?.toInt() ?? 0;
          totalFailed += (raw['failedCount'] as num?)?.toInt() ?? 0;
          if (raw['details'] is Map) {
            final d = raw['details'] as Map;
            if (d['activated'] is List) activatedDetails.addAll(d['activated'] as List);
            if (d['alreadyActive'] is List) alreadyActiveDetails.addAll(d['alreadyActive'] as List);
            if (d['failed'] is List) failedDetails.addAll(d['failed'] as List);
          }
          if (raw['message'] != null) {
            lastMsg = raw['message'].toString();
          }
        }
      }

      await loadInventory(isRefresh: true);

      final hasSuccess = totalFailed == 0 && (totalActivated > 0 || totalAlreadyActive > 0);
      String finalMsg = lastMsg;
      if (totalActivated > 0) {
        finalMsg = 'تم تفعيل $totalActivated كرت بنجاح على النظام والراوتر';
        if (totalAlreadyActive > 0) {
          finalMsg += '، و$totalAlreadyActive كرت مفعل مسبقاً';
        }
        if (totalFailed > 0) {
          finalMsg += '، وفشل $totalFailed كرت';
        }
      } else if (totalAlreadyActive > 0 && totalFailed == 0) {
        finalMsg = 'جميع الكروت المحددة ($totalAlreadyActive كرت) مفعلة وجاهزة للعمل مسبقاً';
      }

      return {
        'success': hasSuccess,
        'activatedCount': totalActivated,
        'alreadyActiveCount': totalAlreadyActive,
        'failedCount': totalFailed,
        'details': {
          'activated': activatedDetails,
          'alreadyActive': alreadyActiveDetails,
          'failed': failedDetails,
        },
        'message': finalMsg.isNotEmpty ? finalMsg : 'تمت عملية التفعيل بنجاح',
      };
    } catch (e) {
      String msg = 'فشل تفعيل الكروت المحددة';
      if (e is DioException && e.response?.data is Map) {
        final d = e.response!.data as Map;
        msg = d['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> bulkDisableCards(List<String> cardIds) async {
    if (cardIds.isEmpty) {
      return {'success': false, 'message': 'لم يتم تحديد أي كروت للتعطيل'};
    }

    final apiClient = ref.read(apiClientProvider);
    const chunkSize = 250;
    int totalDisabled = 0;
    int totalAlreadyDisabled = 0;
    int totalSkipped = 0;
    int totalFailed = 0;
    final List<dynamic> disabledDetails = [];
    final List<dynamic> alreadyDisabledDetails = [];
    final List<dynamic> skippedDetails = [];
    final List<dynamic> failedDetails = [];
    String lastMsg = '';

    try {
      for (var i = 0; i < cardIds.length; i += chunkSize) {
        final chunk = cardIds.sublist(
          i,
          i + chunkSize > cardIds.length ? cardIds.length : i + chunkSize,
        );

        final res = await apiClient.post(
          ApiEndpoints.cardsBulkDisable,
          data: {'cardIds': chunk},
        );

        final raw = res.data;
        if (raw is Map<String, dynamic>) {
          totalDisabled += (raw['disabledCount'] as num?)?.toInt() ?? 0;
          totalAlreadyDisabled += (raw['alreadyDisabledCount'] as num?)?.toInt() ?? 0;
          totalSkipped += (raw['skippedCount'] as num?)?.toInt() ?? 0;
          totalFailed += (raw['failedCount'] as num?)?.toInt() ?? 0;
          if (raw['details'] is Map) {
            final d = raw['details'] as Map;
            if (d['disabled'] is List) disabledDetails.addAll(d['disabled'] as List);
            if (d['alreadyDisabled'] is List) alreadyDisabledDetails.addAll(d['alreadyDisabled'] as List);
            if (d['skipped'] is List) skippedDetails.addAll(d['skipped'] as List);
            if (d['failed'] is List) failedDetails.addAll(d['failed'] as List);
          }
          if (raw['message'] != null) {
            lastMsg = raw['message'].toString();
          }
        }
      }

      await loadInventory(isRefresh: true);

      final hasSuccess = totalFailed == 0 && (totalDisabled > 0 || totalAlreadyDisabled > 0);
      String finalMsg = lastMsg;
      if (totalDisabled > 0) {
        finalMsg = 'تم تعطيل $totalDisabled كرت بنجاح على الراوتر والنظام';
        if (totalAlreadyDisabled > 0) {
          finalMsg += '، و$totalAlreadyDisabled كرت معطل مسبقاً';
        }
        if (totalSkipped > 0) {
          finalMsg += '، وتم تجاوز $totalSkipped كرت منتهي الصلاحية';
        }
        if (totalFailed > 0) {
          finalMsg += '، وفشل $totalFailed كرت';
        }
      } else if (totalAlreadyDisabled > 0 && totalFailed == 0) {
        finalMsg = 'جميع الكروت المحددة ($totalAlreadyDisabled كرت) معطلة مسبقاً';
      }

      return {
        'success': hasSuccess,
        'disabledCount': totalDisabled,
        'alreadyDisabledCount': totalAlreadyDisabled,
        'skippedCount': totalSkipped,
        'failedCount': totalFailed,
        'details': {
          'disabled': disabledDetails,
          'alreadyDisabled': alreadyDisabledDetails,
          'skipped': skippedDetails,
          'failed': failedDetails,
        },
        'message': finalMsg.isNotEmpty ? finalMsg : 'تمت عملية التعطيل بنجاح',
      };
    } catch (e) {
      String msg = 'فشل تعطيل الكروت المحددة';
      if (e is DioException && e.response?.data is Map) {
        final d = e.response!.data as Map;
        msg = d['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<CardModel?> fetchCardDetails(String cardId) async {
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.cardItem(cardId));
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      if (data is Map<String, dynamic>) {
        return CardModel.fromJson(data);
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  Future<void> refresh() async {
    await loadInventory(isRefresh: true);
  }
}

final cardsInventoryProvider = NotifierProvider<CardsInventoryNotifier, CardsInventoryState>(
  CardsInventoryNotifier.new,
);

/// Provider for dynamic SaaS subscription quota and limit details
class TenantQuotaNotifier extends AsyncNotifier<TenantQuotaModel?> {
  @override
  Future<TenantQuotaModel?> build() async {
    final storage = ref.watch(localStorageProvider);
    final user = ref.watch(currentUserProvider);
    final tenantId = user?.tenantId;

    // 1. Immediately return cached quota if available for this specific tenant
    final cached = storage.getTenantQuota(tenantId);
    if (cached != null) {
      // Trigger background update without clearing cached state
      _fetchAndUpdateInBackground(tenantId);
      return cached;
    }

    // 2. Fallback to currentUser subscription info if cached is null
    if (user != null && user.subscriptionPlan != null) {
      final fallbackModel = TenantQuotaModel(
        tenantId: user.tenantId,
        planName: user.subscriptionPlan,
        planNameAr: user.subscriptionPlanAr,
        status: user.subscriptionStatus,
        expiresAt: user.subscriptionExpiresAt,
        isUnlimited: true,
      );
      _fetchAndUpdateInBackground(tenantId);
      return fallbackModel;
    }

    return _fetchFromServer(tenantId);
  }

  Future<TenantQuotaModel?> _fetchFromServer([String? currentTenantId]) async {
    final apiClient = ref.read(apiClientProvider);
    final storage = ref.read(localStorageProvider);
    try {
      final res = await apiClient.get('/cards/quota');
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      if (data is Map<String, dynamic>) {
        final mapWithTenant = Map<String, dynamic>.from(data);
        if (mapWithTenant['tenantId'] == null && currentTenantId != null) {
          mapWithTenant['tenantId'] = currentTenantId;
        }
        final user = ref.read(currentUserProvider);
        if (user?.role.toUpperCase() == 'SUPER_ADMIN' &&
            (mapWithTenant['status'] == null || mapWithTenant['status'] == 'NONE')) {
          mapWithTenant['status'] = 'ACTIVE';
          mapWithTenant['isUnlimited'] = true;
          mapWithTenant['planName'] = mapWithTenant['planName'] ?? 'ENTERPRISE';
          mapWithTenant['planNameAr'] = mapWithTenant['planNameAr'] ?? 'باقة المشرف العام (شاملة)';
        }
        final model = TenantQuotaModel.fromJson(mapWithTenant);
        await storage.setTenantQuota(model, currentTenantId);
        return model;
      }
    } catch (_) {
      try {
        final res = await apiClient.get(ApiEndpoints.currentTenant);
        final raw = res.data;
        final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
        if (data is Map<String, dynamic> && data['subscription'] is Map) {
          final subMap = Map<String, dynamic>.from(data['subscription'] as Map);
          if (subMap['tenantId'] == null && currentTenantId != null) {
            subMap['tenantId'] = currentTenantId;
          }
          final user = ref.read(currentUserProvider);
          if (user?.role.toUpperCase() == 'SUPER_ADMIN' &&
              (subMap['status'] == null || subMap['status'] == 'NONE')) {
            subMap['status'] = 'ACTIVE';
            subMap['isUnlimited'] = true;
          }
          final model = TenantQuotaModel.fromJson(subMap);
          await storage.setTenantQuota(model, currentTenantId);
          return model;
        }
      } catch (_) {}
    }
    final cached = storage.getTenantQuota(currentTenantId);
    if (cached == null) {
      final user = ref.read(currentUserProvider);
      if (user?.role.toUpperCase() == 'SUPER_ADMIN') {
        return TenantQuotaModel(
          tenantId: currentTenantId,
          planName: 'ENTERPRISE',
          planNameAr: 'باقة المشرف العام (شاملة)',
          status: 'ACTIVE',
          isUnlimited: true,
          maxRouters: 999,
          cardLimit: 999999,
          remainingCards: 999999,
        );
      }
    }
    return cached;
  }

  Future<void> _fetchAndUpdateInBackground([String? currentTenantId]) async {
    try {
      final fresh = await _fetchFromServer(currentTenantId);
      if (fresh != null) {
        state = AsyncValue.data(fresh);
      }
    } catch (_) {}
  }

  Future<TenantQuotaModel?> refresh() async {
    final user = ref.read(currentUserProvider);
    final tenantId = user?.tenantId;
    state = const AsyncValue.loading();
    state = await AsyncValue.guard(() => _fetchFromServer(tenantId));
    return state.asData?.value;
  }

  Future<TenantQuotaModel?> fetchFresh([String? targetTenantId]) async {
    final tenantId = targetTenantId ?? ref.read(currentUserProvider)?.tenantId;
    final fresh = await _fetchFromServer(tenantId);
    if (fresh != null) {
      state = AsyncValue.data(fresh);
      return fresh;
    }
    return state.asData?.value;
  }
}

final tenantQuotaProvider = AsyncNotifierProvider<TenantQuotaNotifier, TenantQuotaModel?>(
  TenantQuotaNotifier.new,
);

/// ============================================================================
/// PPPoE & BROADBAND RIVERPOD PROVIDERS
/// ============================================================================

/// PPPoE Profiles AsyncNotifier
class PppoeProfilesNotifier extends AsyncNotifier<List<PppoeProfileModel>> {
  @override
  Future<List<PppoeProfileModel>> build() async {
    final selectedId = ref.watch(selectedRouterIdProvider);
    return _fetch(selectedId);
  }

  Future<List<PppoeProfileModel>> _fetch(String? deviceId) async {
    if (deviceId == null || deviceId.isEmpty) return [];
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(ApiEndpoints.pppoeProfiles(deviceId));
      final raw = res.data;
      final list = (raw is Map && raw['data'] != null) ? raw['data'] : (raw is List ? raw : []);
      if (list is List) {
        return list.map((p) => PppoeProfileModel.fromJson(p as Map<String, dynamic>)).toList();
      }
    } catch (_) {}
    return [];
  }

  Future<void> refresh({bool showLoading = false}) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (showLoading && !state.hasValue) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch(selectedId);
      state = AsyncValue.data(fresh);
    } catch (e, st) {
      if (!state.hasValue) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  Future<Map<String, dynamic>> createProfile(PppoeProfileModel profile) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.pppoeProfiles(selectedId),
        data: profile.toCreatePayload(),
      );
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'مزامنة بروفايل PPPoE «${profile.name}» مع الراوتر',
          type: 'pppoe.profile.sync',
        );
      }
      return {
        'success': true,
        'message': 'تم إنشاء بروفايل «${profile.name}» وجدولة مزامنته بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر إنشاء بروفايل PPPoE';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> updateProfile(String id, Map<String, dynamic> data) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.patch(
        ApiEndpoints.pppoeProfileItem(selectedId, id),
        data: data,
      );
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'تحديث بروفايل PPPoE على الراوتر',
          type: 'pppoe.profile.sync',
        );
      }
      return {
        'success': true,
        'message': 'تم تحديث إعدادات البروفايل بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر تحديث بروفايل PPPoE';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> deleteProfile(String id, String profileName) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      await apiClient.delete(ApiEndpoints.pppoeProfileItem(selectedId, id));
      await refresh();
      return {'success': true, 'message': 'تم حذف البروفايل «$profileName» بنجاح'};
    } catch (e) {
      String msg = 'تعذر حذف بروفايل PPPoE';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> syncProfile(String id, String profileName) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(ApiEndpoints.pppoeProfileSync(selectedId, id));
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'مزامنة بروفايل «$profileName» مع الراوتر',
          type: 'pppoe.profile.sync',
        );
      }
      return {
        'success': true,
        'message': 'تم إرسال أمر مزامنة البروفايل إلى الراوتر',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'فشل طلب المزامنة';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }
}

final pppoeProfilesProvider = AsyncNotifierProvider<PppoeProfilesNotifier, List<PppoeProfileModel>>(
  PppoeProfilesNotifier.new,
);

/// PPPoE Accounts AsyncNotifier
class PppoeAccountsNotifier extends AsyncNotifier<List<PppoeAccountModel>> {
  int _activeRequestId = 0;

  @override
  Future<List<PppoeAccountModel>> build() async {
    final selectedId = ref.watch(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    final fresh = await _fetch(selectedId, reqId);
    if (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != selectedId) {
      return const [];
    }
    return fresh;
  }

  Future<List<PppoeAccountModel>> _fetch(String? deviceId, [int? reqId]) async {
    if (deviceId == null || deviceId.isEmpty) return const [];
    if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
      return const [];
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(
        ApiEndpoints.pppoeAccounts(deviceId),
        queryParameters: {'limit': 200},
      );
      if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
        return const [];
      }
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      final items = (data is Map && data['items'] != null) ? data['items'] : (data is List ? data : []);
      if (items is List) {
        return items.map((a) => PppoeAccountModel.fromJson(a as Map<String, dynamic>)).toList();
      }
    } catch (_) {}
    return const [];
  }

  Future<void> refresh({bool showLoading = false}) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    if (showLoading) {
      state = const AsyncValue.loading();
    }
    try {
      final fresh = await _fetch(selectedId, reqId);
      if (reqId == _activeRequestId && ref.read(selectedRouterIdProvider) == selectedId) {
        state = AsyncValue.data(fresh);
      }
    } catch (e, st) {
      if (reqId == _activeRequestId) {
        state = AsyncValue.error(e, st);
      }
    }
  }

  Future<Map<String, dynamic>> createAccount(Map<String, dynamic> payload) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(
        ApiEndpoints.pppoeAccounts(selectedId),
        data: payload,
      );
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      final username = payload['username']?.toString() ?? '';
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'إضافة اشتراك PPPoE للمستخدم «$username»',
          type: 'pppoe.secret.add',
        );
      }
      return {
        'success': true,
        'message': 'تم إنشاء حساب المشترك «$username» بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر إنشاء حساب المشترك';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> updateAccount(String id, Map<String, dynamic> payload) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.patch(
        ApiEndpoints.pppoeAccountItem(selectedId, id),
        data: payload,
      );
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'تحديث بيانات اشتراك PPPoE على الراوتر',
          type: 'pppoe.secret.update',
        );
      }
      return {
        'success': true,
        'message': 'تم تحديث بيانات المشترك بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر تحديث بيانات المشترك';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> disableAccount(String id, String username) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(ApiEndpoints.pppoeAccountDisable(selectedId, id));
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'تعطيل وفصل اشتراك PPPoE للمستخدم «$username»',
          type: 'pppoe.secret.disable',
        );
      }
      return {
        'success': true,
        'message': 'تم تعطيل حساب المشترك «$username» وفصل اتصاله',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر تعطيل حساب المشترك';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> enableAccount(String id, String username) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.post(ApiEndpoints.pppoeAccountEnable(selectedId, id));
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'تفعيل اشتراك PPPoE للمستخدم «$username»',
          type: 'pppoe.secret.enable',
        );
      }
      return {
        'success': true,
        'message': 'تم تفعيل حساب المشترك «$username» بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر تفعيل حساب المشترك';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }

  Future<Map<String, dynamic>> deleteAccount(String id, String username) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.delete(ApiEndpoints.pppoeAccountItem(selectedId, id));
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'حذف اشتراك PPPoE للمستخدم «$username» من الراوتر',
          type: 'pppoe.secret.remove',
        );
      }
      return {
        'success': true,
        'message': 'تم حذف حساب المشترك «$username» بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر حذف حساب المشترك';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }
}

final pppoeAccountsProvider = AsyncNotifierProvider<PppoeAccountsNotifier, List<PppoeAccountModel>>(
  PppoeAccountsNotifier.new,
);

/// PPPoE Live Sessions AsyncNotifier
class PppoeSessionsNotifier extends AsyncNotifier<List<PppoeActiveSessionModel>> {
  DateTime? lastSyncTime;
  int _activeRequestId = 0;

  @override
  Future<List<PppoeActiveSessionModel>> build() async {
    final selectedId = ref.watch(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    final fresh = await _fetch(selectedId, syncFromRouter: false, reqId: reqId);
    if (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != selectedId) {
      return const [];
    }
    return fresh;
  }

  Future<List<PppoeActiveSessionModel>> _fetch(String? deviceId, {bool syncFromRouter = false, int? reqId}) async {
    if (deviceId == null || deviceId.isEmpty) return const [];
    if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
      return const [];
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(
        ApiEndpoints.pppoeSessions(deviceId, sync: syncFromRouter),
      );
      if (reqId != null && (reqId != _activeRequestId || ref.read(selectedRouterIdProvider) != deviceId)) {
        return const [];
      }
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      final sessionsRaw = (data is Map && data['sessions'] != null) ? data['sessions'] : (data is List ? data : []);

      if (data is Map && data['queuedCommandId'] != null) {
        final queuedCmd = data['queuedCommandId'].toString();
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'طلب استعلام ومزامنة الجلسات الحية من الراوتر',
          type: 'pppoe.session.list',
        );
      }

      lastSyncTime = DateTime.now();

      if (sessionsRaw is List) {
        return sessionsRaw.map((s) => PppoeActiveSessionModel.fromJson(s as Map<String, dynamic>)).toList();
      }
    } catch (_) {}
    return const [];
  }

  Future<Map<String, dynamic>> refresh({bool syncFromRouter = false}) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    final reqId = ++_activeRequestId;
    state = const AsyncValue.loading();
    try {
      final fresh = await _fetch(selectedId, syncFromRouter: syncFromRouter, reqId: reqId);
      if (reqId == _activeRequestId && ref.read(selectedRouterIdProvider) == selectedId) {
        state = AsyncValue.data(fresh);
      }
    } catch (e, st) {
      if (reqId == _activeRequestId) {
        state = AsyncValue.error(e, st);
      }
    }
    return {
      'success': true,
      'message': syncFromRouter ? 'تم طلب مزامنة الجلسات النشطة من الراوتر' : 'تم تحديث قائمة الجلسات',
    };
  }

  Future<Map<String, dynamic>> disconnectSession({String? username, String? sessionId}) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) {
      return {'success': false, 'message': 'يرجى اختيار جهاز راوتر أولاً'};
    }
    final apiClient = ref.read(apiClientProvider);
    try {
      final payload = <String, dynamic>{};
      if (username != null && username.isNotEmpty) payload['username'] = username;
      if (sessionId != null && sessionId.isNotEmpty) payload['sessionId'] = sessionId;

      final res = await apiClient.post(
        ApiEndpoints.pppoeSessionDisconnect(selectedId),
        data: payload,
      );
      await refresh();
      final resData = res.data;
      final raw = (resData is Map && resData['data'] != null) ? resData['data'] : resData;
      final queuedCmd = (raw is Map) ? raw['queuedCommandId']?.toString() : null;
      if (queuedCmd != null && queuedCmd.isNotEmpty) {
        ref.read(pppoeCommandsProvider.notifier).trackCommand(
          queuedCmd,
          'قطع اتصال المشترك «${username ?? sessionId}» على الراوتر',
          type: 'pppoe.session.disconnect',
        );
      }
      return {
        'success': true,
        'message': 'تم إرسال أمر فصل الجلسة بنجاح',
        'queuedCommandId': queuedCmd,
      };
    } catch (e) {
      String msg = 'تعذر فصل الجلسة النشطة';
      if (e is DioException && e.response?.data is Map) {
        final err = Map<String, dynamic>.from(e.response!.data as Map);
        msg = err['message']?.toString() ?? msg;
      }
      return {'success': false, 'message': msg};
    }
  }
}

final pppoeSessionsProvider = AsyncNotifierProvider<PppoeSessionsNotifier, List<PppoeActiveSessionModel>>(
  PppoeSessionsNotifier.new,
);

/// Tracked Command Summary Item
class TrackedPppoeCommandItem {
  final String commandId;
  final String description;
  final String type;
  final DateTime queuedAt;
  PppoeCommandStatusModel? statusModel;

  TrackedPppoeCommandItem({
    required this.commandId,
    required this.description,
    this.type = '',
    required this.queuedAt,
    this.statusModel,
  });
}

/// Commands Tracker State Notifier
class PppoeCommandsNotifier extends Notifier<List<TrackedPppoeCommandItem>> {
  @override
  List<TrackedPppoeCommandItem> build() => [];

  void trackCommand(String commandId, String description, {String type = ''}) {
    if (state.any((c) => c.commandId == commandId)) return;
    final item = TrackedPppoeCommandItem(
      commandId: commandId,
      description: description,
      type: type,
      queuedAt: DateTime.now(),
    );
    state = [item, ...state];
    // Immediate initial status fetch
    fetchStatus(commandId);
  }

  Future<PppoeCommandStatusModel?> fetchStatus(String commandId) async {
    final selectedId = ref.read(selectedRouterIdProvider);
    if (selectedId == null) return null;
    final apiClient = ref.read(apiClientProvider);
    try {
      final res = await apiClient.get(
        ApiEndpoints.pppoeCommandStatus(selectedId, commandId),
      );
      final raw = res.data;
      final data = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
      if (data is Map<String, dynamic>) {
        final model = PppoeCommandStatusModel.fromJson(data);
        state = state.map((item) {
          if (item.commandId == commandId) {
            return TrackedPppoeCommandItem(
              commandId: item.commandId,
              description: item.description,
              type: item.type.isNotEmpty ? item.type : model.type,
              queuedAt: item.queuedAt,
              statusModel: model,
            );
          }
          return item;
        }).toList();
        return model;
      }
    } catch (_) {}
    return null;
  }
}

final pppoeCommandsProvider = NotifierProvider<PppoeCommandsNotifier, List<TrackedPppoeCommandItem>>(
  PppoeCommandsNotifier.new,
);

/// ============================================================================
/// HOTSPOT CAPTIVE PORTAL DESIGNER PROVIDERS
/// ============================================================================

final portalTemplatesProvider = FutureProvider.autoDispose<List<HotspotPortalConfigModel>>((ref) async {
  final apiClient = ref.watch(apiClientProvider);
  try {
    final res = await apiClient.get(ApiEndpoints.portalTemplates);
    final raw = res.data;
    final list = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
    if (list is List) {
      return list
          .whereType<Map>()
          .map((item) => HotspotPortalConfigModel.fromJson(Map<String, dynamic>.from(item)))
          .toList();
    }
    return [];
  } catch (_) {
    return [];
  }
});

/// ============================================================================
/// CONNECTED DEVICES PROVIDER (DHCP Leases, ARP, Neighbors)
/// ============================================================================

final connectedDevicesProvider =
    FutureProvider.autoDispose.family<List<ConnectedDeviceModel>, String>((ref, routerId) async {
  if (routerId.isEmpty) return [];
  final apiClient = ref.watch(apiClientProvider);
  final res = await apiClient.get(ApiEndpoints.deviceConnectedDevices(routerId));
  final raw = res.data;
  final list = (raw is Map && raw['data'] != null) ? raw['data'] : raw;
  if (list is List) {
    return list
        .whereType<Map>()
        .map((item) => ConnectedDeviceModel.fromJson(Map<String, dynamic>.from(item)))
        .toList();
  }
  return [];
});


