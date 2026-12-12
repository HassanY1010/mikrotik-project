import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/models.dart';
import 'package:mobile/core/network/api_client.dart';
import 'package:mobile/core/providers.dart';
import 'package:mobile/core/services/mikrotik_discovery_service.dart';
import 'package:mobile/core/storage/local_storage.dart';
import 'package:mobile/features/dashboard/presentation/dashboard_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _AllowLocalHttpOverrides extends HttpOverrides {}

class _StubAdapter implements HttpClientAdapter {
  final FutureOr<ResponseBody> Function(RequestOptions options) handler;
  _StubAdapter(this.handler);

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<List<int>>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    return handler(options);
  }

  @override
  void close({bool force = false}) {}
}

ResponseBody _jsonBody(Map<String, dynamic> payload, {int statusCode = 200}) {
  return ResponseBody.fromString(
    jsonEncode(payload),
    statusCode,
    headers: {
      Headers.contentTypeHeader: [Headers.jsonContentType],
    },
  );
}

List<int> _encodeApiWord(String word) {
  final bytes = utf8.encode(word);
  final len = bytes.length;
  if (len < 0x80) {
    return [len, ...bytes];
  }
  return [((len >> 8) | 0x80), (len & 0xff), ...bytes];
}

List<int> _encodeSentence(List<String> words) {
  final out = <int>[];
  for (final w in words) {
    out.addAll(_encodeApiWord(w));
  }
  out.add(0);
  return out;
}

class _MockRouterOsBinaryServer {
  late final ServerSocket _server;
  final bool legacyMd5;
  final String expectedUser;
  final String expectedPassword;
  final Map<String, String> resourceAttrs;
  final List<Map<String, String>> activeSessions;
  final String challengeHex = '0102030405060708090a0b0c0d0e0f10';

  // Stateful filesystem + hotspot profile simulation so upload verification
  // (existence + byte size) and html-directory read-back checks are exercised
  // against a faithful device model instead of static fixtures.
  final Map<String, int> _fileSizes = {}; // file name -> byte size
  final Map<String, String> _fileIdsByName = {}; // file name -> .id
  final Map<String, String> _fileNamesById = {}; // .id -> file name
  String _profileHtmlDirectory;
  String _profileHtmlDirectoryOverride;
  int _fileSeq = 0;

  // --- Failure/behavior flags for publish scenarios -------------------------
  /// Every command received (as [cmd, ...args]) — used to assert ordering
  /// (e.g. a profile read must happen AFTER the restore command).
  final List<List<String>> commandLog = [];
  /// profile/set returns !trap when the html-directory value equals this.
  String? failSetForHtmlDir;
  /// The restore (2nd+) profile/set command returns !trap.
  bool failRestoreSet = false;
  /// html-directory returned by the read-after-write verification print only.
  String? verifyReadBackValue;
  /// The profile read after a restore returns !trap.
  bool failRollbackRead = false;
  /// html-directory returned by the profile read after a restore.
  String? rollbackReadBackValue;
  /// Paths for which RouterOS omits the `size` attribute entirely.
  final Set<String> omitSizeForPaths = {};
  /// When true, /file/add silently drops staging writes (file never lands).
  bool dropStagingWrites = false;
  /// When true, uploads store MORE bytes than sent (size mismatch upward).
  bool inflateWrites = false;
  /// Create a file under this directory during upload (concurrent change).
  String? spawnOverrideDirOnUpload;
  /// Extra hotspot profiles that must never be touched by a single-profile
  /// publish (name -> html-directory).
  final Map<String, String> extraProfiles = {};
  /// Extra ENABLED Hotspot servers returned by /ip/hotspot/print (ambiguity
  /// scenarios for the unified target resolver).
  final List<Map<String, String>> extraHotspotServers = [];
  /// When true, the ONLY Hotspot server present is DISABLED.
  bool hotspotServerDisabled = false;
  /// When true, /ip/hotspot/print returns no rows at all (no server at all).
  bool hideHotspotServers = false;
  /// When true, /ip/hotspot/print fails — a read failure must never be
  /// swallowed into a "pick anything" fallback.
  bool failHotspotServerRead = false;
  /// Seed an existing file on the mock router (name must include directories,
  /// e.g. `hotspot-staging/login.html`).
  void seedFile(String name, int size) {
    _fileSizes[name] = size;
    final id = _fileIdsByName.putIfAbsent(name, () => '*s${_fileIdsByName.length + 1}');
    _fileNamesById[id] = name;
  }

  // Read-back sequencing counters (verification print vs the read print that
  // follows a restore attempt).
  int _profileSetCount = 0;
  bool _verifyPrintConsumed = false;
  bool _rollbackPrintConsumed = false;

  int get port => _server.port;

  _MockRouterOsBinaryServer({
    required this.legacyMd5,
    this.expectedUser = 'admin',
    this.expectedPassword = 'secret',
    Map<String, String>? resourceAttrs,
    this.activeSessions = const [],
    String profileHtmlDirectory = 'hotspot',
    String profileHtmlDirectoryOverride = '',
  })  : _profileHtmlDirectory = profileHtmlDirectory,
        _profileHtmlDirectoryOverride = profileHtmlDirectoryOverride,
        resourceAttrs = resourceAttrs ??
            {
              'board-name': legacyMd5 ? 'RB951Ui-2HnD' : 'hAP ax^2',
              'version': legacyMd5 ? '6.49.10 (long-term)' : '7.16.1 (stable)',
              'cpu-load': '19',
              'free-memory': '${256 * 1024 * 1024}',
              'total-memory': '${512 * 1024 * 1024}',
              'free-hdd-space': '${40 * 1024 * 1024}',
              'total-hdd-space': '${128 * 1024 * 1024}',
              'uptime': '2d04:10:00',
            };

  Future<void> start() async {
    _server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    _server.listen(_handleClient);
  }

  Future<void> stop() async {
    await _server.close();
  }

  void _handleClient(Socket socket) {
    final buffer = <int>[];
    socket.listen(
      (chunk) {
        buffer.addAll(chunk);
        while (true) {
          final sentence = _tryConsumeSentence(buffer);
          if (sentence == null) break;
          _processSentence(socket, sentence);
        }
      },
      onError: (_) {},
    );
  }

  List<String>? _tryConsumeSentence(List<int> buf) {
    var offset = 0;
    final words = <String>[];
    while (true) {
      if (offset >= buf.length) return null;
      final first = buf[offset];
      if (first == 0) {
        buf.removeRange(0, offset + 1);
        return words;
      }
      int len;
      int headerLen;
      if ((first & 0x80) == 0) {
        len = first;
        headerLen = 1;
      } else {
        if (offset + 1 >= buf.length) return null;
        len = ((first & 0x3f) << 8) | buf[offset + 1];
        headerLen = 2;
      }
      if (offset + headerLen + len > buf.length) return null;
      final wordBytes = buf.sublist(offset + headerLen, offset + headerLen + len);
      words.add(utf8.decode(wordBytes, allowMalformed: true));
      offset += headerLen + len;
    }
  }

