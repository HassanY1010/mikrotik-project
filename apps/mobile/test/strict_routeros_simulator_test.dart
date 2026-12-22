// =============================================================================
// STRICT ROUTEROS SIMULATOR (Dart mirror) + regression tests A–G
// =============================================================================
// Mirrors `apps/api/src/testing/strict-routeros-simulator.ts` and the TS
// contract in `packages/shared-types/src/routeros-resource-contract.ts`.
//
// WHY: the 2026-12-21 `unknown parameter comment` incident shipped because
// every RouterOS double in the test suite accepted ANY property on ANY
// resource. A mock that agrees with everything cannot discover a
// compatibility defect — so this file provides a fake that REJECTS what the
// resource does not declare, returns RouterOS-shaped `!trap` errors, and
// never mutates state for a rejected command.
//
// WHAT THIS IS NOT: it is NOT RouterOS and it does NOT establish hardware
// compatibility. Its property tables are derived from (a) this project's own
// command contracts and (b) parameters the planners are known to emit.
// `unverified` means "accepted while flagged" — never "proven to work on a
// real router". Running this suite green is a software regression result.
// =============================================================================

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/mikrotik_discovery_service.dart';

enum ParamSupport { supported, unsupported, unverified }

class _Collection {
  final Map<String, ParamSupport> add;
  final Map<String, ParamSupport> set;
  const _Collection({required this.add, required this.set});
}

const ParamSupport ok = ParamSupport.supported;
const ParamSupport no = ParamSupport.unsupported;
const ParamSupport unv = ParamSupport.unverified;

/// Property tables for the resources the mobile app or the API plan touches.
/// An unregistered collection is reported as `unknown command` instead of
/// being guessed at.
const Map<String, _Collection> _kStrictSchema = {
  '/ip/hotspot/profile': _Collection(
    add: {
      'name': ok,
      'hotspot-address': ok,
      'dns-name': ok,
      'html-directory': ok,
      'login-by': ok,
      'http-cookie-lifetime': ok,
      'use-radius': ok,
      // FIELD_REJECTED — a customer router answered `unknown parameter comment`.
      'comment': no,
    },
    set: {
      '.id': ok,
      'name': ok,
      'hotspot-address': ok,
      'dns-name': ok,
      'html-directory': ok,
      'login-by': ok,
      'http-cookie-lifetime': ok,
      'use-radius': ok,
      'comment': no,
    },
  ),
  '/ip/hotspot': _Collection(
    add: {
      'name': ok,
      'interface': ok,
      'address-pool': ok,
      'profile': ok,
      'disabled': ok,
      // PROJECT_EVIDENCE (commit-4f81a6b removed it as unsupported).
      'comment': no,
    },
    set: {
      '.id': ok,
      'name': ok,
      'interface': ok,
      'address-pool': ok,
      'profile': ok,
      'disabled': ok,
      'comment': no,
    },
  ),
  '/ip/hotspot/user/profile': _Collection(
    add: {
      'name': ok,
      'rate-limit': ok,
      // Project-declared by the LOCAL builder; never field-verified.
      'session-timeout': unv,
      'shared-users': ok,
      'keepalive-timeout': ok,
      'status-autorefresh': ok,
      'transparent-proxy': ok,
      'add-mac-cookie': ok,
      'mac-cookie-timeout': ok,
      // PROJECT_EVIDENCE (commit-4f81a6b removed it as unsupported).
      'comment': no,
    },
    set: {
      '.id': ok,
      'name': ok,
      'rate-limit': ok,
      'session-timeout': unv,
      'shared-users': ok,
      'keepalive-timeout': ok,
      'status-autorefresh': ok,
      'transparent-proxy': ok,
      'add-mac-cookie': ok,
      'mac-cookie-timeout': ok,
      'comment': no,
    },
  ),
  '/ip/hotspot/user': _Collection(
    add: {
      'name': ok,
      'password': ok,
      'profile': ok,
      'limit-uptime': ok,
      'limit-bytes-total': ok,
      // UNVERIFIED: no evidence either way → kept, never claimed safe.
      'comment': unv,
    },
    set: {
      '.id': ok,
      'name': ok,
      'password': ok,
      'profile': ok,
      'disabled': ok,
      'comment': unv,
    },
  ),
  '/interface/bridge': _Collection(
    add: {'name': ok, 'auto-mac': ok, 'protocol-mode': ok, 'comment': ok},
    set: {'.id': ok, 'name': ok, 'protocol-mode': ok, 'comment': unv},
  ),
  '/interface/bridge/port': _Collection(
    add: {'bridge': ok, 'interface': ok, 'horizon': ok, 'comment': ok},
    set: {'.id': ok, 'bridge': ok, 'interface': ok, 'horizon': ok, 'comment': unv},
  ),
  '/ip/address': _Collection(
    add: {'address': ok, 'interface': ok, 'comment': ok},
    set: {'.id': ok, 'address': ok, 'interface': ok, 'disabled': ok, 'comment': unv},
  ),
  '/ip/firewall/nat': _Collection(
    add: {
      'chain': ok,
      'action': ok,
      'out-interface': ok,
      'in-interface': ok,
      'protocol': ok,
      'dst-port': ok,
      'comment': ok,
    },
    set: {
      '.id': ok,
      'chain': ok,
      'action': ok,
      'out-interface': ok,
      'in-interface': ok,
      'protocol': ok,
      'dst-port': ok,
      'disabled': ok,
      'comment': unv,
    },
  ),
  '/ip/pool': _Collection(
    add: {'name': ok, 'ranges': ok, 'comment': ok},
    set: {'.id': ok, 'name': ok, 'ranges': ok, 'comment': unv},
  ),
};

