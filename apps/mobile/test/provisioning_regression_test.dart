/// 14-case provisioning reliability regression suite.
///
/// Every binary-path case here runs the PRODUCTION execution engine
/// (`MikrotikDiscoveryService.executePlanLocally` — STAGE 1 backup / STAGE 2
/// apply / STAGE 3 verify) against an in-test, stateful fake RouterOS
/// Binary-API server bound to `127.0.0.1` on an ephemeral port. Nothing in
/// this file ever talks to a real router or device: every `!done`, `!re`,
/// `!trap`, `!fatal` and socket-drop is scripted by [_FakeRouterOS].
///
/// Cases 12 and 14 are pure engine/parity cases and need no socket.
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/models/router_provisioning_models.dart';
import 'package:mobile/core/services/mikrotik_discovery_service.dart';
import 'package:mobile/core/services/provisioning_verification.dart';

// ---------------------------------------------------------------------------
// Binary wire protocol helpers — an exact mirror of the production client's
// length-prefixed word framing (a zero-length word terminates a sentence).
// ---------------------------------------------------------------------------

Uint8List _encodeWord(String word) {
  final data = utf8.encode(word);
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
  } else {
    final v = len | 0xE0000000;
    out.add([
      (v >> 24) & 0xFF,
      (v >> 16) & 0xFF,
      (v >> 8) & 0xFF,
      v & 0xFF,
    ]);
  }
  out.add(data);
  return out.toBytes();
}

({int length, int headerBytes})? _decodeLength(List<int> b, int offset) {
  if (offset >= b.length) return null;
  final c = b[offset];
  if ((c & 0x80) == 0) return (length: c, headerBytes: 1);
  if ((c & 0xC0) == 0x80) {
    if (b.length < offset + 2) return null;
    return (length: ((c & ~0x80) << 8) + b[offset + 1], headerBytes: 2);
  }
  if ((c & 0xE0) == 0xC0) {
    if (b.length < offset + 3) return null;
    return (
      length: ((c & ~0xC0) << 16) + (b[offset + 1] << 8) + b[offset + 2],
      headerBytes: 3,
    );
  }
  if ((c & 0xF0) == 0xE0) {
    if (b.length < offset + 4) return null;
    return (
      length: ((c & ~0xE0) << 24) +
          (b[offset + 1] << 16) +
          (b[offset + 2] << 8) +
          b[offset + 3],
      headerBytes: 4,
    );
  }
  if (b.length < offset + 5) return null;
  return (
    length: (b[offset + 1] << 24) +
        (b[offset + 2] << 16) +
        (b[offset + 3] << 8) +
        b[offset + 4],
    headerBytes: 5,
  );
}

({List<String> words, int consumed})? _tryDecodeSentence(List<int> b, int start) {
  var offset = start;
  final words = <String>[];
  while (true) {
    final hdr = _decodeLength(b, offset);
    if (hdr == null) return null;
    if (b.length < offset + hdr.headerBytes + hdr.length) return null;
    if (hdr.length == 0) {
      return (words: words, consumed: offset + hdr.headerBytes);
    }
    final wordStart = offset + hdr.headerBytes;
    final wordEnd = wordStart + hdr.length;
    words.add(
      utf8.decode(b.sublist(wordStart, wordEnd), allowMalformed: true),
    );
    offset = wordEnd;
  }
}

// ---------------------------------------------------------------------------
// A stateful fake RouterOS Binary-API server.
// ---------------------------------------------------------------------------

class _FakeRouterOS {
  _FakeRouterOS._(this._server) {
    port = _server.port;
  }

  final ServerSocket _server;
  late final int port;

  /// When set, a command with this exact path (e.g. `/ip/pool/add`) replies
  /// with a single `!fatal` sentence (the router kills the session).
  String? fatalOnCommand;
  String fatalMessage = 'failure: scripted !fatal session kill';

  /// When set, a command with this exact path replies `!trap` + `!done`
  /// (RouterOS reports the failure but the session survives).
  String? trapOnCommand;
  String trapMessage = 'failure: input does not match any value (4)';

  /// Commands answered with `!done` whose object is NEVER stored in
  /// [state] — models "the router accepted it but it never materialised".
  final Set<String> swallowAdds = <String>{};

  /// When set, `<path>/print` destroys the socket mid-reply — models a read
  /// failure while STAGE 3 is verifying.
  String? dropOnPrint;

  /// When true, `/ping` answers with zero `!re` rows (0 replies received).
  bool pingReturnsNoRows = false;

  /// Addresses that never reply to `/ping` (models a filtered / blocked
  /// external test destination). Checked before [pingReachableTargets].
  final Set<String> pingUnreachableTargets = <String>{};

  /// When non-empty, ONLY these `/ping` addresses reply — every other target
  /// (e.g. the default-route gateway) times out.
  final Set<String> pingReachableTargets = <String>{};

  /// Simulated live router tables, keyed by collection path
  /// (`/interface/bridge`, `/ip/pool`, …).
  final Map<String, List<Map<String, String>>> state =
      <String, List<Map<String, String>>>{};

  int _nextId = 1;
  final List<Socket> _connections = <Socket>[];

