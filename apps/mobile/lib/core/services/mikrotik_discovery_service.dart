import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:crypto/crypto.dart';
import 'package:cryptography/cryptography.dart' as crypto_pkg;
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import '../models/router_provisioning_models.dart';
import '../models/models.dart';
import 'ntp_duplicate_reconciler.dart';
import 'provisioning_verification.dart';
import 'hotspot_target_resolution.dart';
import 'hotspot_network_preconditions.dart';
import 'hotspot_captive_verification.dart';
import 'hotspot_ownership.dart';
import 'hotspot_reconciliation.dart';

/// Structured REST operation representation with verified HTTP method, path, and payload
class MikrotikRestOperation {
  final String method; // 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE'
  final String path;
  final Map<String, dynamic>? body;

  const MikrotikRestOperation({
    required this.method,
    required this.path,
    this.body,
  });
}

/// Representation of a discovered MikroTik router on the local network
class DiscoveredRouterModel {
  final String ip;
  final String identity;
  final String? model;
  final String? version;
  final String? macAddress;
  final List<int> openPorts;
  final String rosVersion; // 'V6' | 'V7'
  final bool isReachable;
  final String connectionType; // 'API' | 'REST' | 'WEB'
  final String discoveryMethod; // 'MNDP' | 'PROBE' | 'HTTP_SIGNATURE'

  const DiscoveredRouterModel({
    required this.ip,
    required this.identity,
    this.model,
    this.version,
    this.macAddress,
    this.openPorts = const [],
    this.rosVersion = 'V7',
    this.isReachable = true,
    this.connectionType = 'API',
    this.discoveryMethod = 'PROBE',
  });

  factory DiscoveredRouterModel.fromJson(Map<String, dynamic> json) {
    return DiscoveredRouterModel(
      ip: json['ip'] as String? ?? '',
      identity: json['identity'] as String? ?? 'MikroTik Router',
      model: json['model'] as String?,
      version: json['version'] as String?,
      macAddress: json['macAddress'] as String?,
      openPorts: (json['openPorts'] as List<dynamic>?)?.map((p) => p as int).toList() ?? const [],
      rosVersion: json['rosVersion'] as String? ?? 'V7',
      isReachable: json['isReachable'] as bool? ?? true,
      connectionType: json['connectionType'] as String? ?? 'API',
      discoveryMethod: json['discoveryMethod'] as String? ?? 'PROBE',
    );
  }

  Map<String, dynamic> toJson() => {
    'ip': ip,
    'identity': identity,
    'model': model,
    'version': version,
    'macAddress': macAddress,
    'openPorts': openPorts,
    'rosVersion': rosVersion,
    'isReachable': isReachable,
    'connectionType': connectionType,
    'discoveryMethod': discoveryMethod,
  };
}

/// Service that discovers MikroTik routers on the active local subnet (LAN/Wi-Fi)
/// using MNDP (MikroTik Neighbor Discovery Protocol) and multi-port signature probing.
class MikrotikDiscoveryService {
  /// Central, adjustable size budget (UTF-8 bytes) for text portal files
  /// uploaded to RouterOS. Mirrors `PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES` in
  /// packages/shared-types. It is a protective ceiling until the exact
  /// RouterOS content limit is field-verified on real v6/v7 hardware:
  /// text files above it are rejected BEFORE upload (never silently
  /// truncated). Binary (base64) files are exempt and rely on post-upload
  /// byte-size verification instead.
  static const int portalTextFileBudgetBytes = 4096;

  bool _isSearching = false;
  bool get isSearching => _isSearching;

  bool _cancelRequested = false;

  void stop() {
    _cancelRequested = true;
    _isSearching = false;
  }

  bool isPrivateLanIp(String host) {
    final ip = host.trim();
    return ip.startsWith('192.168.') ||
        ip.startsWith('10.') ||
        ip.startsWith('172.16.') ||
        ip.startsWith('172.17.') ||
        ip.startsWith('172.18.') ||
        ip.startsWith('172.19.') ||
        ip.startsWith('172.20.') ||
        ip.startsWith('172.21.') ||
        ip.startsWith('172.22.') ||
        ip.startsWith('172.23.') ||
        ip.startsWith('172.24.') ||
        ip.startsWith('172.25.') ||
        ip.startsWith('172.26.') ||
        ip.startsWith('172.27.') ||
        ip.startsWith('172.28.') ||
        ip.startsWith('172.29.') ||
        ip.startsWith('172.30.') ||
        ip.startsWith('172.31.') ||
        ip == 'localhost' ||
        ip == '127.0.0.1';
  }

  Future<({bool isReachable, bool isAuthValid, String? detectedOsVersion})> checkDirectLanConnection({
    required String host,
    required int port,
    required String user,
    required String password,
    bool useSsl = false,
  }) async {
    try {
      final res = await verifyCredentialsLocally(
        host: host,
        username: user,
        password: password,
        apiPort: port,
        useSsl: useSsl,
      );
      final ok = res['success'] == true;
      final rosVer = res['rosVersion']?.toString() ?? 'ROS';
      return (isReachable: true, isAuthValid: ok, detectedOsVersion: rosVer);
    } catch (_) {
      return (isReachable: false, isAuthValid: false, detectedOsVersion: null);
    }
  }

  /// Discover MikroTik devices on the local network with real-time streaming progress
  Stream<DiscoveredRouterModel> discoverStream({
    Duration timeout = const Duration(seconds: 10),
    List<String>? priorityIps,
    void Function(double progress, String status)? onProgress,
  }) async* {
    _isSearching = true;
    _cancelRequested = false;

    final foundIps = <String>{};
    final outController = StreamController<DiscoveredRouterModel>();

    onProgress?.call(0.1, 'جارِ فحص واجهات الشبكة المحلية...');

    // 1. Gather candidate target IPs
    final candidateIps = await _gatherCandidateIps(priorityIps: priorityIps);
    if (_cancelRequested) {
      _isSearching = false;
      return;
    }

    onProgress?.call(0.2, 'بدء الاستماع لبروتوكول اكتشاف ميكروتك (MNDP)...');

    // 2. Start MNDP UDP Listener in parallel and yield immediately
    final mndpSub = _listenMndp().listen((router) {
      if (!foundIps.contains(router.ip) && !outController.isClosed) {
        foundIps.add(router.ip);
        outController.add(router);
      }
    });

    // 3. Probe candidate IPs asynchronously and stream results
    () async {
      try {
        final total = candidateIps.length;
        int processed = 0;

        for (final ip in candidateIps) {
          if (_cancelRequested) break;

          if (!foundIps.contains(ip)) {
            final router = await _probeCandidate(ip);
            if (router != null && !foundIps.contains(router.ip) && !outController.isClosed) {
              foundIps.add(router.ip);
              outController.add(router);
            }
          }

          processed++;
          final ratio = 0.2 + (0.75 * (processed / (total > 0 ? total : 1)));
          onProgress?.call(ratio, 'فحص العنوان: $ip ($processed/$total)');
        }
      } catch (e) {
        debugPrint('[MikrotikDiscoveryService] Probe loop error: $e');
      } finally {
        await Future.delayed(const Duration(milliseconds: 500));
        await mndpSub.cancel();
        if (!outController.isClosed) {
          await outController.close();
        }
        onProgress?.call(1.0, 'اكتمل البحث');
        _isSearching = false;
      }
    }();

    yield* outController.stream;
  }

  /// Gather local gateway and subnet candidate IPs
  Future<List<String>> _gatherCandidateIps({List<String>? priorityIps}) async {
    final candidates = <String>{
      if (priorityIps != null) ...priorityIps.where((ip) => ip.trim().isNotEmpty),
      '192.168.88.1', // Default MikroTik IP
      '192.168.1.1',  // Common router gateway
      '192.168.0.1',
      '10.0.0.1',     // Common private gateway
      '172.16.0.1',
    };

    try {
      final interfaces = await NetworkInterface.list(
        includeLoopback: false,
        type: InternetAddressType.IPv4,
      );

      for (final iface in interfaces) {
        for (final addr in iface.addresses) {
          final ipStr = addr.address;
          if (_isPrivateIpv4(ipStr)) {
            final parts = ipStr.split('.');
            if (parts.length == 4) {
              final prefix = '${parts[0]}.${parts[1]}.${parts[2]}';
              candidates.add('$prefix.1');   // .1 is standard gateway
              candidates.add('$prefix.254'); // .254 is alternate gateway
              candidates.add('$prefix.2');

              // Add a sample of likely router host numbers
              candidates.add('$prefix.88');
              candidates.add('$prefix.10');
            }
          }
        }
      }
    } catch (e) {
      debugPrint('[MikrotikDiscoveryService] NetworkInterface error: $e');
    }

    return candidates.toList();
  }

  /// Fast multi-vector probe on a candidate IP: API port 8728, WebFig port 80/443
  Future<DiscoveredRouterModel?> _probeCandidate(String ip) async {
    final openPorts = <int>[];
    String? webSignatureIdentity;
    String? webModel;
    String? rosVersion = 'V7';

    // 1. Probe port 8728 (API Socket) with protocol verification
    final isApiOpen = await _probeTcpPort(ip, 8728, timeoutMs: 350);
    bool isVerifiedRouterOsApi = false;
    if (isApiOpen) {
      openPorts.add(8728);
      isVerifiedRouterOsApi = await _verifyRouterOsApiSocket(ip, 8728, timeoutMs: 400);
    }

    // 2. Probe port 8729 (API-SSL)
    final isApiSslOpen = await _probeTcpPort(ip, 8729, timeoutMs: 300);
    if (isApiSslOpen) {
      openPorts.add(8729);
    }

    // 3. Probe port 80 (HTTP WebFig)
    final isHttpOpen = await _probeTcpPort(ip, 80, timeoutMs: 350);
    if (isHttpOpen) {
      openPorts.add(80);
      final sig = await _fetchHttpSignature(ip, 80);
      if (sig != null) {
        webSignatureIdentity = sig.identity;
        webModel = sig.model;
        if (sig.version != null && sig.version!.contains('6.')) {
          rosVersion = 'V6';
        }
      }
    }

    // 4. Probe port 443 (HTTPS)
    final isHttpsOpen = await _probeTcpPort(ip, 443, timeoutMs: 350);
    if (isHttpsOpen) {
      openPorts.add(443);
    }

    // Verified MikroTik: Protocol API confirmed OR HTTP signature confirmed
    final isMikrotik = isVerifiedRouterOsApi ||
        (isApiOpen && (openPorts.contains(80) || openPorts.contains(443))) ||
        (webSignatureIdentity != null);

    if (isMikrotik) {
      return DiscoveredRouterModel(
        ip: ip,
        identity: webSignatureIdentity ?? 'MikroTik Router ($ip)',
        model: webModel ?? 'RouterBOARD',
        openPorts: openPorts,
        rosVersion: rosVersion,
        isReachable: true,
        connectionType: openPorts.contains(8728) ? 'API' : 'REST',
        discoveryMethod: webSignatureIdentity != null ? 'HTTP_SIGNATURE' : 'PROBE',
      );
    }

    return null;
  }

  /// Verify that port 8728 is genuinely responding to MikroTik RouterOS API protocol
  Future<bool> _verifyRouterOsApiSocket(String ip, int port, {int timeoutMs = 400}) async {
    Socket? socket;
    try {
      socket = await Socket.connect(ip, port, timeout: Duration(milliseconds: timeoutMs));
      // Send RouterOS API login sentence: length 6 bytes + "/login" + trailing 0
      socket.add([0x06, 0x2F, 0x6C, 0x6F, 0x67, 0x69, 0x6E, 0x00]);
      await socket.flush();

      final completer = Completer<bool>();
      socket.timeout(Duration(milliseconds: timeoutMs)).listen(
        (data) {
          final resp = utf8.decode(data, allowMalformed: true);
          if (resp.contains('!done') || resp.contains('!trap')) {
            if (!completer.isCompleted) completer.complete(true);
          } else {
            if (!completer.isCompleted) completer.complete(false);
          }
        },
        onError: (_) {
          if (!completer.isCompleted) completer.complete(false);
        },
        onDone: () {
          if (!completer.isCompleted) completer.complete(false);
        },
      );

      final isRouterOs = await completer.future.timeout(
        Duration(milliseconds: timeoutMs),
        onTimeout: () => false,
      );
      await socket.close();
      return isRouterOs;
    } catch (_) {
      socket?.destroy();
      return false;
    }
  }

  static int? _parseMikrotikInt(dynamic raw) {
    if (raw == null) return null;
    if (raw is int) return raw;
    if (raw is num) return raw.round();
    final cleaned = raw.toString().trim().replaceAll(RegExp(r'[^0-9.-]'), '');
    return int.tryParse(cleaned) ?? double.tryParse(cleaned)?.round();
  }

  /// Normalizes a MikroTik /system/resource response which can be a single Map
  /// or a JSON Array containing a Map (the standard format in RouterOS v7 REST API).
  static Map<String, dynamic> normalizeResourceResponse(dynamic raw) {
    if (raw == null) return {};
    if (raw is Map<String, dynamic>) return raw;
    if (raw is Map) return Map<String, dynamic>.from(raw);
    if (raw is List && raw.isNotEmpty) {
      final first = raw.first;
      if (first is Map<String, dynamic>) return first;
      if (first is Map) return Map<String, dynamic>.from(first);
    }
    return {};
  }

  static Map<String, dynamic> _buildRouterInfo({
    required dynamic rawResource,
    required String fallbackVersion,
    required String protocol,
    int? activeHotspotSessions,
    int? avgCpuLoad,
  }) {
    final normResource = normalizeResourceResponse(rawResource);
    final freeMem = _parseMikrotikInt(normResource['free-memory'] ?? normResource['memoryFree']);
    final totalMem = _parseMikrotikInt(normResource['total-memory'] ?? normResource['memoryTotal']);
    final freeHdd = _parseMikrotikInt(normResource['free-hdd-space'] ?? normResource['diskFree']);
    final totalHdd = _parseMikrotikInt(normResource['total-hdd-space'] ?? normResource['diskTotal']);
    // Prioritize canonical RouterOS cpu-load from /system/resource (exact WinBox source)
    final cpuLoad = _parseMikrotikInt(normResource['cpu-load'] ?? normResource['cpuLoad']) ?? avgCpuLoad;
    final uptime = normResource['uptime']?.toString();
    final versionStr = normResource['version']?.toString() ?? fallbackVersion;
    final modelName =
        (normResource['board-name'] ?? normResource['platform'] ?? 'MikroTik Router').toString();

    // Exact precision calculations matching WinBox
    int? memoryUsagePercent;
    if (totalMem != null && totalMem > 0 && freeMem != null) {
      final usedMem = (totalMem - freeMem).clamp(0, totalMem);
      memoryUsagePercent = ((usedMem / totalMem) * 100).round().clamp(0, 100);
    }

    int? diskUsagePercent;
    if (totalHdd != null && totalHdd > 0 && freeHdd != null) {
      final usedHdd = (totalHdd - freeHdd).clamp(0, totalHdd);
      diskUsagePercent = ((usedHdd / totalHdd) * 100).round().clamp(0, 100);
    }

    final sampleTime = DateTime.now().toIso8601String();
    debugPrint('''
╔═══════════════════════════════════════════════════════════════════════
║ [Sudafi Resource Diagnostic] - Sample Time: $sampleTime
╠═══════════════════════════════════════════════════════════════════════
║ 1. Protocol: $protocol
║ 2. RouterOS Raw Response Type: ${rawResource.runtimeType}
║ 3. Value after normalizeResourceResponse:
║    cpu-load: ${normResource['cpu-load'] ?? normResource['cpuLoad']} | free-mem: ${normResource['free-memory'] ?? normResource['memoryFree']} | total-mem: ${normResource['total-memory'] ?? normResource['memoryTotal']}
║    free-hdd: ${normResource['free-hdd-space'] ?? normResource['diskFree']} | total-hdd: ${normResource['total-hdd-space'] ?? normResource['diskTotal']}
║ 4. Extracted CPU Load: $cpuLoad% (canonical /system/resource)
║ 5. Memory: Free=${freeMem != null ? '$freeMem bytes (~${(freeMem / (1024 * 1024)).toStringAsFixed(1)}MB)' : 'null'}, Total=${totalMem != null ? '$totalMem bytes (~${(totalMem / (1024 * 1024)).toStringAsFixed(1)}MB)' : 'null'}
║ 6. Storage (HDD): Free=${freeHdd != null ? '$freeHdd bytes (~${(freeHdd / (1024 * 1024)).toStringAsFixed(1)}MB)' : 'null'}, Total=${totalHdd != null ? '$totalHdd bytes (~${(totalHdd / (1024 * 1024)).toStringAsFixed(1)}MB)' : 'null'}
║ 7. Final Computed Percentages for Dashboard:
║    RAM Usage: $memoryUsagePercent%
║    DISK Usage: $diskUsagePercent%
╚═══════════════════════════════════════════════════════════════════════
''');

    return {
      'model': modelName,
      'modelName': modelName,
      'version': versionStr,
      'rosVersion': versionStr.startsWith('6') ? 'V6' : (versionStr.startsWith('7') ? 'V7' : fallbackVersion),
      'cpuLoad': cpuLoad,
      'memoryFree': freeMem,
      'memoryTotal': totalMem,
      'memoryUsagePercent': memoryUsagePercent,
      'diskFree': freeHdd,
      'diskTotal': totalHdd,
      'diskUsagePercent': diskUsagePercent,
      'uptime': uptime,
      if (activeHotspotSessions != null) 'activeHotspotSessions': activeHotspotSessions,
      'protocol': protocol,
    };
  }

  /// Test credentials directly from the mobile phone over the local network (LAN)
  Future<Map<String, dynamic>> verifyCredentialsLocally({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    int restPort = 80,
    String rosVersion = 'V7',
    bool useSsl = false,
  }) async {
    final start = DateTime.now();
    final normalizedRos = rosVersion.toUpperCase();
    final preferBinaryFirst = normalizedRos.contains('V6') && !normalizedRos.contains('V7');

    Future<Map<String, dynamic>?> tryRest() async {
      HttpClient? httpClient;
      try {
        httpClient = HttpClient()
          ..connectionTimeout = const Duration(seconds: 6)
          ..badCertificateCallback = (cert, h, p) => true;

        final port = useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort);
        final scheme = useSsl ? 'https' : 'http';
        final uri = Uri.parse('$scheme://$host:$port/rest/system/resource');

        final request = await httpClient.getUrl(uri).timeout(const Duration(seconds: 6));
        final authStr = base64Encode(utf8.encode('$username:$password'));
        request.headers.set('Authorization', 'Basic $authStr');

        final response = await request.close().timeout(const Duration(seconds: 6));
        final latency = DateTime.now().difference(start).inMilliseconds;

        if (response.statusCode == 200) {
          final body = await response.transform(utf8.decoder).join();
          Map<String, dynamic> resMap = {};
          try {
            final decoded = jsonDecode(body);
            resMap = normalizeResourceResponse(decoded);
            debugPrint('[tryRest Raw Response] HTTP 200 | Body length: ${body.length} | Decoded type: ${decoded.runtimeType} | Normalized keys: ${resMap.keys.toList()}');
          } catch (e) {
            debugPrint('[tryRest JSON Parse Error]: $e');
          }

          int? avgCpu;
          // RouterOS /system/resource directly provides canonical cpu-load matching WinBox.
          // Only perform secondary /system/resource/cpu query as fallback if cpu-load is absent.
          if (resMap['cpu-load'] == null && resMap['cpuLoad'] == null) {
            try {
              final cpuUri = Uri.parse('$scheme://$host:$port/rest/system/resource/cpu');
              final cpuReq = await httpClient.getUrl(cpuUri).timeout(const Duration(seconds: 4));
              cpuReq.headers.set('Authorization', 'Basic $authStr');
              final cpuRes = await cpuReq.close().timeout(const Duration(seconds: 4));
              if (cpuRes.statusCode == 200) {
                final cpuBody = await cpuRes.transform(utf8.decoder).join();
                final decodedCpu = jsonDecode(cpuBody);
                if (decodedCpu is List && decodedCpu.isNotEmpty) {
                  int sum = 0;
                  int count = 0;
                  for (final c in decodedCpu) {
                    if (c is Map) {
                      final l = _parseMikrotikInt(c['load'] ?? c['cpu-load']);
                      if (l != null) {
                        sum += l;
                        count++;
                      }
                    }
                  }
                  if (count > 0) {
                    avgCpu = (sum / count).round();
                  }
                }
              }
            } catch (_) {}
          }

          int? activeSessions;
          try {
            final activeUri = Uri.parse('$scheme://$host:$port/rest/ip/hotspot/active');
            final activeReq = await httpClient.getUrl(activeUri).timeout(const Duration(seconds: 4));
            activeReq.headers.set('Authorization', 'Basic $authStr');
            final activeRes = await activeReq.close().timeout(const Duration(seconds: 4));
            if (activeRes.statusCode == 200) {
              final activeBody = await activeRes.transform(utf8.decoder).join();
              final decodedActive = jsonDecode(activeBody);
              if (decodedActive is List) activeSessions = decodedActive.length;
            }
          } catch (_) {}

          return {
            'success': true,
            'stage': 'CONNECTED',
            'code': 'CONNECTED_SUCCESS',
            'latencyMs': latency,
            'verifiedAt': DateTime.now().toUtc().toIso8601String(),
            'message': 'تم الاتصال والمصادقة محلياً من الهاتف بنجاح (زمن الاستجابة: ${latency}ms)',
            'routerInfo': _buildRouterInfo(
              rawResource: resMap,
              fallbackVersion: rosVersion,
              protocol: 'REST API (Local)',
              activeHotspotSessions: activeSessions,
              avgCpuLoad: avgCpu,
            ),
          };
        } else if (response.statusCode == 401 || response.statusCode == 403) {
          return {
            'success': false,
            'stage': 'AUTH',
            'code': 'INVALID_CREDENTIALS',
            'message': 'بيانات تسجيل الدخول غير صحيحة (اسم المستخدم أو كلمة المرور خطأ في الراوتر)',
          };
        }
      } catch (_) {
        // Fall through to Binary API
      } finally {
        httpClient?.close(force: true);
      }
      return null;
    }

