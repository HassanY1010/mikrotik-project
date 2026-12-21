import '../models/router_provisioning_models.dart';

/// Canonical status vocabulary shared by the local execution engine
/// (Binary API + REST), the cloud API and the result UI.
///
/// The rule enforced everywhere: sending a command is NOT success, and the
/// absence of an error is NOT success. Only a fresh read of the router state
/// that matches the signed plan produces [ProvisionStatus.verified].
class ProvisionStatus {
  ProvisionStatus._();

  /// The command was written to the session but acceptance could not be proven.
  static const String commandSent = 'COMMAND_SENT';

  /// RouterOS accepted the command (no trap / HTTP 2xx) — not yet verified.
  static const String commandAccepted = 'COMMAND_ACCEPTED';

  /// The live state was read after execution and matches the plan.
  static const String verified = 'VERIFIED';

  /// The object already existed and its live values match the plan.
  static const String skippedVerified = 'SKIPPED_VERIFIED';

  /// Execution or verification failed.
  static const String failed = 'FAILED';

  /// The state could never be read/compared. Never treated as success.
  static const String unknown = 'UNKNOWN';

  /// Explicitly skipped by the plan.
  static const String skipped = 'SKIPPED';

  /// Legacy label produced by older API payloads — still rendered as success.
  static const String legacySuccess = 'SUCCESS';

  static bool isSuccessState(String status) =>
      status == verified ||
      status == skippedVerified ||
      status == skipped ||
      status == legacySuccess;
}

/// One planned setting that must be proven on the router after execution.
class PlanExpectation {
  final String key;
  final String label;

  /// RouterOS collection to read (e.g. `/ip/pool`).
  final String collection;

  /// true => the plan removes this object, so its ABSENCE is the desired state.
  final bool absent;

  /// true => the collection holds a single configuration record (`/ip/dns`…).
  final bool singleton;

  /// Attributes used to locate the row in a live `print` result.
  final Map<String, String> identity;

  /// Attributes the live row must equal (identity attributes excluded).
  final Map<String, String> desired;

  /// false => the object could not be identified, so it can never be verified.
  final bool identifiable;

  const PlanExpectation({
    required this.key,
    required this.label,
    required this.collection,
    this.absent = false,
    this.singleton = false,
    this.identity = const {},
    this.desired = const {},
    this.identifiable = true,
  });

  PlanExpectation copyWithKey(String newKey) => PlanExpectation(
        key: newKey,
        label: label,
        collection: collection,
        absent: absent,
        singleton: singleton,
        identity: identity,
        desired: desired,
        identifiable: identifiable,
      );
}

class ParsedProvisionCommand {
  final String path;
  final Map<String, String> attrs;
  const ParsedProvisionCommand(this.path, this.attrs);
}

/// Splits a CLI-style RouterOS command into its path and `=key=value` pairs.
/// Handles quoted values and unquoted multi-word values such as
/// `=comment=SudaFi Hotspot Bridge`.
ParsedProvisionCommand parseProvisionCommand(String rawCommand) {
  final clean = rawCommand.trim();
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
  if (buffer.isNotEmpty) tokens.add(buffer.toString());

  final pathParts = <String>[];
  final attrs = <String, String>{};
  bool seenArg = false;
  String? lastKey;

  for (final t in tokens) {
    if (t.contains('=') || seenArg) {
      seenArg = true;
      if (t.startsWith('=')) {
        final eq = t.indexOf('=', 1);
        if (eq > 1) {
          lastKey = t.substring(1, eq);
          attrs[lastKey] = t.substring(eq + 1);
        }
      } else {
        final eq = t.indexOf('=');
        if (eq > 0) {
          var k = t.substring(0, eq);
          var v = t.substring(eq + 1);
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.substring(1, v.length - 1);
          }
          if (k == 'numbers' || k == '.id' || k == 'id') {
            attrs['.id'] = v;
            lastKey = '.id';
          } else {
            attrs[k] = v;
            lastKey = k;
          }
        } else if (lastKey != null) {
          attrs[lastKey] = '${attrs[lastKey]} $t';
        }
      }
    } else {
      final cleanSub = t.startsWith('/') ? t.substring(1) : t;
      for (final part in cleanSub.split('/')) {
        if (part.isNotEmpty) pathParts.add(part);
      }
    }
  }

  return ParsedProvisionCommand('/${pathParts.join('/')}', attrs);
}

/// RouterOS collections whose contents are a single configuration record.
const Set<String> _singletonCollections = {'/ip/dns', '/system/identity', '/system/ntp/client'};

/// Attributes RouterOS never returns from `print` — they cannot be compared,
/// so they are reported as unverifiable instead of being silently ignored.
const Set<String> _secretAttributes = {
  'password',
  'shared-secret',
  'secret',
  'private-key',
  'preshared-key',
  'passphrase',
  'key',
};

const Set<String> _listAttributes = {
  'servers',
  'dst-port',
  'src-port',
  'login-by',
  'connection-state',
};

String? _asBoolOrNull(String value) {
  final v = value.trim().toLowerCase();
  if (v == 'yes' || v == 'true') return 'true';
  if (v == 'no' || v == 'false') return 'false';
  return null;
}

List<String> _asList(String value) => value
    .split(',')
    .map((s) => s.trim())
    .where((s) => s.isNotEmpty)
    .toList();