  static Future<_FakeRouterOS> start() async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final fake = _FakeRouterOS._(server);
    server.listen(fake._onConnection);
    return fake;
  }

  /// Pre-seeds an object that already lives on the router (gets a fresh `.id`).
  void seed(String collection, Map<String, String> row) {
    final rows =
        state.putIfAbsent(collection, () => <Map<String, String>>[]);
    final withId = Map<String, String>.from(row);
    withId.putIfAbsent('.id', () => '*${_nextId++}');
    rows.add(withId);
  }

  /// Live rows of a collection as STAGE 3 would read them.
  List<Map<String, String>> live(String collection) =>
      state[collection] ?? <Map<String, String>>[];

  Future<void> close() async {
    for (final c in _connections) {
      try {
        c.destroy();
      } catch (_) {
        // Already gone.
      }
    }
    await _server.close();
  }

  void _onConnection(Socket socket) {
    _connections.add(socket);
    final buffer = <int>[];
    socket.listen(
      (data) {
        buffer.addAll(data);
        while (true) {
          final decoded = _tryDecodeSentence(buffer, 0);
          if (decoded == null) break;
          buffer.removeRange(0, decoded.consumed);
          if (decoded.words.isEmpty) continue;
          _process(socket, decoded.words);
        }
      },
      onError: (_) {},
      onDone: () {},
    );
  }

  void _reply(Socket socket, List<List<String>> sentences) {
    final out = BytesBuilder(copy: false);
    for (final sentence in sentences) {
      for (final word in sentence) {
        out.add(_encodeWord(word));
      }
      out.addByte(0);
    }
    try {
      socket.add(out.toBytes());
    } catch (_) {
      // The scripted drop already closed it — the client observes the loss.
    }
  }

  static const List<String> _done = <String>['!done'];

  void _process(Socket socket, List<String> words) {
    final cmd = words.first;
    final attrs = <String, String>{};
    for (final w in words.skip(1)) {
      if (!w.startsWith('=')) continue;
      final eq = w.indexOf('=', 1);
      if (eq > 1) attrs[w.substring(1, eq)] = w.substring(eq + 1);
    }

    // Authentication and the real STAGE-1 pre-execution backup both succeed.
    if (cmd == '/login' || cmd == '/system/backup/save') {
      _reply(socket, <List<String>>[_done]);
      return;
    }

    if (cmd == '/ping') {
      final address = attrs['address'] ?? '';
      final replies = !pingReturnsNoRows &&
          !pingUnreachableTargets.contains(address) &&
          (pingReachableTargets.isEmpty ||
              pingReachableTargets.contains(address));
      if (!replies) {
        _reply(socket, <List<String>>[_done]);
      } else {
        _reply(socket, <List<String>>[
          <String>['!re', '=time=1ms', '=seq=0'],
          <String>['!re', '=time=2ms', '=seq=1'],
          <String>['!re', '=time=3ms', '=seq=2'],
          _done,
        ]);
      }
      return;
    }

    if (cmd.endsWith('/add')) {
      final collection = cmd.substring(0, cmd.length - '/add'.length);

      if (fatalOnCommand == cmd) {
        _reply(socket, <List<String>>[
          <String>['!fatal', '=message=$fatalMessage'],
        ]);
        return;
      }
      if (trapOnCommand == cmd) {
        _reply(socket, <List<String>>[
          <String>['!trap', '=message=$trapMessage'],
          _done,
        ]);
        return;
      }
      if (swallowAdds.contains(cmd)) {
        _reply(socket, <List<String>>[_done]);
        return;
      }

      final rows = state.putIfAbsent(
        collection,
        () => <Map<String, String>>[],
      );
      final unique = attrs['name'] ?? attrs['address'];
      if (unique != null &&
          rows.any((r) => r['name'] == unique || r['address'] == unique)) {
        _reply(socket, <List<String>>[
          <String>['!trap', '=message=failure: already have $unique with this name'],
          _done,
        ]);
        return;
      }
      rows.add(<String, String>{'.id': '*${_nextId++}', ...attrs});
      _reply(socket, <List<String>>[_done]);
      return;
    }

    if (cmd.endsWith('/print')) {
      final collection = cmd.substring(0, cmd.length - '/print'.length);
      if (dropOnPrint == collection) {
        socket.destroy();
        return;
      }
      final rows = state[collection] ?? const <Map<String, String>>[];
      _reply(socket, <List<String>>[
        for (final row in rows)
          <String>[
            '!re',
            for (final e in row.entries) '=${e.key}=${e.value}',
          ],
        _done,
      ]);
      return;
    }

    if (cmd.endsWith('/set')) {
      final collection = cmd.substring(0, cmd.length - '/set'.length);
      final id = attrs['.id'];
      final rows = state[collection];
      if (rows != null && id != null) {
        for (final row in rows) {
          if (row['.id'] == id) {
            attrs.forEach((k, v) {
              if (k != '.id') row[k] = v;
            });
            break;
          }
        }
      }
      _reply(socket, <List<String>>[_done]);
      return;
    }

    if (cmd.endsWith('/remove') || cmd.endsWith('/delete')) {
      final suffix = cmd.endsWith('/remove') ? '/remove' : '/delete';
      final collection = cmd.substring(0, cmd.length - suffix.length);
      final id = attrs['.id'];
      state[collection]?.removeWhere((r) => r['.id'] == id);
      _reply(socket, <List<String>>[_done]);
      return;
    }

    // Unknown / singleton paths (`/file`, `/system/identity`, …).
    _reply(socket, <List<String>>[_done]);
  }
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

