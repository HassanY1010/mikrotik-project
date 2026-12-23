// =============================================================================
// HOTSPOT NETWORK PRECONDITIONS (Flutter mirror — read-only)
// =============================================================================
// Line-for-line mirror of
//   packages/shared-types/src/hotspot-network-preconditions.ts
// consumed by the API (portal.service.ts) and the LAN Agent
// (routeros-worker.ts). Dart cannot import TypeScript, so this mirror is
// covered by its own suite: apps/mobile/test/hotspot_network_preconditions_test.dart
//
// WHY: the local publish path used to read ONLY /file/print,
// /ip/hotspot/print and /ip/hotspot/profile/print — everything that decides
// whether a client device sees the login page (addressing, interfaces,
// bridge membership, DHCP, DNS) was never read. This module only READS and
// only LABELS: a failed read is NOT_TESTED, a proven breakage is FAIL, and
// nothing here ever writes to the router or fails the publish.
// =============================================================================

import 'hotspot_target_resolution.dart';

typedef RouterRow = Map<String, String?>;

class NetworkPreconditionReads {
  const NetworkPreconditionReads({
    this.ipAddresses = const [],
    this.interfaces = const [],
    this.bridgePorts = const [],
    this.dhcpServers = const [],
    this.dhcpNetworks = const [],
    this.dns,
    this.hotspotServers = const [],
    this.profile,
    this.readFailed = const [],
  });

  final List<RouterRow> ipAddresses;
  final List<RouterRow> interfaces;
  final List<RouterRow> bridgePorts;
  final List<RouterRow> dhcpServers;
  final List<RouterRow> dhcpNetworks;
  final RouterRow? dns;
  final List<RouterRow> hotspotServers;
  final RouterRow? profile;

  /// Labels of the reads that FAILED (see [readNetworkPreconditionReads]).
  /// Without this an empty list is indistinguishable from "the router really
  /// has no rows", and a failed read would be misreported as a proven
  /// breakage (e.g. `DHCP_MISSING`) instead of NOT_TESTED.
  final List<String> readFailed;
}

class NetworkPreconditionContext {
  const NetworkPreconditionContext({this.serverInterface, this.clientInterface});

  /// Interface of the Hotspot server the resolver picked — never guessed here.
  final String? serverInterface;

  /// Explicit operator selection, when the UI provided one.
  final String? clientInterface;
}

class NetworkPreconditionCheck {
  const NetworkPreconditionCheck({required this.code, required this.label, required this.status, required this.detail});

  final String code;
  final String label;
  final String status;
  final String detail;
}

class NetworkPreconditionResult {
  const NetworkPreconditionResult({required this.status, required this.detail, required this.checks});

  final String status;
  final String detail;
  final List<NetworkPreconditionCheck> checks;
}

String _row(RouterRow? row, String key) => (row?[key] ?? '').trim();

bool _isYes(String value) {
  final v = value.trim().toLowerCase();
  return v == 'yes' || v == 'true' || v == '1';
}

/// `192.168.88.1/24` → [network, prefix] (null when unparsable).
List<int>? parseCidr(String cidr) {
  final parts = cidr.trim().split('/');
  if (parts.length != 2) return null;
  final octets = parts[0].split('.').map(int.tryParse).toList();
  if (octets.length != 4 || octets.any((o) => o == null || o < 0 || o > 255)) return null;
  final prefix = int.tryParse(parts[1]);
  if (prefix == null || prefix < 0 || prefix > 32) return null;
  final value = ((octets[0]! << 24) |
      (octets[1]! << 16) |
      (octets[2]! << 8) |
      octets[3]!);
  final mask = prefix == 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF;
  return [value & mask, prefix];
}

/// True when [ip] (bare or with prefix) falls inside [cidr].
bool ipInCidr(String ip, String cidr) {
  final parsedIp = parseCidr(ip.contains('/') ? ip : '$ip/32');
  final parsedNet = parseCidr(cidr);
  if (parsedIp == null || parsedNet == null) return false;
  final mask = parsedNet[1] == 0 ? 0 : (0xFFFFFFFF << (32 - parsedNet[1])) & 0xFFFFFFFF;
  return (parsedIp[0] & mask) == parsedNet[0];
}

