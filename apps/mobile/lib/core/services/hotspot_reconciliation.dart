// =============================================================================
// SMART LEGACY RECONCILIATION PLAN (Flutter mirror)
// =============================================================================
// Line-for-line mirror of
//   packages/shared-types/src/hotspot-reconciliation.ts
//
// Actions: REUSE | UPDATE_OWNED | CREATE_NEW | REQUIRE_USER_SELECTION | BLOCK_UNSAFE
// Hard rules:
//   * never issues /ip/hotspot/remove or /ip/hotspot/profile/remove
//   * never touches interface, profile, address-pool, hotspot-address,
//     dns-name (or anything DHCP/IP/routing/firewall/NAT)
//   * never modifies an UNKNOWN-owned resource without an explicit approval
//     BOUND to the exact context it was granted for (HotspotApprovalBinding):
//     router identity, tenant, device, server, profile and both html-directory
//     values must all still match at write time — any drift cancels the
//     approval instead of reusing it.
//   * never bypasses a failed/incomplete Discovery
//   * never picks "the first record"
// =============================================================================

import 'hotspot_ownership.dart';
import 'hotspot_target_resolution.dart';

class ReconciliationAction {
  static const String reuse = 'REUSE';
  static const String updateOwned = 'UPDATE_OWNED';
  static const String createNew = 'CREATE_NEW';
  static const String requireUserSelection = 'REQUIRE_USER_SELECTION';
  static const String blockUnsafe = 'BLOCK_UNSAFE';

  const ReconciliationAction._();
}

class ReconciliationAuthorization {
  static const String provenOwnership = 'PROVEN_OWNERSHIP';
  static const String explicitApproval = 'EXPLICIT_APPROVAL';
  static const String none = 'NONE';

  const ReconciliationAuthorization._();
}

class ReconciliationUpdate {
  ReconciliationUpdate({required this.path, required this.from, required this.to});

  final String path;
  final String from;
  final String to;

  Map<String, String> toJson() => {'path': path, 'from': from, 'to': to};
}

class ReconciliationCandidate {
  ReconciliationCandidate({
    required this.server,
    required this.interfaceName,
    required this.profile,
    required this.ownership,
  });

  final String server;
  final String interfaceName;
  final String profile;
  final String ownership;

  Map<String, String> toJson() => {
        'server': server,
        'interface': interfaceName,
        'profile': profile,
        'ownership': ownership,
      };
}

class ReconciliationForbiddenRequest {
  ReconciliationForbiddenRequest({required this.path, this.from, this.to, this.reason = ''});

  final String path;
  final String? from;
  final String? to;
  final String reason;
}

/// The exact context an operator's approval is bound to — line-for-line mirror
/// of `HotspotApprovalBinding` in packages/shared-types/src/hotspot-reconciliation.ts.
///
/// The approval is only valid while EVERY field still matches the live state
/// at write time; a single drifted field cancels it and the publish stops
/// again with REQUIRE_USER_SELECTION so the human is asked anew.
class HotspotApprovalBinding {
  HotspotApprovalBinding({
    required this.routerIdentity,
    required this.tenantId,
    required this.deviceId,
    required this.serverId,
    required this.serverName,
    required this.profileName,
    required this.profileId,
    required this.currentHtmlDirectory,
    required this.desiredHtmlDirectory,
  });

  factory HotspotApprovalBinding.fromJson(Map<String, dynamic> json) =>
      HotspotApprovalBinding(
        routerIdentity: (json['routerIdentity'] ?? '').toString(),
        tenantId: (json['tenantId'] ?? '').toString(),
        deviceId: (json['deviceId'] ?? '').toString(),
        serverId: (json['serverId'] ?? '').toString(),
        serverName: (json['serverName'] ?? '').toString(),
        profileName: (json['profileName'] ?? '').toString(),
        profileId: (json['profileId'] ?? '').toString(),
        currentHtmlDirectory: (json['currentHtmlDirectory'] ?? '').toString(),
        desiredHtmlDirectory: (json['desiredHtmlDirectory'] ?? '').toString(),
      );