/// Compares one desired attribute against the live value.
bool attributeMatches(String key, String desired, String? existingRaw) {
  if (_secretAttributes.contains(key)) return true; // handled separately as unverifiable

  final desiredBool = _asBoolOrNull(desired);
  if (desiredBool != null) {
    if (existingRaw == null) return desiredBool == 'false';
    final existingBool = _asBoolOrNull(existingRaw);
    if (existingBool == null) return false;
    return desiredBool == existingBool;
  }

  if (existingRaw == null) return false;

  if (_listAttributes.contains(key)) {
    final a = _asList(desired);
    final b = _asList(existingRaw);
    if (a.length != b.length) return false;
    for (int i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  return desired.trim() == existingRaw.trim();
}

Map<String, String> _identityFrom(Map<String, String> attrs) {
  final id = attrs['.id'];
  if (id != null && id.isNotEmpty) return {'.id': id};
  final name = attrs['name'];
  if (name != null && name.isNotEmpty) return {'name': name};
  return const {};
}

PlanExpectation? _presentExpectation(String path, Map<String, String> attrs) {
  final collection = path.substring(0, path.length - 4); // strip /add or /set
  final desired = Map<String, String>.from(attrs)
    ..remove('.id')
    ..remove('numbers')
    ..remove('id');
  final idAttr = attrs['.id'];
  final name = attrs['name'];
  final comment = attrs['comment'];

  String key;
  String label;
  Map<String, String> identity;
  bool identifiable = true;
  bool singleton = _singletonCollections.contains(collection);

  if (collection == '/interface/bridge') {
    final n = name ?? '';
    identity = {'name': n};
    key = 'BRIDGE:$n';
    label = 'الجسر ($n)';
  } else if (collection == '/interface/bridge/port') {
    final iface = attrs['interface'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'bridge': attrs['bridge'] ?? '', 'interface': iface};
    key = 'BRIDGE_PORT:$iface';
    label = 'ضم المنفذ ($iface) إلى الجسر';
  } else if (collection == '/ip/address') {
    final iface = attrs['interface'] ?? '';
    final addr = attrs['address'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'address': addr, 'interface': iface};
    key = 'IP_ADDRESS:${iface.isNotEmpty ? iface : addr}';
    label = 'عنوان IP ($addr) على الواجهة ($iface)';
  } else if (collection == '/ip/dhcp-client') {
    final iface = attrs['interface'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'interface': iface};
    key = 'DHCP_CLIENT:$iface';
    label = 'تفعيل DHCP Client على ($iface)';
  } else if (collection == '/interface/pppoe-client') {
    final n = name ?? attrs['interface'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'name': n};
    key = 'PPPOE_CLIENT:$n';
    label = 'اتصال PPPoE ($n)';
  } else if (collection == '/ip/route') {
    final dst = attrs['dst-address'] ?? '';
    final gw = attrs['gateway'] ?? '';
    identity = idAttr != null
        ? {'.id': idAttr}
        : {'dst-address': dst, if (gw.isNotEmpty) 'gateway': gw};
    final isDefault = dst == '0.0.0.0/0' || dst == '0.0.0.0';
    key = isDefault ? 'DEFAULT_ROUTE' : 'ROUTE:$dst';
    label = isDefault ? 'المسار الافتراضي (0.0.0.0/0)' : 'المسار ($dst)';
  } else if (collection == '/ip/pool') {
    final n = name ?? '';
    identity = {'name': n};
    key = 'POOL:$n';
    label = 'نطاق توزيع العناوين ($n)';
  } else if (collection == '/ip/dhcp-server') {
    final n = name ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'name': n};
    key = 'DHCP_SERVER:$n';
    label = 'خادم DHCP ($n)';
  } else if (collection == '/ip/dhcp-server/network') {
    final addr = attrs['address'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'address': addr};
    key = 'DHCP_NETWORK:$addr';
    label = 'شبكة DHCP ($addr)';
  } else if (collection == '/ip/hotspot/profile') {
    final n = name ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'name': n};
    key = 'HOTSPOT_SERVER_PROFILE:$n';
    label = 'ملف تعريف خادم الهوتسبوت ($n)';
  } else if (collection == '/ip/hotspot/user/profile') {
    final n = name ?? idAttr ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'name': n};
    key = 'HOTSPOT_USER_PROFILE:$n';
    label = 'بروفايل مستخدمي الهوتسبوت ($n)';
  } else if (collection == '/ip/hotspot') {
    final n = name ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'name': n};
    key = 'HOTSPOT_SERVER:$n';
    label = 'خادم الهوتسبوت ($n)';
  } else if (collection == '/ip/hotspot/walled-garden/ip') {
    final dst = attrs['dst-address'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'dst-address': dst};
    key = 'WALLED_GARDEN_IP:$dst';
    label = 'قاعدة Walled Garden للعنوان ($dst)';
  } else if (collection == '/ip/hotspot/walled-garden') {
    final dst = attrs['dst-host'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'dst-host': dst};
    key = 'WALLED_GARDEN_HOST:$dst';
    label = 'قاعدة Walled Garden للدومين ($dst)';
  } else if (collection == '/ip/firewall/nat') {
    identity = _ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'out-interface', 'in-interface']);
    key = 'NAT:${comment ?? '${attrs['chain']}-${attrs['action']}'}';
    label = 'قاعدة NAT (${comment ?? '${attrs['chain']}/${attrs['action']}'})';
  } else if (collection == '/ip/firewall/mangle') {
    identity = _ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'out-interface']);
    key = 'MANGLE:${comment ?? '${attrs['chain']}-${attrs['action']}'}';
    label = 'قاعدة Mangle (${comment ?? '${attrs['chain']}/${attrs['action']}'})';
  } else if (collection == '/ip/firewall/filter') {
    identity = _ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'in-interface', 'out-interface']);
    key = 'FILTER:${comment ?? '${attrs['chain']}-${attrs['action']}'}';
    label = 'قاعدة حماية (${comment ?? '${attrs['chain']}/${attrs['action']}'})';
  } else if (collection == '/system/ntp/client/servers') {
    final addr = attrs['address'] ?? '';
    identity = idAttr != null ? {'.id': idAttr} : {'address': addr};
    key = 'NTP_SERVER:$addr';
    label = 'خادم NTP ($addr)';
  } else if (singleton) {
    identity = const {};
    key = 'SETTING:$collection';
    label = 'إعدادات $collection';
  } else {
    identity = _identityFrom(attrs);
    if (identity.isEmpty) {
      identifiable = false;
      key = 'UNVERIFIABLE:$collection';
      label = 'تعذر تحديد الإعداد ($collection) للتحقق منه';
    } else {
      key = 'SETTING:$collection:${identity.values.first}';
      label = 'إعداد $collection';
    }
  }

  return PlanExpectation(
    key: key,
    label: label,
    collection: collection,
    singleton: singleton,
    identity: identity,
    desired: desired,
    identifiable: identifiable,
  );
}

Map<String, String> _ruleIdentity(
  Map<String, String> attrs,
  String? idAttr,
  String? comment,
  List<String> candidateKeys,
) {
  if (idAttr != null && idAttr.isNotEmpty) return {'.id': idAttr};
  if (comment != null && comment.isNotEmpty) return {'comment': comment};
  final out = <String, String>{};
  for (final k in candidateKeys) {
    final v = attrs[k];
    if (v != null && v.isNotEmpty) out[k] = v;
  }
  return out;
}

/// Collections where changing an existing object can disrupt live clients, so
/// an automatic update is blocked while leases/sessions are active.
const Set<String> disruptiveCollections = {
  '/ip/pool',
  '/ip/dhcp-server',
  '/ip/dhcp-server/network',
  '/ip/address',
  '/ip/hotspot',
  '/ip/hotspot/profile',
  '/ip/hotspot/user/profile',
};