  void _processSentence(Socket socket, List<String> words) {
    if (words.isEmpty) return;
    final cmd = words.first;
    commandLog.add(List<String>.from(words));
    final attrs = <String, String>{};
    for (final w in words.skip(1)) {
      if (w.startsWith('=')) {
        final idx = w.indexOf('=', 1);
        if (idx > 1) {
          attrs[w.substring(1, idx)] = w.substring(idx + 1);
        }
      }
    }

    if (cmd == '/login') {
      if (attrs.isEmpty) {
        // Discovery probe
        socket.add(_encodeSentence(['!trap', '=message=not logged in']));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      if (legacyMd5 && !attrs.containsKey('response')) {
        socket.add(_encodeSentence(['!done', '=ret=$challengeHex']));
        return;
      }
      if (legacyMd5 && attrs.containsKey('response')) {
        final challengeBytes = <int>[];
        for (var i = 0; i + 1 < challengeHex.length; i += 2) {
          challengeBytes.add(int.parse(challengeHex.substring(i, i + 2), radix: 16));
        }
        final digest = md5.convert([0, ...utf8.encode(expectedPassword), ...challengeBytes]).toString();
        if (attrs['name'] == expectedUser && attrs['response'] == '00$digest') {
          socket.add(_encodeSentence(['!done']));
        } else {
          socket.add(_encodeSentence(['!trap', '=message=invalid user name or password']));
          socket.add(_encodeSentence(['!done']));
        }
        return;
      }
      if (attrs['name'] == expectedUser && attrs['password'] == expectedPassword) {
        socket.add(_encodeSentence(['!done']));
      } else {
        socket.add(_encodeSentence(['!trap', '=message=invalid user name or password']));
        socket.add(_encodeSentence(['!done']));
      }
      return;
    }

    if (cmd == '/system/resource/print') {
      final reWords = ['!re', ...resourceAttrs.entries.map((e) => '=${e.key}=${e.value}')];
      socket.add(_encodeSentence(reWords));
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/ip/hotspot/active/print') {
      for (final s in activeSessions) {
        socket.add(_encodeSentence(['!re', ...s.entries.map((e) => '=${e.key}=${e.value}')]));
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/file/print') {
      // Optional ?name= lookup (used by the uploader to detect existing files)
      String? nameFilter;
      for (final w in words.skip(1)) {
        if (w.startsWith('?name=')) {
          nameFilter = w.substring('?name='.length);
        }
      }
      if (nameFilter != null) {
        final size = _fileSizes[nameFilter];
        if (size != null) {
          socket.add(_encodeSentence([
            '!re',
            '=.id=${_fileIdsByName[nameFilter]!}',
            '=name=$nameFilter',
            if (!omitSizeForPaths.contains(nameFilter)) '=size=$size',
          ]));
        }
        socket.add(_encodeSentence(['!done']));
        return;
      }
      socket.add(_encodeSentence([
        '!re',
        '=.id=*f1',
        '=name=alftih.backup',
        '=size=2048',
        '=creation-time=jan/01/2026 12:00:00',
      ]));
      for (final entry in _fileSizes.entries) {
        socket.add(_encodeSentence([
          '!re',
          '=.id=${_fileIdsByName[entry.key]!}',
          '=name=${entry.key}',
          if (!omitSizeForPaths.contains(entry.key)) '=size=${entry.value}',
        ]));
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/file/add') {
      final name = attrs['name'];
      final contentBytes = _contentsByteLength(words);
      if (name == null || contentBytes == null) {
        socket.add(_encodeSentence(['!trap', '=message=invalid file add arguments']));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      final isStagingWrite = name.contains('-staging/');
      if (!(dropStagingWrites && isStagingWrite)) {
        _fileSeq++;
        final id = '*u$_fileSeq';
        _fileIdsByName[name] = id;
        _fileNamesById[id] = name;
        _fileSizes[name] = inflateWrites ? contentBytes + 20 : contentBytes;
        // Concurrent change: a file appears under the override directory while
        // the upload runs (the pre-upload gate could not see it).
        final spawnDir = spawnOverrideDirOnUpload;
        if (spawnDir != null && !_fileSizes.containsKey('$spawnDir/index.html')) {
          _fileSeq++;
          final spawnId = '*u$_fileSeq';
          _fileIdsByName['$spawnDir/index.html'] = spawnId;
          _fileNamesById[spawnId] = '$spawnDir/index.html';
          _fileSizes['$spawnDir/index.html'] = 10;
        }
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/file/set') {
      final id = attrs['.id'];
      final contentBytes = _contentsByteLength(words);
      final name = id != null ? _fileNamesById[id] : null;
      if (name != null && contentBytes != null) {
        _fileSizes[name] = contentBytes;
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/ip/hotspot/print') {
      if (failHotspotServerRead) {
        socket.add(_encodeSentence(['!trap', '=message=hotspot server list read failed']));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      if (!hideHotspotServers) {
        // One ENABLED server bound to the profile under test — the unified
        // resolver refuses to publish without this binding.
        socket.add(_encodeSentence([
          '!re',
          '=.id=*s1',
          '=name=hs-sudafi',
          '=interface=bridge-local',
          '=profile=hsprof1',
          if (hotspotServerDisabled) '=disabled=yes',
        ]));
        for (final s in extraHotspotServers) {
          socket.add(_encodeSentence([
            '!re',
            ...s.entries.map((e) => '=${e.key}=${e.value}'),
          ]));
        }
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/ip/hotspot/profile/print') {
      // Read AFTER a restore attempt (2nd profile/set).
      if (_profileSetCount >= 2 && !_rollbackPrintConsumed) {
        _rollbackPrintConsumed = true;
        if (failRollbackRead) {
          socket.add(_encodeSentence(['!trap', '=message=profile read failed after restore']));
          socket.add(_encodeSentence(['!done']));
          return;
        }
        socket.add(_encodeSentence([
          '!re',
          '=.id=*p1',
          '=name=hsprof1',
          '=html-directory=${rollbackReadBackValue ?? _profileHtmlDirectory}',
          '=html-directory-override=$_profileHtmlDirectoryOverride',
        ]));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      // Read-after-write verification print (after the 1st profile/set).
      if (_profileSetCount >= 1 && !_verifyPrintConsumed) {
        _verifyPrintConsumed = true;
        final value = verifyReadBackValue ?? _profileHtmlDirectory;
        socket.add(_encodeSentence([
          '!re',
          '=.id=*p1',
          '=name=hsprof1',
          '=html-directory=$value',
          '=html-directory-override=$_profileHtmlDirectoryOverride',
        ]));
        for (final e in extraProfiles.entries) {
          socket.add(_encodeSentence([
            '!re',
            '=.id=*x${e.key}',
            '=name=${e.key}',
            '=html-directory=${e.value}',
            '=html-directory-override=',
          ]));
        }
        socket.add(_encodeSentence(['!done']));
        return;
      }
      socket.add(_encodeSentence([
        '!re',
        '=.id=*p1',
        '=name=hsprof1',
        '=html-directory=$_profileHtmlDirectory',
        '=html-directory-override=$_profileHtmlDirectoryOverride',
      ]));
      for (final e in extraProfiles.entries) {
        socket.add(_encodeSentence([
          '!re',
          '=.id=*x${e.key}',
          '=name=${e.key}',
          '=html-directory=${e.value}',
          '=html-directory-override=',
        ]));
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    if (cmd == '/ip/hotspot/profile/set') {
      _profileSetCount += 1;
      final htmlDir = attrs['html-directory'];
      if (failSetForHtmlDir != null && htmlDir == failSetForHtmlDir) {
        socket.add(_encodeSentence(['!trap', '=message=cannot set html-directory to $htmlDir']));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      if (failRestoreSet && _profileSetCount >= 2) {
        socket.add(_encodeSentence(['!trap', '=message=restore command rejected']));
        socket.add(_encodeSentence(['!done']));
        return;
      }
      if (htmlDir != null) {
        _profileHtmlDirectory = htmlDir;
      }
      socket.add(_encodeSentence(['!done']));
      return;
    }

    socket.add(_encodeSentence(['!done']));
  }

  /// Byte length of the `=contents=` word (UTF-8), or null when absent.
  int? _contentsByteLength(List<String> words) {
    for (final w in words.skip(1)) {
      if (w.startsWith('=contents=')) {
        return utf8.encode(w.substring('=contents='.length)).length;
      }
    }
    return null;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Stage 3 Hardening: Connectivity Unification, Local Telemetry & ROS 6/7 Verification', () {
    test('unwrapApiEnvelope handles TransformInterceptor envelopes and rejects false HTTP 200 payloads', () {
      final wrappedFailure = {
        'success': true,
        'data': {
          'success': false,
          'code': 'CLOUD_UNREACHABLE_PRIVATE_LAN',
          'isPrivateLan': true,
          'localPreserved': true,
          'message': 'تعذر الفحص من السحابة لعنوان خاص',
        },
      };

      final unwrapped = unwrapApiEnvelope(wrappedFailure);
      expect(unwrapped['success'], isFalse);
      expect(unwrapped['code'], 'CLOUD_UNREACHABLE_PRIVATE_LAN');
      expect(unwrapped['localPreserved'], isTrue);
      expect(unwrapped['isPrivateLan'], isTrue);

      final wrappedSuccess = {
        'success': true,
        'data': {
          'success': true,
          'latencyMs': 14,
          'message': 'تم الاتصال بنجاح',
        },
      };
      final unwrappedOk = unwrapApiEnvelope(wrappedSuccess);
      expect(unwrappedOk['success'], isTrue);
      expect(unwrappedOk['latencyMs'], 14);
    });

    test('RouterDeviceModel accurately identifies RFC1918/private LAN hosts and preserves RAM/Disk across LocalStorage round-trip', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = await LocalStorage.init();

      expect(RouterDeviceModel.isPrivateHost('192.168.88.1'), isTrue);
      expect(RouterDeviceModel.isPrivateHost('10.5.50.1'), isTrue);
      expect(RouterDeviceModel.isPrivateHost('172.16.0.1'), isTrue);
      expect(RouterDeviceModel.isPrivateHost('172.31.255.1'), isTrue);
      expect(RouterDeviceModel.isPrivateHost('172.15.0.1'), isFalse);
      expect(RouterDeviceModel.isPrivateHost('172.32.0.1'), isFalse);
      expect(RouterDeviceModel.isPrivateHost('198.51.100.10'), isFalse);

      final apiModel = RouterDeviceModel.fromJson({
        'id': 'dev-1',
        'name': 'FASTT NET',
        'host': '192.168.88.1',
        'rosVersion': 'V7',
        'isOnline': true,
        'status': 'ONLINE',
        'connectivityState': 'ONLINE',
        'localStatus': 'ONLINE',
        'cloudStatus': 'UNREACHABLE_PRIVATE_LAN',
        'lastVerifiedSource': 'LOCAL_LAN',
        'cpuLoad': 22,
        'memoryFree': 512 * 1024 * 1024,
        'memoryTotal': 1024 * 1024 * 1024,
        'diskFree': 64 * 1024 * 1024,
        'diskTotal': 128 * 1024 * 1024,
        'uptime': '1d05:30:00',
        'activeHotspotSessions': 8,
      });

      await storage.saveCachedRouters([apiModel]);
      final restored = storage.getCachedRouters();
      expect(restored, hasLength(1));
      expect(restored.first.memoryFreeMb, 512);
      expect(restored.first.memoryTotalMb, 1024);
      expect(restored.first.diskFreeMb, 64);
      expect(restored.first.diskTotalMb, 128);
      expect(restored.first.cpuLoad, 22);
      expect(restored.first.uptime, '1d05:30:00');
      expect(restored.first.lastVerifiedSource, 'LOCAL_LAN');
      expect(restored.first.activeHotspotSessions, 8);
    });

    test('MikrotikDiscoveryService verifies ROS 7 REST locally with full CPU/RAM/Disk/Uptime and active sessions', () async {
      await HttpOverrides.runWithHttpOverrides(() async {
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        try {
          server.listen((HttpRequest req) async {
            final auth = req.headers.value('authorization');
            final expected = 'Basic ${base64Encode(utf8.encode('admin:pass7'))}';
            if (auth != expected) {
              req.response.statusCode = 401;
              await req.response.close();
              return;
            }
            if (req.uri.path == '/rest/system/resource') {
              req.response
                ..statusCode = 200
                ..headers.contentType = ContentType.json
                ..write(jsonEncode({
                  'board-name': 'L009UiGS-RM',
                  'version': '7.16.2 (stable)',
                  'cpu-load': '14',
                  'free-memory': '${256 * 1024 * 1024}',
                  'total-memory': '${512 * 1024 * 1024}',
                  'free-hdd-space': '${48 * 1024 * 1024}',
                  'total-hdd-space': '${128 * 1024 * 1024}',
                  'uptime': '3d02:11:45',
                }));
            } else if (req.uri.path == '/rest/ip/hotspot/active') {
              req.response
                ..statusCode = 200
                ..headers.contentType = ContentType.json
                ..write(jsonEncode([
                  {'.id': '*1', 'user': 'card100', 'address': '10.5.50.25', 'mac-address': 'AA:BB:CC:DD:EE:FF', 'uptime': '10m', 'bytes-in': '1024', 'bytes-out': '2048'},
                  {'.id': '*2', 'user': 'card101', 'address': '10.5.50.26', 'mac-address': '11:22:33:44:55:66', 'uptime': '5m', 'bytes-in': '512', 'bytes-out': '1024'},
                ]));
            } else {
              req.response.statusCode = 404;
            }
            await req.response.close();
          });

          final discovery = MikrotikDiscoveryService();
          final res = await discovery.verifyCredentialsLocally(
            host: '127.0.0.1',
            username: 'admin',
            password: 'pass7',
            restPort: server.port,
            apiPort: 1,
            rosVersion: 'V7',
          );

          expect(res['success'], isTrue);
          final info = res['routerInfo'] as Map<String, dynamic>;
          expect(info['modelName'], 'L009UiGS-RM');
          expect(info['cpuLoad'], 14);
          expect(info['memoryFree'], 256 * 1024 * 1024);
          expect(info['memoryTotal'], 512 * 1024 * 1024);
          expect(info['diskFree'], 48 * 1024 * 1024);
          expect(info['diskTotal'], 128 * 1024 * 1024);
          expect(info['uptime'], '3d02:11:45');
          expect(info['activeHotspotSessions'], 2);

          // Invalid password rejected accurately
          final bad = await discovery.verifyCredentialsLocally(
            host: '127.0.0.1',
            username: 'admin',
            password: 'wrong',
            restPort: server.port,
            apiPort: 1,
            rosVersion: 'V7',
          );
          expect(bad['success'], isFalse);
          expect(bad['code'], 'INVALID_CREDENTIALS');
        } finally {
          await server.close(force: true);
        }
      }, _AllowLocalHttpOverrides());
    });

    test('MikrotikDiscoveryService verifies ROS 6 Binary API (MD5 Challenge-Response) and fetches local active sessions', () async {
      final binServer = _MockRouterOsBinaryServer(
        legacyMd5: true,
        expectedUser: 'admin',
        expectedPassword: 'ros6password',
        activeSessions: [
          {
            '.id': '*A1',
            'user': 'legacy_user_1',
            'address': '192.168.88.50',
            'mac-address': 'AA:11:BB:22:CC:33',
            'uptime': '25m',
            'bytes-in': '4096',
            'bytes-out': '8192',
          },
        ],
      );
      await binServer.start();
      addTearDown(() => binServer.stop());

      final discovery = MikrotikDiscoveryService();
      final ok = await discovery.verifyCredentialsLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'ros6password',
        apiPort: binServer.port,
        rosVersion: 'V6',
      );

      expect(ok['success'], isTrue);
      final info = ok['routerInfo'] as Map<String, dynamic>;
      expect(info['modelName'], 'RB951Ui-2HnD');
      expect(info['rosVersion'], 'V6');
      expect(info['cpuLoad'], 19);
      expect(info['uptime'], '2d04:10:00');
      expect(info['activeHotspotSessions'], 1);

      final bad = await discovery.verifyCredentialsLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'wrong-password',
        apiPort: binServer.port,
        rosVersion: 'V6',
      );
      expect(bad['success'], isFalse);
      expect(bad['code'], 'INVALID_CREDENTIALS');

      final sessions = await discovery.fetchLocalActiveSessions(
        device: RouterDeviceModel(
          id: 'r-v6',
          name: 'Legacy ROS6',
          host: '127.0.0.1',
          apiPort: binServer.port,
          rosVersion: 'V6',
        ),
        password: 'ros6password',
      );
      expect(sessions, hasLength(1));
      expect(sessions.first['user'], 'legacy_user_1');
    });

    test('RoutersNotifier.testConnection preserves local ONLINE state on CLOUD_UNREACHABLE_PRIVATE_LAN & uploads local-telemetry when session password is cached', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = await LocalStorage.init();
      final apiClient = ApiClient(localStorage: storage);

      var cloudTestCalls = 0;
      Map<String, dynamic>? uploadedTelemetry;

      final deviceJson = {
        'id': 'dev-lan-1',
        'name': 'FASTT NET',
        'host': '127.0.0.1',
        'apiPort': 8728,
        'restPort': 80,
        'useSsl': false,
        'username': 'admin',
        'rosVersion': 'V6',
        'isOnline': true,
        'status': 'ONLINE',
        'connectivityState': 'ONLINE',
        'isPrivateLan': true,
        'localStatus': 'ONLINE',
        'cloudStatus': 'UNREACHABLE_PRIVATE_LAN',
        'lastVerifiedSource': 'LOCAL_LAN',
        'cpuLoad': 12,
        'memoryFree': 256 * 1024 * 1024,
        'memoryTotal': 512 * 1024 * 1024,
        'diskFree': 40 * 1024 * 1024,
        'diskTotal': 128 * 1024 * 1024,
        'uptime': '1d',
      };

      final binServer = _MockRouterOsBinaryServer(
        legacyMd5: true,
        expectedUser: 'admin',
        expectedPassword: 'lan-password',
      );
      await binServer.start();
      addTearDown(() => binServer.stop());
      deviceJson['apiPort'] = binServer.port;

      apiClient.dio.httpClientAdapter = _StubAdapter((options) {
        if (options.path.contains('local-telemetry')) {
          uploadedTelemetry = Map<String, dynamic>.from(options.data as Map);
          return _jsonBody({
            'success': true,
            'data': {
              ...deviceJson,
              'cpuLoad': uploadedTelemetry!['cpuLoad'],
              'uptime': uploadedTelemetry!['uptime'],
            },
          });
        }
        if (options.path.contains('test-connection')) {
          cloudTestCalls++;
          return _jsonBody({
            'success': true,
            'data': {
              'success': false,
              'code': 'CLOUD_UNREACHABLE_PRIVATE_LAN',
              'isPrivateLan': true,
              'localPreserved': true,
              'message': 'تعذر الاتصال من السحابة لعنوان خاص؛ تم الإبقاء على آخر حالة محلية مؤكدة.',
            },
          });
        }
        if (options.path == 'devices' || options.path.endsWith('/devices')) {
          return _jsonBody({'success': true, 'data': [deviceJson]});
        }
        return _jsonBody({'success': true, 'data': []});
      });

      final container = ProviderContainer(
        overrides: [
          localStorageProvider.overrideWithValue(storage),
          apiClientProvider.overrideWithValue(apiClient),
        ],
      );
      addTearDown(() {
        RoutersNotifier.clearSessionPasswords();
        container.dispose();
      });

      final initialDevices = await container.read(routersProvider.future);
      expect(initialDevices, hasLength(1));

      // Case A: Without cached password & unreachable local socket port -> cloud returns CLOUD_UNREACHABLE_PRIVATE_LAN
      // First ensure even if cloud fails private LAN, device stays ONLINE in provider!
      final cloudPreservedRes = await container.read(routersProvider.notifier).testConnection('dev-lan-1');
      // 127.0.0.1 binds to real binServer port so localReachability probe succeeds too!
      expect(cloudPreservedRes['success'], isTrue);
      expect(container.read(routersProvider).asData!.value.first.isEffectiveOnline, isTrue);

      // Case B: With cached session password -> authenticates locally FIRST & skips failing cloud call
      cloudTestCalls = 0;
      container.read(routersProvider.notifier).cacheSessionPassword('dev-lan-1', 'lan-password');
      final localAuthRes = await container.read(routersProvider.notifier).testConnection('dev-lan-1');

      expect(cloudTestCalls, 0);
      expect(localAuthRes['success'], isTrue);
      expect(localAuthRes['source'], 'LOCAL_LAN');
      expect(uploadedTelemetry, isNotNull);
      expect(uploadedTelemetry!['isOnline'], isTrue);
      expect(uploadedTelemetry!['cpuLoad'], 19);
      expect(uploadedTelemetry!['uptime'], '2d04:10:00');
      expect(container.read(routersProvider).asData!.value.first.cpuLoad, 19);
    });

    test('Public IP disconnect marks ERROR & reconnect restores ONLINE + saveRouter caches updated password', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = await LocalStorage.init();
      final apiClient = ApiClient(localStorage: storage);
      RoutersNotifier.clearSessionPasswords();

      var serverOnline = false;
      var deviceJson = <String, dynamic>{
        'id': 'dev-pub-1',
        'name': 'Public Cloud Router',
        'host': '203.0.113.10',
        'apiPort': 8728,
        'restPort': 443,
        'useSsl': true,
        'rosVersion': 'V7',
        'username': 'admin',
        'isOnline': true,
        'status': 'ONLINE',
        'connectivityState': 'ONLINE',
        'isPrivateLan': false,
        'localStatus': 'UNKNOWN',
        'cloudStatus': 'ONLINE',
        'lastVerifiedSource': 'CLOUD',
        'cpuLoad': 10,
        'uptime': '1d00:00:00',
      };

      apiClient.dio.httpClientAdapter = _StubAdapter((options) {
        if (options.path.contains('test-connection')) {
          if (!serverOnline) {
            deviceJson = {
              ...deviceJson,
              'isOnline': false,
              'status': 'ERROR',
              'connectivityState': 'ERROR',
              'cloudStatus': 'ERROR',
              'lastError': 'Connection refused',
            };
            return _jsonBody({
              'success': true,
              'data': {
                'success': false,
                'code': 'CONNECTION_FAILED',
                'isPrivateLan': false,
                'message': 'Connection refused',
              },
            });
          }
          deviceJson = {
            ...deviceJson,
            'isOnline': true,
            'status': 'ONLINE',
            'connectivityState': 'ONLINE',
            'cloudStatus': 'ONLINE',
            'lastVerifiedSource': 'CLOUD',
            'lastError': null,
            'cpuLoad': 27,
            'uptime': '3d02:15:00',
          };
          return _jsonBody({
            'success': true,
            'data': {
              'success': true,
              'source': 'CLOUD',
              'device': deviceJson,
            },
          });
        }
        if (options.method == 'PATCH' && options.path.contains('devices/dev-pub-1')) {
          final patchData = Map<String, dynamic>.from(options.data as Map);
          deviceJson = {
            ...deviceJson,
            'name': patchData['name'] ?? deviceJson['name'],
          };
          return _jsonBody({'success': true, 'data': deviceJson});
        }
        if (options.path == 'devices' || options.path.endsWith('/devices')) {
          return _jsonBody({'success': true, 'data': [deviceJson]});
        }
        return _jsonBody({'success': true, 'data': []});
      });

      final container = ProviderContainer(
        overrides: [
          localStorageProvider.overrideWithValue(storage),
          apiClientProvider.overrideWithValue(apiClient),
        ],
      );
      addTearDown(() {
        RoutersNotifier.clearSessionPasswords();
        container.dispose();
      });

      await container.read(routersProvider.future);

      // 1) Disconnect on HTTP 200 with { success: false } must mark router ERROR, not ONLINE
      serverOnline = false;
      final disconnectRes = await container.read(routersProvider.notifier).testConnection('dev-pub-1');
      expect(disconnectRes['success'], isFalse);
      final disconnectedRouter = container.read(routersProvider).asData!.value.first;
      expect(disconnectedRouter.isEffectiveOnline, isFalse);
      expect(disconnectedRouter.status, 'ERROR');

      // 2) Reconnect recovery restores ONLINE and updates telemetry
      serverOnline = true;
      final reconnectRes = await container.read(routersProvider.notifier).testConnection('dev-pub-1');
      expect(reconnectRes['success'], isTrue);
      final recoveredRouter = container.read(routersProvider).asData!.value.first;
      expect(recoveredRouter.isEffectiveOnline, isTrue);
      expect(recoveredRouter.status, 'ONLINE');
      expect(recoveredRouter.cpuLoad, 27);
      expect(recoveredRouter.uptime, '3d02:15:00');

      // 3) saveRouter password update caches new session password immediately
      final saveRes = await container.read(routersProvider.notifier).saveRouter(
        {
          'name': 'Public Cloud Router Updated',
          'host': '203.0.113.10',
          'username': 'admin',
          'password': 'rotated-secret-password',
        },
        id: 'dev-pub-1',
      );
      expect(saveRes['success'], isTrue);
      expect(container.read(routersProvider).asData!.value.first.name, 'Public Cloud Router Updated');
      expect(container.read(routersProvider.notifier).getSessionPassword('dev-pub-1'), 'rotated-secret-password');
    });

    testWidgets('DashboardScreen keeps router status متصل & displays channel label + real telemetry even if sessionsAsync errors', (tester) async {
      SharedPreferences.setMockInitialValues({});
      final storage = await LocalStorage.init();
      final apiClient = ApiClient(localStorage: storage);

      apiClient.dio.httpClientAdapter = _StubAdapter((options) {
        if (options.path == 'devices' || options.path.endsWith('/devices')) {
          return _jsonBody({
            'success': true,
            'data': [
              {
                'id': 'dev-ui-1',
                'name': 'FASTT NET',
                'host': '192.168.88.1',
                'rosVersion': 'V7',
                'isOnline': true,
                'status': 'ONLINE',
                'connectivityState': 'ONLINE',
                'isPrivateLan': true,
                'localStatus': 'ONLINE',
                'cloudStatus': 'UNREACHABLE_PRIVATE_LAN',
                'lastVerifiedSource': 'LOCAL_LAN',
                'cpuLoad': 24,
                'memoryFree': 512 * 1024 * 1024,
                'memoryTotal': 1024 * 1024 * 1024,
                'diskFree': 64 * 1024 * 1024,
                'diskTotal': 128 * 1024 * 1024,
                'uptime': '2d04:10:00',
                'modelName': 'hAP ax^2',
              },
            ],
          });
        }
        if (options.path.contains('hotspot/sessions')) {
          return _jsonBody({'success': false, 'message': 'Cloud timeout'}, statusCode: 502);
        }
        if (options.path.contains('analytics/financial-report')) {
          return _jsonBody({
            'success': true,
            'data': {
              'todayRevenue': 0,
              'todaySalesCount': 0,
              'currency': 'SDG',
            },
          });
        }
        return _jsonBody({'success': true, 'data': []});
      });

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            localStorageProvider.overrideWithValue(storage),
            apiClientProvider.overrideWithValue(apiClient),
          ],
          child: const MaterialApp(
            home: Directionality(
              textDirection: TextDirection.rtl,
              child: DashboardScreen(),
            ),
          ),
        ),
      );

      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();

      expect(find.text('متصل'), findsOneWidget);
      expect(find.text('تحقق محلي عبر الشبكة (LAN)'), findsOneWidget);
      expect(find.text('24%'), findsOneWidget);
      expect(find.text('العمل: 2d04:10:00'), findsOneWidget);
      expect(find.text('غير متصل'), findsNothing);
    });
  });

  group('Private LAN Operations Hardening (100% Root Cause Verification on Mobile)', () {
    late _MockRouterOsBinaryServer rosServer;

    setUp(() async {
      rosServer = _MockRouterOsBinaryServer(legacyMd5: false);
      await rosServer.start();
    });

    tearDown(() async {
      await rosServer.stop();
      RoutersNotifier.clearSessionPasswords();
    });

    test('Issue 1 & 4 UX: parseApiError formats receiveTimeout as clean Arabic without raw exception dumps', () {
      final dioTimeout = DioException(
        requestOptions: RequestOptions(path: '/hotspot/profiles'),
        type: DioExceptionType.receiveTimeout,
        message: 'The request took longer than 0:00:20.000000 to receive data. It was aborted.',
      );

      final details = parseApiError(dioTimeout, fallback: 'فشل العملية');
      expect(details.message, contains('انتهت مهلة استلام البيانات'));
      expect(details.message, isNot(contains('0:00:20')));
      expect(details.message, isNot(contains('RequestOptions')));
    });

    test('Issue 4: MikrotikDiscoveryService provisions hotspot profile locally over Wi-Fi LAN', () async {
      final discovery = MikrotikDiscoveryService();
      final ok = await discovery.createHotspotProfileLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        profileName: 'hsp-sudafi-10h',
        sessionTimeout: '10h',
        sharedUsers: 1,
        apiPort: rosServer.port,
      );

      expect(ok, isTrue);
    });

    test('Issue 1: MikrotikDiscoveryService batches cards locally over Wi-Fi LAN without hanging', () async {
      final discovery = MikrotikDiscoveryService();
      final res = await discovery.createHotspotUsersBatchLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        cards: [
          {'username': 'card101', 'password': 'p1', 'profile': 'hsp-sudafi-10h', 'comment': 'B1'},
          {'username': 'card102', 'password': 'p2', 'profile': 'hsp-sudafi-10h', 'comment': 'B1'},
        ],
        apiPort: rosServer.port,
      );

      expect(res.syncedCount, 2);
      expect(res.failedCount, 0);
      expect(res.syncedUsernames, contains('card101'));
      expect(res.syncedUsernames, contains('card102'));
    });

    test('Issue 3: MikrotikDiscoveryService creates and lists local backups over Wi-Fi LAN', () async {
      final discovery = MikrotikDiscoveryService();
      final backupRes = await discovery.createLocalBackup(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        backupName: 'alftih',
        apiPort: rosServer.port,
      );

      expect(backupRes['success'], isTrue);
      expect(backupRes['filename'], 'alftih.backup');

      final list = await discovery.listLocalBackups(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        apiPort: rosServer.port,
      );

      expect(list, isNotEmpty);
      expect(list.any((b) => b['name'].toString().contains('alftih.backup')), isTrue);
    });

    test('Issue 2: MikrotikDiscoveryService deploys portal files locally over Wi-Fi LAN', () async {
      final discovery = MikrotikDiscoveryService();
      final publishRes = await discovery.publishPortalLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        files: [
          {'name': 'login.html', 'content': '<html><body>Portal</body></html>', 'encoding': 'utf-8'},
          {'name': 'status.html', 'content': '<html><body>Status</body></html>', 'encoding': 'utf-8'},
        ],
        directoryName: 'hotspot',
        applyToProfile: 'hsprof1',
        apiPort: rosServer.port,
      );

      expect(publishRes['success'], isTrue);
      expect(publishRes['filesWritten'].length, 2);
      expect(publishRes['profileUpdated'], isNotNull);
    });

    // --- P0/P1 publish hardening: overwrite consent, html-directory-override,
    //     verified rollback, fail-closed size checks, single-profile policy ---

    final portalFiles = [
      {'name': 'login.html', 'content': '<html><body>Portal</body></html>', 'encoding': 'utf-8'},
    ];

    Future<PortalPublishException> expectPublishFailure(
      Future<Map<String, dynamic>> future,
    ) async {
      try {
        await future;
        fail('expected PortalPublishException but publish succeeded');
      } on PortalPublishException catch (ex) {
        return ex;
      }
    }

    Future<Map<String, dynamic>> publish({
      bool overwriteConfirmed = false,
      String applyToProfile = 'hsprof1',
      String? clientInterface,
    }) {
      final discovery = MikrotikDiscoveryService();
      return discovery.publishPortalLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        files: portalFiles,
        directoryName: 'hotspot',
        applyToProfile: applyToProfile,
        clientInterface: clientInterface,
        apiPort: rosServer.port,
        overwriteConfirmed: overwriteConfirmed,
      );
    }

    bool didUpload() =>
        rosServer.commandLog.any((c) => c.first == '/file/add' || c.first == '/file/set');
    bool didSwitchProfile() => rosServer.commandLog.any((c) =>
        c.first == '/ip/hotspot/profile/set' && c.contains('=html-directory=hotspot-staging'));

    test('P1 overwrite: rejects when staging already has files and writes nothing', () async {
      rosServer.seedFile('hotspot-staging/login.html', 10);

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'OVERWRITE_CONFIRMATION_REQUIRED');
      expect(ex.existingFilesCount, 1);
      expect(ex.directory, 'hotspot-staging');
      expect(didUpload(), isFalse);
      expect(didSwitchProfile(), isFalse);
    });