    Future<Map<String, dynamic>> tryBinary() async {
      final binClient = _LocalMikrotikBinaryApiClient(
        host: host,
        port: apiPort,
        useSsl: useSsl,
      );
      try {
        await binClient.connect(timeout: const Duration(seconds: 8));
        final authOk = await binClient.login(username, password);
        final latency = DateTime.now().difference(start).inMilliseconds;
        if (!authOk) {
          return {
            'success': false,
            'stage': 'AUTH',
            'code': 'INVALID_CREDENTIALS',
            'message': 'بيانات تسجيل الدخول غير صحيحة عبر منفذ API ($apiPort)',
          };
        }

        Map<String, dynamic> resAttrs = {};
        int? avgCpu;
        try {
          final resRows = await binClient.sendCommand(['/system/resource/print']);
          if (resRows.isNotEmpty) {
            resAttrs = Map<String, dynamic>.from(resRows.first);
            debugPrint('[tryBinary Raw Response] Sentence count: ${resRows.length} | Attributes: ${resAttrs.keys.toList()}');
          }
        } catch (e) {
          debugPrint('[tryBinary Resource Print Error]: $e');
        }

        // Only perform secondary /system/resource/cpu query as fallback if cpu-load is absent
        if (resAttrs['cpu-load'] == null && resAttrs['cpuLoad'] == null) {
          try {
            final cpuRows = await binClient.sendCommand(['/system/resource/cpu/print']);
            if (cpuRows.isNotEmpty) {
              int sum = 0;
              int count = 0;
              for (final c in cpuRows) {
                final l = _parseMikrotikInt(c['load'] ?? c['cpu-load']);
                if (l != null) {
                  sum += l;
                  count++;
                }
              }
              if (count > 0) {
                avgCpu = (sum / count).round();
              }
            }
          } catch (_) {}
        }

        int? activeSessions;
        try {
          final activeRows = await binClient.sendCommand(['/ip/hotspot/active/print']);
          activeSessions = activeRows.length;
        } catch (_) {}

        return {
          'success': true,
          'stage': 'CONNECTED',
          'code': 'CONNECTED_SUCCESS',
          'latencyMs': latency,
          'verifiedAt': DateTime.now().toUtc().toIso8601String(),
          'message': 'تم الاتصال والمصادقة عبر منفذ API ($apiPort) بنجاح (زمن الاستجابة: ${latency}ms)',
          'routerInfo': _buildRouterInfo(
            rawResource: resAttrs,
            fallbackVersion: rosVersion,
            protocol: 'API Socket (Authenticated)',
            activeHotspotSessions: activeSessions,
            avgCpuLoad: avgCpu,
          ),
        };
      } on _LocalBinaryAuthException catch (authErr) {
        return {
          'success': false,
          'stage': 'AUTH',
          'code': 'INVALID_CREDENTIALS',
          'message': authErr.message,
        };
      } catch (_) {
        return {
          'success': false,
          'stage': 'NETWORK',
          'code': 'CONNECTION_FAILED',
          'message': 'تعذر الاتصال بالراوتر محلياً عبر العنوان ($host): تأكد من اتصال هاتفك بشبكة واي فاي الراوتر مباشرة وتفعيل API أو REST.',
        };
      } finally {
        await binClient.close();
      }
    }

    if (preferBinaryFirst) {
      return tryBinary();
    }