Future<ProvisionApplyResult> _execute(
  _FakeRouterOS server,
  List<GeneratedCommandModel> commands, {
  String? internetProbeTarget,
}) {
  final service = MikrotikDiscoveryService();
  return service.executePlanLocally(
    host: '127.0.0.1',
    apiPort: server.port,
    restPort: 18080,
    username: 'admin',
    password: 'admin',
    commands: commands,
    rosVersion: 'V7',
    useSsl: false,
    internetProbeTarget: internetProbeTarget,
  );
}

// Realistic plan commands, shaped like the ones emitted by
// `router-provisioning.service.ts` / `base-routeros.adapter.ts`.
const GeneratedCommandModel _bridgeAdd = GeneratedCommandModel(
  stage: 'LAN_BRIDGE',
  command:
      '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge',
);

const GeneratedCommandModel _poolAdd = GeneratedCommandModel(
  stage: 'IP_POOL',
  command:
      '/ip/pool/add =name=sudafi-pool =ranges=10.5.50.10-10.5.50.100 '
      '=comment=SudaFi Hotspot Pool',
);

const GeneratedCommandModel _wanIpAdd = GeneratedCommandModel(
  stage: 'WAN_IP',
  command:
      '/ip/address/add =address=203.0.113.5/24 =interface=ether1 '
      '=comment=SudaFi WAN Static',
);

const GeneratedCommandModel _defaultRouteAdd = GeneratedCommandModel(
  stage: 'WAN_ROUTE',
  command:
      '/ip/route/add =dst-address=0.0.0.0/0 =gateway=192.168.1.1 '
      '=comment=SudaFi Default Route',
);

const GeneratedCommandModel _defaultRouteAddExplicitlyEnabled =
    GeneratedCommandModel(
  stage: 'WAN_ROUTE',
  command:
      '/ip/route/add =dst-address=0.0.0.0/0 =gateway=192.168.1.1 '
      '=comment=SudaFi Default Route =disabled=no',
);

