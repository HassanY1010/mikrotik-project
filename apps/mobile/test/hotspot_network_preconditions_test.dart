// =============================================================================
// NETWORK PRECONDITIONS — Dart mirror contract tests
// =============================================================================
// Dart mirror of apps/api/src/modules/portal/hotspot-network-preconditions.spec.ts
// (packages/shared-types/src/hotspot-network-preconditions.ts). Dart cannot
// import TypeScript, so both suites must encode the SAME rules:
//   - hotspot-address not on the hotspot interface → FAIL with its own code;
//   - DHCP missing/disabled → FAIL with its own code;
//   - several possible client interfaces → REQUIRES_USER_SELECTION, never a
//     silent pick;
//   - an unreadable slice → NOT_TESTED, never a pass and never a fake FAIL;
//   - the evaluation is pure and never writes to the router.
// =============================================================================

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/hotspot_network_preconditions.dart';

void main() {
  const profile = <String, String?>{
    'name': 'hsprof1',
    'hotspot-address': '10.5.50.1',
    'dns-name': 'login.sudafi.net',
    'html-directory': 'hotspot-staging',
  };

  NetworkPreconditionReads healthyReads({List<String> readFailed = const []}) => NetworkPreconditionReads(
        ipAddresses: const [
          {'address': '10.5.50.1/24', 'interface': 'bridge-local'},
          {'address': '192.168.1.1/24', 'interface': 'ether1'},
        ],
        interfaces: const [
          {'name': 'bridge-local', 'type': 'bridge', 'disabled': 'no'},
          {'name': 'ether1', 'type': 'ether', 'disabled': 'no'},
          {'name': 'wlan2', 'type': 'wlan', 'disabled': 'yes'},
        ],
        bridgePorts: const [
          {'bridge': 'bridge-local', 'interface': 'wlan1', 'disabled': 'no'},
        ],
        dhcpServers: const [
          {'name': 'dhcp1', 'interface': 'bridge-local', 'disabled': 'no'},
        ],
        dhcpNetworks: const [
          {'network': '10.5.50.0/24', 'gateway': '10.5.50.1'},
        ],
        dns: const {'allow-remote-requests': 'yes', 'servers': '1.1.1.1'},
        hotspotServers: const [
          {'name': 'hotspot1', 'interface': 'bridge-local', 'profile': 'hsprof1', 'disabled': 'no'},
        ],
        profile: profile,
        readFailed: readFailed,
      );

  List<String> codes(NetworkPreconditionResult r) => r.checks.map((c) => c.code).toList();

  group('parseCidr / ipInCidr', () {
    test('parses CIDR and tests containment', () {
      expect(parseCidr('10.5.50.1/24'), [((10 << 24) + (5 << 16) + (50 << 8)), 24]);
      expect(parseCidr('not-an-ip'), isNull);
      expect(ipInCidr('10.5.50.7', '10.5.50.0/24'), isTrue);
      expect(ipInCidr('10.5.51.7', '10.5.50.0/24'), isFalse);
    });
  });

  group('evaluateNetworkPreconditions', () {
    test('healthy router → every check PASS', () {
      final result = evaluateNetworkPreconditions(healthyReads(), serverInterface: 'bridge-local');
      expect(result.status, 'PASS');
      expect(result.checks, hasLength(6));
      expect(result.checks.every((c) => c.status == 'PASS'), isTrue);
      expect(networkPreconditionStage(result).status, 'PASS');
    });

    test('hotspot-address NOT on any interface → FAIL HOTSPOT_ADDRESS_NOT_LOCAL', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          ipAddresses: const [
            {'address': '192.168.88.1/24', 'interface': 'ether1'},
          ],
          dhcpNetworks: const [
            {'network': '192.168.88.0/24'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('HOTSPOT_ADDRESS_NOT_LOCAL'));
    });

    test('hotspot-address on a DIFFERENT interface than the server → FAIL', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          ipAddresses: const [
            {'address': '10.5.50.1/24', 'interface': 'ether2'},
            {'address': '192.168.1.1/24', 'interface': 'ether1'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('HOTSPOT_ADDRESS_WRONG_INTERFACE'));
    });

    test('DHCP missing with SUCCESSFUL reads → FAIL DHCP_MISSING', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(dhcpServers: const []),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('DHCP_MISSING'));
    });

    test('DHCP present but disabled → FAIL DHCP_DISABLED', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          dhcpServers: const [
            {'name': 'dhcp1', 'interface': 'bridge-local', 'disabled': 'yes'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('DHCP_DISABLED'));
    });

    test('DHCP on an unrelated network → NOT_TESTED REQUIRES_USER_SELECTION', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          dhcpServers: const [
            {'name': 'dhcp1', 'interface': 'ether3', 'disabled': 'no'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'NOT_TESTED');
      expect(codes(result), contains('REQUIRES_USER_SELECTION'));
      expect(
        result.checks.firstWhere((c) => c.code == 'REQUIRES_USER_SELECTION').detail,
        contains('REQUIRES_USER_SELECTION'),
      );
    });

    test('DNS not serving clients → FAIL DNS_NOT_SERVING_CLIENTS', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(dns: const {'allow-remote-requests': 'no'}),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('DNS_NOT_SERVING_CLIENTS'));
    });

    test('no dns-name configured → NOT_TESTED DNS_NAME_NOT_SET (never a pass)', () {
      const profileNoDns = <String, String?>{
        'name': 'hsprof1',
        'hotspot-address': '10.5.50.1',
        'dns-name': '',
        'html-directory': 'hotspot-staging',
      };
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(profile: profileNoDns),
        serverInterface: 'bridge-local',
      );
      expect(result.status, 'NOT_TESTED');
      expect(codes(result), contains('DNS_NAME_NOT_SET'));
    });

    test('operator-selected clientInterface that does not match → FAIL', () {
      final result = evaluateNetworkPreconditions(
        healthyReads(),
        serverInterface: 'bridge-local',
        clientInterface: 'wlan9',
      );
      expect(result.status, 'FAIL');
      expect(codes(result), contains('CLIENT_INTERFACE_MISMATCH'));
    });

    test('several possible client interfaces → REQUIRES_USER_SELECTION, never a silent pick', () {
      // The server sits on a bridge; the only DHCP servers live on two OTHER
      // interfaces with no bridge port tying them to it: the evaluator
      // refuses to guess which network actually serves clients.
      final reads = healthyReads().copyWith(
        interfaces: const [
          {'name': 'bridge-local', 'type': 'bridge', 'disabled': 'no'},
          {'name': 'wlan1', 'type': 'wlan', 'disabled': 'no'},
          {'name': 'wlan2', 'type': 'wlan', 'disabled': 'no'},
        ],
        bridgePorts: const [],
        dhcpServers: const [
          {'name': 'dhcp1', 'interface': 'wlan1', 'disabled': 'no'},
          {'name': 'dhcp2', 'interface': 'wlan2', 'disabled': 'no'},
        ],
      );
      final result = evaluateNetworkPreconditions(reads, serverInterface: 'bridge-local');
      expect(result.status, isNot('PASS'));
      expect(result.status, 'NOT_TESTED');
      expect(codes(result), contains('REQUIRES_USER_SELECTION'));
    });

    test('missing hotspot server interface → FAIL INTERFACE_MISSING', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          interfaces: const [
            {'name': 'ether1', 'type': 'ether', 'disabled': 'no'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(codes(result), contains('INTERFACE_MISSING'));
      expect(result.status, 'FAIL');
    });

    test('disabled hotspot server interface → FAIL INTERFACE_DISABLED', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(
          interfaces: const [
            {'name': 'bridge-local', 'type': 'bridge', 'disabled': 'yes'},
          ],
        ),
        serverInterface: 'bridge-local',
      );
      expect(codes(result), contains('INTERFACE_DISABLED'));
      expect(result.status, 'FAIL');
    });

    test('unknown server interface → NOT_TESTED UNKNOWN, never a fake mismatch', () {
      final result = evaluateNetworkPreconditions(healthyReads(), serverInterface: null);
      expect(result.status, 'NOT_TESTED');
      expect(codes(result), contains('UNKNOWN_SERVER_INTERFACE'));
      expect(result.checks.first.detail, contains('UNKNOWN'));
      // Alignment cannot be judged either way without the server interface.
      expect(codes(result), contains('HOTSPOT_ADDRESS_ALIGNMENT_UNKNOWN'));
      expect(codes(result), isNot(contains('HOTSPOT_ADDRESS_WRONG_INTERFACE')));
    });

    test('every read failed (readFailed) → NOT_TESTED everywhere, never PASS and never a fake FAIL', () {
      final empty = NetworkPreconditionReads(
        dns: null,
        hotspotServers: const [],
        profile: profile,
        readFailed: const [
          'ip-address',
          'interface',
          'bridge-port',
          'dhcp-server',
          'dhcp-network',
          'dns',
        ],
      );
      final result = evaluateNetworkPreconditions(empty, serverInterface: 'bridge-local');
      expect(result.status, 'NOT_TESTED');
      expect(result.checks.any((c) => c.status == 'PASS'), isFalse);
      expect(codes(result), contains('DHCP_READ_FAILED'));
      expect(codes(result), isNot(contains('DHCP_MISSING')));
      expect(codes(result), contains('INTERFACE_READ_FAILED'));
      expect(codes(result), contains('ADDRESS_READ_FAILED'));
      expect(codes(result), contains('DNS_READ_FAILED'));
    });

    test('the stage detail lists every check with its own status', () {
      final result = evaluateNetworkPreconditions(
        healthyReads().copyWith(dhcpServers: const []),
        serverInterface: 'bridge-local',
      );
      final stage = networkPreconditionStage(result);
      expect(stage.status, 'FAIL');
      expect(stage.detail, contains('DHCP_MISSING'));
      expect(stage.detail, contains('INTERFACE_OK'));
    });
  });

  group('readNetworkPreconditionReads', () {
    test('collects all six reads and maps them onto the evaluation shape', () async {
      final seen = <List<String>>[];
      Future<List<RouterRow>> executor(List<String> command) async {
        seen.add(command);
        if (command.first == '/ip/dns/print') {
          return [
            {'allow-remote-requests': 'yes'}
          ];
        }
        return [];
      }

      final collection = await readNetworkPreconditionReads(
        executor,
        hotspotServers: const [],
        profile: profile,
      );

      expect(collection.errors, isEmpty);
      expect(seen.map((c) => c.first).toList(), [
        '/ip/address/print',
        '/interface/print',
        '/interface/bridge/port/print',
        '/ip/dhcp-server/print',
        '/ip/dhcp-server/network/print',
        '/ip/dns/print',
      ]);
      expect(collection.reads.dns, {'allow-remote-requests': 'yes'});
      expect(collection.reads.profile, profile);
      expect(collection.reads.readFailed, isEmpty);
    });

    test('an individual read failure degrades to null + an error, never to a pass', () async {
      Future<List<RouterRow>> executor(List<String> command) async {
        if (command.first == '/ip/dhcp-server/print') {
          throw Exception('no such command');
        }
        return [];
      }

      final collection = await readNetworkPreconditionReads(
        executor,
        hotspotServers: const [],
        profile: profile,
      );

      expect(collection.reads.dhcpServers, isEmpty);
      expect(collection.errors.join(' '), contains('no such command'));
      // The failure is recorded so the evaluator can stay NOT_TESTED instead
      // of claiming the router proved "no DHCP exists".
      expect(collection.reads.readFailed, contains('dhcp-server'));

      final result = evaluateNetworkPreconditions(collection.reads, serverInterface: 'bridge-local');
      final dhcpCheck = result.checks.firstWhere((c) => c.label == 'خادم DHCP');
      expect(dhcpCheck.status, 'NOT_TESTED');
      expect(dhcpCheck.code, 'DHCP_READ_FAILED');
      expect(result.status, isNot('PASS'));
    });

    test('never issues a write command (read-only contract)', () async {
      final seen = <String>[];
      await readNetworkPreconditionReads(
        (command) async {
          seen.add(command.join(' '));
          return [];
        },
        hotspotServers: const [],
        profile: profile,
      );
      expect(seen.every((c) => c.endsWith('/print')), isTrue);
    });
  });
}

extension on NetworkPreconditionReads {
  NetworkPreconditionReads copyWith({
    List<RouterRow>? ipAddresses,
    List<RouterRow>? interfaces,
    List<RouterRow>? bridgePorts,
    List<RouterRow>? dhcpServers,
    List<RouterRow>? dhcpNetworks,
    RouterRow? dns,
    bool clearDns = false,
    RouterRow? profile,
    bool clearProfile = false,
    List<String>? readFailed,
  }) =>
      NetworkPreconditionReads(
        ipAddresses: ipAddresses ?? this.ipAddresses,
        interfaces: interfaces ?? this.interfaces,
        bridgePorts: bridgePorts ?? this.bridgePorts,
        dhcpServers: dhcpServers ?? this.dhcpServers,
        dhcpNetworks: dhcpNetworks ?? this.dhcpNetworks,
        dns: clearDns ? null : (dns ?? this.dns),
        hotspotServers: hotspotServers,
        profile: clearProfile ? null : (profile ?? this.profile),
        readFailed: readFailed ?? this.readFailed,
      );
}