  /// Router identity (connection host) this publish targets.
  final String routerIdentity;

  /// Tenant of the authenticated session that granted the approval.
  final String tenantId;

  /// Device (router record) of the authenticated session.
  final String deviceId;

  /// Stable RouterOS `.id` of the resolved Hotspot Server ('' when none).
  final String serverId;

  /// Name of the resolved Hotspot Server ('' when ambiguous/none).
  final String serverName;

  /// Server Profile name the approval was granted for.
  final String profileName;

  /// Stable RouterOS `.id` of that Server Profile.
  final String profileId;

  /// `html-directory` value AT THE MOMENT the human approved.
  final String currentHtmlDirectory;

  /// `html-directory` value the publish wants to write.
  final String desiredHtmlDirectory;

  Map<String, String> toJson() => {
        'routerIdentity': routerIdentity,
        'tenantId': tenantId,
        'deviceId': deviceId,
        'serverId': serverId,
        'serverName': serverName,
        'profileName': profileName,
        'profileId': profileId,
        'currentHtmlDirectory': currentHtmlDirectory,
        'desiredHtmlDirectory': desiredHtmlDirectory,
      };
}

/// Server-side identity of the session performing the publish — mirror of
/// `HotspotPublishContext` in the shared TypeScript source.
class HotspotPublishContext {
  HotspotPublishContext({
    required this.routerIdentity,
    required this.tenantId,
    required this.deviceId,
  });

  factory HotspotPublishContext.fromJson(Map<String, dynamic> json) =>
      HotspotPublishContext(
        routerIdentity: (json['routerIdentity'] ?? '').toString(),
        tenantId: (json['tenantId'] ?? '').toString(),
        deviceId: (json['deviceId'] ?? '').toString(),
      );

  final String routerIdentity;
  final String tenantId;
  final String deviceId;
}

const String _forbiddenDefaultReason =
    'المسار الآمن للنشر لا يغيّر إعدادات الواجهات أو البروفايلات أو DHCP/NAT/الجدول — هذا الطلب مرفوض ولم يُنفَّذ أي أمر.';

class ReconciliationPlan {
  ReconciliationPlan({
    required this.action,
    required this.profileName,
    required this.serverName,
    required this.interfaceName,
    required this.htmlDirectoryFrom,
    required this.htmlDirectoryTo,
    required this.updates,
    required this.candidates,
    required this.authorization,
    required this.requiresUserSelection,
    required this.reason,
    required this.message,
    this.approvalBinding,
    this.approvalBindingMismatch,
  });

  final String action;
  final String? profileName;
  final String? serverName;
  final String? interfaceName;
  final String? htmlDirectoryFrom;
  final String? htmlDirectoryTo;
  final List<ReconciliationUpdate> updates;
  final List<ReconciliationCandidate> candidates;
  final String authorization;
  final bool requiresUserSelection;
  final String reason;
  final String message;

  /// The authoritative binding a client must echo back to approve the
  /// html-directory switch on this exact target (present whenever resolution
  /// succeeded) — even on the FIRST refusal: that is what the
  /// disambiguation dialog hands to the client.
  final HotspotApprovalBinding? approvalBinding;

  /// Set when a submitted approval was refused: 'MISSING' when no binding was
  /// sent, otherwise the name of the field that drifted from the approval.
  final String? approvalBindingMismatch;

  Map<String, dynamic> toJson() => {
        'action': action,
        'profileName': profileName,
        'serverName': serverName,
        'interfaceName': interfaceName,
        'htmlDirectoryFrom': htmlDirectoryFrom,
        'htmlDirectoryTo': htmlDirectoryTo,
        'updates': updates.map((u) => u.toJson()).toList(),
        'candidates': candidates.map((c) => c.toJson()).toList(),
        'authorization': authorization,
        'requiresUserSelection': requiresUserSelection,
        'reason': reason,
        'message': message,
        'approvalBinding': approvalBinding?.toJson(),
        'approvalBindingMismatch': approvalBindingMismatch,
      };
}