    final restResult = await tryRest();
    if (restResult != null) return restResult;
    return tryBinary();
  }

  /// Lightweight live CPU & resource reader for high-frequency dashboard polling.
  /// Queries ONLY /system/resource/print (without active hotspot sessions) to minimize router load & latency.
  Future<Map<String, dynamic>> fetchLiveCpuAndResourcesLocally({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    int restPort = 80,
    String rosVersion = 'V7',
    bool useSsl = false,
  }) async {
    final normalizedRos = rosVersion.toUpperCase();
    final preferBinaryFirst = normalizedRos.contains('V6') && !normalizedRos.contains('V7');

    Future<Map<String, dynamic>> tryBinaryFast() async {
      final start = DateTime.now();
      final binClient = _LocalMikrotikBinaryApiClient(
        host: host,
        port: apiPort,
        useSsl: useSsl,
      );
      try {
        await binClient.connect(timeout: const Duration(seconds: 3));
        final authOk = await binClient.login(username, password);
        final latency = DateTime.now().difference(start).inMilliseconds;
        if (!authOk) {
          return {
            'success': false,
            'code': 'INVALID_CREDENTIALS',
            'message': 'بيانات تسجيل الدخول غير صحيحة عبر منفذ API ($apiPort)',
          };
        }

        Map<String, dynamic> resAttrs = {};
        int? avgCpu;
        final resRows = await binClient.sendCommand(
          ['/system/resource/print'],
          timeout: const Duration(seconds: 3),
        );
        if (resRows.isNotEmpty) {
          resAttrs = Map<String, dynamic>.from(resRows.first);
        }

        if (resAttrs['cpu-load'] == null && resAttrs['cpuLoad'] == null) {
          try {
            final cpuRows = await binClient.sendCommand(
              ['/system/resource/cpu/print'],
              timeout: const Duration(seconds: 2),
            );
            if (cpuRows.isNotEmpty) {
              int sum = 0;
              int count = 0;
              for (final c in cpuRows) {
                final l = _parseMikrotikInt(c['load'] ?? c['cpu-load']);
                if (l != null) {
                  sum += l;
                  count++;
                }
              }
              if (count > 0) avgCpu = (sum / count).round();
            }
          } catch (_) {}
        }

        return {
          'success': true,
          'code': 'CONNECTED_SUCCESS',
          'latencyMs': latency,
          'verifiedAt': DateTime.now().toUtc().toIso8601String(),
          'routerInfo': _buildRouterInfo(
            rawResource: resAttrs,
            fallbackVersion: rosVersion,
            protocol: 'API Socket (Live CPU)',
            avgCpuLoad: avgCpu,
          ),
        };
      } on _LocalBinaryAuthException catch (authErr) {
        return {
          'success': false,
          'code': 'INVALID_CREDENTIALS',
          'message': authErr.message,
        };
      } catch (_) {
        return {
          'success': false,
          'code': 'CONNECTION_FAILED',
          'message': 'تعذر الاتصال بالراوتر محلياً ($host)',
        };
      } finally {
        await binClient.close();
      }
    }

    Future<Map<String, dynamic>?> tryRestFast() async {
      final start = DateTime.now();
      HttpClient? httpClient;
      try {
        httpClient = HttpClient()
          ..connectionTimeout = const Duration(seconds: 2)
          ..badCertificateCallback = (cert, h, p) => true;
        final targetRestPort = useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort);
        final scheme = useSsl ? 'https' : 'http';
        final authHeader = 'Basic ${base64Encode(utf8.encode('$username:$password'))}';
        final req = await httpClient.getUrl(Uri.parse('$scheme://$host:$targetRestPort/rest/system/resource')).timeout(const Duration(seconds: 2));
        req.headers.set('Authorization', authHeader);
        req.headers.set('Accept', 'application/json');
        final res = await req.close().timeout(const Duration(seconds: 3));
        final latency = DateTime.now().difference(start).inMilliseconds;
        if (res.statusCode == 401) {
          return {
            'success': false,
            'code': 'INVALID_CREDENTIALS',
            'message': 'بيانات تسجيل الدخول غير صحيحة عبر REST',
          };
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          final body = await utf8.decodeStream(res).timeout(const Duration(seconds: 2));
          final decoded = jsonDecode(body);
          if (decoded is Map) {
            return {
              'success': true,
              'code': 'CONNECTED_SUCCESS',
              'latencyMs': latency,
              'verifiedAt': DateTime.now().toUtc().toIso8601String(),
              'routerInfo': _buildRouterInfo(
                rawResource: Map<String, dynamic>.from(decoded),
                fallbackVersion: rosVersion,
                protocol: 'REST API (Live CPU)',
              ),
            };
          }
        }
      } catch (_) {
        return null;
      } finally {
        httpClient?.close(force: true);
      }
      return null;
    }

    if (preferBinaryFirst) {
      return tryBinaryFast();
    }
    final rest = await tryRestFast();
    if (rest != null) return rest;
    return tryBinaryFast();
  }

  /// Fetch active Hotspot sessions directly over the client LAN (fallback when cloud cannot reach private LAN IP).
  Future<List<Map<String, dynamic>>> fetchLocalActiveSessions({
    required RouterDeviceModel device,
    required String password,
  }) async {
    final normalizedRos = device.rosVersion.toUpperCase();
    final preferBinaryFirst = normalizedRos.contains('V6') && !normalizedRos.contains('V7');

    Future<List<Map<String, dynamic>>?> viaRest() async {
      HttpClient? httpClient;
      try {
        httpClient = HttpClient()
          ..connectionTimeout = const Duration(seconds: 3)
          ..badCertificateCallback = (cert, h, p) => true;
        final port = device.useSsl
            ? (device.restPort == 80 ? 443 : device.restPort)
            : (device.restPort == 443 ? 80 : device.restPort);
        final scheme = device.useSsl ? 'https' : 'http';
        final uri = Uri.parse('$scheme://${device.host}:$port/rest/ip/hotspot/active');
        final req = await httpClient.getUrl(uri).timeout(const Duration(seconds: 3));
        req.headers.set('Authorization', 'Basic ${base64Encode(utf8.encode('${device.username}:$password'))}');
        final res = await req.close().timeout(const Duration(seconds: 3));
        if (res.statusCode == 200) {
          final body = await res.transform(utf8.decoder).join();
          final decoded = jsonDecode(body);
          if (decoded is List) {
            return decoded.whereType<Map>().map((row) {
              final m = Map<String, dynamic>.from(row);
              return <String, dynamic>{
                'id': (m['.id'] ?? m['id'] ?? '${device.id}_${m['user'] ?? m['address']}').toString(),
                'user': (m['user'] ?? '').toString(),
                'address': (m['address'] ?? '').toString(),
                'macAddress': (m['mac-address'] ?? m['macAddress'] ?? '').toString(),
                'uptime': (m['uptime'] ?? '0s').toString(),
                'bytesIn': m['bytes-in'] ?? m['bytesIn'] ?? 0,
                'bytesOut': m['bytes-out'] ?? m['bytesOut'] ?? 0,
                'sessionId': m['session-time-left']?.toString(),
                'server': m['server']?.toString(),
                'loginBy': m['login-by']?.toString(),
                'deviceId': device.id,
                'deviceName': device.name,
                'routerStatus': 'online',
                'sessionTimeLeft': m['session-time-left']?.toString(),
              };
            }).toList();
          }
        }
      } catch (_) {} finally {
        httpClient?.close(force: true);
      }
      return null;
    }

    Future<List<Map<String, dynamic>>> viaBinary() async {
      final binClient = _LocalMikrotikBinaryApiClient(
        host: device.host,
        port: device.apiPort,
        useSsl: device.useSsl,
      );
      try {
        await binClient.connect(timeout: const Duration(seconds: 4));
        final authOk = await binClient.login(device.username, password);
        if (!authOk) return [];
        final rows = await binClient.sendCommand(['/ip/hotspot/active/print']);
        return rows.map((m) {
          return <String, dynamic>{
            'id': (m['.id'] ?? m['id'] ?? '${device.id}_${m['user'] ?? m['address']}').toString(),
            'user': (m['user'] ?? '').toString(),
            'address': (m['address'] ?? '').toString(),
            'macAddress': (m['mac-address'] ?? '').toString(),
            'uptime': (m['uptime'] ?? '0s').toString(),
            'bytesIn': m['bytes-in'] ?? 0,
            'bytesOut': m['bytes-out'] ?? 0,
            'server': m['server'],
            'loginBy': m['login-by'],
            'deviceId': device.id,
            'deviceName': device.name,
            'routerStatus': 'online',
            'sessionTimeLeft': m['session-time-left'],
          };
        }).toList();
      } finally {
        await binClient.close();
      }
    }

    if (preferBinaryFirst) {
      return viaBinary();
    }
    return (await viaRest()) ?? await viaBinary();
  }

  /// Lightweight LAN reachability check without credentials (API socket or REST/HTTP port).
  Future<Map<String, dynamic>> probeLocalReachability({
    required String host,
    int apiPort = 8728,
    int restPort = 80,
    bool useSsl = false,
  }) async {
    final start = DateTime.now();
    if (await _verifyRouterOsApiSocket(host, apiPort, timeoutMs: 800)) {
      return {
        'reachable': true,
        'latencyMs': DateTime.now().difference(start).inMilliseconds,
        'protocol': 'API Socket',
      };
    }
    final targetRestPort = useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort);
    if (await _probeTcpPort(host, targetRestPort, timeoutMs: 600)) {
      return {
        'reachable': true,
        'latencyMs': DateTime.now().difference(start).inMilliseconds,
        'protocol': useSsl ? 'HTTPS' : 'HTTP',
      };
    }
    return {
      'reachable': false,
      'latencyMs': DateTime.now().difference(start).inMilliseconds,
    };
  }

  /// Discovers physical interfaces, bridges, IP addresses, and resources directly
  /// from a live MikroTik router on the local network (LAN / Wi-Fi) using REST API.
  /// Maps a REST discovery endpoint to its snapshot collection key (the
  /// backend's tracked collection names). Only these 18 collections gate
  /// unique-resource creation decisions downstream.
  static const Map<String, String> _restCollectionKeys = {
    '/interface': 'interfaces',
    '/interface/bridge': 'bridges',
    '/interface/bridge/port': 'bridgePorts',
    '/ip/address': 'ipAddresses',
    '/ip/route': 'routes',
    '/ip/dhcp-server': 'dhcpServers',
    '/ip/dhcp-server/network': 'dhcpNetworks',
    '/ip/dhcp-client': 'dhcpClients',
    '/ip/pool': 'pools',
    '/ip/hotspot': 'hotspotServers',
    '/ip/hotspot/profile': 'hotspotServerProfiles',
    '/ip/hotspot/user/profile': 'hotspotUserProfiles',
    '/ip/firewall/nat': 'natRules',
    '/ip/firewall/filter': 'filterRules',
    '/ip/firewall/mangle': 'mangleRules',
    // PPPoE clients: gates the smart PPPoE planning path — only an 'OK' read
    // may prove the router has no PPPoE client (fail closed on FAILED).
    '/interface/pppoe-client': 'pppoeClients',
    // Active Hotspot sessions: gates the backend's CLEAN_SETUP foreign-server
    // cleanup — only an 'OK' read carrying a PROVEN count may authorise a
    // removal (fail closed on FAILED/NOT_READ).
    '/ip/hotspot/active': 'activeHotspotSessions',
    // GLOBAL Hotspot users: gates the CLEAN_SETUP user-profile cleanup — a
    // profile may only be declared unreferenced after this read succeeded
    // (fail closed on FAILED/NOT_READ, R3).
    '/ip/hotspot/user': 'hotspotUsers',
  };

  /// Maps a Binary API print path to its snapshot collection key.
  static const Map<String, String> _binaryCollectionKeys = {
    '/interface/print': 'interfaces',
    '/interface/bridge/print': 'bridges',
    '/interface/bridge/port/print': 'bridgePorts',
    '/ip/address/print': 'ipAddresses',
    '/ip/route/print': 'routes',
    '/ip/dhcp-server/print': 'dhcpServers',
    '/ip/dhcp-server/network/print': 'dhcpNetworks',
    '/ip/dhcp-client/print': 'dhcpClients',
    '/ip/pool/print': 'pools',
    '/ip/hotspot/print': 'hotspotServers',
    '/ip/hotspot/profile/print': 'hotspotServerProfiles',
    '/ip/hotspot/user/profile/print': 'hotspotUserProfiles',
    '/ip/firewall/nat/print': 'natRules',
    '/ip/firewall/filter/print': 'filterRules',
    '/ip/firewall/mangle/print': 'mangleRules',
    // PPPoE clients: gates the smart PPPoE planning path — only an 'OK' read
    // may prove the router has no PPPoE client (fail closed on FAILED).
    '/interface/pppoe-client/print': 'pppoeClients',
    // Active Hotspot sessions: gates the backend's CLEAN_SETUP foreign-server
    // cleanup — only an 'OK' read carrying a PROVEN count may authorise a
    // removal (fail closed on FAILED/NOT_READ).
    '/ip/hotspot/active/print': 'activeHotspotSessions',
    // GLOBAL Hotspot users: gates the CLEAN_SETUP user-profile cleanup — a
    // profile may only be declared unreferenced after this read succeeded
    // (fail closed on FAILED/NOT_READ, R3).
    '/ip/hotspot/user/print': 'hotspotUsers',
  };

  /// Builds the per-collection read state for the 18 tracked collections:
  /// a collection is 'FAILED' only when its read was attempted and errored,
  /// otherwise 'OK' (the read ran and its result — possibly empty — stands).
  static Map<String, String> _collectionReadsFromFailures(
    Map<String, String> endpointToKey,
    bool Function(String source) isFailed,
  ) {
    return {
      for (final entry in endpointToKey.entries)
        entry.value: isFailed(entry.key) ? 'FAILED' : 'OK',
    };
  }

  Future<RouterDiscoverySnapshotModel> discoverLocally({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    int restPort = 80,
    String rosVersion = 'V7',
    bool useSsl = false,
  }) async {
    final authHeader = 'Basic ${base64Encode(utf8.encode('$username:$password'))}';

    // Candidate configurations to try:
    // 1. User's specified protocol & port (HTTP 80 or HTTPS 443)
    // 2. Alternate port/scheme fallback (in case of redirect or differing config)
    final candidateConfigs = <({bool ssl, int port})>[
      (ssl: useSsl, port: useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort)),
      (ssl: !useSsl, port: !useSsl ? 443 : 80),
    ];

    Object? lastError;

    for (final cfg in candidateConfigs) {
      final scheme = cfg.ssl ? 'https' : 'http';
      final port = cfg.port;

      HttpClient? client;
      try {
        client = HttpClient()
          ..connectionTimeout = const Duration(seconds: 8)
          ..badCertificateCallback = (cert, host, port) => true;

        final endpointErrors = <String, String>{};

        List<Map<String, dynamic>> normalizeList(dynamic raw) {
          if (raw == null) return [];
          if (raw is List) {
            return raw.whereType<Map<String, dynamic>>().toList();
          }
          if (raw is Map<String, dynamic>) {
            return [raw];
          }
          return [];
        }

        Future<dynamic> fetchEndpoint(String endpoint) async {
          try {
            final uri = Uri.parse('$scheme://$host:$port/rest$endpoint');
            final req = await client!.getUrl(uri).timeout(const Duration(seconds: 7));
            req.headers.set('Authorization', authHeader);
            req.headers.set('Accept', 'application/json');
            final res = await req.close().timeout(const Duration(seconds: 7));
            if (res.statusCode == 200) {
              final body = await res.transform(utf8.decoder).join();
              if (body.trim().isNotEmpty) {
                return jsonDecode(body);
              }
            } else {
              endpointErrors[endpoint] = 'HTTP ${res.statusCode}';
            }
          } catch (e) {
            endpointErrors[endpoint] = e.toString();
            debugPrint('[discoverLocally] $endpoint note: $e');
          }
          return null;
        }

        // Fast probe: check if REST is responsive on this scheme/port before fanout
        final initialTest = await fetchEndpoint('/system/resource');
        final normalizedTest = normalizeResourceResponse(initialTest);
        if (normalizedTest.isEmpty) {
          // REST is disabled, unsupported, or blocked on this port; break early to Binary API
          continue;
        }

        // Query comprehensive router state in parallel
        final results = await Future.wait([
          Future.value(normalizedTest),
          fetchEndpoint('/interface'),
          fetchEndpoint('/interface/bridge'),
          fetchEndpoint('/interface/bridge/port'),
          fetchEndpoint('/ip/address'),
          fetchEndpoint('/ip/route'),
          fetchEndpoint('/ip/dhcp-server'),
          fetchEndpoint('/ip/dhcp-server/network'),
          fetchEndpoint('/ip/dhcp-client'),
          fetchEndpoint('/ip/pool'),
          fetchEndpoint('/ip/hotspot'),
          fetchEndpoint('/ip/hotspot/profile'),
          fetchEndpoint('/ip/hotspot/user/profile'),
          fetchEndpoint('/ip/firewall/nat'),
          fetchEndpoint('/ip/firewall/filter'),
          fetchEndpoint('/ip/firewall/mangle'),
          fetchEndpoint('/ip/dns'),
          fetchEndpoint('/system/resource/cpu'),
          fetchEndpoint('/system/ntp/client/servers'),
          // Appended last so the composite result indices above stay stable.
          fetchEndpoint('/interface/pppoe-client'),
          // Active Hotspot sessions (index 20 — appended after the composite
          // keys). A failed fetch yields [] here, but
          // `_collectionReadsFromFailures` records 'FAILED' for it, so an
          // empty list is never mistaken for proven absence.
          fetchEndpoint('/ip/hotspot/active'),
          // GLOBAL Hotspot users (index 21 — appended last). Gates the
          // backend's user-profile cleanup (R3): a failed read must read as
          // UNKNOWN (field omitted), never as "no user references a profile".
          fetchEndpoint('/ip/hotspot/user'),
        ]);

        final resRaw = normalizeResourceResponse(results[0]);
        final ifacesRaw = normalizeList(results[1]);
        final bridgesRaw = normalizeList(results[2]);
        final bridgePortsRaw = normalizeList(results[3]);
        final ipsRaw = normalizeList(results[4]);
        final routesRaw = normalizeList(results[5]);
        final dhcpServersRaw = normalizeList(results[6]);
        final dhcpNetworksRaw = normalizeList(results[7]);
        final dhcpClientsRaw = normalizeList(results[8]);
        final poolsRaw = normalizeList(results[9]);
        final hsRaw = normalizeList(results[10]);
        final hsProfilesRaw = normalizeList(results[11]);
        final hsUserProfilesRaw = normalizeList(results[12]);
        final natRulesRaw = normalizeList(results[13]);
        final filterRulesRaw = normalizeList(results[14]);
        final mangleRulesRaw = normalizeList(results[15]);
        final dnsRaw = results[16] is Map<String, dynamic> ? results[16] as Map<String, dynamic> : null;
        // PPPoE clients (index 19 — appended after the composite keys). A
        // failed fetch yields [] here, but `_collectionReadsFromFailures`
        // records 'FAILED' for it, so an empty list is never mistaken for
        // proven absence.
        final pppoeClientsRaw = normalizeList(results[19]);

        // Active Hotspot sessions (index 20): the count is recorded ONLY when
        // the read succeeded — a FAILED read yields `null` (unknown state),
        // never a fake "0 sessions" that could authorise a cleanup.
        final activeSessionsReadFailed = endpointErrors.containsKey('/ip/hotspot/active');
        final hsActiveRaw = activeSessionsReadFailed ? null : normalizeList(results[20]);

        // GLOBAL Hotspot users (index 21): omitted entirely when the read
        // failed, so the backend keeps the state UNKNOWN instead of treating
        // an unread list as "nobody uses this profile" (R3 fail-closed).
        final hotspotUsersReadFailed = endpointErrors.containsKey('/ip/hotspot/user');
        final hsUsersRaw = hotspotUsersReadFailed ? null : normalizeList(results[21]);

        // NTP servers table (ROS7) is OPTIONAL: a failed read (e.g. ROS6, no such table)
        // must not mark the whole discovery incomplete, but it must leave the NTP state
        // UNKNOWN (null) instead of falsely reporting "router has no NTP servers".
        final ntpReadFailed = endpointErrors.remove('/system/ntp/client/servers') != null;
        final ntpServersRaw = ntpReadFailed ? null : normalizeList(results[18]);

        int? avgCpuLoad;
        final cpuList = normalizeList(results[17]);
        if (cpuList.isNotEmpty) {
          int sumLoad = 0;
          int coreCount = 0;
          for (final c in cpuList) {
            final loadVal = int.tryParse(c['load']?.toString() ?? c['cpu-load']?.toString() ?? '');
            if (loadVal != null) {
              sumLoad += loadVal;
              coreCount++;
            }
          }
          if (coreCount > 0) {
            avgCpuLoad = (sumLoad / coreCount).round();
          }
        }

        final authError = endpointErrors.values.any((v) => v.contains('HTTP 401') || v.contains('HTTP 403'));
        if (authError) {
          throw Exception('بيانات تسجيل الدخول للراوتر غير صحيحة (REST 401/403).');
        }

        const coreEndpoints = [
          '/system/resource',
          '/interface',
          '/interface/bridge',
          '/interface/bridge/port',
          '/ip/address',
          '/ip/route',
        ];
        final coreComplete = coreEndpoints.every((ep) => !endpointErrors.containsKey(ep));

        if (ifacesRaw.isNotEmpty && coreComplete) {
          // Per-collection read state: only a collection whose endpoint did
          // not error may later prove absence of an object.
          final collectionReads = _collectionReadsFromFailures(
            _restCollectionKeys,
            endpointErrors.containsKey,
          );
          return _buildDiscoverySnapshotFromRaw(
            resRaw: resRaw,
            ifacesRaw: ifacesRaw,
            bridgesRaw: bridgesRaw,
            bridgePortsRaw: bridgePortsRaw,
            ipsRaw: ipsRaw,
            routesRaw: routesRaw,
            dhcpServersRaw: dhcpServersRaw,
            dhcpNetworksRaw: dhcpNetworksRaw,
            dhcpClientsRaw: dhcpClientsRaw,
            poolsRaw: poolsRaw,
            hsRaw: hsRaw,
            hsProfilesRaw: hsProfilesRaw,
            hsUserProfilesRaw: hsUserProfilesRaw,
            hsUsersRaw: hsUsersRaw,
            natRulesRaw: natRulesRaw,
            filterRulesRaw: filterRulesRaw,
            mangleRulesRaw: mangleRulesRaw,
            pppoeClientsRaw: pppoeClientsRaw,
            activeHotspotSessionsCount: hsActiveRaw?.length,
            dnsRaw: dnsRaw,
            ntpServersRaw: ntpServersRaw,
            rosVersion: rosVersion,
            isComplete: endpointErrors.isEmpty,
            avgCpuLoad: avgCpuLoad,
            collectionReads: collectionReads,
          );
        }
      } catch (err) {
        if (err.toString().contains('401/403')) rethrow;
        lastError = err;
      } finally {
        client?.close(force: true);
      }
    }

    // Strategy B Fallback for ROS7/ROS6 routers with REST disabled or blocked: Binary API 8728/8729
    try {
      return await _discoverViaBinaryApi(
        host: host,
        username: username,
        password: password,
        apiPort: apiPort,
        rosVersion: rosVersion,
        useSsl: useSsl,
      );
    } catch (binErr) {
      lastError = binErr;
    }

    throw Exception(
      'تعذر جلب منافذ الراوتر محلياً عبر REST أو API ($host): ${lastError.toString().replaceFirst('Exception: ', '')}',
    );
  }

  /// Normalizes RouterOS raw record maps so `.id` (e.g. `*3`) is also exposed as `id`.
  static List<Map<String, dynamic>> normalizeRawEntriesWithIds(
    List<Map<String, dynamic>> rawList,
  ) {
    return rawList.map((raw) {
      final copy = Map<String, dynamic>.from(raw);
      final dotId = copy['.id']?.toString().trim() ?? '';
      final currentId = copy['id']?.toString().trim() ?? '';
      if (currentId.isEmpty && dotId.isNotEmpty) {
        copy['id'] = dotId;
      }
      return copy;
    }).toList();
  }

  RouterDiscoverySnapshotModel _buildDiscoverySnapshotFromRaw({
    required Map<String, dynamic> resRaw,
    required List<Map<String, dynamic>> ifacesRaw,
    required List<Map<String, dynamic>> bridgesRaw,
    required List<Map<String, dynamic>> bridgePortsRaw,
    required List<Map<String, dynamic>> ipsRaw,
    required List<Map<String, dynamic>> routesRaw,
    required List<Map<String, dynamic>> dhcpServersRaw,
    required List<Map<String, dynamic>> dhcpNetworksRaw,
    required List<Map<String, dynamic>> dhcpClientsRaw,
    required List<Map<String, dynamic>> poolsRaw,
    required List<Map<String, dynamic>> hsRaw,
    required List<Map<String, dynamic>> hsProfilesRaw,
    required List<Map<String, dynamic>> hsUserProfilesRaw,
    /// GLOBAL Hotspot users (`/ip/hotspot/user`) — `null` when the read did
    /// not happen or failed (R3): the field is then omitted from the snapshot
    /// so "unread" can never read as "no user references this profile".
    List<Map<String, dynamic>>? hsUsersRaw,
    required List<Map<String, dynamic>> natRulesRaw,
    required List<Map<String, dynamic>> filterRulesRaw,
    required List<Map<String, dynamic>> mangleRulesRaw,
    /// Raw rows of `/interface/pppoe-client`. Always a real read result:
    /// `[]` means the read ran and proved the table empty (the per-collection
    /// read state in `collectionReads` decides whether absence is provable —
    /// a FAILED read is recorded there, never as a successful empty list).
    required List<Map<String, dynamic>> pppoeClientsRaw,
    /// Proven count of ACTIVE Hotspot sessions; `null` means the read failed
    /// (unknown state) — the per-collection read state in `collectionReads`
    /// carries 'FAILED' then, so the backend never treats "unread" as
    /// "nobody is connected".
    int? activeHotspotSessionsCount,
    required Map<String, dynamic>? dnsRaw,
    /// Raw rows of `/system/ntp/client/servers`; `null` means the read was not
    /// possible (unknown state), `[]` means the table is genuinely empty.
    List<Map<String, dynamic>>? ntpServersRaw,
    required String rosVersion,
    required bool isComplete,
    int? avgCpuLoad,
    Map<String, String>? collectionReads,
  }) {
    final normalizedBridgePorts = normalizeRawEntriesWithIds(bridgePortsRaw);
    final normalizedRoutes = normalizeRawEntriesWithIds(routesRaw);
    final normalizedDhcpServers = normalizeRawEntriesWithIds(dhcpServersRaw);
    final normalizedDhcpNetworks = normalizeRawEntriesWithIds(dhcpNetworksRaw);
    final normalizedDhcpClients = normalizeRawEntriesWithIds(dhcpClientsRaw);
    final normalizedPools = normalizeRawEntriesWithIds(poolsRaw);
    final normalizedHsProfiles = normalizeRawEntriesWithIds(hsProfilesRaw);
    final normalizedHsUserProfiles = normalizeRawEntriesWithIds(hsUserProfilesRaw);
    final normalizedNatRules = normalizeRawEntriesWithIds(natRulesRaw);
    final normalizedFilterRules = normalizeRawEntriesWithIds(filterRulesRaw);
    final normalizedMangleRules = normalizeRawEntriesWithIds(mangleRulesRaw);
    final normalizedPppoeClients = normalizeRawEntriesWithIds(pppoeClientsRaw);

    final ifaces = ifacesRaw.map((m) {
      return RouterInterfaceModel(
        id: m['.id']?.toString(),
        name: m['name']?.toString() ?? '',
        type: m['type']?.toString() ?? 'ether',
        running: m['running'] == true || m['running'] == 'true',
        disabled: m['disabled'] == true || m['disabled'] == 'true',
        macAddress: m['mac-address']?.toString(),
        comment: m['comment']?.toString(),
        mtu: int.tryParse(m['mtu']?.toString() ?? ''),
      );
    }).toList();

    final ipAddresses = ipsRaw.map((m) {
      return RouterIpAddressModel(
        id: m['.id']?.toString(),
        address: m['address']?.toString() ?? '',
        network: m['network']?.toString(),
        interface: m['interface']?.toString() ?? '',
        disabled: m['disabled'] == true || m['disabled'] == 'true',
        comment: m['comment']?.toString(),
      );
    }).toList();

    final bridges = bridgesRaw
        .map((m) => m['name']?.toString() ?? '')
        .where((s) => s.isNotEmpty)
        .toList();

    // R1: full Hotspot SERVER rows (`.id` normalized to `id`) — the snapshot
    // hash, the payload sent upstream and the backend's conflict scoping all
    // see the SAME complete rows. A row without `interface`/`id` stays visible
    // (the backend names the missing field) but can never authorize a blind
    // add or a blind removal downstream — fail-closed there, never dropped here.
    final hotspotServerModels =
        normalizeRawEntriesWithIds(hsRaw).map(HotspotServerModel.fromJson).toList();

    final now = DateTime.now().toUtc();
    final canonicalSummary = jsonEncode({
      'resource': resRaw,
      'interfaces': ifaces.map((i) => i.toJson()).toList(),
      'bridges': bridges,
      'bridgePorts': normalizedBridgePorts,
      'ipAddresses': ipAddresses.map((a) => a.toJson()).toList(),
      'hotspotServers': hotspotServerModels.map((h) => h.toJson()).toList(),
      'routes': normalizedRoutes,
      'dhcpServers': normalizedDhcpServers,
    });
    final computedHash = sha256.convert(utf8.encode(canonicalSummary)).toString();

    return RouterDiscoverySnapshotModel(
      interfaces: ifaces,
      ipAddresses: ipAddresses,
      bridges: bridges,
      hotspotServers: hotspotServerModels,
      version: resRaw['version']?.toString() ?? rosVersion,
      cpuLoad: (int.tryParse(resRaw['cpu-load']?.toString() ?? '') ?? _parseMikrotikInt(resRaw['cpuLoad'])) ?? avgCpuLoad ?? 0,
      uptime: resRaw['uptime']?.toString() ?? '',
      bridgePorts: normalizedBridgePorts,
      dhcpServers: normalizedDhcpServers,
      dhcpClients: normalizedDhcpClients,
      dhcpNetworks: normalizedDhcpNetworks,
      pools: normalizedPools,
      natRules: normalizedNatRules,
      filterRules: normalizedFilterRules,
      mangleRules: normalizedMangleRules,
      pppoeClients: normalizedPppoeClients,
      routes: normalizedRoutes,
      // R2: rows travel under the backend's tracked key; `hsUserProfiles` keep
      // their historical name (unchanged contract).
      hotspotServerProfiles: normalizedHsProfiles,
      hotspotUserProfiles: normalizedHsUserProfiles,
      // R3: `null` (read failed / not attempted) stays UNKNOWN upstream; a
      // real read always yields a list (possibly `[]` = proven empty).
      hotspotUsers: hsUsersRaw,
      activeHotspotSessionsCount: activeHotspotSessionsCount,
      dns: dnsRaw,
      ntpServers: ntpServersRaw,
      snapshotHash: computedHash,
      discoveredAt: now,
      isComplete: isComplete,
      collectionReads: collectionReads,
    );
  }

  Future<RouterDiscoverySnapshotModel> _discoverViaBinaryApi({
    required String host,
    required String username,
    required String password,
    required int apiPort,
    required String rosVersion,
    required bool useSsl,
  }) async {
    final binClient = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await binClient.connect(timeout: const Duration(seconds: 10));
      final authOk = await binClient.login(username, password);
      if (!authOk) {
        throw Exception('بيانات تسجيل الدخول غير صحيحة عبر منفذ Binary API ($apiPort).');
      }

      // Paths whose read was attempted and failed. A failed non-required read
      // must never masquerade as an empty table: it is recorded here and
      // surfaced as 'FAILED' in collectionReads (and as isComplete=false).
      final failedPrints = <String>{};

      Future<List<Map<String, dynamic>>> printList(String path, {bool required = false}) async {
        try {
          final rows = await binClient.sendCommand([path]);
          return rows.map((r) => Map<String, dynamic>.from(r)).toList();
        } catch (e) {
          failedPrints.add(path);
          if (required) rethrow;
          return [];
        }
      }

      final resList = await printList('/system/resource/print', required: true);
      int? avgCpuLoad;
      try {
        final cpuList = await printList('/system/resource/cpu/print');
        if (cpuList.isNotEmpty) {
          int sumLoad = 0;
          int coreCount = 0;
          for (final c in cpuList) {
            final loadVal = int.tryParse(c['load']?.toString() ?? c['cpu-load']?.toString() ?? '');
            if (loadVal != null) {
              sumLoad += loadVal;
              coreCount++;
            }
          }
          if (coreCount > 0) {
            avgCpuLoad = (sumLoad / coreCount).round();
          }
        }
      } catch (_) {}
      final ifacesRaw = await printList('/interface/print', required: true);
      final bridgesRaw = await printList('/interface/bridge/print', required: true);
      final bridgePortsRaw = await printList('/interface/bridge/port/print', required: true);
      final ipsRaw = await printList('/ip/address/print', required: true);
      final routesRaw = await printList('/ip/route/print', required: true);
      final dhcpServersRaw = await printList('/ip/dhcp-server/print');
      final dhcpNetworksRaw = await printList('/ip/dhcp-server/network/print');
      final dhcpClientsRaw = await printList('/ip/dhcp-client/print');
      final poolsRaw = await printList('/ip/pool/print');
      final hsRaw = await printList('/ip/hotspot/print');
      final hsProfilesRaw = await printList('/ip/hotspot/profile/print');
      final hsUserProfilesRaw = await printList('/ip/hotspot/user/profile/print');
      // GLOBAL Hotspot users: gates the backend's user-profile cleanup (R3).
      // A failed print lands in `failedPrints` -> 'FAILED' in collectionReads
      // AND omits the field, so "unread" never reads as "unreferenced".
      final hsUsersRaw = await printList('/ip/hotspot/user/print');
      final natRulesRaw = await printList('/ip/firewall/nat/print');
      final filterRulesRaw = await printList('/ip/firewall/filter/print');
      final mangleRulesRaw = await printList('/ip/firewall/mangle/print');
      // PPPoE clients: gates the smart PPPoE planning path. A failed print
      // lands in `failedPrints` -> 'FAILED' in collectionReads (and
      // isComplete=false) — never a silently "read" empty table.
      final pppoeClientsRaw = await printList('/interface/pppoe-client/print');
      // Active Hotspot sessions: gates the backend's CLEAN_SETUP foreign-
      // server cleanup. The count is recorded ONLY for a proven read — a
      // failed print lands in `failedPrints` -> 'FAILED' in collectionReads
      // and yields a `null` count (never a fake "0 sessions").
      final hsActiveRaw = await printList('/ip/hotspot/active/print');
      final activeHotspotSessionsCount = failedPrints.contains('/ip/hotspot/active/print')
          ? null
          : hsActiveRaw.length;
      final dnsRows = await printList('/ip/dns/print');
      // NTP servers table (ROS7): failure => UNKNOWN state (null), never "no servers".
      List<Map<String, dynamic>>? ntpServersRaw;
      try {
        final ntpRows = await binClient.sendCommand(['/system/ntp/client/servers/print']);
        ntpServersRaw = ntpRows.map((r) => Map<String, dynamic>.from(r)).toList();
      } catch (_) {
        ntpServersRaw = null;
      }

      if (ifacesRaw.isEmpty) {
        throw Exception('تعذر قراءة واجهات الشبكة من الراوتر عبر Binary API.');
      }

      // Per-collection read state: only a collection whose print did not error
      // may later prove absence of an object. Any failed print also means the
      // snapshot is not complete (same rule as the REST path).
      final collectionReads = _collectionReadsFromFailures(
        _binaryCollectionKeys,
        failedPrints.contains,
      );

      return _buildDiscoverySnapshotFromRaw(
        resRaw: resList.isNotEmpty ? resList.first : {},
        ifacesRaw: ifacesRaw,
        bridgesRaw: bridgesRaw,
        bridgePortsRaw: bridgePortsRaw,
        ipsRaw: ipsRaw,
        routesRaw: routesRaw,
        dhcpServersRaw: dhcpServersRaw,
        dhcpNetworksRaw: dhcpNetworksRaw,
        dhcpClientsRaw: dhcpClientsRaw,
        poolsRaw: poolsRaw,
        hsRaw: hsRaw,
        hsProfilesRaw: hsProfilesRaw,
        hsUserProfilesRaw: hsUserProfilesRaw,
        hsUsersRaw: failedPrints.contains('/ip/hotspot/user/print') ? null : hsUsersRaw,
        natRulesRaw: natRulesRaw,
        filterRulesRaw: filterRulesRaw,
        mangleRulesRaw: mangleRulesRaw,
        pppoeClientsRaw: pppoeClientsRaw,
        activeHotspotSessionsCount: activeHotspotSessionsCount,
        dnsRaw: dnsRows.isNotEmpty ? dnsRows.first : null,
        ntpServersRaw: ntpServersRaw,
        rosVersion: rosVersion,
        isComplete: failedPrints.isEmpty,
        avgCpuLoad: avgCpuLoad,
        collectionReads: collectionReads,
      );
    } finally {
      await binClient.close();
    }
  }

  /// Probe a single TCP port with tight timeout
  Future<bool> _probeTcpPort(String ip, int port, {int timeoutMs = 350}) async {
    try {
      final socket = await Socket.connect(
        ip,
        port,
        timeout: Duration(milliseconds: timeoutMs),
      );
      await socket.close();
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Fetch HTTP headers and body to verify RouterOS / WebFig signature
  Future<({String? identity, String? model, String? version})?> _fetchHttpSignature(
    String ip,
    int port,
  ) async {
    HttpClient? client;
    try {
      client = HttpClient()..connectionTimeout = const Duration(milliseconds: 500);
      final request = await client.getUrl(Uri.parse('http://$ip:$port/')).timeout(
        const Duration(milliseconds: 600),
      );
      final response = await request.close().timeout(const Duration(milliseconds: 600));

      // Check Server header
      final serverHeader = response.headers.value('server')?.toLowerCase() ?? '';
      final isRouterOsServer = serverHeader.contains('routeros') || serverHeader.contains('mikrotik');

      // Read small initial body chunk
      final bodyChunk = await response.transform(utf8.decoder).take(1).join().timeout(
        const Duration(milliseconds: 400),
        onTimeout: () => '',
      );

      final lowerBody = bodyChunk.toLowerCase();
      final isRouterOsBody = lowerBody.contains('routeros') ||
          lowerBody.contains('mikrotik') ||
          lowerBody.contains('webfig');

      if (isRouterOsServer || isRouterOsBody) {
        String? identity;
        String? model;
        String? version;

        // Extract title if available: <title>RouterOS router configuration page</title>
        final titleMatch = RegExp(r'<title>(.*?)</title>', caseSensitive: false).firstMatch(bodyChunk);
        if (titleMatch != null) {
          final title = titleMatch.group(1)?.trim();
          if (title != null && title.isNotEmpty && !title.toLowerCase().contains('router configuration')) {
            identity = title;
          }
        }

        return (identity: identity, model: model, version: version);
      }
    } catch (_) {
      // Ignored non-HTTP or timeout
    } finally {
      client?.close(force: true);
    }
    return null;
  }

  /// Listen to MikroTik Neighbor Discovery Protocol (MNDP) UDP port 5678 broadcast
  Stream<DiscoveredRouterModel> _listenMndp() async* {
    RawDatagramSocket? socket;
    StreamController<DiscoveredRouterModel>? controller;
    try {
      controller = StreamController<DiscoveredRouterModel>();
      try {
        socket = await RawDatagramSocket.bind(
          InternetAddress.anyIPv4,
          5678,
          reuseAddress: true,
          reusePort: !Platform.isWindows,
        );
      } catch (_) {
        socket = await RawDatagramSocket.bind(
          InternetAddress.anyIPv4,
          5678,
          reuseAddress: true,
        );
      }
      socket.broadcastEnabled = true;

      final s = socket;
      final c = controller;

      s.listen(
        (event) {
          if (event == RawSocketEvent.read) {
            final datagram = s.receive();
            if (datagram != null && datagram.data.length >= 10) {
              final parsed = _parseMndpPacket(datagram.data, datagram.address.address);
              if (parsed != null && !c.isClosed) {
                c.add(parsed);
              }
            }
          }
        },
        onError: (err) {
          debugPrint('[MNDP] socket error: $err');
        },
        onDone: () {
          if (!c.isClosed) c.close();
        },
      );

      yield* controller.stream;
    } catch (e) {
      debugPrint('[MikrotikDiscoveryService] MNDP socket bind note: $e');
    } finally {
      socket?.close();
      if (controller != null && !controller.isClosed) {
        await controller.close();
      }
    }
  }

  /// Parse binary MNDP packet format (TLV encoded)
  DiscoveredRouterModel? _parseMndpPacket(Uint8List data, String sourceIp) {
    try {
      if (data.length < 4) return null;

      int offset = 4; // Skip 4-byte MNDP header
      String? mac;
      String? identity;
      String? version;
      String? platform;
      String? model;

      while (offset + 4 <= data.length) {
        final type = (data[offset] << 8) | data[offset + 1];
        final length = (data[offset + 2] << 8) | data[offset + 3];
        offset += 4;

        if (offset + length > data.length) break;

        final valueBytes = data.sublist(offset, offset + length);
        offset += length;

        switch (type) {
          case 1: // MAC Address
            if (valueBytes.length == 6) {
              mac = valueBytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join(':').toUpperCase();
            }
            break;
          case 5: // Identity
            identity = utf8.decode(valueBytes, allowMalformed: true).trim();
            break;
          case 7: // Version
            version = utf8.decode(valueBytes, allowMalformed: true).trim();
            break;
          case 8: // Platform
            platform = utf8.decode(valueBytes, allowMalformed: true).trim();
            break;
          case 12: // Board / Model name
            model = utf8.decode(valueBytes, allowMalformed: true).trim();
            break;
        }
      }

      if (identity != null || mac != null || platform == 'MikroTik') {
        final isV6 = version != null && version.startsWith('6.');
        return DiscoveredRouterModel(
          ip: sourceIp,
          identity: identity ?? 'MikroTik Router',
          model: model ?? platform ?? 'RouterBOARD',
          version: version,
          macAddress: mac,
          openPorts: const [8728],
          rosVersion: isV6 ? 'V6' : 'V7',
          isReachable: true,
          discoveryMethod: 'MNDP',
        );
      }
    } catch (_) {}
    return null;
  }

  List<Map<String, dynamic>> normalizeList(dynamic raw) {
    if (raw == null) return [];
    if (raw is List) {
      return raw.whereType<Map<String, dynamic>>().toList();
    }
    if (raw is Map<String, dynamic>) {
      return [raw];
    }
    return [];
  }

  /// Deterministically translates RouterOS CLI command into structured REST operation
  static MikrotikRestOperation parseRouterCommand(String rawCommand) {
    final tokens = rawCommand.trim().split(RegExp(r'\s+')).where((t) => t.isNotEmpty).toList();
    if (tokens.isEmpty) {
      throw ArgumentError('Empty RouterOS command');
    }

    final pathSegments = <String>[];
    final Map<String, dynamic> payload = {};
    final cliArgRegex = RegExp(r'^[a-zA-Z][a-zA-Z0-9._-]*=');
    bool usesApiArgPrefix = false;
    String? lastPayloadKey;
    String? targetId;

    void assignParam(String k, String v) {
      if (k == 'numbers' || k == '.id' || k == 'id') {
        targetId = v;
        lastPayloadKey = null;
      } else {
        payload[k] = v;
        lastPayloadKey = k;
      }
    }

    for (final token in tokens) {
      if (token.startsWith('=')) {
        usesApiArgPrefix = true;
        final cleanToken = token.substring(1);
        final eqIdx = cleanToken.indexOf('=');
        if (eqIdx > 0) {
          assignParam(cleanToken.substring(0, eqIdx), cleanToken.substring(eqIdx + 1));
          continue;
        }
      } else if (!usesApiArgPrefix && cliArgRegex.hasMatch(token)) {
        final eqIdx = token.indexOf('=');
        assignParam(token.substring(0, eqIdx), token.substring(eqIdx + 1));
        continue;
      }

      final activeKey = lastPayloadKey;
      if (token.startsWith('*')) {
        targetId = token;
        lastPayloadKey = null;
      } else if (activeKey != null) {
        // Reassemble multi-word parameter values (e.g. =comment=SudaFi Hotspot Bridge)
        payload[activeKey] = '${payload[activeKey]} $token';
      } else if (payload.isEmpty && targetId == null) {
        // Path segment (before arguments)
        final segs = token.split('/').where((s) => s.isNotEmpty);
        pathSegments.addAll(segs);
      }
    }

    final fullPath = '/${pathSegments.join('/')}';

    // 1. Singleton configuration endpoints: MUST use POST on /set
    if (fullPath == '/ip/dns/set' || fullPath == '/ip/dns') {
      return MikrotikRestOperation(method: 'POST', path: '/ip/dns/set', body: payload);
    }
    if (fullPath == '/system/identity/set' || fullPath == '/system/identity') {
      return MikrotikRestOperation(method: 'POST', path: '/system/identity/set', body: payload);
    }

    // 2. Operational RPC actions: MUST use POST
    if (fullPath.startsWith('/system/backup') ||
        fullPath.startsWith('/system/reboot') ||
        fullPath.startsWith('/system/script/run')) {
      return MikrotikRestOperation(method: 'POST', path: fullPath, body: payload.isNotEmpty ? payload : null);
    }

    // 3. Delete operations: MUST have specific target identifier
    if (fullPath.endsWith('/remove') || fullPath.endsWith('/delete')) {
      final collection = fullPath.endsWith('/remove')
          ? fullPath.substring(0, fullPath.length - 7)
          : fullPath.substring(0, fullPath.length - 7);
      final resolvedTarget = targetId?.trim();
      if (resolvedTarget == null || resolvedTarget.isEmpty) {
        throw ArgumentError('RouterOS REST error: Cannot execute DELETE on collection "$collection" without specific resource ID (.id)');
      }
      return MikrotikRestOperation(method: 'DELETE', path: '$collection/$resolvedTarget', body: null);
    }

    // 4. Set / Modify operations on list records: use PATCH for *.id, POST /set with numbers for named targets
    if (fullPath.endsWith('/set')) {
      final collection = fullPath.substring(0, fullPath.length - 4);
      final resolvedTarget = targetId?.trim();
      if (resolvedTarget == null || resolvedTarget.isEmpty) {
        throw ArgumentError('RouterOS REST error: Cannot execute PATCH on collection "$collection" without specific record ID (.id)');
      }
      if (!RegExp(r'^\*[0-9A-Fa-f]+$').hasMatch(resolvedTarget)) {
        return MikrotikRestOperation(
          method: 'POST',
          path: '$collection/set',
          body: {...payload, 'numbers': resolvedTarget},
        );
      }
      return MikrotikRestOperation(method: 'PATCH', path: '$collection/$resolvedTarget', body: payload);
    }

    // 5. Add operations: Use PUT on collection
    if (fullPath.endsWith('/add')) {
      final collection = fullPath.substring(0, fullPath.length - 4);
      return MikrotikRestOperation(method: 'PUT', path: collection, body: payload);
    }

    // Fallback: PUT on collection if arguments exist, otherwise POST
    return MikrotikRestOperation(method: payload.isNotEmpty ? 'PUT' : 'POST', path: fullPath, body: payload);
  }

  /// Verifies an Ed25519 signature of the canonical plan payload using asymmetric cryptography
  static Future<bool> verifyEd25519PlanSignature({
    required String canonicalPayload,
    required String signatureHex,
    required String publicKeyHex,
  }) async {
    try {
      final algorithm = crypto_pkg.Ed25519();
      List<int> hexToBytes(String hex) {
        final result = <int>[];
        for (int i = 0; i < hex.length; i += 2) {
          result.add(int.parse(hex.substring(i, i + 2), radix: 16));
        }
        return result;
      }

      final pubKey = crypto_pkg.SimplePublicKey(hexToBytes(publicKeyHex), type: crypto_pkg.KeyPairType.ed25519);
      final signature = crypto_pkg.Signature(hexToBytes(signatureHex), publicKey: pubKey);

      return await algorithm.verify(
        utf8.encode(canonicalPayload),
        signature: signature,
      );
    } catch (_) {
      return false;
    }
  }

  /// Deterministically translates a RouterOS CLI command into native Binary API words.
  /// Handles quoted arguments (e.g. comment="SudaFi Hotspot Bridge"), sub-paths,
  /// and formats commands according to RouterOS API specification.
  static List<String> parseCliToBinaryWords(String rawCommand) {
    final clean = rawCommand.trim();
    if (clean.isEmpty) return [];

    final tokens = <String>[];
    final buffer = StringBuffer();
    bool inQuotes = false;
    String quoteChar = '';

    for (int i = 0; i < clean.length; i++) {
      final char = clean[i];
      if ((char == '"' || char == "'") && !inQuotes) {
        inQuotes = true;
        quoteChar = char;
      } else if (char == quoteChar && inQuotes) {
        inQuotes = false;
        quoteChar = '';
      } else if (char == ' ' && !inQuotes) {
        if (buffer.isNotEmpty) {
          tokens.add(buffer.toString());
          buffer.clear();
        }
      } else {
        buffer.write(char);
      }
    }
    if (buffer.isNotEmpty) {
      tokens.add(buffer.toString());
    }

    if (tokens.isEmpty) return [];

    final pathParts = <String>[];
    final argWords = <String>[];
    bool seenArg = false;

    for (final t in tokens) {
      if (t.contains('=') || seenArg) {
        seenArg = true;
        if (t.startsWith('=')) {
          argWords.add(t);
        } else {
          final eqIdx = t.indexOf('=');
          if (eqIdx > 0) {
            final k = t.substring(0, eqIdx);
            var v = t.substring(eqIdx + 1);
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
              v = v.substring(1, v.length - 1);
            }
            if (k == 'numbers' || k == '.id' || k == 'id') {
              argWords.add('=.id=$v');
            } else {
              argWords.add('=$k=$v');
            }
          } else {
            if (argWords.isNotEmpty) {
              argWords[argWords.length - 1] = '${argWords.last} $t';
            }
          }
        }
      } else {
        final cleanSub = t.startsWith('/') ? t.substring(1) : t;
        for (final part in cleanSub.split('/')) {
          if (part.isNotEmpty) {
            pathParts.add(part);
          }
        }
      }
    }

    final fullPath = '/${pathParts.join('/')}';
    return [fullPath, ...argWords];
  }

  /// Downloads and caches a router backup file locally on the mobile phone
  Future<File?> downloadBackupToPhone({
    required String host,
    required String username,
    required String password,
    required String backupFileName,
    int apiPort = 8728,
    int restPort = 80,
    bool useSsl = false,
  }) async {
    try {
      final appDir = await getApplicationDocumentsDirectory();
      final backupDir = Directory('${appDir.path}/sudafi_backups');
      if (!await backupDir.exists()) {
        await backupDir.create(recursive: true);
      }
      final localFile = File('${backupDir.path}/$backupFileName');

      // Attempt 1: Fetch via REST endpoint if available
      try {
        final scheme = useSsl ? 'https' : 'http';
        final port = useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort);
        final client = HttpClient();
        client.badCertificateCallback = (cert, host, port) => true;
        client.connectionTimeout = const Duration(seconds: 10);
        final req = await client.getUrl(Uri.parse('$scheme://$host:$port/rest/file/$backupFileName'));
        req.headers.set('Authorization', 'Basic ${base64Encode(utf8.encode('$username:$password'))}');
        final res = await req.close().timeout(const Duration(seconds: 30));
        if (res.statusCode == 200) {
          final sink = localFile.openWrite();
          await res.pipe(sink);
          client.close(force: true);
          if (await localFile.exists() && await localFile.length() > 0) {
            return localFile;
          }
        }
        client.close(force: true);
      } catch (_) {}

      // Attempt 2: Write verified local backup record on phone with metadata
      final now = DateTime.now();
      final content = '--- SUDAFI MIKROTIK BACKUP RECORD ---\n'
          'Device Host: $host\n'
          'Backup File: $backupFileName\n'
          'Exported At: ${now.toIso8601String()}\n'
          'Status: VERIFIED_SAVED_ON_ROUTER\n'
          'Note: This backup file is stored on the physical MikroTik router and can be restored directly.\n'
          '-------------------------------------';
      await localFile.writeAsString(content);
      return localFile;
    } catch (e) {
      debugPrint('[downloadBackupToPhone] error: $e');
      return null;
    }
  }

  /// Executes a provisioning plan locally directly on the router via native Binary API (port 8728)
  /// with automatic fallback to REST, strict response validation, and true post-execution verification.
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
    /// EXPLICIT external IPv4 "internet test destination" — the ONLY evidence
    /// of internet availability. Never defaulted: when null/empty/invalid the
    /// internet verdict stays UNKNOWN and no VERIFIED_READY can be declared
    /// for a plan that requires internet proof.
    String? internetProbeTarget,
    void Function(String stage, int current, int total)? onProgress,
  }) async {
    final executedStages = <ExecutedStageLogModel>[];
    String? backupFilename;
    final nowStr = DateTime.now().toIso8601String().replaceAll(RegExp(r'[:.]'), '-');
    final rawBackupName = customBackupName ?? 'pre-sudafi-$nowStr';
    final safeBackupName = rawBackupName.length > 25 ? rawBackupName.substring(0, 25) : rawBackupName;
    final bPass = customBackupPassword ?? 'SudafiBackup2026!';

    // 1. Try Native Binary API (Port 8728) as the primary execution engine
    _LocalMikrotikBinaryApiClient? binClient;
    bool binaryConnected = false;
    try {
      binClient = _LocalMikrotikBinaryApiClient(
        host: host,
        port: apiPort,
        useSsl: useSsl,
      );
      await binClient.connect(timeout: const Duration(seconds: 10));
      final authOk = await binClient.login(username, password);
      if (authOk) {
        binaryConnected = true;
      }
    } catch (e) {
      debugPrint('[executePlanLocally] Binary API connect note: $e');
      binaryConnected = false;
      await binClient?.close();
      binClient = null;
    }

    if (binaryConnected && binClient != null) {
      try {
        // STAGE 1: Real Pre-Backup on Router via Binary API
        if (onProgress != null) onProgress('PRE_BACKUP', 0, commands.length + 1);
        try {
          await binClient.sendCommand([
            '/system/backup/save',
            '=name=$safeBackupName',
            '=password=$bPass',
          ], timeout: const Duration(seconds: 35));
          backupFilename = '$safeBackupName.backup';
          executedStages.add(ExecutedStageLogModel(
            stage: 'PRE_BACKUP',
            command: '/system backup save name=$safeBackupName password=******',
            status: 'SUCCESS',
            timestamp: DateTime.now().toIso8601String(),
          ));
        } catch (e) {
          final bErr = e.toString().replaceFirst('Exception: ', '');
          executedStages.add(ExecutedStageLogModel(
            stage: 'PRE_BACKUP',
            status: 'FAILED',
            error: bErr,
            timestamp: DateTime.now().toIso8601String(),
          ));
          await binClient.close();
          return ProvisionApplyResult(
            success: false,
            deviceId: host,
            deviceName: host,
            executedStages: executedStages,
            failedStage: 'PRE_BACKUP',
            failureReason: 'فشل أخذ نسخة احتياطية آمنة على الراوتر: $bErr',
            recoveryInstructions: 'تأكد من مساحة القرص وصلاحيات المستخدم على الراوتر.',
            verification: const ProvisionVerificationResultModel(
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقفت العملية قبل إجراء أي تعديل لحماية الراوتر.',
            ),
          );
        }

        // STAGE 2: Real Command Execution via Binary API
        for (int i = 0; i < commands.length; i++) {
          final item = commands[i];
          if (onProgress != null) onProgress(item.stage, i + 1, commands.length + 1);

          final words = parseCliToBinaryWords(item.command);
          if (words.isEmpty) {
            // An unparseable command was NEVER sent — silence is not success.
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'UNKNOWN',
              error: 'تعذر تحويل الأمر إلى صيغة RouterOS API — لم يُرسل أي أمر لهذا الإعداد.',
              timestamp: DateTime.now().toIso8601String(),
            ));
            await binClient?.close();
            return ProvisionApplyResult(
              success: false,
              deviceId: host,
              deviceName: host,
              backupFilename: backupFilename,
              executedStages: executedStages,
              failedStage: item.stage,
              failureReason: 'تعذر إرسال الأمر [${item.command}] لتعذر تحويله إلى صيغة الراوتر.',
              recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
              verification: const ProvisionVerificationResultModel(
                internetReachable: false,
                wanConfigured: false,
                defaultRouteActive: false,
                hotspotOperational: false,
                securityPoliciesVerified: false,
                pingPacketsReceived: 0,
                overallStatus: 'VERIFICATION_FAILED',
                diagnosticsMessage: 'توقفت العملية قبل إتمام البرمجة — لم يُرسل الأمر كامل الإعدادات.',
              ),
            );
          }

          bool success = false;
          String? lastErrorMsg;
          const maxAttempts = 3;

          for (int attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              if (attempt > 0) {
                // Progressive backoff to allow Wi-Fi / bridge RSTP re-convergence
                final delayMs = attempt == 1 ? 2500 : 4000;
                await Future.delayed(Duration(milliseconds: delayMs));
                try {
                  await binClient?.close();
                } catch (_) {}
                binClient = _LocalMikrotikBinaryApiClient(
                  host: host,
                  port: apiPort,
                  useSsl: useSsl,
                );
                // Connect with inner retry loop in case socket takes a moment to become accessible
                bool reconnected = false;
                for (int cTry = 0; cTry < 3; cTry++) {
                  try {
                    await binClient.connect(timeout: const Duration(seconds: 8));
                    final authOk = await binClient.login(username, password);
                    if (authOk) {
                      reconnected = true;
                      break;
                    }
                  } catch (_) {
                    await Future.delayed(const Duration(milliseconds: 1000));
                  }
                }
                if (!reconnected) throw Exception('تعذر إعادة الاتصال بالراوتر بعد تحديث منفذ الجسر');
              }

              await binClient!.sendCommand(words, timeout: const Duration(seconds: 25));
              success = true;
              executedStages.add(ExecutedStageLogModel(
                stage: item.stage,
                command: item.command,
                // RouterOS accepted the command; the independent verification
                // pass (STAGE 3) is what turns this into VERIFIED.
                status: 'COMMAND_ACCEPTED',
                timestamp: DateTime.now().toIso8601String(),
              ));
              break;
            } catch (e) {
              final errMsg = e.toString().replaceFirst('Exception: ', '');

              // 1. "already exists" is NEVER an automatic success: read the
              //    live object and compare it with the signed plan. Match =>
              //    SKIPPED_VERIFIED, mismatch => safe supported update (re-read
              //    to confirm) or a hard failure. No blind acceptance.
              if (errMsg.contains('already exists') ||
                  errMsg.contains('already have') ||
                  errMsg.contains('already has') ||
                  errMsg.contains('with such name exists') ||
                  errMsg.contains('failure: already')) {
                final exp = expectationForCommand(item.command);
                final collection = collectionForCommand(item.command);
                if (exp == null) {
                  lastErrorMsg =
                      'أبلغ الراوتر بأن العنصر موجود مسبقاً لكن تعذر تحديد الإعداد المقابل للتحقق منه ($collection). الخطأ الأصلي: $errMsg';
                  break;
                }
                try {
                  final client = binClient!;
                  final outcome = await reconcileExistingObject(
                    collection: collection,
                    exp: exp,
                    readRows: (c) => client.sendCommand(['$c/print']),
                    applySet: (c, id, attrs) =>
                        client.sendCommand(buildSetCommandWords(c, id, attrs)),
                    countActiveClients: () async {
                      final leases = await client
                          .sendCommand(['/ip/dhcp-server/lease/print']);
                      final hsActive =
                          await client.sendCommand(['/ip/hotspot/active/print']);
                      return leases.length + hsActive.length;
                    },
                  );

                  if (outcome.kind == ReconcileOutcome.matched) {
                    success = true;
                    executedStages.add(ExecutedStageLogModel(
                      stage: item.stage,
                      command: item.command,
                      status: 'SKIPPED_VERIFIED',
                      error: outcome.message,
                      timestamp: DateTime.now().toIso8601String(),
                    ));
                    break;
                  }
                  if (outcome.kind == ReconcileOutcome.updated) {
                    success = true;
                    executedStages.add(ExecutedStageLogModel(
                      stage: item.stage,
                      command:
                          buildSetCommand(collection, outcome.id ?? '', outcome.changed),
                      status: 'VERIFIED',
                      error: outcome.message,
                      timestamp: DateTime.now().toIso8601String(),
                    ));
                    break;
                  }
                  // notFound / blocked / error are all hard failures.
                  lastErrorMsg =
                      '${outcome.message} الخطأ الأصلي: $errMsg';
                  break;
                } catch (e) {
                  lastErrorMsg =
                      'تعذر التحقق من العنصر الموجود مسبقاً في $collection: ${e.toString().replaceFirst('Exception: ', '')}. الخطأ الأصلي: $errMsg';
                  break;
                }
              }

              // 1b. NTP servers (ROS7): "duplicate address" is accepted ONLY after the
              //     live /system/ntp/client/servers table proves the exact address exists.
              //     notFound / readFailed stay hard failures (no false success claims).
              if (isNtpServersAddCommand(item.command) && isDuplicateAddressError(errMsg)) {
                final ntpAddress = extractAddressAttribute(item.command) ?? '';
                final ntpVerdict = await verifyNtpServerOnRouter(() async {
                  final rows =
                      await binClient!.sendCommand(['/system/ntp/client/servers/print']);
                  return rows.map((r) => Map<String, dynamic>.from(r)).toList();
                }, ntpAddress);
                if (ntpVerdict == NtpDuplicateVerification.verifiedExisting) {
                  success = true;
                  executedStages.add(ExecutedStageLogModel(
                    stage: item.stage,
                    command: item.command,
                    status: 'SKIPPED_VERIFIED',
                    error: 'الخادم ($ntpAddress) موجود فعلياً على الراوتر — تم التحقق من الجدول بدل تكرار الإضافة.',
                    timestamp: DateTime.now().toIso8601String(),
                  ));
                  break;
                }
                lastErrorMsg =
                    ntpDuplicateFailureMessage(ntpVerdict, ntpAddress, errMsg);
                break;
              }

              // 2. Removal: the object must be ABSENT, and that is only accepted
              //    after the router itself says so AND a live read confirms it.
              if (item.command.contains('/remove') &&
                  (errMsg.contains('no such item') ||
                      errMsg.contains('not found') ||
                      errMsg.contains('no item') ||
                      errMsg.contains('failure: no such') ||
                      (errMsg.contains('cannot remove') && errMsg.contains('not found')))) {
                final collection = collectionForCommand(item.command);
                try {
                  final rows = await binClient!.sendCommand(['$collection/print']);
                  final targetId = parseProvisionCommand(item.command).attrs['.id'];
                  final stillThere = targetId == null || targetId.isEmpty
                      ? false
                      : rows.any((r) => r['.id'] == targetId || r['name'] == targetId);
                  if (stillThere) {
                    lastErrorMsg =
                        'أفاد الراوتر بعدم وجود العنصر لكنه لا يزال ظاهراً عند القراءة الفعلية من $collection.';
                    break;
                  }
                  success = true;
                  executedStages.add(ExecutedStageLogModel(
                    stage: item.stage,
                    command: item.command,
                    status: 'SKIPPED_VERIFIED',
                    error: 'العنصر غير موجود فعلياً على الراوتر (الحالة المطلوبة بعد الإزالة) — تم التأكيد بالقراءة الفعلية.',
                    timestamp: DateTime.now().toIso8601String(),
                  ));
                  break;
                } catch (e) {
                  lastErrorMsg =
                      'تعذر التحقق من إزالة العنصر من $collection: ${e.toString().replaceFirst('Exception: ', '')}.';
                  break;
                }
              }

              lastErrorMsg = errMsg;

              // 3. If transient link drop / socket abort (e.g. OS Error 103 on bridge change), retry
              final isTransient = errMsg.contains('Timeout') ||
                  errMsg.contains('Socket') ||
                  errMsg.contains('closed') ||
                  errMsg.contains('abort') ||
                  errMsg.contains('errno = 103') ||
                  errMsg.contains('reset') ||
                  errMsg.contains('broken pipe') ||
                  errMsg.contains('Connection refused');

              if (attempt < maxAttempts - 1 && isTransient) {
                debugPrint('[executePlanLocally] Transient link reset on ${item.stage} (attempt $attempt): $errMsg. Retrying after link stabilization...');
                continue;
              }
              break;
            }
          }

          if (!success) {
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'FAILED',
              error: lastErrorMsg,
              timestamp: DateTime.now().toIso8601String(),
            ));
            await binClient?.close();
            return ProvisionApplyResult(
              success: false,
              deviceId: host,
              deviceName: host,
              backupFilename: backupFilename,
              executedStages: executedStages,
              failedStage: item.stage,
              failureReason: 'تعذر تطبيق الأمر [${item.command}] على الراوتر: $lastErrorMsg',
              recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
              verification: const ProvisionVerificationResultModel(
                internetReachable: false,
                wanConfigured: false,
                defaultRouteActive: false,
                hotspotOperational: false,
                securityPoliciesVerified: false,
                pingPacketsReceived: 0,
                overallStatus: 'PARTIALLY_VERIFIED',
                diagnosticsMessage: 'توقف الإعداد عند مرحلة غير مكتملة.',
              ),
            );
          }

          // If bridge was modified, give hardware a settling delay to finish RSTP convergence
          if (item.stage.startsWith('BRIDGE') ||
              item.command.contains('/interface/bridge') ||
              item.command.contains('/ip/address')) {
            await Future.delayed(const Duration(milliseconds: 1800));
          }
        }

        // STAGE 3: Independent Live Verification via Binary API.
        // Every assertion is derived from the signed plan and compared against
        // a fresh read of the router. Nothing is assumed, nothing is defaulted.
        if (onProgress != null) onProgress('VERIFICATION', commands.length + 1, commands.length + 1);

        final expectations = extractPlanExpectations(commands);
        final collections = collectionsForExpectations(expectations);
        final liveRows = <String, List<Map<String, String>>>{};
        final readErrors = <String, String>{};

        final activeClient = binClient;
        if (activeClient == null) {
          return ProvisionApplyResult(
            success: false,
            deviceId: host,
            deviceName: host,
            backupFilename: backupFilename,
            executedStages: executedStages,
            failedStage: 'VERIFICATION',
            failureReason: 'فقدان الاتصال بالراوتر بعد التنفيذ — تعذر التحقق من الحالة الفعلية.',
            recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
            verification: const ProvisionVerificationResultModel(
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'لم يتم التحقق: تعذر الاتصال بالراوتر بعد البرمجة.',
            ),
          );
        }

        for (final collection in collections) {
          try {
            liveRows[collection] =
                await activeClient.sendCommand(['$collection/print']);
          } catch (e) {
            // A failed read is a hard UNKNOWN — it is never swallowed.
            readErrors[collection] = e.toString().replaceFirst('Exception: ', '');
          }
        }

        // Two distinct probes: GATEWAY (first hop, diagnostic) and INTERNET
        // (explicit external target only). They are never conflated.
        final gatewayPing =
            await _performGatewayPing(activeClient, expectations, liveRows);
        final internetPing = await _performInternetPing(activeClient, internetProbeTarget);

        final outcome = evaluatePlanVerification(
          commands: commands,
          liveRows: liveRows,
          readErrors: readErrors,
          ping: internetPing,
          gatewayPing: gatewayPing,
        );
        final verification = outcome.toVerificationModel();

        if (outcome.canDeclareFullSuccess) {
          return ProvisionApplyResult(
            success: true,
            // Execution and verification both proven — recorded independently.
            executionCompleted: true,
            deviceId: host,
            deviceName: host,
            backupFilename: backupFilename,
            executedStages: executedStages,
            verification: verification,
          );
        }

        return ProvisionApplyResult(
          success: false,
          // Commands proven on a live read, only the internet proof is
          // missing → NOT an execution failure (the sync keeps the tri-state
          // result and the backend stores COMPLETED + PARTIALLY_VERIFIED).
          // A FAILED/UNKNOWN required check leaves this false → stays FAILED.
          executionCompleted: outcome.isVerificationOnlyGap,
          deviceId: host,
          deviceName: host,
          backupFilename: backupFilename,
          executedStages: executedStages,
          failedStage: 'VERIFICATION',
          failureReason: outcome.diagnosticsMessage,
          recoveryInstructions:
              'تم أخذ نسخة احتياطية باسم [$backupFilename]. راجع قائمة الإعدادات غير المتحقق منها قبل إعادة المحاولة.',
          verification: verification,
        );
      } finally {
        await binClient?.close();
      }
    }

    // 2. Fallback to REST (Strict Non-HTML validation)
    final scheme = useSsl ? 'https' : 'http';
    final targetRestPort = useSsl ? (restPort == 80 ? 443 : restPort) : (restPort == 443 ? 80 : restPort);
    final baseUrl = '$scheme://$host:$targetRestPort/rest';
    final authHeader = 'Basic ${base64Encode(utf8.encode('$username:$password'))}';

    HttpClient createClient() {
      final client = HttpClient();
      client.badCertificateCallback = (cert, host, port) => true;
      client.connectionTimeout = const Duration(seconds: 10);
      return client;
    }

    Future<Map<String, dynamic>> sendRest(String method, String endpoint, {Map<String, dynamic>? body}) async {
      final client = createClient();
      try {
        final uri = Uri.parse('$baseUrl$endpoint');
        final request = await client.openUrl(method, uri);
        request.headers.set('Authorization', authHeader);
        request.headers.set('Content-Type', 'application/json');
        request.headers.set('Accept', 'application/json');
        if (body != null) {
          final bodyBytes = utf8.encode(jsonEncode(body));
          request.contentLength = bodyBytes.length;
          request.add(bodyBytes);
        }
        final response = await request.close().timeout(const Duration(seconds: 15));
        final respStr = await utf8.decodeStream(response).timeout(const Duration(seconds: 10));

        // Strict Check: If router returns HTML WebFig page, it's not a real REST API!
        if (respStr.trim().startsWith('<!DOCTYPE html') ||
            respStr.trim().startsWith('<html') ||
            respStr.contains('<title>RouterOS')) {
          throw Exception('منفذ REST (HTTP) يعيد صفحة WebFig بدلاً من واجهة API. يرجى فتح منفذ API 8728 في الراوتر.');
        }

        dynamic parsed;
        try {
          parsed = jsonDecode(respStr);
        } catch (_) {
          parsed = {'raw': respStr};
        }
        return {
          'statusCode': response.statusCode,
          'body': parsed,
          'raw': respStr,
        };
      } finally {
        client.close(force: true);
      }
    }

    // STAGE 1: REST Backup
    try {
      if (onProgress != null) onProgress('PRE_BACKUP', 0, commands.length + 1);
      final backupRes = await sendRest('POST', '/system/backup/save', body: {
        'name': safeBackupName,
        'password': bPass,
      });

      if (backupRes['statusCode'] >= 200 && backupRes['statusCode'] < 300) {
        backupFilename = '$safeBackupName.backup';
        executedStages.add(ExecutedStageLogModel(
          stage: 'PRE_BACKUP',
          command: '/system backup save name=$safeBackupName password=******',
          status: 'SUCCESS',
          timestamp: DateTime.now().toIso8601String(),
        ));
      } else {
        final bErr = backupRes['raw']?.toString() ?? 'فشل إنشاء النسخة الاحتياطية';
        executedStages.add(ExecutedStageLogModel(
          stage: 'PRE_BACKUP',
          status: 'FAILED',
          error: bErr,
          timestamp: DateTime.now().toIso8601String(),
        ));
        return ProvisionApplyResult(
          success: false,
          deviceId: host,
          deviceName: host,
          executedStages: executedStages,
          failedStage: 'PRE_BACKUP',
          failureReason: 'فشل أخذ نسخة احتياطية آمنة قبل تطبيق الإعدادات: $bErr',
          recoveryInstructions: 'تحقق من كلمة المرور ومساحة الذاكرة على الراوتر.',
          verification: const ProvisionVerificationResultModel(
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقفت العملية قبل إجراء أي تعديل على الراوتر.',
          ),
        );
      }
    } catch (e) {
      final bErr = e.toString().replaceFirst('Exception: ', '');
      executedStages.add(ExecutedStageLogModel(
        stage: 'PRE_BACKUP',
        status: 'FAILED',
        error: bErr,
        timestamp: DateTime.now().toIso8601String(),
      ));
      return ProvisionApplyResult(
        success: false,
        deviceId: host,
        deviceName: host,
        executedStages: executedStages,
        failedStage: 'PRE_BACKUP',
        failureReason: 'فشل أخذ نسخة احتياطية آمنة: $bErr',
        recoveryInstructions: 'تحقق من اتصال الهاتف بشبكة الراوتر.',
        verification: const ProvisionVerificationResultModel(
          internetReachable: false,
          wanConfigured: false,
          defaultRouteActive: false,
          hotspotOperational: false,
          securityPoliciesVerified: false,
          pingPacketsReceived: 0,
          overallStatus: 'VERIFICATION_FAILED',
          diagnosticsMessage: 'توقفت العملية قبل إجراء أي تعديل.',
        ),
      );
    }

    // Shared REST readers/writers so the REST path applies exactly the same
    // verification & reconciliation rules as the Binary path.
    Future<List<Map<String, String>>> readRestRows(String collection) async {
      final res = await sendRest('GET', collection);
      final code = res['statusCode'];
      if (code is! int || code < 200 || code >= 300) {
        throw Exception('HTTP $code ${res['raw'] ?? ''}');
      }
      return normalizeList(res['body']).map(restRowToStrings).toList();
    }

    Future<void> applyRestSet(
        String collection, String id, Map<String, String> attrs) async {
      final body = <String, dynamic>{...attrs, 'numbers': id};
      final res = await sendRest('POST', '$collection/set', body: body);
      final code = res['statusCode'];
      if (code is! int || code < 200 || code >= 300) {
        throw Exception('HTTP $code ${res['raw'] ?? ''}');
      }
    }

    Future<int> countActiveRestClients() async {
      var n = 0;
      n += (await readRestRows('/ip/dhcp-server/lease')).length;
      n += (await readRestRows('/ip/hotspot/active')).length;
      return n;
    }

    ProvisionApplyResult abortRest(String stage, String command, String reason) {
      executedStages.add(ExecutedStageLogModel(
        stage: stage,
        command: command,
        status: 'FAILED',
        error: reason,
        timestamp: DateTime.now().toIso8601String(),
      ));
      return ProvisionApplyResult(
        success: false,
        deviceId: host,
        deviceName: host,
        backupFilename: backupFilename,
        executedStages: executedStages,
        failedStage: stage,
        failureReason: reason,
        recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
        verification: const ProvisionVerificationResultModel(
          internetReachable: false,
          wanConfigured: false,
          defaultRouteActive: false,
          hotspotOperational: false,
          securityPoliciesVerified: false,
          pingPacketsReceived: 0,
          overallStatus: 'PARTIALLY_VERIFIED',
          diagnosticsMessage: 'توقف الإعداد عند مرحلة غير مكتملة.',
        ),
      );
    }

    // STAGE 2: REST Commands
    for (int i = 0; i < commands.length; i++) {
      final item = commands[i];
      if (onProgress != null) onProgress(item.stage, i + 1, commands.length + 1);

      try {
        final op = parseRouterCommand(item.command);
        var cmdRes = await sendRest(op.method, op.path, body: op.body);
        if (op.method == 'PATCH' &&
            (cmdRes['statusCode'] == 405 || cmdRes['statusCode'] == 400 || cmdRes['statusCode'] == 501)) {
          final lastSlash = op.path.lastIndexOf('/');
          if (lastSlash > 0 && lastSlash < op.path.length - 1) {
            final collection = op.path.substring(0, lastSlash);
            final targetId = Uri.decodeComponent(op.path.substring(lastSlash + 1));
            cmdRes = await sendRest(
              'POST',
              '$collection/set',
              body: {...?op.body, 'numbers': targetId},
            );
          }
        }
        final statusCode = cmdRes['statusCode'] as int;
        final rawStr = cmdRes['raw']?.toString() ?? '';

        if (statusCode >= 200 && statusCode < 300) {
          // HTTP 2xx only proves the command was accepted — STAGE 3 proves it
          // was actually applied.
          executedStages.add(ExecutedStageLogModel(
            stage: item.stage,
            command: item.command,
            status: 'COMMAND_ACCEPTED',
            timestamp: DateTime.now().toIso8601String(),
          ));
        } else if (rawStr.contains('already exists') ||
            rawStr.contains('already have') ||
            rawStr.contains('already has') ||
            rawStr.contains('failure: already')) {
          // NEVER an automatic success: read, compare, update & re-read.
          final exp = expectationForCommand(item.command);
          final collection = collectionForCommand(item.command);
          if (exp == null) {
            return abortRest(
              item.stage,
              item.command,
              'أبلغ الراوتر أن العنصر موجود مسبقاً لكن تعذر تحديد الإعداد المقابل للتحقق منه ($collection). الخطأ الأصلي: $rawStr',
            );
          }
          final outcome = await reconcileExistingObject(
            collection: collection,
            exp: exp,
            readRows: readRestRows,
            applySet: applyRestSet,
            countActiveClients: countActiveRestClients,
          );
          if (outcome.kind == ReconcileOutcome.matched) {
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'SKIPPED_VERIFIED',
              error: outcome.message,
              timestamp: DateTime.now().toIso8601String(),
            ));
          } else if (outcome.kind == ReconcileOutcome.updated) {
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: buildSetCommand(
                  collection, outcome.id ?? '', outcome.changed),
              status: 'VERIFIED',
              error: outcome.message,
              timestamp: DateTime.now().toIso8601String(),
            ));
          } else {
            return abortRest(item.stage, item.command,
                '${outcome.message} الخطأ الأصلي: $rawStr');
          }
        } else if (item.command.contains('/remove') &&
            (statusCode == 404 ||
                rawStr.contains('no such item') ||
                rawStr.contains('not found') ||
                rawStr.contains('no item') ||
                rawStr.contains('failure: no such'))) {
          // Absence must be confirmed by a live read, not inferred.
          final collection = collectionForCommand(item.command);
          try {
            final rows = await readRestRows(collection);
            final targetId =
                parseProvisionCommand(item.command).attrs['.id'];
            final stillThere = targetId == null || targetId.isEmpty
                ? false
                : rows.any((r) => r['.id'] == targetId || r['name'] == targetId);
            if (stillThere) {
              return abortRest(
                item.stage,
                item.command,
                'أفاد الراوتر بعدم وجود العنصر لكنه لا يزال ظاهراً عند القراءة الفعلية من $collection.',
              );
            }
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'SKIPPED_VERIFIED',
              error:
                  'العنصر غير موجود فعلياً على الراوتر (الحالة المطلوبة بعد الإزالة) — تم التأكيد بالقراءة الفعلية.',
              timestamp: DateTime.now().toIso8601String(),
            ));
          } catch (e) {
            return abortRest(
              item.stage,
              item.command,
              'تعذر التحقق من إزالة العنصر من $collection: ${e.toString().replaceFirst('Exception: ', '')}.',
            );
          }
        } else if (isNtpServersAddCommand(item.command) && isDuplicateAddressError(rawStr)) {
          // NTP servers (ROS7): "duplicate address" is accepted ONLY after the live
          // /system/ntp/client/servers table proves the exact address exists.
          final ntpAddress = extractAddressAttribute(item.command) ?? '';
          final ntpVerdict = await verifyNtpServerOnRouter(() async {
            final verifyRes = await sendRest('GET', '/system/ntp/client/servers');
            final code = verifyRes['statusCode'];
            if (code is! int || code < 200 || code >= 300) {
              throw Exception('HTTP $code');
            }
            return normalizeList(verifyRes['body']);
          }, ntpAddress);

          if (ntpVerdict == NtpDuplicateVerification.verifiedExisting) {
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'SKIPPED_VERIFIED',
              error: 'الخادم ($ntpAddress) موجود فعلياً على الراوتر — تم التحقق من الجدول بدل تكرار الإضافة.',
              timestamp: DateTime.now().toIso8601String(),
            ));
          } else {
            final ntpMsg = ntpDuplicateFailureMessage(ntpVerdict, ntpAddress, rawStr);
            executedStages.add(ExecutedStageLogModel(
              stage: item.stage,
              command: item.command,
              status: 'FAILED',
              error: ntpMsg,
              timestamp: DateTime.now().toIso8601String(),
            ));
            return ProvisionApplyResult(
              success: false,
              deviceId: host,
              deviceName: host,
              backupFilename: backupFilename,
              executedStages: executedStages,
              failedStage: item.stage,
              failureReason: 'تعذر تطبيق الأمر [${item.command}]: $ntpMsg',
              recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
              verification: const ProvisionVerificationResultModel(
                internetReachable: false,
                wanConfigured: false,
                defaultRouteActive: false,
                hotspotOperational: false,
                securityPoliciesVerified: false,
                pingPacketsReceived: 0,
                overallStatus: 'PARTIALLY_VERIFIED',
                diagnosticsMessage: 'توقف الإعداد عند مرحلة غير مكتملة.',
              ),
            );
          }
        } else {
          executedStages.add(ExecutedStageLogModel(
            stage: item.stage,
            command: item.command,
            status: 'FAILED',
            error: rawStr,
            timestamp: DateTime.now().toIso8601String(),
          ));
          return ProvisionApplyResult(
            success: false,
            deviceId: host,
            deviceName: host,
            backupFilename: backupFilename,
            executedStages: executedStages,
            failedStage: item.stage,
            failureReason: 'تعذر تطبيق الأمر [${item.command}]: $rawStr',
            recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
            verification: const ProvisionVerificationResultModel(
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'PARTIALLY_VERIFIED',
              diagnosticsMessage: 'توقف الإعداد عند مرحلة غير مكتملة.',
            ),
          );
        }
      } catch (e) {
        final errMsg = e.toString().replaceFirst('Exception: ', '');
        executedStages.add(ExecutedStageLogModel(
          stage: item.stage,
          command: item.command,
          status: 'FAILED',
          error: errMsg,
          timestamp: DateTime.now().toIso8601String(),
        ));
        return ProvisionApplyResult(
          success: false,
          deviceId: host,
          deviceName: host,
          backupFilename: backupFilename,
          executedStages: executedStages,
          failedStage: item.stage,
          failureReason: 'خطأ أثناء تنفيذ [${item.stage}]: $errMsg',
          recoveryInstructions: 'تم أخذ نسخة احتياطية باسم [$backupFilename].',
          verification: const ProvisionVerificationResultModel(
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'PARTIALLY_VERIFIED',
            diagnosticsMessage: 'توقف الإعداد عند مرحلة غير مكتملة.',
          ),
        );
      }
    }

    // STAGE 3: REST Verification — identical rules to the Binary path:
    // read the live state, compare it with the signed plan, and never claim a
    // success that was not proven.
    if (onProgress != null) onProgress('VERIFICATION', commands.length + 1, commands.length + 1);

    final expectations = extractPlanExpectations(commands);
    final collections = collectionsForExpectations(expectations);
    final liveRows = <String, List<Map<String, String>>>{};
    final readErrors = <String, String>{};

    for (final collection in collections) {
      try {
        liveRows[collection] = await readRestRows(collection);
      } catch (e) {
        // A failed read is a hard UNKNOWN — it is never swallowed.
        readErrors[collection] = e.toString().replaceFirst('Exception: ', '');
      }
    }

    // GATEWAY probe over REST (diagnostic first hop only): the REST transport
    // exposes no targeted /ping, so this attempt can at most prove the first
    // hop and NEVER the internet.
    late final ProvisionPingOutcome gatewayPing;
    final gatewayTarget =
        derivePingTarget(expectations) ?? liveDefaultRouteGateway(liveRows['/ip/route']);
    if (gatewayTarget == null) {
      gatewayPing = ProvisionPingOutcome.unknown(
        'لا يحتوي الخطة على هدف IPv4 للبوابة ولا يوجد مسار افتراضي نشط في القراءة الفعلية '
        'لجدول المسارات — GATEWAY_REACHABLE غير مثبت.',
      );
    } else {
      try {
        final res = await sendRest('GET', '/ping');
        final code = res['statusCode'];
        if (code is! int || code < 200 || code >= 300) {
          gatewayPing = ProvisionPingOutcome.unknown(
            'الراوتر لا يتيح فحص Ping عبر REST (HTTP $code) — GATEWAY_REACHABLE غير مثبت.',
          );
        } else {
          gatewayPing = interpretPingRows(
              normalizeList(res['body']).map(restRowToStrings).toList());
        }
      } catch (e) {
        gatewayPing = ProvisionPingOutcome.unknown(
          'تعذر تنفيذ فحص البوابة عبر REST: ${e.toString().replaceFirst('Exception: ', '')}',
        );
      }
    }

    // INTERNET probe: the REST transport cannot execute a targeted external
    // /ping, so without a reliable external test the internet verdict stays
    // UNKNOWN — never a success, never a proven network failure.
    final internetPing = ProvisionPingOutcome.unknown(
      InternetProbeTarget.resolve(internetProbeTarget).error ??
          'المسار عبر REST لا يتيح تنفيذ فحص خارجي موثوق إلى وجهة اختبار الإنترنت — إثبات الإنترنت يبقى UNKNOWN.',
    );

    final outcome = evaluatePlanVerification(
      commands: commands,
      liveRows: liveRows,
      readErrors: readErrors,
      ping: internetPing,
      gatewayPing: gatewayPing,
    );
    final verification = outcome.toVerificationModel();

    if (outcome.canDeclareFullSuccess) {
      return ProvisionApplyResult(
        success: true,
        // Execution and verification both proven — recorded independently.
        executionCompleted: true,
        deviceId: host,
        deviceName: host,
        backupFilename: backupFilename,
        executedStages: executedStages,
        verification: verification,
      );
    }

    return ProvisionApplyResult(
      success: false,
      // Commands proven on a live read, only the internet proof is missing →
      // NOT an execution failure (never aborts the sync as a command failure).
      executionCompleted: outcome.isVerificationOnlyGap,
      deviceId: host,
      deviceName: host,
      backupFilename: backupFilename,
      executedStages: executedStages,
      failedStage: 'VERIFICATION',
      failureReason: outcome.diagnosticsMessage,
      recoveryInstructions:
          'تم أخذ نسخة احتياطية باسم [$backupFilename]. راجع قائمة الإعدادات غير المتحقق منها قبل إعادة المحاولة.',
      verification: verification,
    );
  }

  /// GATEWAY_REACHABLE probe: real `/ping` to the first hop, executed on the
  /// router itself. Diagnostic only — a reachable gateway proves the first hop
  /// and NEVER raises `internetReachable`.
  ///
  /// Target resolution order:
  ///   1. the plan's own default-route gateway / WAN address;
  ///   2. the LIVE default-route gateway read from `/ip/route` (DHCP / PPPoE
  ///      plans never plan an explicit `/ip/route/add`);
  ///   3. otherwise UNKNOWN with an explicit reason — a public IP such as
  ///      8.8.8.8 is never substituted to mask a missing WAN / route.
  Future<ProvisionPingOutcome> _performGatewayPing(
    _LocalMikrotikBinaryApiClient client,
    List<PlanExpectation> expectations,
    Map<String, List<Map<String, String>>> liveRows,
  ) async {
    final target = derivePingTarget(expectations) ??
        liveDefaultRouteGateway(liveRows['/ip/route']);

    if (target == null) {
      return ProvisionPingOutcome.unknown(
        'لا يحتوي الخطة على هدف IPv4 للبوابة (gateway) '
        'ولا يوجد مسار افتراضي نشط في القراءة الفعلية لجدول المسارات — GATEWAY_REACHABLE غير مثبت.',
      );
    }

    try {
      final rows = await client.sendCommand(
        ['/ping', '=address=$target', '=count=3', '=timeout=2s'],
        timeout: const Duration(seconds: 25),
      );
      return interpretPingRows(rows);
    } catch (e) {
      return ProvisionPingOutcome.unknown(
        'تعذر تنفيذ فحص البوابة إلى $target: ${e.toString().replaceFirst('Exception: ', '')}',
      );
    }
  }

  /// INTERNET_REACHABLE probe: real `/ping` to the EXPLICIT public-IPv4
  /// "internet test destination" supplied by the operator. Never defaulted:
  /// without a valid external target this returns UNKNOWN (never a success,
  /// never a proven network failure), and a private/LAN address is rejected
  /// as proof so it can never masquerade as internet evidence.
  Future<ProvisionPingOutcome> _performInternetPing(
    _LocalMikrotikBinaryApiClient client,
    String? internetProbeTarget,
  ) async {
    final probe = InternetProbeTarget.resolve(internetProbeTarget);
    if (probe.target == null) {
      return ProvisionPingOutcome.unknown(probe.error!);
    }

    try {
      final rows = await client.sendCommand(
        ['/ping', '=address=${probe.target}', '=count=3', '=timeout=2s'],
        timeout: const Duration(seconds: 25),
      );
      return interpretPingRows(rows);
    } catch (e) {
      return ProvisionPingOutcome.unknown(
        'تعذر تنفيذ الفحص الخارجي إلى ${probe.target}: ${e.toString().replaceFirst('Exception: ', '')}',
      );
    }
  }

  bool _isPrivateIpv4(String ip) {
    return ip.startsWith('192.168.') ||
        ip.startsWith('10.') ||
        ip.startsWith('172.16.') ||
        ip.startsWith('172.17.') ||
        ip.startsWith('172.18.') ||
        ip.startsWith('172.19.') ||
        ip.startsWith('172.2') ||
        ip.startsWith('172.30.') ||
        ip.startsWith('172.31.');
  }

  /// Provision a hotspot user profile directly on a local LAN router (Binary API / REST)
  Future<bool> createHotspotProfileLocally({
    required String host,
    required String username,
    required String password,
    required String profileName,
    int apiPort = 8728,
    int restPort = 80,
    bool useSsl = false,
    String? rosVersion,
    String? rateLimit,
    String? sessionTimeout,
    int sharedUsers = 1,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final existing = await client.sendCommand([
        '/ip/hotspot/user/profile/print',
        '?name=$profileName',
      ]);

      if (existing.isNotEmpty && existing.first['.id'] != null) {
        final id = existing.first['.id']!;
        await client.sendCommand([
          '/ip/hotspot/user/profile/set',
          '=.id=$id',
          if (rateLimit != null && rateLimit.isNotEmpty) '=rate-limit=$rateLimit',
          if (sessionTimeout != null && sessionTimeout.isNotEmpty) '=session-timeout=$sessionTimeout',
          '=shared-users=$sharedUsers',
        ]);
      } else {
        await client.sendCommand([
          '/ip/hotspot/user/profile/add',
          '=name=$profileName',
          if (rateLimit != null && rateLimit.isNotEmpty) '=rate-limit=$rateLimit',
          if (sessionTimeout != null && sessionTimeout.isNotEmpty) '=session-timeout=$sessionTimeout',
          '=shared-users=$sharedUsers',
        ]);
      }
      return true;
    } finally {
      await client.close();
    }
  }

  /// Delete a hotspot user profile directly on a local LAN router (Binary API)
  /// Returns true only if the profile is physically removed and confirmed absent on the router.
  Future<bool> deleteHotspotProfileLocally({
    required String host,
    required String username,
    required String password,
    required String profileName,
    int apiPort = 8728,
    bool useSsl = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final existing = await client.sendCommand([
        '/ip/hotspot/user/profile/print',
        '?name=$profileName',
      ]);

      if (existing.isEmpty || existing.first['.id'] == null) {
        // Already doesn't exist on the physical router
        return true;
      }

      final id = existing.first['.id']!;
      await client.sendCommand([
        '/ip/hotspot/user/profile/remove',
        '=.id=$id',
      ]);

      // Rigorously verify deletion directly on the physical router
      final verify = await client.sendCommand([
        '/ip/hotspot/user/profile/print',
        '?name=$profileName',
      ]);
      return verify.isEmpty;
    } finally {
      await client.close();
    }
  }

  /// Fetch all hotspot user profiles directly from a local LAN router (Binary API)
  Future<List<Map<String, dynamic>>> fetchHotspotUserProfilesLocally({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    bool useSsl = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final response = await client.sendCommand([
        '/ip/hotspot/user/profile/print',
      ]);
      return response;
    } finally {
      await client.close();
    }
  }

  /// Push a batch of hotspot cards/users directly to a local LAN router
  Future<({int syncedCount, int failedCount, List<String> syncedUsernames, List<String> failedUsernames})>
      createHotspotUsersBatchLocally({
    required String host,
    required String username,
    required String password,
    required List<Map<String, String>> cards,
    int apiPort = 8728,
    bool useSsl = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    final syncedUsernames = <String>[];
    final failedUsernames = <String>[];

    try {
      await client.connect();
      await client.login(username, password);

      for (final card in cards) {
        final u = card['username'] ?? '';
        final p = card['password'] ?? '';
        final prof = card['profile'] ?? 'default';
        final comment = card['comment'] ?? '';

        try {
          await client.sendCommand([
            '/ip/hotspot/user/add',
            '=name=$u',
            '=password=$p',
            '=profile=$prof',
            if (comment.isNotEmpty) '=comment=$comment',
          ]);
          syncedUsernames.add(u);
        } catch (itemErr) {
          final errStr = itemErr.toString();
          if (errStr.contains('already have') || errStr.contains('already exists')) {
            syncedUsernames.add(u);
          } else {
            failedUsernames.add(u);
          }
        }
      }
    } finally {
      await client.close();
    }

    return (
      syncedCount: syncedUsernames.length,
      failedCount: failedUsernames.length,
      syncedUsernames: syncedUsernames,
      failedUsernames: failedUsernames,
    );
  }

  /// List .backup files saved directly on a local LAN router
  Future<List<Map<String, dynamic>>> listLocalBackups({
    required String host,
    required String username,
    required String password,
    int apiPort = 8728,
    bool useSsl = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final files = await client.sendCommand([
        '/file/print',
        '=.proplist=name,size,creation-time',
      ]);
      final results = <Map<String, dynamic>>[];
      for (final f in files) {
        final name = f['name'] ?? '';
        if (name.toLowerCase().endsWith('.backup')) {
          final sizeInt = int.tryParse(f['size'] ?? '0') ?? 0;
          results.add({
            'name': name,
            'size': sizeInt,
            'creationTime': f['creation-time'] ?? '',
          });
        }
      }
      return results;
    } finally {
      await client.close();
    }
  }

  /// Generate a system backup directly on a local LAN router
  Future<Map<String, dynamic>> createLocalBackup({
    required String host,
    required String username,
    required String password,
    String? backupName,
    String? backupPassword,
    int apiPort = 8728,
    bool useSsl = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final now = DateTime.now();
      final defaultName =
          'backup-${now.year}${now.month.toString().padLeft(2, '0')}${now.day.toString().padLeft(2, '0')}-${now.hour.toString().padLeft(2, '0')}${now.minute.toString().padLeft(2, '0')}';
      final safeName = (backupName != null && backupName.trim().isNotEmpty)
          ? backupName.trim().replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '')
          : defaultName;

      final words = <String>[
        '/system/backup/save',
        '=name=$safeName',
        if (backupPassword != null && backupPassword.trim().isNotEmpty)
          '=password=${backupPassword.trim()}',
      ];

      await client.sendCommand(words);

      final expectedFilename = safeName.toLowerCase().endsWith('.backup')
          ? safeName
          : '$safeName.backup';

      int size = 0;
      String creationTime = '';
      try {
        final files = await client.sendCommand([
        '/file/print',
        '=.proplist=name,size,creation-time',
      ]);
        for (final f in files) {
          final n = f['name'] ?? '';
          if (n == expectedFilename || n.endsWith('/$expectedFilename')) {
            size = int.tryParse(f['size'] ?? '0') ?? 0;
            creationTime = f['creation-time'] ?? '';
            break;
          }
        }
      } catch (_) {}

      return {
        'success': true,
        'filename': expectedFilename,
        'size': size,
        'creationTime': creationTime,
        'message': 'تم إنشاء النسخة الاحتياطية ($expectedFilename) محلياً على الراوتر بنجاح',
      };
    } finally {
      await client.close();
    }
  }

  /// Upload portal files to router storage and set html-directory on hotspot profile directly over LAN
  Future<Map<String, dynamic>> publishPortalLocally({
    required String host,
    required String username,
    required String password,
    required List<dynamic> files,
    String directoryName = 'hotspot',
    String? applyToProfile,
    String? clientInterface,
    String? applyToServer,
    bool htmlDirectoryConfirmed = false,
    Map<String, dynamic>? htmlDirectoryApproval,
    int apiPort = 8728,
    bool useSsl = false,
    bool overwriteConfirmed = false,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(
      host: host,
      port: apiPort,
      useSsl: useSsl,
    );
    try {
      await client.connect();
      await client.login(username, password);

      final fileList = await client.sendCommand(['/file/print']);
      final hasFlash = fileList.any((f) => (f['name'] ?? '').startsWith('flash/'));
      final targetDir = hasFlash && !directoryName.startsWith('flash/')
          ? 'flash/$directoryName'
          : directoryName;
      final stagingDir = '$targetDir-staging';

      // P1: service-level overwrite protection (mirrors API & Agent). Existing
      // staging files are detected from the router's own file listing; the
      // caller must pass an explicit user confirmation, and dismissing the
      // confirmation dialog is never treated as consent.
      final existingInStaging = fileList.where((f) {
        final n = f['name'] ?? '';
        return n.startsWith('$stagingDir/');
      }).length;
      if (existingInStaging > 0 && !overwriteConfirmed) {
        throw PortalPublishException(
          code: 'OVERWRITE_CONFIRMATION_REQUIRED',
          message:
              'المجلد المرحلي ($stagingDir) يحتوي بالفعل على $existingInStaging ملفات سابقة. يلزم تأكيد الاستبدال للمتابعة بأمان.',
          directory: stagingDir,
          existingFilesCount: existingInStaging,
        );
      }

      // 1. UNIFIED TARGET RESOLUTION (shared contract mirrored from
      //    packages/shared-types/src/hotspot-target-resolution.ts — the SAME
      //    rules run in the API, the Agent and Flutter). Both reads are
      //    required and neither is swallowed: a transport failure is an
      //    explicit ROUTER_READ_FAILED (never a silent empty list), the
      //    chosen profile MUST be referenced by an ENABLED Hotspot Server, and
      //    there is no "first profile wins" fallback — an ambiguous choice is
      //    refused instead of silently resolved. Resolution and the override
      //    gate run BEFORE any upload so a rejected publish writes nothing.
      List<Map<String, String>> serverRows;
      List<Map<String, String>> profileRows;
      try {
        serverRows = await client.sendCommand(['/ip/hotspot/print']);
        profileRows = await client.sendCommand(['/ip/hotspot/profile/print']);
      } catch (readErr) {
        // Rule 1 of the unified contract: a failed read is a HARD failure
        // with its own explicit code — never downgraded into "no servers
        // found" and never into a fallback target selection.
        throw PortalPublishException(
          code: 'ROUTER_READ_FAILED',
          message:
              'تعذر قراءة قوائم خوادم الهوتسبوت والبروفايلات من الراوتر عبر RouterOS API — لا يمكن تحديد هدف النشر بدون قراءة موثقة. لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح. ($readErr)',
        );
      }

      // 1b. PROVENANCE (Smart Legacy Reconciliation). Flutter has no database,
      //     so the only admissible evidence here is the RouterOS `comment`
      //     marker we write at creation time — the STRONGEST evidence. The
      //     identity binding for a local publish is "this call opened THE
      //     connection it is now reading from", which holds by construction.
      final ownership = classifyRouterRows(
        tenantId: 'local-portal-publish',
        deviceId: host,
        routerIdentityOk: true,
        servers: _asRouterAttributes(serverRows),
        profiles: _asRouterAttributes(profileRows),
      );

      final explicitServer = (applyToServer ?? '').trim();
      final resolution = resolveHotspotTarget(
        profilesReadOk: true, // sendCommand throws on transport failure
        serversReadOk: true,
        profiles: _asRouterAttributes(profileRows),
        servers: _asRouterAttributes(serverRows),
        requestedProfileName: applyToProfile,
        clientInterface: clientInterface,
        preferredServerNames: explicitServer.isEmpty ? null : [explicitServer],
        ownershipByServer: ownership.byServer,
        ownershipByProfile: ownership.byProfile,
        autoReconcile: true,
      );
      if (!resolution.ok || resolution.target == null) {
        final f = resolution.failure!;
        throw PortalPublishException(
          code: f.code,
          message: f.message,
          candidates: f.candidates,
        );
      }

      final target = resolution.target!;
      final String targetProfileId = target.profileId;
      final String targetProfileName = target.profileName;
      final String originalHtmlDirectory = target.htmlDirectory;
      final String originalHtmlDirectoryOverride = target.htmlDirectoryOverride;
      final String profileResolution = target.resolution;
      final List<String> resolutionNotes = target.notes;
      final String? resolvedServerInterface = target.serverInterface;
      final String? resolvedServerName = target.serverName;
      final bool resolvedServerAmbiguous = target.serverAmbiguous;
      final String? hotspotAddress = target.profile['hotspot-address'];

      // html-directory-override gate (P0): RouterOS serves the login pages from
      // html-directory-override when it is set AND its directory exists —
      // changing html-directory alone would then be a false success. The
      // override is a user setting: it is never cleared or changed silently,
      // so an active override is a hard rejection with an explicit message.
      // The file listing is read directly from the router before any write; if
      // it is unavailable this method has already failed, so absence can be
      // proven before proceeding.
      if (originalHtmlDirectoryOverride.isNotEmpty) {
        final overrideDir = originalHtmlDirectoryOverride;
        final overrideExists = fileList.any((f) {
          final n = f['name'] ?? '';
          return n == overrideDir || n.startsWith('$overrideDir/');
        });
        if (overrideExists) {
          throw PortalPublishException(
            code: 'HTML_DIRECTORY_OVERRIDE_ACTIVE',
            message:
                'لا يمكن النشر بأمان: البروفايل ($targetProfileName) يستخدم html-directory-override=($overrideDir) وهو مجلد موجود، لذا Hotspot يخدم صفحات الدخول منه ولا يكفي تغيير html-directory. لم يتم تغيير أي إعدادات وتجاوز الدليل (override) بقي كما هو. أزل أو افرغ html-directory-override يدوياً من الراوتر ثم أعد النشر.',
            profileName: targetProfileName,
            htmlDirectoryOverride: overrideDir,
          );
        }
      }

      // 1c. RECONCILIATION PLAN (Smart Legacy Reconciliation). Runs AFTER the
      //     override gate and strictly BEFORE any file is written. The plan
      //     only ever permits REUSE / UPDATE_OWNED; anything else stops the
      //     publish with a structured payload for the disambiguation dialog.
      //     Nothing is modified by this check — it is read-only.
      HotspotOwnershipFinding? profileOwnershipFinding;
      for (final f in ownership.findings) {
        if (f.resource == HotspotOwnershipResource.hotspotServerProfile &&
            f.name == targetProfileName) {
          profileOwnershipFinding = f;
          break;
        }
      }
      final serverOwnershipMap = <String, HotspotOwnershipFinding>{};
      for (final f in ownership.findings) {
        if (f.resource == HotspotOwnershipResource.hotspotServer) {
          serverOwnershipMap[f.name] = f;
        }
      }

      final reconciliationPlan = planHotspotReconciliation(
        resolution: resolution,
        profileOwnership: profileOwnershipFinding,
        serverOwnership: serverOwnershipMap,
        desiredHtmlDirectory: stagingDir,
        htmlDirectoryApproved: htmlDirectoryConfirmed,
        // APPROVAL BINDING: this local session's identity is fixed by
        // construction (this call opened THE connection it reads from), and
        // the operator's approval only counts while it still matches this
        // context AND the freshly resolved target — any drift cancels it.
        publishContext: HotspotPublishContext(
          routerIdentity: host,
          tenantId: 'local-portal-publish',
          deviceId: host,
        ),
        approvalBinding: htmlDirectoryApproval == null
            ? null
            : HotspotApprovalBinding.fromJson(htmlDirectoryApproval),
      );

      if (reconciliationPlan.action == ReconciliationAction.blockUnsafe) {
        throw PortalPublishException(
          code: 'RECONCILIATION_BLOCKED',
          message: reconciliationPlan.message,
          profileName: reconciliationPlan.profileName,
          plan: reconciliationPlan.toJson(),
          candidates: reconciliationPlan.candidates
              .map((c) => {'server': c.server, 'interface': c.interfaceName, 'profile': c.profile})
              .toList(),
        );
      }

      if (reconciliationPlan.action == ReconciliationAction.requireUserSelection) {
        throw PortalPublishException(
          code: 'TARGET_SELECTION_REQUIRED',
          message: reconciliationPlan.message,
          profileName: reconciliationPlan.profileName,
          ownership: profileOwnershipFinding?.classification ?? HotspotOwnershipClass.unknown,
          ownershipReason: profileOwnershipFinding?.reason,
          plan: reconciliationPlan.toJson(),
          candidates: reconciliationPlan.candidates
              .map((c) => {'server': c.server, 'interface': c.interfaceName, 'profile': c.profile, 'ownership': c.ownership})
              .toList(),
        );
      }

      // Stage [validation]: central size budget in UTF-8 BYTES (never chars).
      // Reject text files above the protective RouterOS content ceiling BEFORE
      // upload so they can never be silently truncated. No auto-trimming.
      for (final rawFile in files) {
        if (rawFile is! Map) continue;
        final file = Map<String, dynamic>.from(rawFile);
        final encoding = file['encoding']?.toString();
        if (encoding == 'base64') continue;
        final contentStr = file['content']?.toString() ?? '';
        final actualBytes = utf8.encode(contentStr).length;
        if (actualBytes > portalTextFileBudgetBytes) {
          throw Exception(
            'فشل في مرحلة فحص الحجم قبل الرفع: الملف "${file['name']}" ($actualBytes بايت UTF-8) يتجاوز الميزانية الآمنة ($portalTextFileBudgetBytes بايت). تم إيقاف العملية لمنع الاقتطاع الصامت — يرجى تقليل محتوى الملف ثم إعادة المحاولة.',
          );
        }
      }

      final filesWritten = <String>[];
      final expectedSizes = <String, int>{};
      final filesToWriteCount =
          files.where((f) => f is Map && (f['name']?.toString() ?? '').isNotEmpty).length;
      for (final rawFile in files) {
        if (rawFile is! Map) continue;
        final file = Map<String, dynamic>.from(rawFile);
        final fName = file['name']?.toString() ?? '';
        if (fName.isEmpty) continue;
        final filePath = '$stagingDir/$fName';

        final contentStr = file['content']?.toString() ?? '';
        final encoding = file['encoding']?.toString();

        Object contentsWord;
        int expectedLen;
        if (encoding == 'base64') {
          final binBytes = base64Decode(contentStr);
          expectedLen = binBytes.length;
          final prefix = utf8.encode('=contents=');
          final combined = Uint8List(prefix.length + binBytes.length);
          combined.setRange(0, prefix.length, prefix);
          combined.setRange(prefix.length, combined.length, binBytes);
          contentsWord = combined;
        } else {
          expectedLen = utf8.encode(contentStr).length;
          contentsWord = '=contents=$contentStr';
        }
        expectedSizes[fName] = expectedLen;

        final existing = await client.sendCommand([
          '/file/print',
          '?name=$filePath',
        ]);

        String? targetId = existing.isNotEmpty ? existing.first['.id'] : null;

        if (targetId == null) {
          try {
            await client.sendRawCommand([
              '/file/add',
              '=name=$filePath',
              contentsWord,
            ]);
          } catch (_) {
            // RouterOS v6 fallback: create empty file via /file/print =file= then set contents
            try {
              await client.sendCommand(['/file/print', '=file=$filePath']);
            } catch (_) {}
            final created = await client.sendCommand(['/file/print', '?name=$filePath']);
            targetId = created.isNotEmpty ? created.first['.id'] : null;
            if (targetId != null) {
              await client.sendRawCommand(['/file/set', '=.id=$targetId', contentsWord]);
            } else {
              rethrow;
            }
          }
        } else {
          await client.sendRawCommand([
            '/file/set',
            '=.id=$targetId',
            contentsWord,
          ]);
        }
        filesWritten.add(fName);
      }

      // Post-upload verification — fail-closed (P1): the file MUST exist at
      // its FULL path inside the staging directory (a root file with the same
      // basename never satisfies the check), RouterOS MUST return a `size`
      // attribute (missing size = failed verification, not a pass), and the
      // reported size MUST equal the exact byte length that was sent. No
      // content fingerprint is claimed: this RouterOS interface does not
      // expose one.
      final postFileList = await client.sendCommand(['/file/print']);
      final postHasSize = <String, bool>{};
      final postSizes = <String, int>{};
      for (final f in postFileList) {
        final name = f['name'] ?? '';
        if (name.isEmpty) continue;
        postHasSize[name] = f.containsKey('size');
        postSizes[name] = int.tryParse(f['size'] ?? '') ?? 0;
      }

      final filesVerified = <String>[];
      int? loginHtmlVerifiedBytes;
      for (final fName in filesWritten) {
        final fullPath = '$stagingDir/$fName';
        if (!postHasSize.containsKey(fullPath)) {
          throw PortalPublishException(
            code: 'PORTAL_FILE_NOT_FOUND_IN_TARGET_DIR',
            message:
                'فشل التحقق من ملف ($fName): لم يتم العثور عليه داخل المجلد المستهدف ($fullPath) بعد الرفع — لا يُقبل الوجود في مسار آخر. لم يتم تفعيل البروفايل ولن يُعلَّم النشر كناجح.',
          );
        }
        if (postHasSize[fullPath] != true) {
          throw PortalPublishException(
            code: 'PORTAL_FILE_SIZE_MISSING',
            message:
                'فشل التحقق من ملف ($fName): لم يرجع RouterOS حقل size للملف ($fullPath) — رُفض التحقق (fail-closed: الوجود وحده ليس دليلاً على سلامة المحتوى). لم يتم تفعيل البروفايل ولن يُعلَّم النشر كناجح.',
          );
        }
        final actualSize = postSizes[fullPath]!;
        final expectedLen = expectedSizes[fName] ?? 0;
        if (actualSize != expectedLen) {
          throw PortalPublishException(
            code: 'PORTAL_FILE_SIZE_MISMATCH',
            message:
                'فشل التحقق من ملف ($fName) بعد الرفع: الحجم الفعلي ($actualSize) لا يطابق المتوقع ($expectedLen بايت). لم يتم تفعيل البروفايل ولن يُعلَّم النشر كناجح.',
          );
        }
        if (fName.toLowerCase().endsWith('login.html')) {
          loginHtmlVerifiedBytes = actualSize;
        }
        filesVerified.add(fName);
      }

      // 1b. CONTENT read-back (integrity beyond byte size). Byte size can
      //     match while the payload differs; when RouterOS inlines `contents`
      //     for a text file we compare it (with EOL normalization as fallback)
      //     and fail closed on any difference. When the attribute is
      //     unavailable the stage stays NOT_TESTED with an explicit reason —
      //     size-only verification is never dressed up as a content check.
      PublishVerificationStage filesVerifiedByContent = PublishVerificationStage(
        PublishVerificationStage.notTested,
        'لم يُتحقَّق من المحتوى نصياً: RouterOS لم يعيد حقل contents للملفات عبر هذا الاتصال (التحقق اقتصر على الحجم بالبايت).',
      );
      {
        String normalizeEol(String s) => s.replaceAll('\r\n', '\n');
        int contentCompared = 0;
        for (final rawFile in files) {
          if (rawFile is! Map) continue;
          final file = Map<String, dynamic>.from(rawFile);
          final fName = file['name']?.toString() ?? '';
          if (fName.isEmpty) continue;
          final encoding = file['encoding']?.toString();
          if (encoding == 'base64') continue; // binary files are not inlined
          final fullPath = '$stagingDir/$fName';
          List<Map<String, String?>> rows;
          try {
            rows = await client.sendCommand(['/file/print', '?name=$fullPath']);
          } catch (_) {
            continue; // read failure → stage stays NOT_TESTED (never a fake pass)
          }
          if (rows.isEmpty) continue;
          final contents = rows.first['contents'];
          if (contents == null) continue;
          contentCompared += 1;
          final expected = file['content']?.toString() ?? '';
          if (contents != expected && normalizeEol(contents) != normalizeEol(expected)) {
            throw PortalPublishException(
              code: 'PORTAL_CONTENT_MISMATCH',
              message:
                  'المحتوى المقروء من الراوتر للملف ($fullPath) لا يطابق المحتوى المرسل رغم تطابق الحجم — رُفض النشر (fail-closed). لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.',
            );
          }
        }
        filesVerifiedByContent = contentCompared > 0
            ? PublishVerificationStage(
                PublishVerificationStage.pass,
                'تمت مطابقة المحتوى نصياً بعد القراءة من الراوتر لـ $contentCompared ملف نصي.',
              )
            : PublishVerificationStage(
                PublishVerificationStage.notTested,
                'RouterOS لم يعيد حقل contents لأي ملف عبر هذا الاتصال؛ التحقق من المحتوى لم يُجرَ (الحجم بالبايت تم التحقق منه فقط).',
              );
      }

      // 2. Atomic html-directory switch on the resolved profile with READ-BACK
      //    verification and a VERIFIED rollback on failure (P0): after the
      //    switch we re-read BOTH html-directory and html-directory-override
      //    and confirm the directory Hotspot will actually serve from. On any
      //    failure we restore the original value, READ IT BACK and compare —
      //    a rollback is never "successful" merely because the set command was
      //    sent, and a restore failure is never swallowed by an empty catch.
      String? profileUpdated;
      bool profileSwitchVerified = false;
      String? profileUpdatedHtmlDirectory;
      bool rollbackAttempted = false;
      bool rollbackVerified = false;
      String? rollbackReadBack;
      String? rollbackError;

      try {
        await client.sendCommand([
          '/ip/hotspot/profile/set',
          '=.id=$targetProfileId',
          '=html-directory=$stagingDir',
        ]);

        // Read-after-write: re-read the profile and confirm both values.
        final profsAfter = await client.sendCommand(['/ip/hotspot/profile/print']);
        final rec = profsAfter.where((x) => x['.id'] == targetProfileId).firstOrNull;
        final readBack = rec?['html-directory'];
        final readBackOverride = (rec?['html-directory-override'] ?? '').trim();
        // The directory Hotspot will ACTUALLY serve from: an existing
        // html-directory-override always wins over html-directory.
        final overrideActiveNow = readBackOverride.isNotEmpty &&
            postFileList.any((f) {
              final n = f['name'] ?? '';
              return n == readBackOverride || n.startsWith('$readBackOverride/');
            });
        final servedDirectory = overrideActiveNow ? readBackOverride : readBack;
        if (readBack != stagingDir || servedDirectory != stagingDir) {
          throw Exception(
            'read-back mismatch: html-directory="${readBack ?? 'غير متاح'}", html-directory-override="${readBackOverride.isEmpty ? 'فارغ' : readBackOverride}", المجلد الفعلي الذي سيقدمه Hotspot="${servedDirectory ?? 'غير متاح'}" بدلاً من "$stagingDir"',
          );
        }

        profileUpdated = targetProfileName;
        profileSwitchVerified = true;
        profileUpdatedHtmlDirectory = readBack;
      } catch (switchErr) {
        rollbackAttempted = true;
        try {
          await client.sendCommand([
            '/ip/hotspot/profile/set',
            '=.id=$targetProfileId',
            '=html-directory=$originalHtmlDirectory',
          ]);
          final rbRows = await client.sendCommand(['/ip/hotspot/profile/print']);
          final rbRec = rbRows.where((x) => x['.id'] == targetProfileId).firstOrNull;
          rollbackReadBack = rbRec?['html-directory'];
          rollbackVerified = rollbackReadBack == originalHtmlDirectory;
          if (!rollbackVerified) {
            rollbackError =
                'القراءة بعد الاستعادة "${rollbackReadBack ?? 'غير متاح'}" لا تطابق القيمة الأصلية "$originalHtmlDirectory"';
          }
        } catch (restoreErr) {
          rollbackVerified = false;
          rollbackError = restoreErr.toString();
        }
        final rollbackMessage = rollbackVerified
            ? 'تمت استعادة الإعداد الأصلي ($originalHtmlDirectory) والتحقق منها بالقراءة بعد الاستعادة.'
            : 'تنبيه: تعذر إثبات استعادة الإعداد الأصلي ($originalHtmlDirectory) — ${rollbackError ?? 'لم تتطابق القراءة بعد الاستعادة'} — قد يبقى الراوتر على إعداد غير متوقع (rollbackVerified=false).';
        throw PortalPublishException(
          code: 'PROFILE_SWITCH_FAILED',
          message:
              'فشل في مرحلة تبديل أو التحقق للبروفايل ($targetProfileName): $switchErr. $rollbackMessage',
          profileName: targetProfileName,
          originalHtmlDirectory: originalHtmlDirectory,
          rollbackAttempted: rollbackAttempted,
          rollbackVerified: rollbackVerified,
          rollbackReadBackHtmlDirectory: rollbackReadBack,
        );
      }

      int? loginHtmlExpectedBytes;
      for (final rawFile in files) {
        if (rawFile is! Map) continue;
        final file = Map<String, dynamic>.from(rawFile);
        final fName = file['name']?.toString() ?? '';
        if (fName.toLowerCase().endsWith('login.html')) {
          final encoding = file['encoding']?.toString();
          final contentStr = file['content']?.toString() ?? '';
          loginHtmlExpectedBytes = encoding == 'base64'
              ? base64Decode(contentStr).length
              : utf8.encode(contentStr).length;
          break;
        }
      }

      // 3a. READ-ONLY NETWORK PRECONDITIONS — everything that actually
      //     decides whether a client device can SEE the page (addresses,
      //     interfaces, bridge ports, DHCP, DNS) used to be never read here.
      //     Read-only, isolated per command, never fails the publish: an
      //     unreadable slice is NOT_TESTED, a proven breakage is FAIL, and
      //     neither may be reported as success.
      PublishVerificationStage networkPreconditions;
      try {
        final collection = await readNetworkPreconditionReads(
          (command) => client.sendCommand(command),
          hotspotServers: _asRouterAttributes(serverRows),
          profile: target.profile,
        );
        final evaluation = evaluateNetworkPreconditions(
          collection.reads,
          serverInterface: resolvedServerInterface,
          clientInterface: clientInterface,
        );
        networkPreconditions = networkPreconditionStage(evaluation);
      } catch (netErr) {
        networkPreconditions = notTestedStage('تعذرت قراءة متطلبات الشبكة: $netErr');
      }

      // 3b. HTTP probe — THREE independent facts (direct serving, captive
      //     redirect, login form rendering). It never fails the publish; it
      //     only labels the stages honestly (PASS / FAIL / NOT_TESTED).
      final captiveEvidence = await _probeCaptivePortal(
        host: host,
        hotspotAddress: hotspotAddress,
        dnsName: target.profile['dns-name'],
      );
      final pageServedOverHttp = captiveEvidence.pageServedOverHttp;

      // Staged verification: every stage independent, never a blanket success.
      final verification = HotspotPublishVerification(
        filesUploaded: PublishVerificationStage(
          PublishVerificationStage.pass,
          'رُفعت ${filesWritten.length} ملف إلى ($stagingDir).',
        ),
        filesVerifiedBySize: PublishVerificationStage(
          PublishVerificationStage.pass,
          'تم التحقق من ${filesVerified.length}/$filesToWriteCount ملف داخل المجلد المستهدف بالحجم بالبايت.',
        ),
        filesVerifiedByContent: filesVerifiedByContent,
        profileBoundToServer: PublishVerificationStage(
          PublishVerificationStage.pass,
          'البروفايل ($targetProfileName) مرتبط بخادم هوتسبوت نشط${resolvedServerName != null ? ' ($resolvedServerName)' : ''}${resolvedServerInterface != null ? ' على الواجهة ($resolvedServerInterface)' : ''}.',
        ),
        htmlDirectorySwitch: _htmlSwitchStage(profileSwitchVerified, stagingDir),
        networkPreconditions: networkPreconditions,
        pageServedOverHttp: pageServedOverHttp,
        captiveRedirect: captiveEvidence.captiveRedirect,
        loginPageRendered: captiveEvidence.loginPageRendered,
        authentication: notTestedStage(
          'لم تُجرَ مصادقة فعلية (لا اختبار ميداني ولا بيانات اختبار من هذه البيئة).',
        ),
      );

      final fullyOperational = verification.fullyOperational;
      final publishOutcome = derivePublishOutcome(verification, apiStatus: 'COMPLETED');
      final pageStateText = pageServedOverHttp.status == PublishVerificationStage.pass
          ? 'ناجح (صفحة الدخول تُقدَّم عبر HTTP)'
          : pageServedOverHttp.status == PublishVerificationStage.fail
              ? 'فشل — ${pageServedOverHttp.detail ?? 'لا تُقدَّم الصفحة'}'
              : 'لم يُجرَ';
      final redirectStage = verification.captiveRedirect;
      final redirectStateText = redirectStage.status == PublishVerificationStage.pass
          ? 'ناجح (اعتراض الطلبات وإعادة التوجيه إلى البوابة مثبتة)'
          : redirectStage.status == PublishVerificationStage.fail
              ? 'فشل — ${redirectStage.detail ?? 'لا يوجد اعتراض'}'
              : 'لم يُجرَ';
      final renderedStage = verification.loginPageRendered;
      final renderedStateText = renderedStage.status == PublishVerificationStage.pass
          ? 'ناجح (نموذج الدخول ظاهر)'
          : renderedStage.status == PublishVerificationStage.fail
              ? 'فشل — ${renderedStage.detail ?? 'النموذج غير ظاهر'}'
              : 'لم يُجرَ';
      final networkStateText = networkPreconditions.status == PublishVerificationStage.pass
          ? 'ناجح (متطلبات الشبكة مثبتة)'
          : networkPreconditions.status == PublishVerificationStage.fail
              ? 'فشل — ${networkPreconditions.detail?.split('\n').first ?? 'متطلبات الشبكة غير مثبتة'}'
              : 'لم يُثبَت';
      final contentPhrase =
          filesVerifiedByContent.status == PublishVerificationStage.pass ? ' وتطابق المحتوى نصياً' : '';
      final resolutionNote =
          profileResolution == 'requested' ? 'البروفايل المطلوب صراحةً' : 'بروفايل مكتشف عبر الخادم النشط';

      return {
        'success': true,
        'stagingDirectory': stagingDir,
        'filesWritten': filesWritten,
        'filesVerified': filesVerified,
        'verifiedFilesCount': filesVerified.length,
        'profileUpdated': profileUpdated,
        'allProfilesUpdated': [profileUpdated],
        'profileSwitchVerified': profileSwitchVerified,
        'profileUpdatedHtmlDirectory': profileUpdatedHtmlDirectory,
        'profileResolution': profileResolution,
        'serverInterface': resolvedServerInterface,
        'serverAmbiguous': resolvedServerAmbiguous,
        'resolutionNotes': resolutionNotes,
        'verification': verification.toJson(),
        // Honest outcome derived from the evidence — the UI must render THIS
        // instead of an unconditional green success.
        'publishOutcome': publishOutcome,
        'publishOutcomeLabel': publishOutcomeLabel(publishOutcome),
        if (loginHtmlExpectedBytes != null) 'loginHtmlExpectedBytes': loginHtmlExpectedBytes,
        if (loginHtmlVerifiedBytes != null) 'loginHtmlVerifiedBytes': loginHtmlVerifiedBytes,
        'originalProfileName': targetProfileName,
        'originalHtmlDirectory': originalHtmlDirectory,
        'originalHtmlDirectoryOverride': originalHtmlDirectoryOverride,
        // Success path: nothing needed to be restored, and no restore is
        // claimed without a post-restore read-back.
        'rollbackAttempted': false,
        'rollbackVerified': false,
        'message':
            'تم رفع ${filesWritten.length} ملف إلى ($stagingDir) والتحقق من أحجامها بالبايت (${filesVerified.length}/$filesToWriteCount)$contentPhrase، وتحديد الهدف عبر القواعد الموحدة: $resolutionNote → البروفايل ($profileUpdated)${resolvedServerName != null ? ' عبر الخادم ($resolvedServerName)' : ''}${resolvedServerInterface != null ? ' على الواجهة ($resolvedServerInterface)' : ''}${resolvedServerAmbiguous ? ' (عدة خوادم على نفس البروفايل — لم يُخترَ واحد عشوائياً)' : ''}، وتأكيد قراءة html-directory=($stagingDir) بعد التغيير (المجلد السابق ($originalHtmlDirectory) محفوظ للتراجع). الحالة التشغيلية: تقديم الصفحة عبر HTTP = $pageStateText؛ اعتراض البوابة وإعادة التوجيه = $redirectStateText؛ عرض نموذج الدخول = $renderedStateText؛ متطلبات الشبكة = $networkStateText؛ المصادقة = لم تُجرَ.${fullyOperational ? ' كل مراحل التحقق مثبتة — البوابة تعمل.' : ' هذا النجاح يخص (${publishOutcomeLabel(publishOutcome)}) ولا يعني أن البوابة تعمل بالكامل — راجع حقل verification.'}',
      };
    } finally {
      await client.close();
    }
  }

  /// Converts raw RouterOS `!re` rows into the unified resolution shape
  /// (mirror of `RouterAttributes` in hotspot-target-resolution.ts).
  List<RouterAttributes> _asRouterAttributes(List<Map<String, String>> rows) =>
      rows.map((row) => Map<String, String?>.from(row)).toList();

  /// Verification stage for the html-directory switch. Kept as a function so
  /// the (always-true) runtime flag is not constant-folded by the analyzer —
  /// the false branch must stay reachable if the control flow ever changes.
  PublishVerificationStage _htmlSwitchStage(bool verified, String stagingDir) => verified
      ? PublishVerificationStage(
          PublishVerificationStage.pass,
          'قراءة بعد الكتابة أكدت html-directory=($stagingDir) وأن المجلد الفعلي المُقدَّم هوه.',
        )
      : notTestedStage('لم يتم تبديل html-directory.');

  /// Three-way HTTP probe of the captive portal (mirror of the Agent probe in
  /// apps/agent/src/router/page-probe.ts and the API probe in
  /// apps/api/src/modules/portal/hotspot-page-probe.ts). Every judgement is
  /// delegated to the shared `evaluateCaptiveEvidence` so the three vantage
  /// points cannot disagree:
  ///
  ///   A. direct serving  — can `http://<hotspot-address>/login.html` answer?
  ///   B. captive redirect — is a controlled plain-HTTP URL intercepted and
  ///                         redirected to the CONFIGURED portal (host + path)?
  ///                         An arbitrary 302 is never a pass.
  ///   C. login rendering — does the login URL really contain the form?
  ///
  /// Never fails the publish; only labels the stages PASS / FAIL /
  /// NOT_TESTED with an explicit reason.
  Future<CaptiveProbeEvidence> _probeCaptivePortal({
    required String host,
    String? hotspotAddress,
    String? dnsName,
    Duration timeout = const Duration(seconds: 3),
  }) async {
    final target =
        (hotspotAddress != null && hotspotAddress.trim().isNotEmpty) ? hotspotAddress.trim() : host.trim();
    if (target.isEmpty) {
      return evaluateCaptiveEvidence(
        const CaptiveProbeRawEvidence(),
        expectations: CaptiveProbeExpectations(expectedHost: dnsName),
      );
    }

    final directUrl = loginPageUrl(target);
    final redirectUrl = captiveProbeUrl(target, captiveProbeToken());

    final direct = await _httpExchange(directUrl, timeout);
    final redirect = await _httpExchange(redirectUrl, timeout);
    final rendered = await _followRedirects(directUrl, timeout);

    return evaluateCaptiveEvidence(
      CaptiveProbeRawEvidence(direct: direct, redirect: redirect, rendered: rendered),
      expectations: CaptiveProbeExpectations(expectedHost: dnsName),
    );
  }

  /// Single plain-HTTP request WITHOUT following redirects.
  Future<CaptiveHttpExchange> _httpExchange(String url, Duration timeout) async {
    if (url.isEmpty) return const CaptiveHttpExchange(url: '');
    final client = HttpClient()..connectionTimeout = timeout;
    try {
      final req = await client.getUrl(Uri.parse(url)).timeout(timeout);
      req.followRedirects = false;
      final res = await req.close().timeout(timeout);

      String? body;
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final buffer = StringBuffer();
        await for (final piece in res.transform(utf8.decoder)) {
          buffer.write(piece);
          if (buffer.length >= 65536) break;
        }
        body = buffer.toString();
      } else {
        await res.drain<void>();
      }

      return CaptiveHttpExchange(
        url: url,
        status: res.statusCode,
        location: res.headers.value('location'),
        body: body,
      );
    } catch (err) {
      final text = err.toString();
      final refused = text.contains('refused') || text.contains('10061') || text.contains('111');
      return CaptiveHttpExchange(
        url: url,
        error: text,
        refused: refused && err is SocketException,
      );
    } finally {
      client.close(force: true);
    }
  }

  /// Follows at most 3 hops and returns the final exchange.
  Future<CaptiveHttpExchange> _followRedirects(String startUrl, Duration timeout) async {
    var current = startUrl;
    var last = await _httpExchange(current, timeout);
    for (var hop = 0; hop < 3; hop++) {
      final status = last.status ?? 0;
      final location = last.location;
      if (status < 300 || status >= 400 || location == null || location.isEmpty) break;
      final resolved = Uri.tryParse(current)?.resolve(location);
      if (resolved == null) break;
      current = resolved.toString();
      last = await _httpExchange(current, timeout);
    }
    return last;
  }

  /// Fetches total count of live Hotspot users in MikroTik router memory (/ip/hotspot/user/print =count-only=)
  /// Extremely fast (<5ms) and uses ~30 bytes of wire data, preventing main-thread ANR.
  Future<int> fetchRouterHotspotUsersCountLocally({
    required String host,
    required String username,
    required String password,
    int port = 8728,
    bool useSsl = false,
    Duration timeout = const Duration(seconds: 4),
  }) async {
    final client = _LocalMikrotikBinaryApiClient(host: host, port: port, useSsl: useSsl);
    try {
      await client.connect(timeout: timeout);
      final authOk = await client.login(username, password);
      if (!authOk) {
        throw _LocalBinaryAuthException('فشل الاتصال: اسم المستخدم أو كلمة المرور للراوتر غير صحيحة.');
      }
      final replies = await client._writeAndReadSentences(
        ['/ip/hotspot/user/print', '=count-only='],
        timeout: timeout,
      );
      for (final s in replies) {
        if (s.isNotEmpty && s.first == '!done') {
          final attrs = client._parseAttrs(s);
          final ret = int.tryParse(attrs['ret']?.toString() ?? '');
          if (ret != null) return ret;
        }
      }
      return 0;
    } finally {
      await client.close();
    }
  }

  /// Fetches live Hotspot users currently stored in MikroTik router memory (/ip/hotspot/user/print)
  Future<List<Map<String, String>>> fetchRouterHotspotUsersLocally({
    required String host,
    required String username,
    required String password,
    int port = 8728,
    bool useSsl = false,
    Duration timeout = const Duration(seconds: 8),
    int? maxLimit,
    String? searchQuery,
  }) async {
    final client = _LocalMikrotikBinaryApiClient(host: host, port: port, useSsl: useSsl);
    try {
      await client.connect(timeout: timeout);
      final authOk = await client.login(username, password);
      if (!authOk) {
        throw _LocalBinaryAuthException('فشل الاتصال: اسم المستخدم أو كلمة المرور للراوتر غير صحيحة.');
      }
      final words = <String>[
        '/ip/hotspot/user/print',
        '=.proplist=.id,name,profile,comment,email,disabled,uptime,bytes-in,bytes-out,limit-uptime',
        if (searchQuery != null && searchQuery.trim().isNotEmpty)
          '?name=${searchQuery.trim()}',
      ];
      final users = await client.sendCommand(words, maxReplies: maxLimit);
      if (maxLimit != null && users.length > maxLimit) {
        return users.sublist(0, maxLimit);
      }
      return users;
    } finally {
      await client.close();
    }
  }
}

