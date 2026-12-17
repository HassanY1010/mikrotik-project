import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/router_provisioning_models.dart';
import 'package:mobile/core/services/mikrotik_discovery_service.dart';

/// The 18 collection keys the backend tracks (SNAPSHOT_COLLECTION_KEYS in
/// router-provisioning.service.ts). Every key must be present in every
/// snapshot the app produces, otherwise the backend cannot tell an unread
/// collection from an empty one.
const List<String> kBackendCollectionKeys = [
  'interfaces',
  'bridges',
  'bridgePorts',
  'ipAddresses',
  'routes',
  'dhcpServers',
  'dhcpNetworks',
  'dhcpClients',
  'pools',
  'hotspotServers',
  'hotspotServerProfiles',
  'hotspotUserProfiles',
  'natRules',
  'filterRules',
  'mangleRules',
  'pppoeClients',
  // Active Hotspot sessions: gates the backend's CLEAN_SETUP foreign-server
  // cleanup (only a proven 'OK' + zero count may authorise a removal).
  'activeHotspotSessions',
  // GLOBAL Hotspot users: gates the backend's user-profile cleanup (R3) —
  // only a proven 'OK' read may declare a profile unreferenced.
  'hotspotUsers',
];

class _AllowLocalHttpOverrides extends HttpOverrides {}

// ---------------------------------------------------------------------------
// Binary API framing (RouterOS: length-prefixed words, 0x00 sentence terminator)
// ---------------------------------------------------------------------------
List<int> _encodeWord(String word) {
  final bytes = utf8.encode(word);
  final len = bytes.length;
  if (len < 0x80) return [len, ...bytes];
  return [((len >> 8) | 0x80), (len & 0xff), ...bytes];
}

List<int> _encodeSentence(List<String> words) {
  final out = <int>[];
  for (final w in words) {
    out.addAll(_encodeWord(w));
  }
  out.add(0);
  return out;
}

List<List<String>> _decodeSentencesFromBuffer(List<int> buffer) {
  final sentences = <List<String>>[];
  final words = <String>[];
  var i = 0;
  while (i < buffer.length) {
    final b = buffer[i];
    if (b == 0) {
      sentences.add(List<String>.from(words));
      words.clear();
      i++;
      continue;
    }
    int len;
    if (b & 0x80 != 0) {
      if (i + 1 >= buffer.length) break;
      len = ((b & 0x7F) << 8) | buffer[i + 1];
      i += 2;
    } else {
      len = b;
      i++;
    }
    if (i + len > buffer.length) break;
    words.add(utf8.decode(buffer.sublist(i, i + len)));
    i += len;
  }
  return sentences;
}

/// Minimal RouterOS Binary API server used to prove that a FAILED collection
/// read is surfaced instead of being swallowed into an empty table.
class _BinaryDiscoveryMockServer {
  _BinaryDiscoveryMockServer({required this.failPrintPaths});

  /// Print paths that answer with `!trap` (read failure).
  final Set<String> failPrintPaths;

  late final ServerSocket _server;
  final List<String> receivedCommands = [];

  int get port => _server.port;

  Future<void> start() async {
    _server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    _server.listen(_handleClient);
  }

  Future<void> stop() async {
    await _server.close();
  }

  void _handleClient(Socket socket) {
    final rx = <int>[];
    var handled = 0;
    socket.listen((chunk) {
      rx.addAll(chunk);
      final sentences = _decodeSentencesFromBuffer(rx);
      while (handled < sentences.length) {
        final s = sentences[handled++];
        if (s.isEmpty) continue;
        receivedCommands.add(s.first);
        socket.add(_replyFor(s.first));
      }
    });
  }