/// Expectation for a single `/add` or `/set` command (null for other verbs).
PlanExpectation? expectationForCommand(String command) {
  final parsed = parseProvisionCommand(command);
  final path = parsed.path;
  if (path.endsWith('/add') || path.endsWith('/set')) {
    return _presentExpectation(path, parsed.attrs);
  }
  return null;
}

/// RouterOS collection targeted by a command (`/ip/pool/add` → `/ip/pool`).
String collectionForCommand(String command) {
  final parsed = parseProvisionCommand(command);
  final path = parsed.path;
  for (final suffix in ['/add', '/set', '/remove', '/delete']) {
    if (path.endsWith(suffix)) return path.substring(0, path.length - suffix.length);
  }
  return path;
}

/// True when an IPv4 literal (used as a ping target / gateway).
bool looksLikeIpv4(String value) =>
    RegExp(r'^\d{1,3}(\.\d{1,3}){3}$').hasMatch(value.trim());

/// True only for a PUBLIC IPv4 address. The external internet-evidence target
/// must be routable on the internet — private (RFC1918), loopback, link-local,
/// CGNAT (100.64/10), TEST-NET, benchmarking, multicast and reserved ranges
/// are all rejected so a gateway or LAN address can never masquerade as proof
/// of internet access.
bool isPublicIpv4(String value) {
  final parts = value.trim().split('.');
  if (parts.length != 4) return false;
  final octets = <int>[];
  for (final p in parts) {
    if (!RegExp(r'^\d{1,3}$').hasMatch(p)) return false;
    final n = int.parse(p);
    if (n > 255) return false;
    octets.add(n);
  }
  final a = octets[0];
  final b = octets[1];
  final c = octets[2];
  if (a == 0 || a == 10 || a == 127) return false; // 0/8, 10/8, loopback
  if (a == 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a == 169 && b == 254) return false; // link-local
  if (a == 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a == 192 && b == 168) return false; // RFC1918
  if (a == 192 && b == 0 && (c == 0 || c == 2)) return false; // IANA + TEST-NET-1
  if (a == 198 && (b == 18 || b == 19)) return false; // benchmarking
  if (a == 198 && b == 51) return false; // TEST-NET-2
  if (a == 203 && b == 0) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast (224/4) + reserved (240/4) + broadcast
  return true;
}

/// Validated EXPLICIT "internet test destination". Never defaulted: without a
/// supplied public IPv4 there is no internet evidence and the verdict stays
/// UNKNOWN (never a success, never a proven failure).
class InternetProbeTarget {
  /// The validated external target, or null when no reliable test is possible.
  final String? target;

  /// Explicit reason why no external probe can run (null when target valid).
  final String? error;

  const InternetProbeTarget._(this.target, this.error);

  /// Mirrors the API's `resolveInternetProbeTarget` exactly: private/loopback/
  /// link-local/CGNAT addresses are rejected with an explicit reason, and
  /// domains are rejected too — resolving one would mix DNS health into the
  /// internet verdict (a DNS outage must not be reported as an internet
  /// outage).
  factory InternetProbeTarget.resolve(String? raw) {
    final value = (raw ?? '').trim();
    if (value.isEmpty) {
      return InternetProbeTarget._(
        null,
        'لم يُحدد هدف فحص خارجي صريح (وجهة اختبار الإنترنت) — إثبات الإنترنت يبقى UNKNOWN دون فحص خارجي موثوق.',
      );
    }
    if (!looksLikeIpv4(value)) {
      return InternetProbeTarget._(
        null,
        'وجهة اختبار الإنترنت «$value» ليست عنوان IPv4 صالحاً — يُقبل IPv4 عام فقط (بدون DNS حتى لا يُخلط بين عطل DNS وانقطاع الإنترنت).',
      );
    }
    if (!isPublicIpv4(value)) {
      return InternetProbeTarget._(
        null,
        'وجهة اختبار الإنترنت «$value» ليست عنواناً عاماً — العناوين الخاصة/الحلقة المحلية/المرحلية لا تصلح دليلاً على الوصول للإنترنت.',
      );
    }
    return InternetProbeTarget._(value, null);
  }
}

/// Result of reconciling an object RouterOS reported as already existing.
class ReconcileOutcome {
  static const String matched = 'MATCHED_EXISTING';
  static const String updated = 'UPDATED_VERIFIED';
  static const String notFound = 'NOT_FOUND';
  static const String blocked = 'BLOCKED_ACTIVE_CLIENTS';
  static const String error = 'ERROR';

  final String kind;
  final String message;
  final Map<String, String> changed;
  final String? id;

  const ReconcileOutcome({
    required this.kind,
    this.message = '',
    this.changed = const {},
    this.id,
  });

  bool get isVerified =>
      kind == ReconcileOutcome.matched || kind == ReconcileOutcome.updated;
}