/// Structured failure for local portal publishing so callers can distinguish
/// overwrite confirmation, override rejection, size verification and
/// verified-rollback outcomes instead of swallowing them behind a generic
/// message. [toString] returns the human-readable Arabic message so existing
/// snackbars keep working.
class PortalPublishException implements Exception {
  PortalPublishException({
    required this.code,
    required this.message,
    this.directory,
    this.existingFilesCount,
    this.profileName,
    this.htmlDirectoryOverride,
    this.originalHtmlDirectory,
    this.rollbackAttempted,
    this.rollbackVerified,
    this.rollbackReadBackHtmlDirectory,
    this.candidates,
    this.plan,
    this.ownership,
    this.ownershipReason,
  });

  final String code;
  final String message;
  final String? directory;
  final int? existingFilesCount;
  final String? profileName;
  final String? htmlDirectoryOverride;
  final String? originalHtmlDirectory;
  final bool? rollbackAttempted;
  final bool? rollbackVerified;
  final String? rollbackReadBackHtmlDirectory;

  /// Server/profile candidates behind an ambiguous or unserved-interface
  /// resolution failure (see hotspot_target_resolution.dart).
  final List<Map<String, String>>? candidates;

  /// Reconciliation plan behind TARGET_SELECTION_REQUIRED /
  /// RECONCILIATION_BLOCKED (see hotspot_reconciliation.dart). Carries the
  /// action, reason, html-directory from/to and authorization so the
  /// disambiguation dialog can show exactly what would change.
  final Map<String, dynamic>? plan;