  List<int> _replyFor(String cmd) {
    if (cmd == '/login') {
      return _encodeSentence(['!done']);
    }
    if (failPrintPaths.contains(cmd)) {
      return [
        ..._encodeSentence(['!trap', '=message=failure: cannot read table']),
        ..._encodeSentence(['!done']),
      ];
    }
    switch (cmd) {
      case '/system/resource/print':
        return [
          ..._encodeSentence([
            '!re',
            '=version=7.16.2 (stable)',
            '=board-name=hAP ax2',
            '=cpu-load=12',
            '=uptime=1d02:03:04',
          ]),
          ..._encodeSentence(['!done']),
        ];
      case '/system/resource/cpu/print':
        return [
          ..._encodeSentence(['!re', '=load=12']),
          ..._encodeSentence(['!done']),
        ];
      case '/interface/print':
        return [
          ..._encodeSentence(['!re', '=.id=*1', '=name=ether1', '=type=ether']),
          ..._encodeSentence(['!re', '=.id=*2', '=name=ether2', '=type=ether']),
          ..._encodeSentence(['!done']),
        ];
      case '/ip/dns/print':
        return [
          ..._encodeSentence(['!re', '=servers=8.8.8.8', '=allow-remote-requests=yes']),
          ..._encodeSentence(['!done']),
        ];
      default:
        // Empty table (proven absence) for every other collection.
        return _encodeSentence(['!done']);
    }
  }
}

Map<String, dynamic> _resourceJson() => {
      'version': '7.16.2 (stable)',
      'board-name': 'hAP ax2',
      'cpu-load': '12',
      'free-memory': '${256 * 1024 * 1024}',
      'total-memory': '${512 * 1024 * 1024}',
      'free-hdd-space': '${48 * 1024 * 1024}',
      'total-hdd-space': '${128 * 1024 * 1024}',
      'uptime': '1d02:03:04',
    };