String _attr(Map<String, String?> attrs, String key) => (attrs[key] ?? '').trim();

ReconciliationPlan _emptyPlan(
  String action,
  String reason,
  String message, {
  String? profileName,
  String? serverName,
  String? interfaceName,
  String? htmlDirectoryFrom,
  String? htmlDirectoryTo,
  List<ReconciliationUpdate>? updates,
  List<ReconciliationCandidate>? candidates,
  String authorization = ReconciliationAuthorization.none,
  bool? requiresUserSelection,
  HotspotApprovalBinding? approvalBinding,
  String? approvalBindingMismatch,
}) =>
    ReconciliationPlan(
      action: action,
      profileName: profileName,
      serverName: serverName,
      interfaceName: interfaceName,
      htmlDirectoryFrom: htmlDirectoryFrom,
      htmlDirectoryTo: htmlDirectoryTo,
      updates: updates ?? const [],
      candidates: candidates ?? const [],
      authorization: authorization,
      requiresUserSelection: requiresUserSelection ?? (action == ReconciliationAction.requireUserSelection),
      reason: reason,
      message: message,
      approvalBinding: approvalBinding,
      approvalBindingMismatch: approvalBindingMismatch,
    );

String _candidateOwnership(
  String serverName,
  String profileName,
  Map<String, HotspotOwnershipFinding>? serverOwnership,
  HotspotOwnershipFinding? profileOwnership,
) {
  final fromServer = serverOwnership?[serverName];
  if (fromServer != null) return fromServer.classification;
  if (profileOwnership != null && profileOwnership.name == profileName) {
    return profileOwnership.classification;
  }
  return HotspotOwnershipClass.unknown;
}

List<ReconciliationCandidate> _buildCandidates(
  HotspotResolutionResult resolution, {
  Map<String, HotspotOwnershipFinding>? serverOwnership,
  HotspotOwnershipFinding? profileOwnership,
}) {
  final rows = <List<String>>[];
  if (resolution.ok) {
    for (final s in resolution.target!.servers) {
      rows.add([
        _attr(s, 'name').isEmpty ? _attr(s, '.id') : _attr(s, 'name'),
        _attr(s, 'interface'),
        _attr(s, 'profile'),
      ]);
    }
  } else {
    for (final c in resolution.failure!.candidates) {
      rows.add([c['server'] ?? '', c['interface'] ?? '', c['profile'] ?? '']);
    }
  }
  return rows
      .map(
        (r) => ReconciliationCandidate(
          server: r[0],
          interfaceName: r[1],
          profile: r[2],
          ownership: _candidateOwnership(r[0], r[2], serverOwnership, profileOwnership),
        ),
      )
      .toList();
}

bool _hasOwnership(HotspotOwnershipFinding? ownership) =>
    ownership != null && isProvenOwnership(ownership.classification) && ownership.confidence != 'NONE';

/// The binding the CURRENT live state demands: built from the session context
/// plus the freshly resolved target. A client approval is valid only if it
/// equals this value field-by-field (mirror of buildExpectedApprovalBinding).
HotspotApprovalBinding? _expectedApprovalBinding({
  required HotspotResolutionResult resolution,
  HotspotPublishContext? publishContext,
  String? desiredHtmlDirectory,
}) {
  if (!resolution.ok) return null;
  final target = resolution.target!;
  final primary = target.primaryServer;
  return HotspotApprovalBinding(
    routerIdentity: (publishContext?.routerIdentity ?? '').trim(),
    tenantId: (publishContext?.tenantId ?? '').trim(),
    deviceId: (publishContext?.deviceId ?? '').trim(),
    serverId: primary == null ? '' : _attr(primary, '.id'),
    serverName: (target.serverName ?? '').trim(),
    profileName: target.profileName.trim(),
    profileId: target.profileId.trim(),
    currentHtmlDirectory: target.htmlDirectory.trim(),
    desiredHtmlDirectory: (desiredHtmlDirectory ?? '').trim(),
  );
}