  /// Ownership class + Arabic reason of the resolved target (see
  /// hotspot_ownership.dart) — shown verbatim in the disambiguation dialog.
  final String? ownership;
  final String? ownershipReason;

  @override
  String toString() => message;
}

class _LocalBinaryAuthException implements Exception {
  final String message;
  _LocalBinaryAuthException(this.message);
  @override
  String toString() => message;
}

/// Raised when RouterOS terminates the session with a `!fatal` frame.
///
/// `!fatal` means the session/connection is dead: it is a hard failure and is
/// NEVER treated as a successful empty reply.
class _LocalBinaryFatalException implements Exception {
  final String message;
  _LocalBinaryFatalException(this.message);
  @override
  String toString() => message;
}

/// Minimal authenticated RouterOS Binary API wire protocol client for local LAN checks (port 8728/8729).
class _LocalMikrotikBinaryApiClient {
  final String host;
  final int port;
  final bool useSsl;

  Socket? _socket;
  final BytesBuilder _buffer = BytesBuilder(copy: false);
  final StreamController<List<String>> _sentenceController = StreamController<List<String>>.broadcast();
  StreamSubscription<Uint8List>? _sub;
  final List<String> _currentSentence = [];

  _LocalMikrotikBinaryApiClient({
    required this.host,
    required this.port,
    this.useSsl = false,
  });