/// Shared "already exists" reconciliation used by BOTH the Binary API path and
/// the REST path, so the two transports cannot drift in what they call success.
///
/// * reads the live object,
/// * compares it attribute-by-attribute with the signed plan,
/// * match  => [ReconcileOutcome.matched] (no write performed),
/// * mismatch => a supported `set` update followed by a re-read confirmation,
/// * disruptive collections are never updated while clients are active,
/// * any read/compare/update failure is [ReconcileOutcome.error] — never success.
Future<ReconcileOutcome> reconcileExistingObject({
  required String collection,
  required PlanExpectation exp,
  required Future<List<Map<String, String>>> Function(String collection) readRows,
  required Future<void> Function(String collection, String id, Map<String, String> attrs)
      applySet,
  Future<int> Function()? countActiveClients,
}) async {
  final List<Map<String, String>> rows;
  try {
    rows = await readRows(collection);
  } catch (e) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.error,
      message:
          'تعذر قراءة $collection من الراوتر: ${e.toString().replaceFirst('Exception: ', '')}.',
    );
  }

  final existing = findExpectationRow(rows, exp.identity);
  if (existing == null) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.notFound,
      message:
          'أبلغ الراوتر أن العنصر موجود لكن تعذر العثور عليه بالقراءة الفعلية من $collection.',
    );
  }

  final decision = decideReconcile(desired: exp.desired, existing: existing);
  if (decision.isMatch) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.matched,
      message:
          'العنصر موجود مسبقاً وخصائصه الحالية مطابقة للخطة (تم التحقق بالقراءة الفعلية من $collection).',
    );
  }

  if (disruptiveCollections.contains(collection) && countActiveClients != null) {
    int active;
    try {
      active = await countActiveClients();
    } catch (e) {
      // We cannot prove that no subscriber would be dropped → do not touch it.
      return ReconcileOutcome(
        kind: ReconcileOutcome.error,
        message:
            'تعذر التأكد من عدم وجود مستخدمين نشطين قبل تحديث $collection: ${e.toString().replaceFirst('Exception: ', '')}.',
      );
    }
    if (active > 0) {
      return ReconcileOutcome(
        kind: ReconcileOutcome.blocked,
        message:
            'العنصر موجود بوقيم مختلفة عن الخطة (${decision.mismatches.join('، ')}) ويوجد $active مستخدم/تأجير نشط. تم إيقاف التعديل لحماية المشتركين.',
      );
    }
  }

  final liveId = existing['.id'];
  if (liveId == null || liveId.isEmpty) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.error,
      message:
          'العنصر موجود بوقيم مختلفة (${decision.mismatches.join('، ')}) لكن تعذر تحديد معرفه (.id) لتحديثه بأمان.',
    );
  }

  final changed = mismatchedAttributes(desired: exp.desired, existing: existing);
  if (changed.isEmpty) {
    return const ReconcileOutcome(
      kind: ReconcileOutcome.matched,
      message: 'العنصر موجود مسبقاً ومطابق للخطة بعد المقارنة الفعلية.',
    );
  }

  try {
    await applySet(collection, liveId, changed);
  } catch (e) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.error,
      message:
          'فشل تحديث $collection: ${e.toString().replaceFirst('Exception: ', '')}.',
      changed: changed,
    );
  }

  final List<Map<String, String>> rowsAfter;
  try {
    rowsAfter = await readRows(collection);
  } catch (e) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.error,
      message:
          'تم التحديث لكن تعذر إعادة قراءة $collection للتحقق منه: ${e.toString().replaceFirst('Exception: ', '')}.',
      changed: changed,
    );
  }

  final after = findExpectationRow(rowsAfter, exp.identity);
  final recheck = decideReconcile(desired: exp.desired, existing: after);
  if (!recheck.isMatch) {
    return ReconcileOutcome(
      kind: ReconcileOutcome.error,
      message: after == null
          ? 'فشل التحقق بعد تحديث $collection: العنصر غير موجود عند إعادة القراءة.'
          : 'فشل التحقق بعد تحديث $collection: القيم الحالية لا تطابق الخطة (${recheck.mismatches.join('، ')}).',
      changed: changed,
    );
  }

  return ReconcileOutcome(
    kind: ReconcileOutcome.updated,
    message:
        'العنصر موجود مسبقاً بقيم مختلفة (${changed.keys.join(', ')}) — تم تحديثه بأمان وإعادة قراءته ومطابقته للخطة.',
    changed: changed,
    id: liveId,
  );
}

/// Normalizes one REST row (dynamic values) into the string map used by the
/// comparison engine: lists become comma-joined, booleans become yes/no.
Map<String, String> restRowToStrings(Map<String, dynamic> row) {
  final out = <String, String>{};
  row.forEach((key, value) {
    if (value == null) return;
    if (value is List) {
      out[key] = value.map((e) => e.toString()).join(',');
    } else if (value is bool) {
      out[key] = value ? 'yes' : 'no';
    } else {
      out[key] = value.toString();
    }
  });
  return out;
}

/// GATEWAY ping target derived from the plan: the default-route gateway first,
/// then a non-bridge interface address. Null when the plan contains no IPv4
/// target. Diagnostic first-hop probe only — never internet evidence.
String? derivePingTarget(List<PlanExpectation> expectations) {
  for (final e in expectations) {
    if (e.key == 'DEFAULT_ROUTE') {
      final gw = (e.desired['gateway'] ?? '').split('%').first.trim();
      if (looksLikeIpv4(gw)) return gw;
    }
  }
  String? bridgeName;
  for (final e in expectations) {
    if (e.key.startsWith('BRIDGE:')) {
      bridgeName = e.desired['name'];
      break;
    }
  }
  for (final e in expectations) {
    if (e.key.startsWith('IP_ADDRESS:')) {
      final iface = e.desired['interface'] ?? '';
      if (iface.isNotEmpty && iface != bridgeName) {
        final addr = (e.desired['address'] ?? '').split('/').first.trim();
        if (looksLikeIpv4(addr)) return addr;
      }
    }
  }
  return null;
}

/// Guards local execution of a signed plan: the plan token binds the plan to
/// one device and one host, and it expires. Throws when any binding fails so
/// a plan can never run against another router or after its validity window.
///
/// - Missing token: nothing to compare (older previews without a token keep
///   working; the backend still re-validates on sync).
/// - Present `expiresAt` in the past: rejected.
/// - Present `deviceId` differing from the target: rejected.
/// - Present `host` differing from the target: rejected — the address signed
///   into the plan is the ONLY address it may execute against.
void assertPlanTokenAllowsExecution({
  required Map<String, dynamic>? planToken,
  required String targetDeviceId,
  required String targetHost,
}) {
  if (planToken == null) return;

  final expiresAt = DateTime.tryParse(planToken['expiresAt']?.toString() ?? '');
  if (expiresAt != null && DateTime.now().toUtc().isAfter(expiresAt)) {
    throw Exception(
      'انتهت صلاحية خطة المعاينة المعتمدة (تجاوزت 30 دقيقة). يرجى إعادة فحص المعاينة.',
    );
  }

  final signedDeviceId = planToken['deviceId']?.toString();
  if (signedDeviceId != null &&
      signedDeviceId.isNotEmpty &&
      signedDeviceId != targetDeviceId) {
    throw Exception(
      'هذه الخطة تم توقيعها لجهاز راوتر آخر ولا يمكن تطبيقها على هذا الراوتر.',
    );
  }

  final signedHost = (planToken['host'] ?? '').toString().trim();
  final target = targetHost.trim();
  if (signedHost.isNotEmpty && target.isNotEmpty && signedHost != target) {
    throw Exception(
      'هذه الخطة موقّعة على العنوان ($signedHost) بينما الراوتر المستهدف هو ($target)؛ '
      'لا يُسمح بتنفيذ خطة على عنوان مختلف عن الموقّع — يرجى إعادة توليد المعاينة.',
    );
  }
}