    test('P1 overwrite: publishes only with explicit confirmation', () async {
      rosServer.seedFile('hotspot-staging/login.html', 10);

      final res = await publish(overwriteConfirmed: true);

      expect(res['success'], isTrue);
      expect(res['filesVerified'], ['login.html']);
      expect(
        rosServer._fileSizes['hotspot-staging/login.html'],
        utf8.encode('<html><body>Portal</body></html>').length,
      );
    });

    test('P1 overwrite: retry after rejection succeeds — dismissal is never consent', () async {
      rosServer.seedFile('hotspot-staging/login.html', 10);

      // 1st attempt without confirmation → rejected, nothing written
      final first = await expectPublishFailure(publish());
      expect(first.code, 'OVERWRITE_CONFIRMATION_REQUIRED');
      expect(didUpload(), isFalse);

      // Explicit confirmation on retry → succeeds
      final res = await publish(overwriteConfirmed: true);
      expect(res['success'], isTrue);
      expect(didUpload(), isTrue);
    });

    test('P0 override: publishes normally when html-directory-override is empty', () async {
      final res = await publish();

      expect(res['success'], isTrue);
      expect(res['originalHtmlDirectoryOverride'], '');
      expect(res['profileSwitchVerified'], isTrue);
      expect(res['profileUpdatedHtmlDirectory'], 'hotspot-staging');
      expect(res['profileResolution'], 'requested');
      expect(res['rollbackAttempted'], isFalse);
      expect(res['rollbackVerified'], isFalse);
      expect(res['originalHtmlDirectory'], 'hotspot');
      expect(res['loginHtmlExpectedBytes'],
          utf8.encode('<html><body>Portal</body></html>').length);
      expect(res['loginHtmlVerifiedBytes'],
          utf8.encode('<html><body>Portal</body></html>').length);
      expect(res['allProfilesUpdated'], ['hsprof1']);
    });