/// Returns null when the submitted approval matches the live state exactly,
/// 'MISSING' when no binding was submitted, otherwise the name of the first
/// field that drifted (router identity compares case-insensitively — hosts
/// are; every other identity is exact). Mirror of findApprovalBindingMismatch.
String? _findApprovalBindingMismatch(
  HotspotApprovalBinding? expected,
  HotspotApprovalBinding? submitted,
) {
  if (submitted == null) return 'MISSING';
  if (expected == null) return 'MISSING';
  final fields = <String, String Function(HotspotApprovalBinding)>{
    'routerIdentity': (b) => b.routerIdentity,
    'tenantId': (b) => b.tenantId,
    'deviceId': (b) => b.deviceId,
    'serverId': (b) => b.serverId,
    'serverName': (b) => b.serverName,
    'profileName': (b) => b.profileName,
    'profileId': (b) => b.profileId,
    'currentHtmlDirectory': (b) => b.currentHtmlDirectory,
    'desiredHtmlDirectory': (b) => b.desiredHtmlDirectory,
  };
  for (final entry in fields.entries) {
    final want = entry.value(expected).trim();
    final got = entry.value(submitted).trim();
    final same = entry.key == 'routerIdentity'
        ? want.toLowerCase() == got.toLowerCase()
        : want == got;
    if (!same) return entry.key;
  }
  return null;
}