/// Derives every state assertion that must be proven after execution from the
/// signed plan itself (no hard-coded "expected" values).
List<PlanExpectation> extractPlanExpectations(List<GeneratedCommandModel> commands) {
  final result = <PlanExpectation>[];
  final keySeen = <String, int>{};

  for (final cmd in commands) {
    final parsed = parseProvisionCommand(cmd.command);
    final path = parsed.path;
    if (path.isEmpty) continue;
    if (path.endsWith('/print')) continue;
    if (path.endsWith('/backup/save')) continue;

    PlanExpectation? exp;
    if (path.endsWith('/remove') || path.endsWith('/delete')) {
      final collection = path.substring(0, path.length - 7);
      final id = parsed.attrs['.id'];
      if (id != null && id.isNotEmpty) {
        exp = PlanExpectation(
          key: 'REMOVE:$collection:$id',
          label: 'إزالة العنصر ($id) من $collection',
          collection: collection,
          absent: true,
          identity: {'.id': id},
        );
      }
    } else if (path.endsWith('/add') || path.endsWith('/set')) {
      exp = _presentExpectation(path, parsed.attrs);
    }

    if (exp == null) continue;
    final seen = (keySeen[exp.key] ?? 0) + 1;
    keySeen[exp.key] = seen;
    result.add(seen == 1 ? exp : exp.copyWithKey('${exp.key}#$seen'));
  }

  return result;
}

/// Collections that must be read to evaluate [expectations].
///
/// A connectivity plan also always reads `/ip/route`: the default route must
/// be proven from the LIVE route table even when the plan never planned an
/// explicit `/ip/route/add` (DHCP / PPPoE plans receive the route from the
/// peer).
Set<String> collectionsForExpectations(List<PlanExpectation> expectations) {
  final out = expectations.map((e) => e.collection).toSet();
  if (plansConnectivity(expectations)) out.add('/ip/route');
  return out;
}

/// First usable default-route gateway found in a live `/ip/route` read.
String? liveDefaultRouteGateway(List<Map<String, String>>? rows) {
  if (rows == null) return null;
  for (final row in rows) {
    final dst = (row['dst-address'] ?? '').trim();
    if (dst != '0.0.0.0/0' && dst != '0.0.0.0') continue;
    final disabled = (row['disabled'] ?? '').trim().toLowerCase();
    if (disabled == 'yes' || disabled == 'true') continue;
    final activeFlag = (row['active'] ?? '').trim().toLowerCase();
    if (activeFlag == 'no' || activeFlag == 'false') continue;
    final status = (row['status'] ?? '').trim().toLowerCase();
    if (status.isNotEmpty && status != 'active') continue;
    final gw = (row['gateway'] ?? '').split(',').first.split('%').first.trim();
    if (looksLikeIpv4(gw)) return gw;
  }
  return null;
}

/// Default-route proof for connectivity plans that never planned an explicit
/// `/ip/route/add` (DHCP / PPPoE). The verdict comes ONLY from the live route
/// table — `add-default-route=yes` in the plan is never treated as proof that
/// a default route actually exists.
ProvisionCheckModel liveDefaultRouteCheck(
  List<Map<String, String>>? rows,
  String? readError,
) {
  const label = 'المسار الافتراضي (0.0.0.0/0)';
  if (readError != null) {
    return ProvisionCheckModel(
      key: 'DEFAULT_ROUTE',
      label: label,
      state: 'UNKNOWN',
      detail: 'تعذر قراءة جدول المسارات (/ip/route) من الراوتر: $readError',
      required: true,
    );
  }
  if (rows == null) {
    return ProvisionCheckModel(
      key: 'DEFAULT_ROUTE',
      label: label,
      state: 'UNKNOWN',
      detail: 'لم تُقرأ حالة جدول المسارات (/ip/route) من الراوتر — تعذر إثبات المسار الافتراضي.',
      required: true,
    );
  }
  final gw = liveDefaultRouteGateway(rows);
  if (gw != null) {
    return ProvisionCheckModel(
      key: 'DEFAULT_ROUTE',
      label: label,
      state: 'VERIFIED',
      detail: 'يوجد مسار افتراضي نشط فعلياً على الراوتر (البوابة $gw) — أُثبت بالقراءة المباشرة لجدول المسارات.',
      required: true,
    );
  }
  return ProvisionCheckModel(
    key: 'DEFAULT_ROUTE',
    label: label,
    state: 'FAILED',
    detail: 'الخطة تطلب اتصالاً (WAN) لكن لا يوجد مسار افتراضي 0.0.0.0/0 نشط في القراءة الفعلية لجدول المسارات.',
    required: true,
  );
}

bool _rowMatchesIdentity(Map<String, String> row, Map<String, String> identity) {
  for (final entry in identity.entries) {
    final actual = row[entry.key];
    if (entry.key == '.id') {
      if (actual == null || actual != entry.value) return false;
    } else if (actual == null || actual.trim() != entry.value.trim()) {
      return false;
    }
  }
  return true;
}

Map<String, String>? findExpectationRow(List<Map<String, String>> rows, Map<String, String> identity) {
  if (identity.isEmpty) return rows.isEmpty ? null : rows.first;
  for (final row in rows) {
    if (_rowMatchesIdentity(row, identity)) return row;
  }
  // `.id` may hold a name (RouterOS accepts names in `set .id=`), retry by name.
  if (identity.length == 1 && identity.containsKey('.id')) {
    final value = identity['.id']!;
    if (!value.startsWith('*')) {
      for (final row in rows) {
        if ((row['name'] ?? '').trim() == value) return row;
      }
    }
  }
  return null;
}

ProvisionCheckModel _compareWithRow(PlanExpectation e, Map<String, String> row) {
  final mismatches = <String>[];
  final unverifiable = <String>[];

  e.desired.forEach((key, desiredValue) {
    if (_secretAttributes.contains(key)) {
      unverifiable.add(key);
      return;
    }
    if (!attributeMatches(key, desiredValue, row[key])) {
      mismatches.add('$key: (${row[key] ?? 'غير موجود'}) ≠ ($desiredValue)');
    }
  });

  if (mismatches.isEmpty) {
    final note = unverifiable.isEmpty
        ? ''
        : ' — تعذر قراءة: ${unverifiable.join(', ')} من الراوتر';
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'VERIFIED',
      detail: 'القيم الحالية مطابقة للخطة$note',
      required: true,
    );
  }

  return ProvisionCheckModel(
    key: e.key,
    label: e.label,
    state: 'FAILED',
    detail: 'القيم الحالية لا تطابق الخطة → ${mismatches.join('، ')}',
    required: true,
  );
}