    test('P0 override: refuses to publish when the override directory exists', () async {
      final server = _MockRouterOsBinaryServer(
        legacyMd5: false,
        profileHtmlDirectoryOverride: 'custom-portal',
      );
      await server.start();
      server.seedFile('custom-portal/index.html', 10);
      try {
        final discovery = MikrotikDiscoveryService();
        final ex = await expectPublishFailure(discovery.publishPortalLocally(
          host: '127.0.0.1',
          username: 'admin',
          password: 'secret',
          files: portalFiles,
          directoryName: 'hotspot',
          applyToProfile: 'hsprof1',
          apiPort: server.port,
        ));

        expect(ex.code, 'HTML_DIRECTORY_OVERRIDE_ACTIVE');
        expect(ex.htmlDirectoryOverride, 'custom-portal');
        expect(ex.profileName, 'hsprof1');
        expect(server.commandLog.any((c) => c.first == '/file/add'), isFalse);
        expect(server.commandLog.any((c) => c.first == '/ip/hotspot/profile/set'), isFalse);
        expect(server._profileHtmlDirectory, 'hotspot');
      } finally {
        await server.stop();
      }
    });

    test('P0 override: publishes when the override directory does not exist and keeps it', () async {
      final server = _MockRouterOsBinaryServer(
        legacyMd5: false,
        profileHtmlDirectoryOverride: 'ghost-dir',
      );
      await server.start();
      try {
        final discovery = MikrotikDiscoveryService();
        final res = await discovery.publishPortalLocally(
          host: '127.0.0.1',
          username: 'admin',
          password: 'secret',
          files: portalFiles,
          directoryName: 'hotspot',
          applyToProfile: 'hsprof1',
          apiPort: server.port,
        );

        expect(res['success'], isTrue);
        expect(res['originalHtmlDirectoryOverride'], 'ghost-dir');
        expect(res['profileUpdatedHtmlDirectory'], 'hotspot-staging');
        expect(server._profileHtmlDirectory, 'hotspot-staging');
        // The user's override setting was never cleared or changed
        expect(server._profileHtmlDirectoryOverride, 'ghost-dir');
      } finally {
        await server.stop();
      }
    });

