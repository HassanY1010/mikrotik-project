// =============================================================================
// HOTSPOT RESOURCE OWNERSHIP / PROVENANCE (Flutter mirror)
// =============================================================================
// Line-for-line mirror of
//   packages/shared-types/src/hotspot-ownership.ts
// Dart cannot import TypeScript, so this mirror is covered by its own suite
// apps/mobile/test/hotspot_ownership_test.dart AND by the shared contract
// fixtures in packages/shared-types/fixtures/hotspot-reconciliation.contract.json
// (read by BOTH the TS spec and the Dart test to prove parity).
//
// Rules (identical on all paths):
//   1. Name / prefix / default-name similarity is NEVER evidence.
//   2. Evidence = a RouterOS `comment` marker we wrote, or a persisted
//      provisioning record bound to the same tenant + device (Flutter has no
//      database, so only the comment marker is available locally).
//   3. A broken identity binding collapses everything to UNKNOWN.
//   4. The result is a rich finding (evidence + class + confidence + reason),
//      never a bare boolean.
//   5. Legacy/unknown resources are never retro-marked.
// =============================================================================

/// Raw RouterOS `!re` attributes (values are strings on the wire).
typedef OwnershipRouterAttributes = Map<String, String?>;

class HotspotOwnershipClass {
  static const String appCanonical = 'APP_CANONICAL';
  static const String appConfigured = 'APP_CONFIGURED';
  static const String appLogged = 'APP_LOGGED';
  static const String unknown = 'UNKNOWN';

  const HotspotOwnershipClass._();
}

class HotspotOwnershipResource {
  static const String hotspotServer = 'HOTSPOT_SERVER';
  static const String hotspotServerProfile = 'HOTSPOT_SERVER_PROFILE';
  static const String hotspotUserProfile = 'HOTSPOT_USER_PROFILE';

  const HotspotOwnershipResource._();
}

/// Markers WE write on resources we create (no secret material, never
/// retro-fitted onto a legacy resource).
const Map<String, String> sudafiOwnershipMarkers = {
  HotspotOwnershipResource.hotspotServer: 'SudaFi-Managed',
  HotspotOwnershipResource.hotspotServerProfile: 'SudaFi-Profile',
  HotspotOwnershipResource.hotspotUserProfile: 'SudaFi-UserProfile',
};

const String sudafiGenericOwnershipMarker = 'SudaFi-Managed';

class HotspotOwnershipIdentity {
  const HotspotOwnershipIdentity({
    required this.tenantOk,
    required this.deviceOk,
    required this.routerIdentityOk,
  });

  final bool tenantOk;
  final bool deviceOk;
  final bool routerIdentityOk;
}

class HotspotOwnershipEvidence {
  HotspotOwnershipEvidence({
    required this.source,
    required this.reference,
    required this.detail,
    this.observedAt,
  });

  final String source;
  final String reference;
  final String detail;
  final String? observedAt;

  Map<String, dynamic> toJson() => {
        'source': source,
        'reference': reference,
        'detail': detail,
        if (observedAt != null) 'observedAt': observedAt,
      };
}

class HotspotOwnershipEvidenceSource {
  static const String routerComment = 'ROUTER_COMMENT';
  static const String provisioningConfiguration = 'PROVISIONING_CONFIGURATION';
  static const String provisioningOperation = 'PROVISIONING_OPERATION';
  static const String provisioningCommandLog = 'PROVISIONING_COMMAND_LOG';

  const HotspotOwnershipEvidenceSource._();
}

const String _identityFailureReason =
    'تعذر إثبات هوية الراوتر/الجهاز/المستأجر لهذه القراءة، لذا تُعامَل الممتلكية على أنها غير معروفة (لا تعديل تلقائي).';

const String _unknownReason =
    'لا يوجد دليل مقبول على أن هذا الإنشاء تمت إجراؤه عبر التطبيق (لا تعليق مُدار ولا سجل تزويد مطابق) — الممتلكية غير معروفة ويُمنع أي تعديل تلقائي.';