ProvisionCheckModel _evaluateExpectation(
  PlanExpectation e,
  Map<String, List<Map<String, String>>> liveRows,
  Map<String, String> readErrors,
) {
  final err = readErrors[e.collection];
  if (err != null) {
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: 'تعذر قراءة ${e.collection} من الراوتر: $err',
      required: true,
    );
  }

  final rows = liveRows[e.collection];
  if (rows == null) {
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: 'لم تُقرأ الحالة الفعلية لـ ${e.collection}',
      required: true,
    );
  }

  if (e.singleton) {
    if (rows.isEmpty) {
      return ProvisionCheckModel(
        key: e.key,
        label: e.label,
        state: 'UNKNOWN',
        detail: 'لم تُرجع قراءة ${e.collection} أي إعدادات',
        required: true,
      );
    }
    return _compareWithRow(e, rows.first);
  }

  if (!e.identifiable) {
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: 'لا يمكن تحديد هوية الإعداد المطلوب في ${e.collection} للتحقق منه',
      required: true,
    );
  }

  final row = findExpectationRow(rows, e.identity);

  if (e.absent) {
    if (row == null) {
      return ProvisionCheckModel(
        key: e.key,
        label: e.label,
        state: 'VERIFIED',
        detail: 'العنصر غير موجود على الراوتر (الحالة المطلوبة)',
        required: true,
      );
    }
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'FAILED',
      detail: 'العنصر لا يزال موجوداً في ${e.collection} رغم أمر الإزالة',
      required: true,
    );
  }

  if (row == null) {
    return ProvisionCheckModel(
      key: e.key,
      label: e.label,
      state: 'FAILED',
      detail: 'الإعداد المطلوب غير موجود عند القراءة الفعلية من ${e.collection}',
      required: true,
    );
  }

  return _compareWithRow(e, row);
}

/// Real ping outcome. `UNKNOWN` means the ping could not be executed — it is
/// never converted into a success.
class ProvisionPingOutcome {
  final String state; // VERIFIED | FAILED | UNKNOWN
  final int packetsReceived;
  final int packetsSent;
  final String detail;

  const ProvisionPingOutcome({
    required this.state,
    this.packetsReceived = 0,
    this.packetsSent = 0,
    this.detail = '',
  });

  factory ProvisionPingOutcome.unknown(String detail) =>
      ProvisionPingOutcome(state: 'UNKNOWN', detail: detail);

  Map<String, dynamic> toJson() => {
        'state': state,
        'packetsReceived': packetsReceived,
        'packetsSent': packetsSent,
        'detail': detail,
      };
}

/// Interprets raw `/ping` rows returned by the router.
ProvisionPingOutcome interpretPingRows(List<Map<String, String>> rows) {
  if (rows.isEmpty) {
    return const ProvisionPingOutcome(
      state: 'FAILED',
      packetsReceived: 0,
      packetsSent: 0,
      detail: 'لم تصل أي حزمة استجابة من الهدف',
    );
  }

  int maxSeq = rows.length - 1;
  for (final row in rows) {
    final seq = int.tryParse((row['seq'] ?? '').trim());
    if (seq != null && seq > maxSeq) maxSeq = seq;
  }
  final sent = maxSeq + 1;

  int received = 0;
  for (final row in rows) {
    final time = (row['time'] ?? '').trim().toLowerCase();
    if (time.isNotEmpty && !time.contains('timeout')) received++;
  }

  if (received > 0) {
    return ProvisionPingOutcome(
      state: 'VERIFIED',
      packetsReceived: received,
      packetsSent: sent,
      detail: 'استجاب $received من $sent حزمة',
    );
  }
  return ProvisionPingOutcome(
    state: 'FAILED',
    packetsReceived: 0,
    packetsSent: sent,
    detail: 'لم تصل أي استجابة ($sent حزمة مُرسلة)',
  );
}

/// Result of comparing a live object with the plan when RouterOS reported that
/// the object already exists.
class ReconcileDecision {
  static const String matched = 'MATCHED_EXISTING';
  static const String mismatch = 'MISMATCH';
  static const String notFound = 'NOT_FOUND';

  final String kind;
  final List<String> mismatches;
  final List<String> unverifiable;

  const ReconcileDecision({
    required this.kind,
    this.mismatches = const [],
    this.unverifiable = const [],
  });

  bool get isMatch => kind == matched;
}

/// Pure comparison used when RouterOS answers `already exists`.
ReconcileDecision decideReconcile({
  required Map<String, String> desired,
  required Map<String, String>? existing,
}) {
  if (existing == null) {
    return const ReconcileDecision(kind: ReconcileDecision.notFound);
  }

  final mismatches = <String>[];
  final unverifiable = <String>[];

  desired.forEach((key, desiredValue) {
    if (key == '.id' || key == 'numbers' || key == 'id') return;
    if (_secretAttributes.contains(key)) {
      unverifiable.add(key);
      return;
    }
    if (!attributeMatches(key, desiredValue, existing[key])) {
      mismatches.add('$key: (${existing[key] ?? 'غير موجود'}) ≠ ($desiredValue)');
    }
  });

  if (mismatches.isEmpty) {
    return ReconcileDecision(kind: ReconcileDecision.matched, unverifiable: unverifiable);
  }
  return ReconcileDecision(
    kind: ReconcileDecision.mismatch,
    mismatches: mismatches,
    unverifiable: unverifiable,
  );
}

/// Builds the RouterOS `set` command needed to reconcile a mismatched object.
String buildSetCommand(String collection, String id, Map<String, String> attrs) {
  final parts = attrs.entries
      .where((e) => e.key != '.id' && e.key != 'numbers' && e.key != 'id')
      .map((e) => '=${e.key}=${e.value}')
      .join(' ');
  return '$collection/set =.id=$id${parts.isEmpty ? '' : ' $parts'}';
}

/// Binary-API word form of [buildSetCommand].
List<String> buildSetCommandWords(
  String collection,
  String id,
  Map<String, String> attrs,
) {
  final words = <String>['$collection/set', '=.id=$id'];
  attrs.forEach((key, value) {
    if (key == '.id' || key == 'numbers' || key == 'id') return;
    words.add('=$key=$value');
  });
  return words;
}