/// Builds the reconciliation plan. Pure, total, fail-closed: any doubt becomes
/// REQUIRE_USER_SELECTION or BLOCK_UNSAFE — never a silent write.
ReconciliationPlan planHotspotReconciliation({
  required HotspotResolutionResult resolution,
  HotspotOwnershipFinding? profileOwnership,
  Map<String, HotspotOwnershipFinding>? serverOwnership,
  String? desiredHtmlDirectory,
  bool htmlDirectoryApproved = false,
  HotspotApprovalBinding? approvalBinding,
  HotspotPublishContext? publishContext,
  String? enableServerName,
  bool allowCreate = false,
  List<ReconciliationForbiddenRequest> forbiddenRequests = const [],
}) {
  final candidates = _buildCandidates(
    resolution,
    serverOwnership: serverOwnership,
    profileOwnership: profileOwnership,
  );

  // 0. Forbidden requests always win: reported, never executed.
  final forbidden = forbiddenRequests.where((f) => f.path.isNotEmpty).toList();
  if (forbidden.isNotEmpty) {
    final first = forbidden.first;
    final reason = first.reason.isEmpty ? _forbiddenDefaultReason : first.reason;
    return _emptyPlan(
      ReconciliationAction.blockUnsafe,
      'FORBIDDEN_FIELD_REQUEST',
      '$reason (الحقل: ${first.path})',
      candidates: candidates,
      profileName: resolution.ok ? resolution.target!.profileName : null,
    );
  }

  // 1. Discovery/resolution failure is never bypassed.
  if (!resolution.ok) {
    if (resolution.failure!.code == HotspotResolutionCodes.noHotspotServer && allowCreate) {
      return _emptyPlan(
        ReconciliationAction.createNew,
        'NO_ENABLED_SERVER_AND_CREATION_REQUESTED',
        'لا يوجد خادم هوتسبوت نشط، وطُلب إنشاء خادم جديد صراحةً — الإنشاء يتم عبر مسار التزويد لا عبر النشر.',
        candidates: candidates,
      );
    }
    return _emptyPlan(
      ReconciliationAction.blockUnsafe,
      resolution.failure!.code,
      resolution.failure!.message,
      candidates: candidates,
    );
  }

  final target = resolution.target!;
  final profileName = target.profileName;
  final serverName = target.serverName;
  final interfaceName = target.serverInterface;
  final currentHtmlDirectory = target.htmlDirectory;
  final desired = (desiredHtmlDirectory ?? '').trim();
  final desiredHtmlDirectoryClean = desired.isEmpty ? null : desired;

  // The authoritative binding for THIS live state — echoed to the client so
  // its approval can be validated against the exact target it saw.
  final expectedBinding = _expectedApprovalBinding(
    resolution: resolution,
    publishContext: publishContext,
    desiredHtmlDirectory: desiredHtmlDirectory,
  );

  // 2. Defensive: the resolver guarantees a single profile among its servers.
  final distinctProfiles = candidates.map((c) => c.profile).where((p) => p.isNotEmpty).toSet().toList();
  if (distinctProfiles.length > 1) {
    return _emptyPlan(
      ReconciliationAction.blockUnsafe,
      'AMBIGUOUS_INPUT_TO_RECONCILER',
      'تعدد البروفايلات (${distinctProfiles.join('، ')}) يصل إلى مخطط التوفيق — توقف آمن دون أي تعديل.',
      profileName: profileName,
      serverName: serverName,
      interfaceName: interfaceName,
      htmlDirectoryFrom: currentHtmlDirectory,
      htmlDirectoryTo: desiredHtmlDirectoryClean,
      candidates: candidates,
      approvalBinding: expectedBinding,
    );
  }

  final ownershipProven = _hasOwnership(profileOwnership);
  final needsHtmlSwitch = desiredHtmlDirectoryClean != null && desiredHtmlDirectoryClean != currentHtmlDirectory;

  final updates = <ReconciliationUpdate>[];
  final enable = (enableServerName ?? '').trim();
  if (enable.isNotEmpty) {
    final enableFinding = serverOwnership?[enable];
    if (_hasOwnership(enableFinding)) {
      updates.add(ReconciliationUpdate(path: 'disabled', from: 'yes', to: 'no'));
    } else {
      return _emptyPlan(
        ReconciliationAction.blockUnsafe,
        'ENABLE_UNKNOWN_SERVER_REFUSED',
        'لا يمكن تفعيل الخادم ($enable) تلقائياً: ملكيته غير مثبتة — لم يُغيَّر أي إعداد.',
        profileName: profileName,
        serverName: serverName,
        interfaceName: interfaceName,
        htmlDirectoryFrom: currentHtmlDirectory,
        htmlDirectoryTo: desiredHtmlDirectoryClean,
        candidates: candidates,
        approvalBinding: expectedBinding,
      );
    }
  }

  if (!needsHtmlSwitch) {
    if (updates.isNotEmpty) {
      return _emptyPlan(
        ReconciliationAction.updateOwned,
        'ENABLE_OWNED_SERVER',
        'تفعيل خادم مُثبت ملكيته فقط — لا تغيير آخر.',
        profileName: profileName,
        serverName: serverName,
        interfaceName: interfaceName,
        htmlDirectoryFrom: currentHtmlDirectory,
        htmlDirectoryTo: desiredHtmlDirectoryClean,
        updates: updates,
        candidates: candidates,
        authorization: ReconciliationAuthorization.provenOwnership,
        approvalBinding: expectedBinding,
      );
    }
    return _emptyPlan(
      ReconciliationAction.reuse,
      'HTML_DIRECTORY_ALREADY_MATCHES',
      'الدليل ($currentHtmlDirectory) يطابق الهدف بالفعل — لا حاجة لأي تغيير في إعدادات الهوتسبوت، والنشر يكمل بنفس المورد.',
      profileName: profileName,
      serverName: serverName,
      interfaceName: interfaceName,
      htmlDirectoryFrom: currentHtmlDirectory,
      htmlDirectoryTo: desiredHtmlDirectoryClean,
      candidates: candidates,
      approvalBinding: expectedBinding,
    );
  }

  if (ownershipProven) {
    updates.add(
      ReconciliationUpdate(path: 'html-directory', from: currentHtmlDirectory, to: desiredHtmlDirectoryClean),
    );
    return _emptyPlan(
      ReconciliationAction.updateOwned,
      'HTML_DIRECTORY_UPDATE_ON_PROVEN_RESOURCE',
      'تحديث html-directory من ($currentHtmlDirectory) إلى ($desiredHtmlDirectoryClean) على بروفايل مُثبت ملكيته فقط.',
      profileName: profileName,
      serverName: serverName,
      interfaceName: interfaceName,
      htmlDirectoryFrom: currentHtmlDirectory,
      htmlDirectoryTo: desiredHtmlDirectoryClean,
      updates: updates,
      candidates: candidates,
      authorization: ReconciliationAuthorization.provenOwnership,
      approvalBinding: expectedBinding,
    );
  }

  if (htmlDirectoryApproved) {
    // The approval is only honoured when it is bound to THIS context: same
    // router, tenant, device, server, profile and both html-directory values.
    // Any drift (or a missing binding) cancels it — the human is asked again
    // instead of the old consent being silently reused.
    final mismatch = _findApprovalBindingMismatch(expectedBinding, approvalBinding);
    if (mismatch == null) {
      updates.add(
        ReconciliationUpdate(path: 'html-directory', from: currentHtmlDirectory, to: desiredHtmlDirectoryClean),
      );
      return _emptyPlan(
        ReconciliationAction.updateOwned,
        'HTML_DIRECTORY_UPDATE_ON_APPROVED_RESOURCE',
        'تحديث html-directory من ($currentHtmlDirectory) إلى ($desiredHtmlDirectoryClean) بعد موافقة صريحة من المستخدم على هذا التغيير تحديداً.',
        profileName: profileName,
        serverName: serverName,
        interfaceName: interfaceName,
        htmlDirectoryFrom: currentHtmlDirectory,
        htmlDirectoryTo: desiredHtmlDirectoryClean,
        updates: updates,
        candidates: candidates,
        authorization: ReconciliationAuthorization.explicitApproval,
        approvalBinding: expectedBinding,
      );
    }

    final mismatchLabel = mismatch == 'MISSING'
        ? 'الموافقة المرسلة لا تحمل ربطاً بالسياق (هوية الراوتر والجهاز والخادم والبروفايل وقيمة الدليل)'
        : 'الموافقة المرسلة كانت لهدف آخر — الحقل ($mismatch) تغيّر عن قيمة الموافقة';
    return _emptyPlan(
      ReconciliationAction.requireUserSelection,
      mismatch == 'MISSING' ? 'APPROVAL_BINDING_MISSING' : 'APPROVAL_BINDING_MISMATCH',
      '$mismatchLabel — أُلغيت الموافقة ولم يتغيّر أي إعداد. أعد النشر ليُعرض تأكيد جديد على القيم الحالية.',
      profileName: profileName,
      serverName: serverName,
      interfaceName: interfaceName,
      htmlDirectoryFrom: currentHtmlDirectory,
      htmlDirectoryTo: desiredHtmlDirectoryClean,
      candidates: candidates,
      authorization: ReconciliationAuthorization.none,
      requiresUserSelection: true,
      approvalBinding: expectedBinding,
      approvalBindingMismatch: mismatch,
    );
  }

  return _emptyPlan(
    ReconciliationAction.requireUserSelection,
    'UNKNOWN_OWNERSHIP_HTML_DIRECTORY_CHANGE',
    'البروفايل ($profileName) ملكيته غير مثبتة، وتغيير html-directory من ($currentHtmlDirectory) إلى ($desiredHtmlDirectoryClean) تعديل على مورد غير مؤكد — لم يتغيّر أي إعداد. اختر "استخدام المقترح" للمتابعة أو ألغِ العملية.',
    profileName: profileName,
    serverName: serverName,
    interfaceName: interfaceName,
    htmlDirectoryFrom: currentHtmlDirectory,
    htmlDirectoryTo: desiredHtmlDirectoryClean,
    candidates: candidates,
    authorization: ReconciliationAuthorization.none,
    requiresUserSelection: true,
    approvalBinding: expectedBinding,
  );
}

/// Convenience guard: a plan that is not REUSE / UPDATE_OWNED must stop the publish.
bool reconciliationAllowsPublish(ReconciliationPlan plan) =>
    plan.action == ReconciliationAction.reuse ||
    plan.action == ReconciliationAction.updateOwned ||
    plan.action == ReconciliationAction.createNew;