bool _isManagedComment(String resource, String? comment) {
  final raw = (comment ?? '').trim();
  if (raw.isEmpty) return false;
  final specific = sudafiOwnershipMarkers[resource] ?? sudafiGenericOwnershipMarker;
  return raw == specific || raw == sudafiGenericOwnershipMarker;
}

/// True when a class allows an automatic (non-user-approved) modification.
bool isProvenOwnership(String classification) =>
    classification == HotspotOwnershipClass.appCanonical ||
    classification == HotspotOwnershipClass.appConfigured ||
    classification == HotspotOwnershipClass.appLogged;

class HotspotOwnershipFinding {
  HotspotOwnershipFinding({
    required this.resource,
    required this.name,
    required this.classification,
    required this.confidence,
    required this.evidence,
    required this.reason,
  });

  final String resource;
  final String name;
  final String classification;
  final String confidence;
  final List<HotspotOwnershipEvidence> evidence;
  final String reason;

  Map<String, dynamic> toJson() => {
        'resource': resource,
        'name': name,
        'classification': classification,
        'confidence': confidence,
        'evidence': evidence.map((e) => e.toJson()).toList(),
        'reason': reason,
      };
}

/// Classifies a single Hotspot resource from admissible evidence.
/// Pure and total: never throws, never invents evidence.
HotspotOwnershipFinding classifyHotspotOwnership({
  required String resource,
  required String name,
  String? comment,
  List<HotspotOwnershipEvidence> evidence = const [],
  required HotspotOwnershipIdentity identity,
}) {
  final admissible = evidence
      .where((e) => e.source.isNotEmpty && e.reference.isNotEmpty)
      .toList();

  if (!identity.tenantOk || !identity.deviceOk || !identity.routerIdentityOk) {
    return HotspotOwnershipFinding(
      resource: resource,
      name: name,
      classification: HotspotOwnershipClass.unknown,
      confidence: 'NONE',
      evidence: <HotspotOwnershipEvidence>[],
      reason: _identityFailureReason,
    );
  }

  if (_isManagedComment(resource, comment)) {
    return HotspotOwnershipFinding(
      resource: resource,
      name: name,
      classification: HotspotOwnershipClass.appCanonical,
      confidence: 'HIGH',
      evidence: [
        HotspotOwnershipEvidence(
          source: HotspotOwnershipEvidenceSource.routerComment,
          reference: 'comment:$name',
          detail: 'تعليق الإدارة (${sudafiOwnershipMarkers[resource] ?? sudafiGenericOwnershipMarker}) موجود على المورد في الراوتر.',
        ),
        ...admissible,
      ],
      reason: 'المورد يحمل تعليق الإدارة (${sudafiOwnershipMarkers[resource] ?? sudafiGenericOwnershipMarker}) الذي يكتبه التطبيق عند الإنشاء فقط — ملكية مثبتة.',
    );
  }

  final configuration =
      admissible.where((e) => e.source == HotspotOwnershipEvidenceSource.provisioningConfiguration).toList();
  if (configuration.isNotEmpty) {
    return HotspotOwnershipFinding(
      resource: resource,
      name: name,
      classification: HotspotOwnershipClass.appConfigured,
      confidence: 'HIGH',
      evidence: configuration,
      reason: 'مطابق مع إعداد تزويد محفوظ (${configuration.first.reference}) لهذا الجهاز والمستأجر — ملكية مثبتة عبر سجل التطبيق لا عبر الاسم.',
    );
  }

  final logged = admissible
      .where((e) =>
          e.source == HotspotOwnershipEvidenceSource.provisioningOperation ||
          e.source == HotspotOwnershipEvidenceSource.provisioningCommandLog)
      .toList();
  if (logged.isNotEmpty) {
    return HotspotOwnershipFinding(
      resource: resource,
      name: name,
      classification: HotspotOwnershipClass.appLogged,
      confidence: 'MEDIUM',
      evidence: logged,
      reason: 'مذكور في سجل تنفيذ تزويد محفوظ (${logged.first.reference}) لهذا الجهاز والمستأجر — ملكية مثبتة عبر سجل التطبيق.',
    );
  }

  return HotspotOwnershipFinding(
    resource: resource,
    name: name,
    classification: HotspotOwnershipClass.unknown,
    confidence: 'NONE',
    evidence: <HotspotOwnershipEvidence>[],
    reason: _unknownReason,
  );
}