/// Attributes that differ and therefore must be pushed with [buildSetCommand].
Map<String, String> mismatchedAttributes({
  required Map<String, String> desired,
  required Map<String, String> existing,
}) {
  final out = <String, String>{};
  desired.forEach((key, desiredValue) {
    if (key == '.id' || key == 'numbers' || key == 'id') return;
    if (_secretAttributes.contains(key)) return;
    if (!attributeMatches(key, desiredValue, existing[key])) out[key] = desiredValue;
  });
  return out;
}

bool isSecurityCheckKey(String key) =>
    key.startsWith('NAT:') || key.startsWith('MANGLE:') || key.startsWith('FILTER:');

/// True only when the plan asserted both mangle AND filter security rules and
/// every security assertion was VERIFIED by a live read. Guards against the
/// vacuous truth of `[].every(...)` and against masquerade-only plans being
/// reported as proven security policies.
bool _securityPoliciesProven(List<ProvisionCheckModel> checks) {
  final securityChecks = checks.where((c) => isSecurityCheckKey(c.key)).toList();
  if (securityChecks.isEmpty) return false;
  final hasMangle = securityChecks.any((c) => c.key.startsWith('MANGLE:'));
  final hasFilter = securityChecks.any((c) => c.key.startsWith('FILTER:'));
  if (!hasMangle || !hasFilter) return false;
  return securityChecks.every((c) => c.state == 'VERIFIED');
}

bool isHotspotCheckKey(String key) => key.startsWith('HOTSPOT_');

bool isLanCheckKey(String key) =>
    key.startsWith('BRIDGE') ||
    key.startsWith('POOL:') ||
    key.startsWith('DHCP_SERVER:') ||
    key.startsWith('DHCP_NETWORK:') ||
    key.startsWith('IP_ADDRESS:');

/// True when the plan provisions connectivity (WAN + default route), which is
/// what makes a failed ping a blocking failure.
bool plansConnectivity(List<PlanExpectation> expectations) {
  String? bridgeName;
  for (final e in expectations) {
    if (e.key.startsWith('BRIDGE:')) {
      bridgeName = e.desired['name'];
      break;
    }
  }
  for (final e in expectations) {
    if (e.key == 'DEFAULT_ROUTE') return true;
    if (e.key.startsWith('DHCP_CLIENT:')) return true;
    if (e.key.startsWith('PPPOE_CLIENT:')) return true;
    if (e.key.startsWith('IP_ADDRESS:')) {
      final iface = e.desired['interface'] ?? '';
      if (iface.isNotEmpty && iface != bridgeName) return true;
    }
  }
  return false;
}

/// Aggregated, honest verdict of the post-execution verification pass.
class PlanVerificationOutcome {
  final List<ProvisionCheckModel> checks;

  /// INTERNET evidence: ping to the EXPLICIT public-IPv4 "internet test
  /// destination" only. A gateway / LAN address is never accepted as internet
  /// proof. Without a valid external target this stays UNKNOWN.
  final ProvisionPingOutcome ping;

  final bool pingRequired;

  /// GATEWAY_REACHABLE evidence: ping to the plan / live default-route
  /// gateway. Diagnostic only — it proves the FIRST HOP, never the internet,
  /// and never raises `internetReachable` on its own.
  final ProvisionPingOutcome gatewayPing;

  static const ProvisionPingOutcome unknownGatewayPing = ProvisionPingOutcome(
    state: 'UNKNOWN',
    detail: 'لم يُنفَّذ فحص بوابة المسار الافتراضي — GATEWAY_REACHABLE غير مثبت.',
  );

  const PlanVerificationOutcome({
    required this.checks,
    required this.ping,
    required this.pingRequired,
    this.gatewayPing = unknownGatewayPing,
  });

  bool get hasFailedRequired => checks.any((c) => c.required && c.state == 'FAILED');
  bool get hasUnknownRequired => checks.any((c) => c.required && c.state == 'UNKNOWN');
  bool get pingBlockingFailure => pingRequired && ping.state == 'FAILED';

  /// pingRequired && ping UNKNOWN — the ping could not be executed (no
  /// target, unsupported transport, command error). UNKNOWN is neither a
  /// proven success nor a proven network failure: it blocks VERIFIED_READY
  /// and downgrades the verdict to PARTIALLY_VERIFIED with an explicit
  /// reason. This mirrors the API's shared gate exactly.
  bool get pingBlockingUnknown => pingRequired && ping.state == 'UNKNOWN';

  /// Full success requires every required setting to be VERIFIED on a live
  /// read and — when the plan provisions connectivity — a ping that was
  /// actually PROVEN (VERIFIED): neither FAILED nor UNKNOWN may be declared
  /// as a full success.
  bool get canDeclareFullSuccess =>
      !hasFailedRequired && !hasUnknownRequired && !pingBlockingFailure && !pingBlockingUnknown;

  int get verifiedCount => checks.where((c) => c.state == 'VERIFIED').length;

  String get overallStatus {
    if (canDeclareFullSuccess) return 'VERIFIED_READY';
    if (verifiedCount > 0 || ping.state == 'VERIFIED') return 'PARTIALLY_VERIFIED';
    return 'VERIFICATION_FAILED';
  }

  /// True when the ONLY reason full success cannot be declared is the missing
  /// or failed EXTERNAL internet proof: every required plan check was re-read
  /// and proven after the commands ran, and the verdict is merely
  /// PARTIALLY_VERIFIED (e.g. no explicit internet test destination → ping
  /// UNKNOWN). This is a VERIFICATION-only gap — the configuration commands
  /// completed — and must never be recorded as an execution failure.
  ///
  /// A FAILED or UNKNOWN required check means the commands did not take
  /// effect (or their effect could not be proven) → false, so a REAL
  /// execution failure keeps failing closed (status FAILED).
  bool get isVerificationOnlyGap =>
      !hasFailedRequired &&
      !hasUnknownRequired &&
      overallStatus == 'PARTIALLY_VERIFIED';

  List<String> get blockingLabels {
    final out = <String>[];
    for (final c in checks) {
      if (c.required && (c.state == 'FAILED' || c.state == 'UNKNOWN')) {
        out.add('${c.label} (${c.state == 'FAILED' ? 'غير مطابق' : 'لم يتم التحقق'})');
      }
    }
    if (pingBlockingFailure) out.add('فحص الاتصال الخارجي (Ping) فشل');
    if (pingBlockingUnknown) {
      out.add('تعذر إثبات الاتصال الخارجي (Ping): ${ping.detail}');
    }
    return out;
  }