/// Runs [discoverLocally] against a local REST mock where [failPaths] (RouterOS
/// paths such as `/ip/pool`) answer with HTTP 500.
Future<RouterDiscoverySnapshotModel> _discoverViaRestMock({
  required Set<String> failPaths,
}) async {
  return HttpOverrides.runWithHttpOverrides(() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    try {
      server.listen((HttpRequest req) async {
        final path = req.uri.path; // e.g. /rest/ip/pool
        final auth = req.headers.value('authorization');
        if (auth == null || !auth.startsWith('Basic ')) {
          req.response.statusCode = 401;
          await req.response.close();
          return;
        }
        if (failPaths.contains(path)) {
          req.response.statusCode = 500;
          req.response.headers.contentType = ContentType.json;
          req.response.write('{"message":"failure: internal error"}');
          await req.response.close();
          return;
        }

        dynamic body;
        switch (path) {
          case '/rest/system/resource':
            body = _resourceJson();
            break;
          case '/rest/interface':
            body = [
              {'name': 'ether1', '.id': '*1', 'type': 'ether'},
              {'name': 'ether2', '.id': '*2', 'type': 'ether'},
            ];
            break;
          case '/rest/ip/dns':
            body = {'servers': ['8.8.8.8'], 'allow-remote-requests': 'yes'};
            break;
          case '/rest/system/resource/cpu':
            body = [
              {'load': '12'}
            ];
            break;
          case '/rest/system/ntp/client/servers':
            body = <dynamic>[];
            break;
          default:
            body = <dynamic>[];
        }

        req.response
          ..statusCode = 200
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(body));
        await req.response.close();
      });

      final discovery = MikrotikDiscoveryService();
      return await discovery.discoverLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'pass7',
        restPort: server.port,
        apiPort: 1,
        rosVersion: 'V7',
      );
    } finally {
      await server.close(force: true);
    }
  }, _AllowLocalHttpOverrides());
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('RouterDiscoverySnapshotModel.collectionReads contract', () {
    test('round-trips collectionReads through toJson/fromJson', () {
      const reads = {'pools': 'FAILED', 'interfaces': 'OK', 'natRules': 'NOT_READ'};
      const snap = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
        collectionReads: reads,
      );

      final json = snap.toJson();
      expect(json['collectionReads'], reads);

      final back = RouterDiscoverySnapshotModel.fromJson(json);
      expect(back.collectionReads, reads);
      expect(back.isComplete, isTrue);
    });

    test('malformed entries are dropped, never coerced into a successful read', () {
      final back = RouterDiscoverySnapshotModel.fromJson({
        'interfaces': <dynamic>[],
        'ipAddresses': <dynamic>[],
        'bridges': <dynamic>[],
        'hotspotServers': <dynamic>[],
        'collectionReads': {
          'pools': 'OK',
          'natRules': 'yes', // unknown state
          'routes': 42, // non-string value
          'bridges': null, // null value
          123: 'OK', // non-string key
        },
      });

      expect(back.collectionReads, {'pools': 'OK'});
    });

    test('legacy snapshots without read metadata stay null (field-presence fallback)', () {
      final back = RouterDiscoverySnapshotModel.fromJson({
        'interfaces': <dynamic>[],
        'ipAddresses': <dynamic>[],
        'bridges': <dynamic>[],
        'hotspotServers': <dynamic>[],
      });

      expect(back.collectionReads, isNull);
      expect(back.toJson().containsKey('collectionReads'), isFalse);
    });

    test('an absent or empty map normalizes to null — never to all-OK', () {
      expect(RouterDiscoverySnapshotModel.normalizeCollectionReads(null), isNull);
      expect(RouterDiscoverySnapshotModel.normalizeCollectionReads('garbage'), isNull);
      expect(RouterDiscoverySnapshotModel.normalizeCollectionReads(<String, String>{}), isNull);
      expect(
        RouterDiscoverySnapshotModel.normalizeCollectionReads({'pools': 'MAYBE'}),
        isNull,
      );
    });

    test('a legacy snapshot without pppoeClients stays absent in toJson — never a proven empty list', () {
      final back = RouterDiscoverySnapshotModel.fromJson({
        'interfaces': <dynamic>[],
        'ipAddresses': <dynamic>[],
        'bridges': <dynamic>[],
        'hotspotServers': <dynamic>[],
      });

      expect(back.pppoeClients, isNull,
          reason: 'a snapshot that never read PPPoE clients must stay NOT_READ');
      expect(back.toJson().containsKey('pppoeClients'), isFalse,
          reason: 'omitting the key keeps the backend field-presence fallback fail-closed');
    });

    test('a snapshot that read PPPoE clients always serializes the field', () {
      const snap = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
        pppoeClients: [],
      );

      final json = snap.toJson();
      expect(json.containsKey('pppoeClients'), isTrue,
          reason: 'a proven read (even an empty list) must survive serialization');
      expect(RouterDiscoverySnapshotModel.fromJson(json).pppoeClients, isEmpty);
    });

    // ------------------------------------------------------------------
    // Active Hotspot sessions count: the field the backend's CLEAN_SETUP
    // foreign-server cleanup relies on. Absence must stay absence (never a
    // proven "0 sessions"), a proven read must round-trip, and malformed
    // values must degrade to the unknown state.
    // ------------------------------------------------------------------
    test('a legacy snapshot without activeHotspotSessionsCount stays absent in toJson', () {
      final back = RouterDiscoverySnapshotModel.fromJson({
        'interfaces': <dynamic>[],
        'ipAddresses': <dynamic>[],
        'bridges': <dynamic>[],
        'hotspotServers': <dynamic>[],
      });

      expect(back.activeHotspotSessionsCount, isNull,
          reason: 'a snapshot that never read the sessions table must stay NOT_READ');
      expect(back.toJson().containsKey('activeHotspotSessionsCount'), isFalse,
          reason: 'omitting the key keeps the backend fail-closed (never "0 sessions")');
    });

    test('a proven sessions count round-trips through toJson/fromJson', () {
      const snap = RouterDiscoverySnapshotModel(
        interfaces: [],
        ipAddresses: [],
        bridges: [],
        hotspotServers: [],
        activeHotspotSessionsCount: 0,
      );

      final json = snap.toJson();
      expect(json.containsKey('activeHotspotSessionsCount'), isTrue);
      expect(json['activeHotspotSessionsCount'], 0);
      expect(RouterDiscoverySnapshotModel.fromJson(json).activeHotspotSessionsCount, 0);
    });

    test('a malformed sessions count degrades to null — never to a proven zero', () {
      final back = RouterDiscoverySnapshotModel.fromJson({
        'interfaces': <dynamic>[],
        'ipAddresses': <dynamic>[],
        'bridges': <dynamic>[],
        'hotspotServers': <dynamic>[],
        'activeHotspotSessionsCount': 'nobody', // non-numeric garbage
      });

      expect(back.activeHotspotSessionsCount, isNull);
      expect(back.toJson().containsKey('activeHotspotSessionsCount'), isFalse);
    });
  });

  group('REST discovery records per-collection read state', () {
    test('a failed /ip/pool read is FAILED while the other collections stay OK', () async {
      final snapshot = await _discoverViaRestMock(failPaths: {'/rest/ip/pool'});

      final reads = snapshot.collectionReads;
      expect(reads, isNotNull, reason: 'the snapshot must carry read metadata');
      expect(reads!.keys.toSet(), kBackendCollectionKeys.toSet(),
          reason: 'all 17 backend collection keys must be present');

      // The defect: a failed pool read used to look like "no pools exist",
      // which authorised creating a pool that already had such a name.
      expect(reads['pools'], 'FAILED');
      expect(reads['interfaces'], 'OK');
      expect(reads['natRules'], 'OK');
      expect(reads['hotspotServerProfiles'], 'OK');
      expect(reads['hotspotUserProfiles'], 'OK');
      expect(reads['dhcpServers'], 'OK');

      // A failed read also means the snapshot is incomplete.
      expect(snapshot.isComplete, isFalse);
      // Empty list on the wire, but explicitly NOT proven absence.
      expect(snapshot.pools, isEmpty);
    });

    test('a fully readable router reports every collection as OK and complete', () async {
      final snapshot = await _discoverViaRestMock(failPaths: <String>{});

      final reads = snapshot.collectionReads;
      expect(reads, isNotNull);
      expect(reads!.length, kBackendCollectionKeys.length);
      for (final key in kBackendCollectionKeys) {
        expect(reads[key], 'OK', reason: '$key must be proven readable');
      }
      expect(snapshot.isComplete, isTrue);
    });

    test('a failed core read never yields a snapshot that claims OK for it', () async {
      final snapshot = await _discoverViaRestMock(failPaths: {'/rest/ip/firewall/nat'});

      final reads = snapshot.collectionReads!;
      expect(reads['natRules'], 'FAILED');
      expect(reads['interfaces'], 'OK');
      expect(snapshot.isComplete, isFalse);
    });

    test('a failed /interface/pppoe-client read is FAILED, never a proven empty list', () async {
      final snapshot = await _discoverViaRestMock(failPaths: {'/rest/interface/pppoe-client'});

      final reads = snapshot.collectionReads!;
      expect(reads['pppoeClients'], 'FAILED',
          reason: 'the smart PPPoE gate must never see this as proven absence');
      expect(reads['interfaces'], 'OK');
      expect(reads['pools'], 'OK');
      expect(snapshot.isComplete, isFalse);
      // Empty on the wire, but explicitly NOT proven absence.
      expect(snapshot.pppoeClients, isEmpty);
      expect(snapshot.toJson()['pppoeClients'], isEmpty);
    });

    test('a fully readable REST snapshot carries the pppoeClients read result', () async {
      final snapshot = await _discoverViaRestMock(failPaths: <String>{});

      expect(snapshot.pppoeClients, isNotNull);
      final json = snapshot.toJson();
      expect(json.containsKey('pppoeClients'), isTrue);
      expect(json['pppoeClients'], isEmpty);
      expect(snapshot.collectionReads!['pppoeClients'], 'OK');
    });

    test('a failed /ip/hotspot/active read is FAILED with a NULL count — never "0 sessions"', () async {
      final snapshot = await _discoverViaRestMock(failPaths: {'/rest/ip/hotspot/active'});

      final reads = snapshot.collectionReads!;
      expect(reads['activeHotspotSessions'], 'FAILED',
          reason: 'the CLEAN_SETUP cleanup gate must never see this as proven idle');
      expect(snapshot.activeHotspotSessionsCount, isNull,
          reason: 'a failed read must not fabricate a zero count');
      expect(snapshot.toJson().containsKey('activeHotspotSessionsCount'), isFalse);
      expect(reads['hotspotServers'], 'OK');
    });

    test('a fully readable REST snapshot carries a proven sessions count', () async {
      final snapshot = await _discoverViaRestMock(failPaths: <String>{});

      expect(snapshot.collectionReads!['activeHotspotSessions'], 'OK');
      expect(snapshot.activeHotspotSessionsCount, 0,
          reason: 'the mock router has no active sessions — proven by a successful read');
      expect(snapshot.toJson()['activeHotspotSessionsCount'], 0);
    });
  });

  group('Binary API discovery records per-collection read state', () {
    test('a failed /ip/pool/print is FAILED instead of an empty (absent) table', () async {
      final server = _BinaryDiscoveryMockServer(failPrintPaths: {'/ip/pool/print'});
      await server.start();
      addTearDown(() => server.stop());

      final discovery = MikrotikDiscoveryService();
      final snapshot = await discovery.discoverLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        apiPort: server.port,
        restPort: 1, // no REST listener: forces the Binary API fallback
        rosVersion: 'V7',
      );

      expect(server.receivedCommands, contains('/login'));
      expect(server.receivedCommands, contains('/ip/pool/print'));
      // The PPPoE collection is part of the same tracked read contract.
      expect(server.receivedCommands, contains('/interface/pppoe-client/print'));

      final reads = snapshot.collectionReads;
      expect(reads, isNotNull);
      expect(reads!.keys.toSet(), kBackendCollectionKeys.toSet());
      expect(reads['pools'], 'FAILED');
      expect(reads['interfaces'], 'OK');
      expect(reads['natRules'], 'OK');
      expect(reads['hotspotServerProfiles'], 'OK');

      // The Binary path used to hard-code isComplete: true regardless of the
      // failed prints — a failure must mark the snapshot incomplete.
      expect(snapshot.isComplete, isFalse);
      expect(snapshot.pools, isEmpty, reason: 'empty must not mean proven absence');
    });

    test('a fully readable Binary router reports every collection as OK', () async {
      final server = _BinaryDiscoveryMockServer(failPrintPaths: <String>{});
      await server.start();
      addTearDown(() => server.stop());

      final discovery = MikrotikDiscoveryService();
      final snapshot = await discovery.discoverLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        apiPort: server.port,
        restPort: 1,
        rosVersion: 'V7',
      );

      final reads = snapshot.collectionReads;
      expect(reads, isNotNull);
      expect(reads!.length, kBackendCollectionKeys.length);
      for (final key in kBackendCollectionKeys) {
        expect(reads[key], 'OK', reason: '$key must be proven readable');
      }
      expect(snapshot.isComplete, isTrue);
      // Proven by the successful read: the mock router has nobody online.
      expect(snapshot.activeHotspotSessionsCount, 0);
      expect(snapshot.toJson()['activeHotspotSessionsCount'], 0);
    });

    test('a failed /ip/hotspot/active/print is FAILED with a NULL count — never "0 sessions"', () async {
      final server = _BinaryDiscoveryMockServer(failPrintPaths: {'/ip/hotspot/active/print'});
      await server.start();
      addTearDown(() => server.stop());

      final discovery = MikrotikDiscoveryService();
      final snapshot = await discovery.discoverLocally(
        host: '127.0.0.1',
        username: 'admin',
        password: 'secret',
        apiPort: server.port,
        restPort: 1,
        rosVersion: 'V7',
      );

      final reads = snapshot.collectionReads!;
      expect(reads['activeHotspotSessions'], 'FAILED',
          reason: 'the CLEAN_SETUP cleanup gate must never see this as proven idle');
      expect(snapshot.activeHotspotSessionsCount, isNull,
          reason: 'a failed read must not fabricate a zero count');
      expect(snapshot.toJson().containsKey('activeHotspotSessionsCount'), isFalse);
      expect(reads['hotspotServers'], 'OK');
    });
  });
}