class StrictReply {
  final bool ok;
  final String? message;
  final List<String> words;
  final List<Map<String, String>>? rows;
  final List<String> unverifiedWarnings;
  const StrictReply({
    required this.ok,
    this.message,
    required this.words,
    this.rows,
    this.unverifiedWarnings = const [],
  });
}

Map<String, String>? _splitAttr(String word) {
  if (!word.startsWith('=')) return null;
  final eq = word.indexOf('=', 1);
  if (eq < 0) return {'key': word.substring(1), 'value': ''};
  return {'key': word.substring(1, eq), 'value': word.substring(eq + 1)};
}

class StrictRouterosSimulator {
  final String profile;
  final Map<String, List<Map<String, String>>> _rows = {};
  final List<List<String>> _executed = [];
  final List<String> _rejectedMessages = [];
  int _nextId = 1;
  int mutations = 0;
  final List<String> unverifiedWarnings = [];

  StrictRouterosSimulator({this.profile = 'v7'});

  int get mutationCount => mutations;
  int get rejectedCount => _rejectedMessages.length;
  List<List<String>> get executedCommands => List.unmodifiable(_executed);

  List<Map<String, String>> rowsOf(String collection) =>
      List.unmodifiable(_rows[collection] ?? const []);

  void seed(String collection, Map<String, String> row) {
    final list = _rows.putIfAbsent(collection, () => []);
    final copy = Map<String, String>.of(row);
    copy.putIfAbsent('.id', () => '*${_nextId++}');
    list.add(copy);
  }

  StrictReply executeCli(String cli) =>
      execute(MikrotikDiscoveryService.parseCliToBinaryWords(cli));