  /// Non-blocking gateway note: a failed/unknown GATEWAY probe is recorded as
  /// a gateway-only result — never as an internet or connection failure.
  String get _gatewayNote {
    if (gatewayPing.state == 'FAILED') {
      return ' — ملاحظة GATEWAY_REACHABLE: بوابة المسار الافتراضي لا تستجيب للـ Ping (${gatewayPing.detail})، وهذه نتيجة فحص البوابة فقط وليست دليلاً على انقطاع الإنترنت.';
    }
    if (gatewayPing.state == 'UNKNOWN') {
      return ' — GATEWAY_REACHABLE غير مثبت: ${gatewayPing.detail}';
    }
    return '';
  }

  String get diagnosticsMessage {
    String base;
    if (canDeclareFullSuccess) {
      final pingNote = ping.state == 'VERIFIED'
          ? ' وإثبات الإنترنت بالفحص الخارجي (${ping.detail})'
          : ping.state == 'UNKNOWN'
              ? ' — لم يتم التحقق من الاتصال الخارجي (Ping): ${ping.detail}'
              : '';
      base = 'تمت قراءة الحالة الفعلية للراوتر ومطابقتها للخطة: '
          '$verifiedCount/${checks.length} إعداد متحقق$pingNote.';
    } else {
      final blockers = blockingLabels;
      if (blockers.isEmpty) {
        base = 'تعذر التحقق من إعدادات الراوتر بعد البرمجة.';
      } else {
        base = 'تعذر إعلان نجاح كامل: ${blockers.join('، ')}.';
      }
    }
    return base + _gatewayNote;
  }

  ProvisionVerificationResultModel toVerificationModel() {
    return ProvisionVerificationResultModel(
      // INTERNET evidence only: true exclusively when the EXPLICIT external
      // probe succeeded. A reachable gateway never sets this flag.
      internetReachable: ping.state == 'VERIFIED',
      // GATEWAY evidence (first hop) — reported separately, never merged
      // into `internetReachable`.
      gatewayReachable: gatewayPing.state == 'VERIFIED',
      wanConfigured: wanState == 'VERIFIED',
      defaultRouteActive: _singleState('DEFAULT_ROUTE') == 'VERIFIED',
      hotspotOperational: hotspotState == 'VERIFIED',
      // Security policies are only "verified" when the plan actually asserted
      // mangle AND filter rules and every one of those assertions was proven by
      // a live read. An empty set (no security assertions planned) or a
      // NAT-only plan (masquerade is address translation, not a policy) must
      // never report true — mirroring the API's SECURITY_POLICIES gate.
      securityPoliciesVerified: _securityPoliciesProven(checks),
      pingPacketsReceived: ping.packetsReceived,
      overallStatus: overallStatus,
      diagnosticsMessage: diagnosticsMessage,
      checks: checks,
      pingStatus: ping.state,
      pingDetail: ping.detail,
      pingPacketsSent: ping.packetsSent,
      gatewayPingStatus: gatewayPing.state,
      gatewayPingDetail: gatewayPing.detail,
    );
  }

  String? get bridgeName {
    for (final c in checks) {
      if (c.key.startsWith('BRIDGE:')) return c.key.substring('BRIDGE:'.length);
    }
    return null;
  }

  /// WAN verdict derived from the WAN-specific checks only (never from the
  /// mere presence of *any* IP address on the router).
  String get wanState {
    final bridge = bridgeName;
    final wanChecks = checks.where((c) {
      if (c.key.startsWith('DHCP_CLIENT:') || c.key.startsWith('PPPOE_CLIENT:')) return true;
      if (c.key.startsWith('IP_ADDRESS:')) {
        return c.key.substring('IP_ADDRESS:'.length) != bridge;
      }
      return false;
    }).toList();
    if (wanChecks.isEmpty) return 'UNKNOWN';
    if (wanChecks.every((c) => c.state == 'VERIFIED')) return 'VERIFIED';
    if (wanChecks.any((c) => c.state == 'FAILED')) return 'FAILED';
    return 'UNKNOWN';
  }

  /// Hotspot verdict over every hotspot-related check planned by the plan.
  String get hotspotState {
    final hsChecks = checks.where((c) => isHotspotCheckKey(c.key)).toList();
    if (hsChecks.isEmpty) return 'UNKNOWN';
    if (hsChecks.every((c) => c.state == 'VERIFIED')) return 'VERIFIED';
    if (hsChecks.any((c) => c.state == 'FAILED')) return 'FAILED';
    return 'UNKNOWN';
  }

  /// True when at least one security-policy check was planned.
  bool get hasSecurityChecks => checks.any((c) => isSecurityCheckKey(c.key));

  String get securityState {
    final secChecks = checks.where((c) => isSecurityCheckKey(c.key)).toList();
    if (secChecks.isEmpty) return 'UNKNOWN';
    if (secChecks.every((c) => c.state == 'VERIFIED')) return 'VERIFIED';
    if (secChecks.any((c) => c.state == 'FAILED')) return 'FAILED';
    return 'UNKNOWN';
  }

  String _singleState(String key) {
    for (final c in checks) {
      if (c.key == key) return c.state;
    }
    return 'UNKNOWN';
  }
}

/// Evaluates the whole plan against live router rows (already read by caller).
PlanVerificationOutcome evaluatePlanVerification({
  required List<GeneratedCommandModel> commands,
  required Map<String, List<Map<String, String>>> liveRows,
  required Map<String, String> readErrors,
  /// INTERNET evidence — explicit external target only.
  required ProvisionPingOutcome ping,
  /// GATEWAY evidence — first-hop diagnostic, optional.
  ProvisionPingOutcome? gatewayPing,
}) {
  final expectations = extractPlanExpectations(commands);
  final checks = <ProvisionCheckModel>[];
  for (final e in expectations) {
    checks.add(_evaluateExpectation(e, liveRows, readErrors));
  }
  // Connectivity plans without an explicit `/ip/route/add` (DHCP / PPPoE)
  // still must prove their default route from the live route table instead of
  // reporting a permanent UNKNOWN badge.
  final hasDefaultRouteExpectation = expectations.any((e) => e.key == 'DEFAULT_ROUTE');
  if (!hasDefaultRouteExpectation && plansConnectivity(expectations)) {
    checks.add(liveDefaultRouteCheck(liveRows['/ip/route'], readErrors['/ip/route']));
  }
  return PlanVerificationOutcome(
    checks: checks,
    ping: ping,
    pingRequired: plansConnectivity(expectations),
    gatewayPing: gatewayPing ?? PlanVerificationOutcome.unknownGatewayPing,
  );
}