    test('P0 override: detects an override that becomes effective during upload and rolls back', () async {
      rosServer.spawnOverrideDirOnUpload = 'later-dir';
      rosServer._profileHtmlDirectoryOverride = 'later-dir';

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PROFILE_SWITCH_FAILED');
      expect(ex.message, contains('المجلد الفعلي الذي سيقدمه Hotspot'));
      expect(ex.rollbackAttempted, isTrue);
      expect(ex.rollbackVerified, isTrue);
      // Restored and proven by read-back
      expect(rosServer._profileHtmlDirectory, 'hotspot');
      expect(rosServer._profileHtmlDirectoryOverride, 'later-dir');
    });

    test('P0 rollback: switch failure restores the original and proves it by read-back', () async {
      rosServer.failSetForHtmlDir = 'hotspot-staging';

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PROFILE_SWITCH_FAILED');
      expect(ex.rollbackAttempted, isTrue);
      expect(ex.rollbackVerified, isTrue);
      expect(ex.originalHtmlDirectory, 'hotspot');
      expect(ex.message, contains('تمت استعادة الإعداد الأصلي'));
      // A profile read happened AFTER the restore command (proof, not assumption)
      final log = rosServer.commandLog;
      final restoreIdx = log.indexWhere(
          (c) => c.first == '/ip/hotspot/profile/set' && c.contains('=html-directory=hotspot'));
      expect(restoreIdx, greaterThanOrEqualTo(0));
      final readAfterRestore =
          log.indexWhere((c) => c.first == '/ip/hotspot/profile/print', restoreIdx);
      expect(readAfterRestore, greaterThan(restoreIdx));
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P0 rollback: restore command failure reports rollbackVerified=false', () async {
      rosServer.verifyReadBackValue = 'wrong-dir';
      rosServer.failRestoreSet = true;

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PROFILE_SWITCH_FAILED');
      expect(ex.rollbackAttempted, isTrue);
      expect(ex.rollbackVerified, isFalse);
      expect(ex.message, contains('rollbackVerified=false'));
      // The router stayed on the staging value — the failure is NOT hidden
      expect(rosServer._profileHtmlDirectory, 'hotspot-staging');
    });