const GeneratedCommandModel _natMasqueradeAdd = GeneratedCommandModel(
  stage: 'NAT',
  command:
      '/ip/firewall/nat/add =chain=srcnat =out-interface=ether1 '
      '=action=masquerade =comment=SudaFi NAT Masquerade',
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Provisioning reliability — real executePlanLocally vs fake RouterOS', () {
    test(
      'case 1: accepted command whose object never appears in later reads is NOT verified',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // RouterOS answers `!done` but never materialises the object.
        server.swallowAdds.add('/interface/bridge/add');

        final result = await _execute(server, [_bridgeAdd]);

        // Acceptance alone: COMMAND_ACCEPTED is explicitly not a success state.
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'LAN_BRIDGE');
        expect(stage.status, ProvisionStatus.commandAccepted);
        expect(
          ProvisionStatus.isSuccessState(ProvisionStatus.commandAccepted),
          isFalse,
          reason: 'COMMAND_ACCEPTED must never be treated as a success state',
        );

        // The fresh read shows the object is missing → not verified.
        expect(result.success, isFalse,
            reason: 'an unverified plan must never become a full success');
        expect(result.failedStage, 'VERIFICATION');
        final check = result.verification.checks
            .singleWhere((c) => c.key == 'BRIDGE:bridge-hotspot');
        expect(check.state, 'FAILED');
        expect(result.verification.overallStatus, 'VERIFICATION_FAILED');
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
        expect(result.failureReason, contains('تعذر إعلان نجاح كامل'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 2: RouterOS !fatal reply fails execution (never a success)',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.fatalOnCommand = '/ip/pool/add';
        server.fatalMessage = 'failure: scripted fatal session kill';

        final result = await _execute(server, [_poolAdd]);

        expect(result.success, isFalse);
        expect(result.failedStage, 'IP_POOL');
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'IP_POOL');
        expect(stage.status, ProvisionStatus.failed);
        expect(stage.error, contains('scripted fatal session kill'));
        expect(result.failureReason, contains('scripted fatal session kill'));
        expect(ProvisionStatus.isSuccessState(stage.status), isFalse);
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 3: RouterOS !trap reply fails execution (never a success)',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.trapOnCommand = '/ip/pool/add';
        server.trapMessage = 'failure: input does not match any value (4)';

        final result = await _execute(server, [_poolAdd]);

        expect(result.success, isFalse);
        expect(result.failedStage, 'IP_POOL');
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'IP_POOL');
        expect(stage.status, ProvisionStatus.failed);
        expect(stage.error, contains('input does not match any value'));
        expect(
          result.failureReason,
          contains('input does not match any value'),
        );
        expect(ProvisionStatus.isSuccessState(stage.status), isFalse);
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 4: "already exists" with a matching live object → SKIPPED_VERIFIED, full success still possible',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.seed('/interface/bridge', <String, String>{
          'name': 'bridge-hotspot',
          'comment': 'SudaFi Hotspot Bridge',
        });

        final result = await _execute(server, [_bridgeAdd]);

        expect(result.success, isTrue,
            reason: 'a proven pre-existing match must still allow full success');
        expect(result.failedStage, isNull);
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'LAN_BRIDGE');
        expect(stage.status, ProvisionStatus.skippedVerified);
        expect(ProvisionStatus.isSuccessState(stage.status), isTrue);
        expect(result.verification.overallStatus, 'VERIFIED_READY');
        final check = result.verification.checks
            .singleWhere((c) => c.key == 'BRIDGE:bridge-hotspot');
        expect(check.state, 'VERIFIED');
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 5a: "already exists" with a DIFFERING live object → proven safe update, never a blind success',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.seed('/interface/bridge', <String, String>{
          'name': 'bridge-hotspot',
          'comment': 'Legacy Vendor Setup',
        });

        final result = await _execute(server, [_bridgeAdd]);

        // Success is allowed ONLY through a proven update + re-read.
        expect(result.success, isTrue,
            reason: 'success is allowed only after the update is read back');
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'LAN_BRIDGE');
        expect(stage.status, ProvisionStatus.verified,
            reason: 'the mismatch path must record a proven VERIFIED update');
        for (final s in result.executedStages) {
          expect(
            ProvisionStatus.isSuccessState(s.status),
            isTrue,
            reason:
                'stage ${s.stage} carries status ${s.status} without proof — no blind success',
          );
        }
        // The update really landed on the router and was read back.
        expect(
          server.live('/interface/bridge').single['comment'],
          'SudaFi Hotspot Bridge',
        );
        expect(result.verification.overallStatus, 'VERIFIED_READY');
        final check = result.verification.checks
            .singleWhere((c) => c.key == 'BRIDGE:bridge-hotspot');
        expect(check.state, 'VERIFIED');
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 5b: differing DISRUPTIVE object while clients are active → FAILED, never success',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.seed('/ip/pool', <String, String>{
          'name': 'sudafi-pool',
          'ranges': '10.5.50.20-10.5.50.200',
          'comment': 'Legacy Vendor Pool',
        });
        // One active lease blocks any disruptive update of /ip/pool.
        server.seed('/ip/dhcp-server/lease', <String, String>{
          'address': '10.5.50.10',
          'mac-address': '00:11:22:33:44:55',
          'status': 'bound',
        });

        final result = await _execute(server, [_poolAdd]);

        expect(result.success, isFalse,
            reason: 'a mismatched disruptive object must never be a blind success');
        expect(result.failedStage, 'IP_POOL');
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'IP_POOL');
        expect(stage.status, ProvisionStatus.failed);
        expect(ProvisionStatus.isSuccessState(stage.status), isFalse);
        expect(
          result.failureReason,
          contains('مستخدم/تأجير نشط'),
          reason: 'the blocked update must explain the active clients',
        );
        expect(
          result.failureReason,
          contains('already have'),
          reason: 'the original router error must be preserved',
        );
        // The pool must not have been silently modified.
        expect(
          server.live('/ip/pool').single['ranges'],
          '10.5.50.20-10.5.50.200',
        );
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 6: one verified object does not generalise — second required object missing ⇒ no full success',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.seed('/interface/bridge', <String, String>{
          'name': 'bridge-hotspot',
          'comment': 'SudaFi Hotspot Bridge',
        });
        // The second required object is accepted but never materialises.
        server.swallowAdds.add('/ip/pool/add');

        final result = await _execute(server, [_bridgeAdd, _poolAdd]);

        expect(result.success, isFalse,
            reason: 'verifying one object must not generalise to the whole plan');
        expect(result.failedStage, 'VERIFICATION');
        final bridgeCheck = result.verification.checks
            .singleWhere((c) => c.key == 'BRIDGE:bridge-hotspot');
        expect(bridgeCheck.state, 'VERIFIED',
            reason: 'the first object really exists and matches');
        final poolCheck = result.verification.checks
            .singleWhere((c) => c.key == 'POOL:sudafi-pool');
        expect(poolCheck.state, 'FAILED',
            reason: 'the second required object is absent on the live read');
        expect(result.verification.overallStatus, 'PARTIALLY_VERIFIED');
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 7: no IP address on the WAN interface in live reads ⇒ WAN not verified',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // Accepted, but never appears in /ip/address.
        server.swallowAdds.add('/ip/address/add');

        final result = await _execute(server, [_wanIpAdd]);

        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');
        final wanCheck = result.verification.checks
            .singleWhere((c) => c.key == 'IP_ADDRESS:ether1');
        expect(wanCheck.state, 'FAILED');
        expect(
          result.verification.wanConfigured,
          isFalse,
          reason: 'an absent WAN address must never be reported as configured',
        );
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 8: default route present but disabled in live reads ⇒ NOT verified',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // The only default route exists but is disabled / inactive.
        server.seed('/ip/route', <String, String>{
          'dst-address': '0.0.0.0/0',
          'gateway': '192.168.1.1',
          'comment': 'SudaFi Default Route',
          'disabled': 'yes',
          'active': 'no',
        });
        server.swallowAdds.add('/ip/route/add');

        final result = await _execute(server, [_defaultRouteAddExplicitlyEnabled]);

        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');
        final routeCheck =
            result.verification.checks.singleWhere((c) => c.key == 'DEFAULT_ROUTE');
        expect(
          routeCheck.state,
          'FAILED',
          reason: 'a disabled default route must not count as verified',
        );
        expect(routeCheck.detail, contains('disabled'));
        expect(result.verification.defaultRouteActive, isFalse);
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 9: a masquerade NAT rule alone must NOT prove security policies',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);

        final result = await _execute(server, [_natMasqueradeAdd]);

        // The masquerade rule itself IS proven by a fresh read…
        final natCheck = result.verification.checks
            .singleWhere((c) => c.key.startsWith('NAT:'));
        expect(natCheck.state, 'VERIFIED');

        // …but address translation is not a security policy. Filter/mangle
        // security policies were neither planned nor proven, so claiming the
        // security aspect verified would be a false claim.
        expect(
          result.verification.securityPoliciesVerified,
          isFalse,
          reason:
              'NAT masquerade alone must not set securityPoliciesVerified=true',
        );
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 9b: a plan with NO security checks must not claim securityPoliciesVerified',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.swallowAdds.add('/interface/bridge/add');

        final result = await _execute(server, [_bridgeAdd]);

        expect(
          result.verification.securityPoliciesVerified,
          isFalse,
          reason: 'an unproven security claim must never default to true',
        );
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 10: ping failure (0 replies) with a connectivity plan ⇒ no success + incomplete-verification diagnostics',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.pingReturnsNoRows = true;

        // The default route provisions connectivity → ping is required.
        // وجهة اختبار يزوّدها المشغّل صراحةً — الفحص الخارجي ينفَّذ فيها
        // ويعود بصفر حزم (FAILED) بدل أن يبقى UNKNOWN لغياب الوجهة.
        final result = await _execute(
          server,
          [_defaultRouteAdd],
          internetProbeTarget: '9.9.9.9',
        );

        expect(
          result.success,
          isFalse,
          reason: 'a failed ping must block success when connectivity is planned',
        );
        expect(result.failedStage, 'VERIFICATION');
        expect(result.verification.pingStatus, 'FAILED');
        expect(result.verification.internetReachable, isFalse);
        // The object checks themselves are fine — only the ping blocks.
        final routeCheck =
            result.verification.checks.singleWhere((c) => c.key == 'DEFAULT_ROUTE');
        expect(routeCheck.state, 'VERIFIED');

        final diag = result.verification.diagnosticsMessage;
        expect(diag, contains('تعذر إعلان نجاح كامل'));
        expect(diag, contains('Ping'));
        expect(
          diag,
          isNot(contains('تمت قراءة الحالة الفعلية')),
          reason: 'a failed ping must never produce a success message',
        );
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
        expect(result.failureReason, diag);
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 11: read failure during verification ⇒ UNKNOWN, never success, error not swallowed',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // The router drops the session when STAGE 3 reads the bridge table.
        server.dropOnPrint = '/interface/bridge';

        final result = await _execute(server, [_bridgeAdd]);

        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');
        final check = result.verification.checks
            .singleWhere((c) => c.key == 'BRIDGE:bridge-hotspot');
        expect(check.state, 'UNKNOWN');
        expect(
          check.detail,
          contains('/interface/bridge'),
          reason: 'the read error must be surfaced, not swallowed',
        );
        expect(result.verification.overallStatus, 'VERIFICATION_FAILED');
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
        expect(
          result.verification.diagnosticsMessage,
          contains('لم يتم التحقق'),
        );
        expect(result.failureReason, isNotNull);

        // The command was only accepted — that alone is never a success claim.
        final stage =
            result.executedStages.singleWhere((s) => s.stage == 'LAN_BRIDGE');
        expect(stage.status, ProvisionStatus.commandAccepted);
        expect(ProvisionStatus.isSuccessState(stage.status), isFalse);
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 13: full match after execution ⇒ VERIFIED + success=true (positive control)',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);

        final result = await _execute(
          server,
          [_bridgeAdd, _defaultRouteAdd],
          // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
          internetProbeTarget: '9.9.9.9',
        );

        expect(result.success, isTrue);
        expect(result.failedStage, isNull);
        expect(
          result.backupFilename,
          endsWith('.backup'),
          reason: 'proves the binary path (STAGE 1 pre-backup) actually ran',
        );
        expect(result.verification.overallStatus, 'VERIFIED_READY');
        expect(
          result.verification.checks.where((c) => c.state != 'VERIFIED').toList(),
          isEmpty,
          reason: 'every planned setting must be proven VERIFIED on a live read',
        );
        expect(result.verification.pingStatus, 'VERIFIED');
        expect(result.verification.internetReachable, isTrue);
        expect(result.verification.defaultRouteActive, isTrue);
        expect(
          result.verification.diagnosticsMessage,
          contains('تمت قراءة الحالة الفعلية'),
        );
        for (final s in result.executedStages) {
          expect(s.status, isNot(ProvisionStatus.failed));
          expect(s.status, isNot(ProvisionStatus.unknown));
          expect(s.status, isNot(ProvisionStatus.commandSent));
        }
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 14 (req 6): reachable gateway + FAILED external probe ⇒ no false success',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // الوجهة الخارجية المحددة وحدها لا تستجيب — البوابة (192.168.1.1) سليمة.
        server.pingUnreachableTargets.add('9.9.9.9');

        final result = await _execute(
          server,
          [_bridgeAdd, _defaultRouteAdd],
          internetProbeTarget: '9.9.9.9',
        );

        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');
        expect(result.verification.pingStatus, 'FAILED');
        expect(result.verification.internetReachable, isFalse);
        // البوابة تصلح (GATEWAY_REACHABLE) ولا تُعلَّم كنجاح إنترنت.
        expect(result.verification.gatewayPingStatus, 'VERIFIED');
        expect(result.verification.gatewayReachable, isTrue);
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
        final diag = result.verification.diagnosticsMessage;
        expect(diag, contains('تعذر إعلان نجاح كامل'));
        expect(diag, contains('فحص الاتصال الخارجي (Ping) فشل'));
        expect(diag, isNot(contains('تمت قراءة الحالة الفعلية')));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 15 (req 7): proven internet + FAILED gateway probe ⇒ full success with a gateway-only note',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        // الوجهة الخارجية وحدها تستجيب — البوابة (192.168.1.1) لا تستجيب.
        server.pingReachableTargets.add('9.9.9.9');

        final result = await _execute(
          server,
          [_bridgeAdd, _defaultRouteAdd],
          internetProbeTarget: '9.9.9.9',
        );

        expect(result.success, isTrue);
        expect(result.failedStage, isNull);
        expect(result.verification.overallStatus, 'VERIFIED_READY');
        expect(result.verification.pingStatus, 'VERIFIED');
        expect(result.verification.internetReachable, isTrue);
        // فشل البوابة مسجَّل كفحص بوابة فقط — لا يمنع النجاح ولا يُبلَّغ كفشل اتصال.
        expect(result.verification.gatewayPingStatus, 'FAILED');
        expect(result.verification.gatewayReachable, isFalse);
        final diag = result.verification.diagnosticsMessage;
        expect(diag, contains('GATEWAY_REACHABLE'));
        expect(diag, contains('وليست دليلاً على انقطاع الإنترنت'));
        expect(diag, isNot(contains('تعذر إعلان نجاح كامل')));
        expect(diag, isNot(contains('فحص الاتصال الخارجي (Ping) فشل')));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 16: no explicit internet test destination ⇒ ping UNKNOWN, never VERIFIED_READY',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);

        final result = await _execute(server, [_bridgeAdd, _defaultRouteAdd]);

        expect(result.verification.pingStatus, 'UNKNOWN');
        expect(result.verification.internetReachable, isFalse);
        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
        expect(
          result.verification.diagnosticsMessage,
          contains('تعذر إثبات الاتصال الخارجي (Ping)'),
        );
        expect(
          result.verification.diagnosticsMessage,
          isNot(contains('تمت قراءة الحالة الفعلية')),
        );
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 17 (execution vs verification split): commands proven + no internet target ⇒ executionCompleted=true, NOT an execution failure',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);

        // No explicit internet test destination → the internet proof stays
        // UNKNOWN, but every planned setting is proven on a live read.
        final result = await _execute(server, [_bridgeAdd, _defaultRouteAdd]);

        // VERIFICATION state: partial — never VERIFIED_READY, never success.
        expect(result.verification.pingStatus, 'UNKNOWN');
        expect(result.verification.internetReachable, isFalse);
        expect(result.verification.overallStatus, 'PARTIALLY_VERIFIED');
        expect(result.success, isFalse);
        expect(result.failedStage, 'VERIFICATION');

        // EXECUTION state: the commands completed — a missing internet proof
        // must never be recorded (or displayed) as an execution failure.
        expect(
          result.executionCompleted,
          isTrue,
          reason: 'a verification-only gap must not become an execution failure',
        );
        expect(
          result.isExecutionFailure,
          isFalse,
          reason: 'the flow must not abort as a command failure',
        );
        // The sync payload carries the split explicitly to the backend.
        expect(result.toJson()['executionCompleted'], isTrue);
        expect(result.toJson()['success'], isFalse);
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 18: proven internet + successful execution ⇒ both states agree (success + executionCompleted)',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);

        final result = await _execute(
          server,
          [_bridgeAdd, _defaultRouteAdd],
          // وجهة اختبار الإنترنت يزوّدها المشغّل صراحةً (ليست قيمة افتراضية).
          internetProbeTarget: '9.9.9.9',
        );

        expect(result.success, isTrue);
        expect(result.executionCompleted, isTrue);
        expect(result.isExecutionFailure, isFalse);
        expect(result.verification.overallStatus, 'VERIFIED_READY');
        expect(result.verification.pingStatus, 'VERIFIED');
        expect(result.verification.internetReachable, isTrue);
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );

    test(
      'case 19 (req: real failure stays FAILED): a command-level failure keeps executionCompleted=false',
      () async {
        final server = await _FakeRouterOS.start();
        addTearDown(server.close);
        server.trapOnCommand = '/ip/pool/add';
        server.trapMessage = 'failure: input does not match any value (4)';

        final result = await _execute(
          server,
          [_poolAdd, _defaultRouteAdd],
          internetProbeTarget: '9.9.9.9',
        );

        expect(result.success, isFalse);
        expect(result.failedStage, 'IP_POOL');
        // The execution claim is NEVER made when a command failed.
        expect(
          result.executionCompleted,
          isFalse,
          reason: 'a real command failure must never be claimed as completed',
        );
        expect(result.isExecutionFailure, isTrue);
        expect(result.toJson()['executionCompleted'], isFalse);
        expect(result.verification.overallStatus, isNot('VERIFIED_READY'));
      },
      timeout: const Timeout(Duration(minutes: 3)),
    );
  });

  group('Provisioning reliability — engine-only cases', () {
    test(
      'case 12: a plan token that is expired, bound to another device, or signed for another host must block execution',
      () {
        final now = DateTime.now().toUtc();

        // 1. No token → nothing to compare (older previews keep working).
        expect(
          () => assertPlanTokenAllowsExecution(
            planToken: null,
            targetDeviceId: 'dev-1',
            targetHost: '192.168.88.1',
          ),
          returnsNormally,
        );

        // 2. Valid token, same device and host → allowed.
        expect(
          () => assertPlanTokenAllowsExecution(
            planToken: <String, dynamic>{
              'expiresAt': now.add(const Duration(minutes: 10)).toIso8601String(),
              'deviceId': 'dev-1',
              'host': '192.168.88.1',
            },
            targetDeviceId: 'dev-1',
            targetHost: '192.168.88.1',
          ),
          returnsNormally,
        );

        // 3. Expired → rejected.
        expect(
          () => assertPlanTokenAllowsExecution(
            planToken: <String, dynamic>{
              'expiresAt':
                  now.subtract(const Duration(minutes: 45)).toIso8601String(),
              'deviceId': 'dev-1',
              'host': '192.168.88.1',
            },
            targetDeviceId: 'dev-1',
            targetHost: '192.168.88.1',
          ),
          throwsA(
            isA<Exception>().having(
              (e) => e.toString(),
              'message',
              contains('انتهت صلاحية'),
            ),
          ),
        );

        // 4. Signed for a DIFFERENT device → rejected.
        expect(
          () => assertPlanTokenAllowsExecution(
            planToken: <String, dynamic>{
              'expiresAt': now.add(const Duration(minutes: 10)).toIso8601String(),
              'deviceId': 'dev-other',
              'host': '192.168.88.1',
            },
            targetDeviceId: 'dev-1',
            targetHost: '192.168.88.1',
          ),
          throwsA(
            isA<Exception>().having(
              (e) => e.toString(),
              'message',
              contains('جهاز راوتر آخر'),
            ),
          ),
        );

        // 5. Signed for a DIFFERENT host → rejected: the signed address is
        //    the only address the plan may execute against.
        expect(
          () => assertPlanTokenAllowsExecution(
            planToken: <String, dynamic>{
              'expiresAt': now.add(const Duration(minutes: 10)).toIso8601String(),
              'deviceId': 'dev-1',
              'host': '10.0.0.1',
            },
            targetDeviceId: 'dev-1',
            targetHost: '192.168.88.1',
          ),
          throwsA(
            isA<Exception>().having(
              (e) => e.toString(),
              'message',
              contains('موقّعة على العنوان'),
            ),
          ),
        );
      },
    );

    test(
      'case 14: Dart ProvisionStatus/isSuccessState stay in lockstep with the TS twin',
      () {
        // ---- 14a. engine equivalence --------------------------------------
        const successStates = <String>{
          ProvisionStatus.verified,
          ProvisionStatus.skippedVerified,
          ProvisionStatus.skipped,
          ProvisionStatus.legacySuccess,
        };
        const nonSuccessStates = <String>{
          ProvisionStatus.commandSent,
          ProvisionStatus.commandAccepted,
          ProvisionStatus.failed,
          ProvisionStatus.unknown,
        };

        for (final s in successStates) {
          expect(
            ProvisionStatus.isSuccessState(s),
            isTrue,
            reason: '$s must be a success state in the engine',
          );
        }
        for (final s in nonSuccessStates) {
          expect(
            ProvisionStatus.isSuccessState(s),
            isFalse,
            reason: '$s must NOT be a success state in the engine',
          );
        }
        // The two exhaustive sets must account for every constant the class
        // exposes (no state may be forgotten on either side).
        const allDartStates = <String>{
          ...successStates,
          ...nonSuccessStates,
        };
        expect(
          allDartStates,
          containsAll(<String>[
            ProvisionStatus.commandSent,
            ProvisionStatus.commandAccepted,
            ProvisionStatus.verified,
            ProvisionStatus.skippedVerified,
            ProvisionStatus.failed,
            ProvisionStatus.unknown,
            ProvisionStatus.skipped,
            ProvisionStatus.legacySuccess,
          ]),
          reason: 'the exhaustive sets must cover every ProvisionStatus constant',
        );

        // ---- 14b. parity with apps/api TS twin ----------------------------
        // The wire vocabulary is the set of status VALUES; both languages use
        // the same literal strings, so parity is asserted on those.
        final source = _readTsTwin();

        final tsStatusBlock = RegExp(
          r'PROVISION_STATUS\s*=\s*\{([\s\S]*?)\}',
        ).firstMatch(source);
        expect(
          tsStatusBlock,
          isNotNull,
          reason: 'could not locate PROVISION_STATUS in the TS twin',
        );

        // TS property name -> wire value, e.g. `verified` -> `VERIFIED`.
        final tsMembers = <String, String>{};
        final memberPattern =
            RegExp(r"([A-Za-z_][A-Za-z0-9_]*)\s*:\s*'([A-Z_]+)'");
        for (final m in memberPattern.allMatches(tsStatusBlock!.group(1)!)) {
          tsMembers[m.group(1)!] = m.group(2)!;
        }
        expect(
          tsMembers,
          isNotEmpty,
          reason: 'could not parse any member out of PROVISION_STATUS',
        );
        final tsValues = tsMembers.values.toSet();

        // (i) Every TS status must exist on the Dart side…
        for (final value in tsValues) {
          expect(
            allDartStates,
            contains(value),
            reason: 'TS PROVISION_STATUS "$value" has no Dart twin',
          );
        }
        // …and Dart must not invent states the TS twin lacks.
        for (final value in allDartStates) {
          expect(
            tsValues,
            contains(value),
            reason: 'Dart ProvisionStatus "$value" has no TS twin',
          );
        }
        // The two vocabularies must therefore be exactly the same set.
        expect(
          allDartStates,
          unorderedEquals(tsValues),
          reason:
              'TS PROVISION_STATUS and Dart ProvisionStatus disagree — '
              'TS: ${tsValues.toList()..sort()} vs '
              'Dart: ${allDartStates.toList()..sort()}',
        );

        // TS isSuccessState members, resolved through PROVISION_STATUS.
        final isSuccessBlock = RegExp(
          r'function isSuccessState[\s\S]{0,600}?\{([\s\S]*?)\}',
        ).firstMatch(source);
        expect(
          isSuccessBlock,
          isNotNull,
          reason: 'could not locate isSuccessState in the TS twin',
        );
        final isSuccessBody = isSuccessBlock!.group(1)!;
        final tsSuccessValues = <String>{};
        for (final m in RegExp(r'PROVISION_STATUS\.([A-Za-z_][A-Za-z0-9_]*)')
            .allMatches(isSuccessBody)) {
          final value = tsMembers[m.group(1)!];
          expect(
            value,
            isNotNull,
            reason:
                'TS isSuccessState references unknown member ${m.group(1)}',
          );
          if (value != null) tsSuccessValues.add(value);
        }
        // Also accept literal inlines should the TS ever be rewritten that way.
        for (final m in RegExp(r"'([A-Z_]+)'").allMatches(isSuccessBody)) {
          tsSuccessValues.add(m.group(1)!);
        }
        expect(
          tsSuccessValues,
          isNotEmpty,
          reason: 'could not parse any member out of TS isSuccessState',
        );

        // (ii) TS success states ⊆ Dart success states…
        for (final value in tsSuccessValues) {
          expect(
            ProvisionStatus.isSuccessState(value),
            isTrue,
            reason: '$value is a TS success state but not a Dart one',
          );
        }
        // …and Dart success states ⊆ TS success states.
        for (final value in successStates) {
          expect(
            tsSuccessValues,
            contains(value),
            reason: 'Dart treats $value as success but TS does not',
          );
        }
        expect(
          tsSuccessValues,
          unorderedEquals(successStates),
          reason: 'TS and Dart disagree on which states count as success',
        );
      },
    );
  });
}