bool _isBridgeInterface(List<RouterRow> interfaces, String name) {
  final match = interfaces.where((r) => _row(r, 'name') == name);
  return match.isNotEmpty && _row(match.first, 'type') == 'bridge';
}

String _bridgeOfPort(List<RouterRow> bridgePorts, String portName) {
  final match = bridgePorts.where((r) => _row(r, 'interface') == portName);
  return match.isEmpty ? '' : _row(match.first, 'bridge');
}

/// Evaluates the six network preconditions. Never throws, never writes, and
/// never claims PASS on missing evidence: an undeterminable check is
/// NOT_TESTED and carries `UNKNOWN` / `REQUIRES_USER_SELECTION` in its detail
/// so the UI can ask the operator instead of guessing.
NetworkPreconditionResult evaluateNetworkPreconditions(
  NetworkPreconditionReads reads, {
  String? serverInterface,
  String? clientInterface,
}) {
  final checks = <NetworkPreconditionCheck>[];
  final iface = (serverInterface ?? '').trim();
  final selected = (clientInterface ?? '').trim();
  final profile = reads.profile;
  final hotspotAddress = _row(profile, 'hotspot-address');
  final dnsName = _row(profile, 'dns-name');

  // 1) The hotspot server's interface must exist and be enabled.
  if (iface.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'UNKNOWN_SERVER_INTERFACE',
      label: 'واجهة خادم الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لم يُحدَّد اسم واجهة خادم الهوتسبوت — لا يمكن إثبات وجودها.',
    ));
  } else if (reads.interfaces.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'INTERFACE_READ_FAILED',
      label: 'واجهة خادم الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: تعذرت قراءة /interface/print — لا يمكن إثبات حالة الواجهة.',
    ));
  } else {
    final match = reads.interfaces.where((r) => _row(r, 'name') == iface);
    if (match.isEmpty) {
      checks.add(NetworkPreconditionCheck(
        code: 'INTERFACE_MISSING',
        label: 'واجهة خادم الهوتسبوت',
        status: 'FAIL',
        detail: 'الواجهة ($iface) غير موجودة في /interface/print — الخادم لا يمكن أن يخدم أي عميل.',
      ));
    } else if (_isYes(_row(match.first, 'disabled'))) {
      checks.add(NetworkPreconditionCheck(
        code: 'INTERFACE_DISABLED',
        label: 'واجهة خادم الهوتسبوت',
        status: 'FAIL',
        detail: 'الواجهة ($iface) موجودة لكنها معطّلة (disabled=yes).',
      ));
    } else {
      checks.add(NetworkPreconditionCheck(
        code: 'INTERFACE_OK',
        label: 'واجهة خادم الهوتسبوت',
        status: 'PASS',
        detail: 'الواجهة ($iface) موجودة ومفعّلة.',
      ));
    }
  }

  // 2) The interface must be structurally associated with the client network.
  if (selected.isNotEmpty && iface.isNotEmpty && selected != iface) {
    checks.add(NetworkPreconditionCheck(
      code: 'CLIENT_INTERFACE_MISMATCH',
      label: 'مطابقة واجهة العملاء',
      status: 'FAIL',
      detail: 'واجهة العملاء المختارة ($selected) لا تطابق واجهة خادم الهوتسبوت ($iface).',
    ));
  } else if (iface.isEmpty || reads.interfaces.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'UNKNOWN_CLIENT_NETWORK',
      label: 'مطابقة واجهة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا توجد بيانات كافية لإثبات ارتباط الواجهة بشبكة العملاء.',
    ));
  } else if (_isBridgeInterface(reads.interfaces, iface)) {
    checks.add(NetworkPreconditionCheck(
      code: 'CLIENT_NETWORK_BRIDGE',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: '($iface) جسر (bridge) — الجسر هو شبكة L2 الخاصة بالعملاء.',
    ));
  } else if (_bridgeOfPort(reads.bridgePorts, iface).isNotEmpty) {
    final bridge = _bridgeOfPort(reads.bridgePorts, iface);
    checks.add(NetworkPreconditionCheck(
      code: 'CLIENT_NETWORK_BRIDGE_PORT',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: '($iface) عضو في الجسر ($bridge) — مرتبط بشبكة العملاء.',
    ));
  } else if (reads.ipAddresses.any((a) => _row(a, 'interface') == iface)) {
    checks.add(NetworkPreconditionCheck(
      code: 'CLIENT_NETWORK_DIRECT',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: '($iface) واجهة L3 مباشرة تحمل عنواناً — مرتبطة بالشبكة المحلية.',
    ));
  } else {
    checks.add(const NetworkPreconditionCheck(
      code: 'REQUIRES_USER_SELECTION',
      label: 'مطابقة واجهة العملاء',
      status: 'NOT_TESTED',
      detail:
          'REQUIRES_USER_SELECTION: الواجهة ليست جسراً ولا عضو جسر ولا تحمل عنواناً — '
          'لا يمكن إثبات ارتباطها بشبكة العملاء دون اختيار صريح من المشغّل.',
    ));
  }

  // 3) `hotspot-address` must be assigned to that interface (or its bridge).
  if (profile == null) {
    checks.add(const NetworkPreconditionCheck(
      code: 'PROFILE_READ_FAILED',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لم تُقرأ بروفايل الهوتسبوت — لا يمكن التحقق من hotspot-address.',
    ));
  } else if (hotspotAddress.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'HOTSPOT_ADDRESS_NOT_SET',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: البروفايل لا يحدد hotspot-address — لا يمكن إثبات العنونة.',
    ));
  } else if (reads.ipAddresses.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'ADDRESS_READ_FAILED',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: تعذرت قراءة /ip/address/print — لا يمكن التحقق من وجود العنوان.',
    ));
  } else {
    RouterRow? owner;
    for (final a in reads.ipAddresses) {
      if (ipInCidr(hotspotAddress, _row(a, 'address'))) {
        owner = a;
        break;
      }
    }
    if (owner == null) {
      checks.add(NetworkPreconditionCheck(
        code: 'HOTSPOT_ADDRESS_NOT_LOCAL',
        label: 'عنوان الهوتسبوت',
        status: 'FAIL',
        detail: 'hotspot-address ($hotspotAddress) غير مُسنَد إلى أي واجهة في /ip/address — لا يمكن الوصول إليه من العملاء.',
      ));
    } else {
      final ownerInterface = _row(owner, 'interface');
      final ownerBridge = _bridgeOfPort(reads.bridgePorts, ownerInterface);
      final serverBridge = _bridgeOfPort(reads.bridgePorts, iface);
      if (iface.isEmpty) {
        // The address exists, but the Hotspot server's interface is unknown:
        // alignment cannot be judged either way — UNKNOWN, never a FAIL.
        checks.add(NetworkPreconditionCheck(
          code: 'HOTSPOT_ADDRESS_ALIGNMENT_UNKNOWN',
          label: 'عنوان الهوتسبوت',
          status: 'NOT_TESTED',
          detail:
              'UNKNOWN: hotspot-address ($hotspotAddress) مُسنَد على ($ownerInterface) لكن واجهة خادم الهوتسبوت غير معروفة — لا يمكن إثبات التوافق أو نفيه.',
        ));
      } else {
        final aligned = ownerInterface == iface ||
            (serverBridge.isNotEmpty && ownerInterface == serverBridge) ||
            (ownerBridge.isNotEmpty && ownerBridge == iface);
        checks.add(aligned
            ? NetworkPreconditionCheck(
                code: 'HOTSPOT_ADDRESS_ON_INTERFACE',
                label: 'عنوان الهوتسبوت',
                status: 'PASS',
                detail: 'hotspot-address ($hotspotAddress) مُسنَد على ($ownerInterface) وهو نفس واجهة الخادم/جسرها.',
              )
            : NetworkPreconditionCheck(
                code: 'HOTSPOT_ADDRESS_WRONG_INTERFACE',
                label: 'عنوان الهوتسبوت',
                status: 'FAIL',
                detail:
                    'hotspot-address ($hotspotAddress) مُسنَد على ($ownerInterface) بينما خادم الهوتسبوت على ($iface) — الشبكات غير متسقة.',
              ));
      }
    }
  }

  // 4) DHCP must exist and be enabled for the client network.
  if (reads.dhcpServers.isEmpty) {
    checks.add(reads.readFailed.contains('dhcp-server')
        ? const NetworkPreconditionCheck(
            code: 'DHCP_READ_FAILED',
            label: 'خادم DHCP',
            status: 'NOT_TESTED',
            detail: 'UNKNOWN: تعذرت قراءة /ip/dhcp-server/print — لا يمكن إثبات وجود DHCP أو نفيه.',
          )
        : const NetworkPreconditionCheck(
            code: 'DHCP_MISSING',
            label: 'خادم DHCP',
            status: 'FAIL',
            detail: 'لا يوجد أي خادم DHCP (/ip/dhcp-server) — العميل لن يحصل على عنوان ولن يرى الصفحة أصلاً.',
          ));
  } else {
    final related = reads.dhcpServers.where((d) {
      final dhcpIface = _row(d, 'interface');
      if (iface.isEmpty) return false;
      return dhcpIface == iface ||
          dhcpIface == _bridgeOfPort(reads.bridgePorts, iface) ||
          _bridgeOfPort(reads.bridgePorts, dhcpIface) == iface;
    }).toList();
    final enabledRelated = related.where((d) => !_isYes(_row(d, 'disabled'))).toList();
    if (related.isNotEmpty && enabledRelated.isEmpty) {
      checks.add(NetworkPreconditionCheck(
        code: 'DHCP_DISABLED',
        label: 'خادم DHCP',
        status: 'FAIL',
        detail: 'خوادم DHCP على واجهة ($iface) موجودة لكنها معطّلة (disabled=yes).',
      ));
    } else if (enabledRelated.isNotEmpty) {
      checks.add(NetworkPreconditionCheck(
        code: 'DHCP_OK',
        label: 'خادم DHCP',
        status: 'PASS',
        detail: 'يوجد خادم DHCP مفعّل (${_row(enabledRelated.first, 'name')}) على شبكة العملاء.',
      ));
    } else {
      checks.add(const NetworkPreconditionCheck(
        code: 'REQUIRES_USER_SELECTION',
        label: 'خادم DHCP',
        status: 'NOT_TESTED',
        detail:
            'REQUIRES_USER_SELECTION: يوجد خوادم DHCP لكن لا واحد منها على واجهة خادم الهوتسبوت — '
            'قد تكون DHCP على شبكة أخرى؛ يلزم تأكيد الواجهة من المشغّل.',
      ));
    }
  }

  // 5) The DHCP network must cover the hotspot address.
  if (hotspotAddress.isEmpty || reads.ipAddresses.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'CLIENT_NETWORK_UNKNOWN',
      label: 'اتساق شبكة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا يتوفر hotspot-address أو قراءة العناوين لمقارنة شبكة DHCP.',
    ));
  } else if (reads.dhcpNetworks.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'DHCP_NETWORK_MISSING',
      label: 'اتساق شبكة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا توجد شبكات DHCP (/ip/dhcp-server/network) للمقارنة.',
    ));
  } else {
    RouterRow? covering;
    for (final n in reads.dhcpNetworks) {
      if (ipInCidr(hotspotAddress, _row(n, 'network'))) {
        covering = n;
        break;
      }
    }
    if (covering != null) {
      checks.add(NetworkPreconditionCheck(
        code: 'CLIENT_NETWORK_CONSISTENT',
        label: 'اتساق شبكة العملاء',
        status: 'PASS',
        detail: 'شبكة DHCP (${_row(covering, 'network')}) تغطي hotspot-address ($hotspotAddress).',
      ));
    } else {
      final networks = reads.dhcpNetworks.map((n) => _row(n, 'network')).where((n) => n.isNotEmpty).join('، ');
      checks.add(NetworkPreconditionCheck(
        code: 'HOTSPOT_ADDRESS_OUTSIDE_DHCP_NETWORK',
        label: 'اتساق شبكة العملاء',
        status: 'FAIL',
        detail: 'hotspot-address ($hotspotAddress) خارج كل شبكات DHCP ($networks) — العميل على شبكة DHCP لن يصل إلى صفحة الدخول.',
      ));
    }
  }

  // 6) DNS must be able to answer for the configured portal hostname.
  if (dnsName.isEmpty) {
    checks.add(const NetworkPreconditionCheck(
      code: 'DNS_NAME_NOT_SET',
      label: 'اسم مضيف البوابة',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: البروفايل لا يحدد dns-name — لا يوجد اسم مضيف للاختبار.',
    ));
  } else if (reads.dns == null) {
    checks.add(NetworkPreconditionCheck(
      code: 'DNS_READ_FAILED',
      label: 'اسم مضيف البوابة',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: تعذرت قراءة /ip/dns/print — لا يمكن إثبات قدرة الراوتر على حل ($dnsName).',
    ));
  } else if (_isYes(_row(reads.dns, 'allow-remote-requests'))) {
    checks.add(NetworkPreconditionCheck(
      code: 'DNS_SERVING',
      label: 'اسم مضيف البوابة',
      status: 'PASS',
      detail: 'الراوتر يخدم DNS (allow-remote-requests=yes) ويمكنه حل ($dnsName).',
    ));
  } else {
    checks.add(NetworkPreconditionCheck(
      code: 'DNS_NOT_SERVING_CLIENTS',
      label: 'اسم مضيف البوابة',
      status: 'FAIL',
      detail: 'allow-remote-requests=no — الراوتر لا يخدم DNS للعملاء، لذا لن يُحل ($dnsName) ولن يصل العميل إلى الرابط.',
    ));
  }

  final failed = checks.where((c) => c.status == 'FAIL').toList();
  final untested = checks.where((c) => c.status == 'NOT_TESTED').toList();
  final status = failed.isNotEmpty
      ? 'FAIL'
      : untested.isNotEmpty
          ? 'NOT_TESTED'
          : 'PASS';
  final summary = failed.isNotEmpty
      ? 'فشل ${failed.length} من ${checks.length} فحص شبكة: ${failed.map((c) => c.code).join('، ')}'
      : untested.isNotEmpty
          ? 'لم يُثبَت ${untested.length} من ${checks.length} فحص شبكة: ${untested.map((c) => c.code).join('، ')}'
          : 'اجتاز ${checks.length} فحص شبكة (العنونة، الواجهة، DHCP، DNS).';

  return NetworkPreconditionResult(status: status, detail: summary, checks: checks);
}