const Map<String, int> _classRank = {
  HotspotOwnershipClass.appCanonical: 3,
  HotspotOwnershipClass.appConfigured: 2,
  HotspotOwnershipClass.appLogged: 1,
  HotspotOwnershipClass.unknown: 0,
};

/// Merges findings about the SAME resource keeping the strongest class.
List<HotspotOwnershipFinding> mergeHotspotOwnership(List<HotspotOwnershipFinding> findings) {
  final byKey = <String, HotspotOwnershipFinding>{};
  for (final finding in findings) {
    final key = '${finding.resource} ${finding.name}';
    final existing = byKey[key];
    if (existing == null) {
      byKey[key] = finding;
      continue;
    }
    if ((_classRank[finding.classification] ?? 0) > (_classRank[existing.classification] ?? 0)) {
      byKey[key] = finding;
    } else if (finding.classification == existing.classification) {
      existing.evidence.addAll(finding.evidence);
    }
  }
  return byKey.values.toList();
}

/// Convenience: name -> classification map for the resolver.
Map<String, String> ownershipClassMap(
  List<HotspotOwnershipFinding> findings, [
  String? resource,
]) {
  final out = <String, String>{};
  for (final f in findings) {
    if (resource != null && f.resource != resource) continue;
    out[f.name] = f.classification;
  }
  return out;
}

class HotspotOwnershipMaps {
  HotspotOwnershipMaps({
    required this.byServer,
    required this.byProfile,
    required this.findings,
  });

  final Map<String, String> byServer;
  final Map<String, String> byProfile;
  final List<HotspotOwnershipFinding> findings;
}

/// Classifies every Hotspot row read from the router, merging router `comment`
/// markers (strongest, admissible on their own) with any persisted evidence
/// keyed `${resource} ${name}`. Flutter normally passes no persisted evidence.
HotspotOwnershipMaps classifyRouterRows({
  required String tenantId,
  required String deviceId,
  required bool routerIdentityOk,
  required List<OwnershipRouterAttributes> servers,
  required List<OwnershipRouterAttributes> profiles,
  Map<String, List<HotspotOwnershipEvidence>>? evidence,
}) {
  final identity = HotspotOwnershipIdentity(
    tenantOk: tenantId.trim().isNotEmpty,
    deviceOk: deviceId.trim().isNotEmpty,
    routerIdentityOk: routerIdentityOk,
  );

  final findings = <HotspotOwnershipFinding>[];

  for (final server in servers) {
    final name = (server['name'] ?? '').trim();
    if (name.isEmpty) continue;
    findings.add(
      classifyHotspotOwnership(
        resource: HotspotOwnershipResource.hotspotServer,
        name: name,
        comment: server['comment'],
        evidence: evidence?['${HotspotOwnershipResource.hotspotServer} $name'] ?? const [],
        identity: identity,
      ),
    );
  }

  for (final profile in profiles) {
    final name = (profile['name'] ?? '').trim();
    if (name.isEmpty) continue;
    findings.add(
      classifyHotspotOwnership(
        resource: HotspotOwnershipResource.hotspotServerProfile,
        name: name,
        comment: profile['comment'],
        evidence: evidence?['${HotspotOwnershipResource.hotspotServerProfile} $name'] ?? const [],
        identity: identity,
      ),
    );
  }

  final merged = mergeHotspotOwnership(findings);
  return HotspotOwnershipMaps(
    byServer: ownershipClassMap(merged, HotspotOwnershipResource.hotspotServer),
    byProfile: ownershipClassMap(merged, HotspotOwnershipResource.hotspotServerProfile),
    findings: merged,
  );
}

/// True when a RouterOS comment on a resource is one of OUR creation markers.
bool isSudaFiOwnershipComment(String resource, String? comment) {
  final raw = (comment ?? '').trim();
  if (raw.isEmpty) return false;
  return raw == (sudafiOwnershipMarkers[resource] ?? sudafiGenericOwnershipMarker) ||
      raw == sudafiGenericOwnershipMarker;
}