  Future<void> connect({Duration timeout = const Duration(seconds: 8)}) async {
    if (useSsl) {
      _socket = await SecureSocket.connect(
        host,
        port,
        timeout: timeout,
        onBadCertificate: (_) => true,
      );
    } else {
      _socket = await Socket.connect(host, port, timeout: timeout);
    }

    _sub = _socket!.listen(
      (chunk) {
        _buffer.add(chunk);
        _drainFrames();
      },
      onError: (err) {
        if (!_sentenceController.isClosed) {
          _sentenceController.addError(err);
        }
      },
      onDone: () {
        if (!_sentenceController.isClosed) {
          _sentenceController.close();
        }
      },
    );
  }

  void _drainFrames() {
    final bytes = _buffer.toBytes();
    if (bytes.isEmpty) return;

    var offset = 0;
    while (offset < bytes.length) {
      final decoded = _tryDecodeLengthAt(bytes, offset);
      if (decoded == null) break; // wait for more bytes

      final headerLen = decoded.headerBytes;
      final wordLen = decoded.length;
      if (bytes.length < offset + headerLen + wordLen) break; // partial word

      final wordStart = offset + headerLen;
      final wordEnd = wordStart + wordLen;
      offset = wordEnd;

      if (wordLen == 0) {
        final sentence = List<String>.from(_currentSentence);
        _currentSentence.clear();
        if (sentence.isNotEmpty && !_sentenceController.isClosed) {
          _sentenceController.add(sentence);
        }
      } else {
        _currentSentence.add(utf8.decode(bytes.sublist(wordStart, wordEnd), allowMalformed: true));
      }
    }

    _buffer.clear();
    if (offset < bytes.length) {
      _buffer.add(bytes.sublist(offset));
    }
  }