/// Converts the evaluation into the shared publish-verification stage shape.
PublishVerificationStage networkPreconditionStage(NetworkPreconditionResult result) {
  final perCheck = result.checks.map((c) => '• [${c.status}] ${c.code}: ${c.detail}').join('\n');
  return PublishVerificationStage(result.status, '${result.detail}\n$perCheck');
}

// -----------------------------------------------------------------------------
// Read-only collection (mirror of `readNetworkPreconditionReads`). Every read
// is isolated: one unsupported command degrades that slice to null and is
// reported as NOT_TESTED instead of failing the publish.
// -----------------------------------------------------------------------------

class NetworkPreconditionCollection {
  const NetworkPreconditionCollection({required this.reads, required this.errors});

  final NetworkPreconditionReads reads;
  final List<String> errors;
}

Future<NetworkPreconditionCollection> readNetworkPreconditionReads(
  Future<List<RouterRow>> Function(List<String> command) execute, {
  List<RouterRow> hotspotServers = const [],
  RouterRow? profile,
}) async {
  final errors = <String>[];

  Future<List<RouterRow>?> safe(String label, List<String> command) async {
    try {
      return await execute(command);
    } catch (err) {
      errors.add('$label: $err');
      return null;
    }
  }

  final results = await Future.wait([
    safe('ip-address', ['/ip/address/print']),
    safe('interface', ['/interface/print']),
    safe('bridge-port', ['/interface/bridge/port/print']),
    safe('dhcp-server', ['/ip/dhcp-server/print']),
    safe('dhcp-network', ['/ip/dhcp-server/network/print']),
    safe('dns', ['/ip/dns/print']),
  ]);

  final dnsRows = results[5];
  // Which slices are `[]` because the READ FAILED (not because the router
  // has no rows) — the evaluator needs this to stay NOT_TESTED instead of
  // claiming a proven breakage such as DHCP_MISSING.
  final readFailed = errors.map((e) => e.split(':').first.trim()).toList();
  return NetworkPreconditionCollection(
    reads: NetworkPreconditionReads(
      ipAddresses: results[0] ?? const [],
      interfaces: results[1] ?? const [],
      bridgePorts: results[2] ?? const [],
      dhcpServers: results[3] ?? const [],
      dhcpNetworks: results[4] ?? const [],
      dns: (dnsRows != null && dnsRows.isNotEmpty) ? dnsRows.first : null,
      hotspotServers: hotspotServers,
      profile: profile,
      readFailed: readFailed,
    ),
    errors: errors,
  );
}