    test('P0 rollback: read failure after a successful restore reports rollbackVerified=false', () async {
      rosServer.verifyReadBackValue = 'wrong-dir';
      rosServer.failRollbackRead = true;

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PROFILE_SWITCH_FAILED');
      expect(ex.rollbackAttempted, isTrue);
      expect(ex.rollbackVerified, isFalse);
      expect(ex.message, contains('profile read failed after restore'));
      // The restore command ran, but no restore success is claimed without a read
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P0 rollback: value mismatch after restore reports rollbackVerified=false', () async {
      rosServer.verifyReadBackValue = 'wrong-dir';
      rosServer.rollbackReadBackValue = 'stale-value';

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PROFILE_SWITCH_FAILED');
      expect(ex.rollbackAttempted, isTrue);
      expect(ex.rollbackVerified, isFalse);
      expect(ex.message, contains('لا تطابق القيمة الأصلية'));
      // The restore command itself persisted the original value
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P1 size: missing size attribute fails verification and never switches the profile', () async {
      rosServer.omitSizeForPaths.add('hotspot-staging/login.html');

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PORTAL_FILE_SIZE_MISSING');
      expect(didSwitchProfile(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P1 size: a root file with the same basename never satisfies verification', () async {
      // Root file with the EXACT expected bytes: the old basename fallback
      // would have accepted it; the full-path rule must reject it.
      rosServer.seedFile(
          'login.html', utf8.encode('<html><body>Portal</body></html>').length);
      rosServer.dropStagingWrites = true;

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PORTAL_FILE_NOT_FOUND_IN_TARGET_DIR');
      expect(didSwitchProfile(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P1 size: a stored size different from the bytes sent fails verification', () async {
      rosServer.inflateWrites = true;

      final ex = await expectPublishFailure(publish());

      expect(ex.code, 'PORTAL_FILE_SIZE_MISMATCH');
      expect(didSwitchProfile(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('P0 single profile: only the resolved profile is updated — others untouched', () async {
      rosServer.extraProfiles['other-prof'] = 'other-dir';

      final res = await publish();

      expect(res['success'], isTrue);
      expect(res['profileUpdated'], 'hsprof1');
      expect(res['allProfilesUpdated'], ['hsprof1']);

      final setCommands = rosServer.commandLog
          .where((c) => c.first == '/ip/hotspot/profile/set')
          .toList();
      expect(setCommands.length, 1);
      expect(setCommands.single, contains('=.id=*p1'));
      expect(rosServer.extraProfiles['other-prof'], 'other-dir');
    });

    test('P0 no early success: a failed verification never returns a success result', () async {
      // Truncated upload → size mismatch → hard failure before any switch
      rosServer.omitSizeForPaths.add('hotspot-staging/login.html');

      await expectPublishFailure(publish());

      // No success-shaped result can exist: the profile is untouched and no
      // profile/set command was ever issued.
      expect(rosServer._profileHtmlDirectory, 'hotspot');
      expect(didSwitchProfile(), isFalse);
    });

    // --- Unified target resolution: the mandatory publish states -----------
    // (mirror of apps/api/src/modules/portal/hotspot-target-resolution.spec.ts)

    test('resolution: no Hotspot server at all → NO_HOTSPOT_SERVER, nothing written', () async {
      rosServer.hideHotspotServers = true;

      final ex = await expectPublishFailure(publish(applyToProfile: ''));

      expect(ex.code, 'NO_HOTSPOT_SERVER');
      expect(ex.message, contains('لا يوجد أي Hotspot Server'));
      expect(didUpload(), isFalse);
      expect(didSwitchProfile(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('resolution: only a DISABLED server → NO_HOTSPOT_SERVER (profile ≠ service)', () async {
      rosServer.hotspotServerDisabled = true;

      final ex = await expectPublishFailure(publish(applyToProfile: ''));

      expect(ex.code, 'NO_HOTSPOT_SERVER');
      expect(ex.message, contains('معطّل'));
      expect(didUpload(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('resolution: profile exists but no server binds it → PROFILE_NOT_BOUND_TO_SERVER', () async {
      rosServer.extraProfiles['orphan'] = 'hotspot';

      final ex = await expectPublishFailure(publish(applyToProfile: 'orphan'));

      expect(ex.code, 'PROFILE_NOT_BOUND_TO_SERVER');
      expect(ex.message, contains('وجود البروفايل وحده ليس دليلاً'));
      expect(didUpload(), isFalse);
      expect(rosServer.extraProfiles['orphan'], 'hotspot');
    });

    test('resolution: a requested profile that does not exist is never substituted', () async {
      final ex = await expectPublishFailure(publish(applyToProfile: 'ghost-profile'));

      expect(ex.code, 'REQUESTED_PROFILE_NOT_FOUND');
      expect(ex.message, contains('ghost-profile'));
      expect(ex.message, contains('hsprof1'));
      expect(didUpload(), isFalse);
    });

    test('resolution: servers on DIFFERENT profiles → AMBIGUOUS_SERVER (no first-wins)', () async {
      rosServer.extraProfiles['hsprof2'] = 'hotspot';
      rosServer.extraHotspotServers.add({
        '.id': '*s2',
        'name': 'hs-second',
        'interface': 'wlan2',
        'profile': 'hsprof2',
      });

      final ex = await expectPublishFailure(publish(applyToProfile: ''));

      expect(ex.code, 'AMBIGUOUS_SERVER');
      expect(ex.candidates, hasLength(2));
      expect(didUpload(), isFalse);
      expect(didSwitchProfile(), isFalse);
    });

    test('resolution: clientInterface removes the ambiguity instead of guessing', () async {
      rosServer.extraProfiles['hsprof2'] = 'hotspot';
      rosServer.extraHotspotServers.add({
        '.id': '*s2',
        'name': 'hs-second',
        'interface': 'wlan2',
        'profile': 'hsprof2',
      });

      final res = await publish(applyToProfile: '', clientInterface: 'bridge-local');

      expect(res['success'], isTrue);
      expect(res['profileUpdated'], 'hsprof1');
      expect(res['serverInterface'], 'bridge-local');
      expect(res['serverAmbiguous'], isFalse);
    });

    test('resolution: clientInterface that no server serves → INTERFACE_NOT_SERVED', () async {
      final ex = await expectPublishFailure(
        publish(applyToProfile: '', clientInterface: 'wlan9'),
      );

      expect(ex.code, 'INTERFACE_NOT_SERVED');
      expect(ex.message, contains('bridge-local'));
      expect(ex.candidates, isNotEmpty);
      expect(didUpload(), isFalse);
    });

    test('resolution: a failed server-list read is never swallowed → ROUTER_READ_FAILED', () async {
      rosServer.failHotspotServerRead = true;

      final ex = await expectPublishFailure(publish(applyToProfile: ''));

      expect(ex.code, 'ROUTER_READ_FAILED');
      expect(ex.message, contains('لم يتم تغيير html-directory'));
      expect(didUpload(), isFalse);
      expect(didSwitchProfile(), isFalse);
      expect(rosServer._profileHtmlDirectory, 'hotspot');
    });

    test('resolution: several servers on the SAME profile publish safely and REPORT it', () async {
      rosServer.extraHotspotServers.add({
        '.id': '*s2',
        'name': 'hs-second',
        'interface': 'wlan2',
        'profile': 'hsprof1',
      });

      final res = await publish(applyToProfile: '');

      expect(res['success'], isTrue);
      expect(res['profileUpdated'], 'hsprof1');
      expect(res['serverAmbiguous'], isTrue);
      // No arbitrary single-server pick is ever reported.
      expect(res['serverInterface'], isNull);
      expect(
        (res['resolutionNotes'] as List).join(' '),
        contains('لم يتم اختيار خادم واحد عشوائياً'),
      );
    });

    test('P0 no false success: unproven HTTP/auth stages are labelled, never claimed', () async {
      final res = await publish();

      expect(res['success'], isTrue);
      final v = res['verification'] as Map<String, dynamic>;

      // This environment has no reachable portal and no credential round-trip.
      expect(v['authentication']['status'], 'NOT_TESTED');
      expect(v['fullyOperational'], isFalse);
      expect(res['message'], contains('لا يعني أن البوابة تعمل بالكامل'));
    });
  });
}