  StrictReply execute(List<String> words) {
    _executed.add(List.of(words));
    final path = words.isEmpty ? '' : words[0];
    final warnings = <String>[];

    StrictReply fail(String message) {
      _rejectedMessages.add(message);
      return StrictReply(
        ok: false,
        message: message,
        words: ['!trap', '=message=$message', '!done'],
      );
    }

    if (path.isEmpty) return fail('empty command');

    // ---- reads ------------------------------------------------------------
    if (path.endsWith('/print')) {
      final collection = path.substring(0, path.length - '/print'.length);
      if (!_kStrictSchema.containsKey(collection)) {
        return fail('unknown command $path');
      }
      final rows = List<Map<String, String>>.from(_rows[collection] ?? const []);
      return StrictReply(
        ok: true,
        words: [
          for (final row in rows) ...[
            '!re',
            for (final e in row.entries) '=${e.key}=${e.value}',
          ],
          '!done',
        ],
        rows: rows,
        unverifiedWarnings: warnings,
      );
    }

    String operation;
    if (path.endsWith('/add')) {
      operation = 'add';
    } else if (path.endsWith('/set')) {
      operation = 'set';
    } else if (path.endsWith('/remove')) {
      operation = 'remove';
    } else {
      // Honest about what is NOT modelled: enable/disable/move are unknown
      // operations here, so they fail instead of silently mutating.
      return fail('unknown operation $path');
    }

    final collection = path.substring(0, path.lastIndexOf('/'));
    final schema = _kStrictSchema[collection];
    if (schema == null) return fail('unknown command $path');

    final attrs = <String, String>{};
    for (var i = 1; i < words.length; i++) {
      final attr = _splitAttr(words[i]);
      if (attr == null) return fail('invalid word ${words[i]}');
      attrs[attr['key']!] = attr['value']!;
    }

    if (operation == 'remove') {
      final id = attrs['.id'];
      if (id == null) return fail('input does not match any item');
      final list = _rows[collection] ?? [];
      final idx = list.indexWhere((r) => r['.id'] == id);
      if (idx < 0) return fail('no such item');
      list.removeAt(idx);
      mutations++;
      return const StrictReply(ok: true, words: ['!done']);
    }

    final allowed = operation == 'add' ? schema.add : schema.set;

    // ---- property validation BEFORE any mutation --------------------------
    for (final entry in attrs.entries) {
      final support = allowed[entry.key];
      if (support == null || support == ParamSupport.unsupported) {
        return fail('unknown parameter ${entry.key}');
      }
      if (support == ParamSupport.unverified) {
        warnings.add('$path: parameter "${entry.key}=${entry.value}" is accepted by the simulator but has NO verified RouterOS support');
      }
    }

    if (operation == 'set') {
      final id = attrs['.id'];
      if (id == null) return fail('expected .id= when setting an item');
      final list = _rows[collection] ?? [];
      Map<String, String>? row;
      for (final r in list) {
        if (r['.id'] == id) {
          row = r;
          break;
        }
      }
      if (row == null) return fail('no such item');
      attrs.forEach((k, v) {
        if (k != '.id') row![k] = v;
      });
      mutations++;
      unverifiedWarnings.addAll(warnings);
      return const StrictReply(ok: true, words: ['!done']);
    }

    // ---- create -----------------------------------------------------------
    final list = _rows.putIfAbsent(collection, () => []);
    final name = attrs['name'];
    if (name != null && list.any((r) => r['name'] == name)) {
      return fail('failure: already have $name with this name');
    }
    final row = <String, String>{'.id': '*${_nextId++}'};
    row.addAll(attrs);
    list.add(row);
    mutations++;
    unverifiedWarnings.addAll(warnings);
    return const StrictReply(ok: true, words: ['!done']);
  }
}