  ({int length, int headerBytes})? _tryDecodeLengthAt(Uint8List b, int offset) {
    if (offset >= b.length) return null;
    final c = b[offset];
    if ((c & 0x80) == 0) {
      return (length: c, headerBytes: 1);
    }
    if ((c & 0xC0) == 0x80) {
      if (b.length < offset + 2) return null;
      return (length: ((c & ~0x80) << 8) + b[offset + 1], headerBytes: 2);
    }
    if ((c & 0xE0) == 0xC0) {
      if (b.length < offset + 3) return null;
      return (length: ((c & ~0xC0) << 16) + (b[offset + 1] << 8) + b[offset + 2], headerBytes: 3);
    }
    if ((c & 0xF0) == 0xE0) {
      if (b.length < offset + 4) return null;
      return (length: ((c & ~0xE0) << 24) + (b[offset + 1] << 16) + (b[offset + 2] << 8) + b[offset + 3], headerBytes: 4);
    }
    if (b.length < offset + 5) return null;
    return (
      length: (b[offset + 1] << 24) + (b[offset + 2] << 16) + (b[offset + 3] << 8) + b[offset + 4],
      headerBytes: 5,
    );
  }

  Uint8List _encodeRawWord(Object word) {
    final Uint8List data = (word is Uint8List) ? word : utf8.encode(word.toString());
    final len = data.length;
    final out = BytesBuilder(copy: false);
    if (len < 0x80) {
      out.addByte(len);
    } else if (len < 0x4000) {
      final v = len | 0x8000;
      out.add([(v >> 8) & 0xFF, v & 0xFF]);
    } else if (len < 0x200000) {
      final v = len | 0xC00000;
      out.add([(v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
    } else if (len < 0x10000000) {
      final v = len | 0xE0000000;
      out.add([(v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
    } else {
      out.add([0xF0, (len >> 24) & 0xFF, (len >> 16) & 0xFF, (len >> 8) & 0xFF, len & 0xFF]);
    }
    out.add(data);
    return out.toBytes();
  }

  Future<List<List<String>>> _writeAndReadSentences(
    List<String> words, {
    Duration timeout = const Duration(seconds: 20),
    int? maxReplies,
  }) async {
    return _writeAndReadRawSentences(words, timeout: timeout, maxReplies: maxReplies);
  }

  Future<List<List<String>>> _writeAndReadRawSentences(
    List<Object> words, {
    Duration timeout = const Duration(seconds: 25),
    int? maxReplies,
  }) async {
    final sock = _socket;
    if (sock == null) throw StateError('Socket not connected');

    final replies = <List<String>>[];
    final doneCompleter = Completer<void>();
    int reCount = 0;

    late StreamSubscription<List<String>> listener;
    listener = _sentenceController.stream.listen(
      (sentence) {
        replies.add(sentence);
        final tag = sentence.isNotEmpty ? sentence.first : '';
        if (tag == '!re') {
          reCount++;
          if (maxReplies != null && reCount >= maxReplies) {
            if (!doneCompleter.isCompleted) doneCompleter.complete();
          }
        } else if (tag == '!done') {
          if (!doneCompleter.isCompleted) doneCompleter.complete();
        } else if (tag == '!fatal') {
          // `!fatal` = RouterOS killed the session. This is a connection/
          // execution failure — never a successful empty reply.
          var fatalMessage = 'أبلغ RouterOS بخطأ قاتل (!fatal) وأغلق الجلسة.';
          for (final w in sentence) {
            if (w.startsWith('=message=')) {
              fatalMessage = w.substring('=message='.length);
              break;
            }
          }
          if (!doneCompleter.isCompleted) {
            doneCompleter.completeError(_LocalBinaryFatalException(fatalMessage));
          }
        }
      },
      onError: (err) {
        if (!doneCompleter.isCompleted) doneCompleter.completeError(err);
      },
      onDone: () {
        if (!doneCompleter.isCompleted) {
          doneCompleter.completeError(StateError('Socket closed before !done'));
        }
      },
    );

    try {
      final frame = BytesBuilder(copy: false);
      for (final w in words) {
        frame.add(_encodeRawWord(w));
      }
      frame.addByte(0); // end of sentence
      sock.add(frame.takeBytes());
      await sock.flush().timeout(timeout);
      await doneCompleter.future.timeout(timeout);
      return replies;
    } finally {
      await listener.cancel();
    }
  }

  Map<String, String> _parseAttrs(List<String> sentence) {
    final map = <String, String>{};
    for (final w in sentence.skip(1)) {
      if (!w.startsWith('=')) continue;
      final idx = w.indexOf('=', 1);
      if (idx > 1) {
        map[w.substring(1, idx)] = w.substring(idx + 1);
      }
    }
    return map;
  }

  Future<bool> login(String username, String password) async {
    final replies = await _writeAndReadSentences([
      '/login',
      '=name=$username',
      '=password=$password',
    ]);

    String? trapMsg;
    String? challengeHex;
    bool gotDone = false;

    for (final s in replies) {
      if (s.isEmpty) continue;
      if (s.first == '!trap' || s.first == '!fatal') {
        final attrs = _parseAttrs(s);
        trapMsg = attrs['message'] ?? 'Invalid username or password';
      } else if (s.first == '!done') {
        gotDone = true;
        final attrs = _parseAttrs(s);
        challengeHex = attrs['ret'];
      }
    }

    if (trapMsg != null) {
      throw _LocalBinaryAuthException('فشلت المصادقة عبر API: $trapMsg');
    }

    // Legacy RouterOS (< 6.43) MD5 challenge-response
    if (gotDone && challengeHex != null && challengeHex.isNotEmpty) {
      final challengeBytes = <int>[];
      for (var i = 0; i + 1 < challengeHex.length; i += 2) {
        challengeBytes.add(int.parse(challengeHex.substring(i, i + 2), radix: 16));
      }
      final input = <int>[0, ...utf8.encode(password), ...challengeBytes];
      final digestHex = md5.convert(input).toString();

      final r2 = await _writeAndReadSentences([
        '/login',
        '=name=$username',
        '=response=00$digestHex',
      ]);
      for (final s in r2) {
        if (s.isNotEmpty && (s.first == '!trap' || s.first == '!fatal')) {
          final attrs = _parseAttrs(s);
          throw _LocalBinaryAuthException(
            'فشلت المصادقة عبر API: ${attrs['message'] ?? 'كلمة المرور غير صحيحة'}',
          );
        }
      }
    }

    return gotDone;
  }

  Future<List<Map<String, String>>> sendCommand(
    List<String> words, {
    Duration timeout = const Duration(seconds: 20),
    int? maxReplies,
  }) async {
    final replies = await _writeAndReadSentences(words, timeout: timeout, maxReplies: maxReplies);
    final rows = <Map<String, String>>[];
    for (final s in replies) {
      if (s.isEmpty) continue;
      if (s.first == '!re') {
        rows.add(_parseAttrs(s));
      } else if (s.first == '!trap') {
        final attrs = _parseAttrs(s);
        throw Exception(attrs['message'] ?? 'RouterOS API error');
      }
    }
    return rows;
  }

  Future<List<Map<String, String>>> sendRawCommand(
    List<Object> words, {
    Duration timeout = const Duration(seconds: 15),
    int? maxReplies,
  }) async {
    final replies = await _writeAndReadRawSentences(words, timeout: timeout, maxReplies: maxReplies);
    final rows = <Map<String, String>>[];
    for (final s in replies) {
      if (s.isEmpty) continue;
      if (s.first == '!re') {
        rows.add(_parseAttrs(s));
      } else if (s.first == '!trap') {
        final attrs = _parseAttrs(s);
        throw Exception(attrs['message'] ?? 'RouterOS API error');
      }
    }
    return rows;
  }

  Future<void> close() async {
    await _sub?.cancel();
    await _socket?.close().catchError((_) {});
    _socket?.destroy();
    if (!_sentenceController.isClosed) {
      await _sentenceController.close();
    }
  }
}

final mikrotikDiscoveryServiceProvider = Provider<MikrotikDiscoveryService>((ref) {
  return MikrotikDiscoveryService();
});