// ---------------------------------------------------------------------------
// TS twin reader (case 14b)
// ---------------------------------------------------------------------------

String _readTsTwin() {
  const relative = 'api/src/modules/devices/services/provisioning-verification.ts';
  const direct = <String>[
    '../api/src/modules/devices/services/provisioning-verification.ts',
    'src/modules/devices/services/provisioning-verification.ts',
    'apps/api/src/modules/devices/services/provisioning-verification.ts',
    'E:/microTik_project/apps/api/src/modules/devices/services/provisioning-verification.ts',
  ];

  for (final path in direct) {
    try {
      final file = File(path);
      if (file.existsSync()) return file.readAsStringSync();
    } catch (_) {
      // Fall through to the upward walk.
    }
  }

  // Walk up from the current working directory looking for the monorepo root
  // that contains `apps/api`.
  var dir = Directory.current;
  for (var i = 0; i < 8; i++) {
    try {
      final file = File('${dir.path}/$relative');
      if (file.existsSync()) return file.readAsStringSync();
      final parent = dir.parent;
      if (parent.path == dir.path) break;
      dir = parent;
    } catch (_) {
      break;
    }
  }

  fail(
    'Could not locate the TS twin provisioning-verification.ts from CWD '
    '${Directory.current.path}',
  );
}