void main() {
  // ===========================================================================
  // A — the FIXED incident command (exactly what the advanced planner emits
  // now) is accepted and keeps every business parameter.
  // ===========================================================================
  group('A — fixed HOTSPOT_PROFILE command (incident replay, advanced path)', () {
    const fixedCommand =
        '/ip/hotspot/profile/add =name=hsp-sudafi =hotspot-address=10.5.50.1 '
        '=dns-name=login.sudafi.net =html-directory=hotspot =login-by=http-chap,http-pap,mac-cookie =use-radius=no';

    test('accepted by the strict simulator with all business parameters intact', () {
      final sim = StrictRouterosSimulator();
      final res = sim.executeCli(fixedCommand);
      expect(res.ok, isTrue, reason: res.message);
      expect(sim.rejectedCount, 0);

      final row = sim.rowsOf('/ip/hotspot/profile').single;
      expect(row['name'], 'hsp-sudafi');
      expect(row['dns-name'], 'login.sudafi.net');
      expect(row['html-directory'], 'hotspot');
      expect(row['use-radius'], 'no');
      expect(row.containsKey('comment'), isFalse);
    });

    test('the ORIGINAL incident command is rejected with `unknown parameter comment`', () {
      final sim = StrictRouterosSimulator();
      final before = sim.mutationCount;
      final res = sim.executeCli('$fixedCommand =comment=SudaFi-Profile');

      expect(res.ok, isFalse);
      expect(res.message, 'unknown parameter comment');
      expect(res.words.first, '!trap');
      // No half-application: nothing was written.
      expect(sim.mutationCount, before);
      expect(sim.rowsOf('/ip/hotspot/profile'), isEmpty);
      // A verification read can never claim the resource exists.
      expect(sim.executeCli('/ip/hotspot/profile/print').rows, isEmpty);
    });
  });

  // ===========================================================================
  // B — the mobile LOCAL builders themselves (Dart owns these words).
  // ===========================================================================
  group('B — Dart LOCAL builders plan comment-free Hotspot commands', () {
    test('user-profile add/set words (createOrUpdateHotspotProfileLocally) are accepted', () {
      final sim = StrictRouterosSimulator();

      final add = sim.execute([
        '/ip/hotspot/user/profile/add',
        '=name=CARD',
        '=rate-limit=5M/10M',
        '=session-timeout=1d',
        '=shared-users=1',
      ]);
      expect(add.ok, isTrue, reason: add.message);

      final id = sim.rowsOf('/ip/hotspot/user/profile').single['.id']!;
      final set = sim.execute([
        '/ip/hotspot/user/profile/set',
        '=.id=$id',
        '=rate-limit=10M/20M',
        '=shared-users=2',
      ]);
      expect(set.ok, isTrue, reason: set.message);
      expect(sim.rowsOf('/ip/hotspot/user/profile').single['rate-limit'], '10M/20M');
    });

    test('adding =comment= to the user-profile resource would be REJECTED (why the builder must not)', () {
      final sim = StrictRouterosSimulator();
      final res = sim.execute([
        '/ip/hotspot/user/profile/add',
        '=name=CARD',
        '=comment=SudaFi-Profile',
      ]);
      expect(res.ok, isFalse);
      expect(res.message, 'unknown parameter comment');
      expect(sim.rowsOf('/ip/hotspot/user/profile'), isEmpty);
    });

    test('hotspot USER adds keep their comment but it is flagged UNVERIFIED (no evidence to remove)', () {
      final sim = StrictRouterosSimulator();
      final res = sim.execute([
        '/ip/hotspot/user/add',
        '=name=user1',
        '=password=secret',
        '=profile=CARD',
        '=comment=Batch card 1',
      ]);
      expect(res.ok, isTrue, reason: res.message);
      expect(sim.rowsOf('/ip/hotspot/user').single['comment'], 'Batch card 1');
      expect(
        sim.unverifiedWarnings.any((w) => w.contains('comment')),
        isTrue,
        reason: 'retained comment must be reported as unverified, never claimed safe',
      );
    });
  });

  // ===========================================================================
  // C — no blanket removal: resources proven to accept comment keep it.
  // ===========================================================================
  group('C — comment retained where the project holds acceptance evidence', () {
    test('bridge / address / nat / pool accept =comment= (FIELD_ACCEPTED family)', () {
      final sim = StrictRouterosSimulator();
      final commands = [
        '/interface/bridge/add =name=bridge-hotspot =auto-mac=yes =comment=SudaFi Hotspot Bridge',
        '/ip/address/add =address=10.5.50.1/24 =interface=bridge-hotspot =comment=SudaFi Hotspot Gateway',
        '/ip/firewall/nat/add =chain=srcnat =out-interface=ether1 =action=masquerade =comment=SudaFi NAT Masquerade',
        '/ip/pool/add =name=HOTSPOT =ranges=10.5.50.10-10.5.50.254 =comment=SudaFi Hotspot Pool',
      ];
      for (final cli in commands) {
        final res = sim.executeCli(cli);
        expect(res.ok, isTrue, reason: '$cli → ${res.message}');
      }
      expect(sim.rowsOf('/interface/bridge').single['comment'], 'SudaFi Hotspot Bridge');
      expect(sim.rejectedCount, 0);
    });
  });

  // ===========================================================================
  // E — create vs update separation.
  // ===========================================================================
  group('E — add and set are validated against different property tables', () {
    test('set requires .id and never invents a row', () {
      final sim = StrictRouterosSimulator();
      final noId = sim.executeCli('/ip/hotspot/profile/set =dns-name=login.x');
      expect(noId.ok, isFalse);
      expect(noId.message, contains('.id'));

      final missing = sim.executeCli('/ip/hotspot/profile/set =.id=*99 =dns-name=login.x');
      expect(missing.ok, isFalse);
      expect(missing.message, 'no such item');
      expect(sim.rowsOf('/ip/hotspot/profile'), isEmpty);
    });

    test('set with =comment= rejected; the same set with a business property accepted', () {
      final sim = StrictRouterosSimulator();
      sim.seed('/ip/hotspot/profile', {'name': 'hsp1', 'dns-name': 'old.x'});
      final id = sim.rowsOf('/ip/hotspot/profile').single['.id']!;

      final bad = sim.executeCli('/ip/hotspot/profile/set =.id=$id =comment=SudaFi-Profile');
      expect(bad.ok, isFalse);
      expect(bad.message, 'unknown parameter comment');
      expect(sim.rowsOf('/ip/hotspot/profile').single['dns-name'], 'old.x');

      final good = sim.executeCli('/ip/hotspot/profile/set =.id=$id =dns-name=login.new');
      expect(good.ok, isTrue, reason: good.message);
      expect(sim.rowsOf('/ip/hotspot/profile').single['dns-name'], 'login.new');
    });

    test('duplicate names fail on add; unknown properties fail on both operations', () {
      final sim = StrictRouterosSimulator();
      const first =
          '/ip/hotspot/profile/add =name=dup =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no';
      expect(sim.executeCli(first).ok, isTrue);
      final dup = sim.executeCli(first);
      expect(dup.ok, isFalse);
      expect(dup.message, contains('already have dup'));

      final unknown = sim.executeCli(
        '/ip/hotspot/profile/add =name=other =bogus-property=1 =hotspot-address=1.1.1.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(unknown.ok, isFalse);
      expect(unknown.message, 'unknown parameter bogus-property');
    });
  });

  // ===========================================================================
  // F — partial execution safety: a failed creation mutates nothing and never
  // retro-marks a pre-existing resource.
  // ===========================================================================
  group('F — failed creation leaves pre-existing state byte-identical', () {
    test('a duplicate-name failure does not touch the existing row (no comment injected)', () {
      final sim = StrictRouterosSimulator();
      sim.seed('/ip/hotspot/profile', {'name': 'hsp-existing', 'dns-name': 'legacy.x'});
      final before = sim.rowsOf('/ip/hotspot/profile').map((r) => Map.of(r)).toList();

      final res = sim.executeCli(
        '/ip/hotspot/profile/add =name=hsp-existing =hotspot-address=10.5.50.1 =dns-name=new.x '
        '=html-directory=hotspot =login-by=http-chap =use-radius=no =comment=SudaFi-Profile',
      );
      expect(res.ok, isFalse);

      final after = sim.rowsOf('/ip/hotspot/profile');
      expect(after.length, before.length);
      expect(after.single['dns-name'], before.single['dns-name']);
      expect(after.single.containsKey('comment'), isFalse,
          reason: 'a rejected command must never retro-mark a legacy resource');

      // Even a comment-free duplicate attempt fails without altering state.
      final res2 = sim.executeCli(
        '/ip/hotspot/profile/add =name=hsp-existing =hotspot-address=10.5.50.1 =dns-name=new.x '
        '=html-directory=hotspot =login-by=http-chap =use-radius=no',
      );
      expect(res2.ok, isFalse);
      expect(sim.rowsOf('/ip/hotspot/profile').single['dns-name'], 'legacy.x');
    });
  });

  // ===========================================================================
  // G — tokenizer parity with the PRODUCTION executor
  // (`MikrotikDiscoveryService.parseCliToBinaryWords`) and round-trip.
  // ===========================================================================
  group('G — production tokenizer parity (parseCliToBinaryWords ↔ simulator)', () {
    test('a multi-word comment value is ONE word — the bridge command round-trips', () {
      const cli = '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge';
      final words = MikrotikDiscoveryService.parseCliToBinaryWords(cli);

      expect(words.first, '/interface/bridge/add');
      expect(words.last, '=comment=SudaFi Hotspot Bridge');

      final sim = StrictRouterosSimulator();
      final res = sim.execute(words);
      expect(res.ok, isTrue, reason: res.message);
      expect(sim.rowsOf('/interface/bridge').single['comment'], 'SudaFi Hotspot Bridge');
    });

    test('the incident command survives tokenization as ONE attribute and is then rejected', () {
      // The executor faithfully forwards `=comment=SudaFi-Profile` as a single
      // word — proof that the defect belongs to PLAN time, not parse time.
      const cli =
          '/ip/hotspot/profile/add =name=x =hotspot-address=10.5.50.1 =dns-name=a.b =html-directory=hotspot =login-by=http-chap =use-radius=no =comment=SudaFi-Profile';
      final words = MikrotikDiscoveryService.parseCliToBinaryWords(cli);
      expect(words, contains('=comment=SudaFi-Profile'));

      final sim = StrictRouterosSimulator();
      final res = sim.execute(words);
      expect(res.ok, isFalse);
      expect(res.message, 'unknown parameter comment');
      expect(sim.rowsOf('/ip/hotspot/profile'), isEmpty);
    });

    test('quoted multi-word values stay one word after parsing', () {
      final words = MikrotikDiscoveryService.parseCliToBinaryWords(
        '/interface/bridge/add =name=b1 =comment="SudaFi Hotspot Bridge"',
      );
      expect(words, contains('=comment=SudaFi Hotspot Bridge'));
    });
  });
}
