// =============================================================================
// UNIFIED HOTSPOT TARGET RESOLUTION (Flutter mirror)
// =============================================================================
// Line-for-line mirror of
//   packages/shared-types/src/hotspot-target-resolution.ts
// consumed by the API (portal.service.ts) and the LAN Agent
// (routeros-worker.ts). Dart cannot import TypeScript, so this mirror is
// covered by its own suite: apps/mobile/test/hotspot_target_resolution_test.dart
//
// Rules enforced (identical on all three paths):
//   1. A read failure of either list is a HARD failure (ROUTER_READ_FAILED) —
//      never swallowed, never degraded into a "pick anything" fallback.
//   2. A profile that merely exists is never proof that Hotspot serves:
//      it must be referenced by an ENABLED Hotspot Server.
//   3. Disabled servers are ignored.
//   4. Several servers on DIFFERENT profiles = AMBIGUOUS_SERVER (refused),
//      unless disambiguated by clientInterface / an explicit profile name.
//      "First record wins" selection never happens.
//   5. Several servers sharing the ONE resolved profile is reported
//      (serverAmbiguous) instead of pretending a single server was targeted.
//   6. SMART LEGACY RECONCILIATION (opt-in, autoReconcile: true): provenance
//      may only NARROW Rule 4 down to provably-owned targets. It never widens
//      a selection and never invents one; when ownership cannot disambiguate,
//      the result is the same AMBIGUOUS_SERVER refusal.
//   7. preferredServerNames / preferredInterfaces are ordered EXPLICIT hints.
//      They only narrow, and only when at least one candidate matches; a hint
//      that matches nothing is ignored (with a note).
// =============================================================================

import 'hotspot_ownership.dart';

/// Raw RouterOS `!re` attributes (values are strings on the wire).
typedef RouterAttributes = Map<String, String?>;

class HotspotResolutionCodes {
  static const String routerReadFailed = 'ROUTER_READ_FAILED';
  static const String noHotspotServer = 'NO_HOTSPOT_SERVER';
  static const String noBoundHotspotServer = 'NO_BOUND_HOTSPOT_SERVER';
  static const String requestedProfileNotFound = 'REQUESTED_PROFILE_NOT_FOUND';
  static const String profileNotBoundToServer = 'PROFILE_NOT_BOUND_TO_SERVER';
  static const String ambiguousServer = 'AMBIGUOUS_SERVER';
  static const String interfaceNotServed = 'INTERFACE_NOT_SERVED';

  const HotspotResolutionCodes._();
}

const String _noChangeNote = ' لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.';

const Set<String> _trueValues = {'yes', 'true', '1', 'enabled'};

bool _isDisabled(RouterAttributes attrs) {
  final raw = (attrs['disabled'] ?? '').trim().toLowerCase();
  return _trueValues.contains(raw);
}

String _clean(RouterAttributes attrs, String key) => (attrs[key] ?? '').trim();

class HotspotResolutionFailure {
  HotspotResolutionFailure({
    required this.code,
    required this.message,
    this.candidates = const [],
  });

  final String code;
  final String message;
  final List<Map<String, String>> candidates;
}

class ResolvedHotspotTarget {
  ResolvedHotspotTarget({
    required this.resolution,
    required this.profile,
    required this.profileName,
    required this.htmlDirectory,
    required this.htmlDirectoryOverride,
    required this.servers,
    required this.serverAmbiguous,
    required this.selectionBasis,
    required this.ownershipNarrowed,
    required this.ownershipUncertain,
    required this.notes,
  });

  /// 'requested' | 'bound-server'
  final String resolution;
  final RouterAttributes profile;
  final String profileName;
  final String htmlDirectory;
  final String htmlDirectoryOverride;
  final List<RouterAttributes> servers;
  final bool serverAmbiguous;

  /// Which narrowing rule finally produced this target.
  final String selectionBasis;

  /// True when provenance narrowed the candidate set.
  final bool ownershipNarrowed;

  /// True when the resolved target could NOT be proven to belong to this app.
  final bool ownershipUncertain;

  final List<String> notes;

  String get profileId => _clean(profile, '.id');

  /// The single server, or null when several servers share the profile
  /// (never an arbitrary "first" pick).
  RouterAttributes? get primaryServer => servers.length == 1 ? servers.first : null;

  String? get serverName {
    final s = primaryServer;
    if (s == null) return null;
    final n = _clean(s, 'name');
    return n.isEmpty ? null : n;
  }

  String? get serverInterface {
    final s = primaryServer;
    if (s == null) return null;
    final i = _clean(s, 'interface');
    return i.isEmpty ? null : i;
  }
}

class HotspotResolutionResult {
  HotspotResolutionResult.success(this.target) : failure = null;

  HotspotResolutionResult.fail(this.failure) : target = null;

  final ResolvedHotspotTarget? target;
  final HotspotResolutionFailure? failure;

  bool get ok => target != null;
}

List<Map<String, String>> _toCandidates(List<RouterAttributes> servers) => servers
    .map(
      (s) => <String, String>{
        'server': _clean(s, 'name').isEmpty ? _clean(s, '.id') : _clean(s, 'name'),
        'interface': _clean(s, 'interface'),
        'profile': _clean(s, 'profile'),
      },
    )
    .toList();

HotspotResolutionResult resolveHotspotTarget({
  required bool profilesReadOk,
  required bool serversReadOk,
  required List<RouterAttributes> profiles,
  required List<RouterAttributes> servers,
  String? requestedProfileName,
  String? clientInterface,
  List<String>? preferredServerNames,
  List<String>? preferredInterfaces,
  Map<String, String>? ownershipByServer,
  Map<String, String>? ownershipByProfile,
  bool autoReconcile = false,
}) {
  final requested = (requestedProfileName ?? '').trim();
  final iface = (clientInterface ?? '').trim();
  final preferredServers = (preferredServerNames ?? [])
      .map((n) => n.trim())
      .where((n) => n.isNotEmpty)
      .toList();
  final preferredIfaces = (preferredInterfaces ?? [])
      .map((n) => n.trim())
      .where((n) => n.isNotEmpty)
      .toList();

  var selectionBasis = requested.isNotEmpty ? 'requested-profile' : 'single-bound';
  var ownershipNarrowed = false;
  final notes = <String>[];

  // Rule 1: read failures are fatal — a silent fallback is a false success.
  if (!profilesReadOk || !serversReadOk) {
    final which = !profilesReadOk && !serversReadOk
        ? 'قائمة الخوادم وقائمة البروفايلات'
        : !profilesReadOk
            ? 'قائمة البروفايلات'
            : 'قائمة خوادم الهوتسبوت';
    return HotspotResolutionResult.fail(
      HotspotResolutionFailure(
        code: HotspotResolutionCodes.routerReadFailed,
        message: 'تعذر قراءة $which من الراوتر عبر RouterOS API — لا يمكن تحديد هدف النشر بدون قراءة موثقة.$_noChangeNote',
      ),
    );
  }

  final enabledServers = servers.where((s) => !_isDisabled(s)).toList();
  if (enabledServers.isEmpty) {
    final total = servers.length;
    return HotspotResolutionResult.fail(
      HotspotResolutionFailure(
        code: HotspotResolutionCodes.noHotspotServer,
        message: total == 0
            ? 'لا يوجد أي Hotspot Server على الراوتر — النشر لن يؤدي لعرض صفحة الدخول إطلاقاً.$_noChangeNote شغّل التزويد (Provisioning) لإنشاء خادم هوتسبوت أولاً.'
            : 'جميع خوادم الهوتسبوت المعطّلة على الراوتر ($total معطّل) — لا يوجد خادم نشط يقدم صفحة الدخول.$_noChangeNote فعّل خادم هوتسبوت أو أعد التزويد ثم أعد النشر.',
      ),
    );
  }

  // Profiles that cannot be targeted (no name / no .id) are not usable targets.
  final profileByName = <String, RouterAttributes>{};
  for (final p in profiles) {
    final name = _clean(p, 'name');
    final id = _clean(p, '.id');
    if (name.isNotEmpty && id.isNotEmpty) profileByName[name] = p;
  }

  final bound = enabledServers.where((s) {
    final pName = _clean(s, 'profile');
    return pName.isNotEmpty && profileByName.containsKey(pName);
  }).toList();

  var candidates = bound;
  late final String resolution;

  if (requested.isNotEmpty) {
    final requestedProfile = profileByName[requested];
    if (requestedProfile == null) {
      final known = profileByName.keys.take(8).join('، ');
      return HotspotResolutionResult.fail(
        HotspotResolutionFailure(
          code: HotspotResolutionCodes.requestedProfileNotFound,
          message: 'البروفايل المطلوب ($requested) غير موجود على الراوتر.$_noChangeNote البروفايلات المتاحة: ${known.isEmpty ? 'لا توجد' : known}. اترك الحقل فارغاً للالتحام التلقائي بالخادم النشط أو اكتب اسماً صحيحاً.',
        ),
      );
    }
    candidates = bound.where((s) => _clean(s, 'profile') == requested).toList();
    if (candidates.isEmpty) {
      final boundNames = bound.map((s) => _clean(s, 'profile')).toSet().join('، ');
      return HotspotResolutionResult.fail(
        HotspotResolutionFailure(
          code: HotspotResolutionCodes.profileNotBoundToServer,
          message: 'البروفايل ($requested) موجود لكن لا يرتبط به أي خادم هوتسبوت نشط — وجود البروفايل وحده ليس دليلاً على أن الصفحة ستُقدَّم.$_noChangeNote الخوادم النشطة مرتبطة بالبروفايلات: ${boundNames.isEmpty ? 'لا يوجد' : boundNames}.',
        ),
      );
    }
    resolution = 'requested';
  } else {
    if (bound.isEmpty) {
      return HotspotResolutionResult.fail(
        HotspotResolutionFailure(
          code: HotspotResolutionCodes.noBoundHotspotServer,
          message: 'يوجد ${enabledServers.length} خادم هوتسبوت نشط لكن لا واحد منها يشير إلى بروفايل موجود على الراوتر (تسمية غير متطابقة).$_noChangeNote راجع اسم البروفايل في /ip/hotspot/print أو أعد التزويد.',
        ),
      );
    }
    resolution = 'bound-server';
  }

  // Interface filter: only when the caller actually knows the client interface.
  if (iface.isNotEmpty) {
    final onInterface = candidates.where((s) => _clean(s, 'interface') == iface).toList();
    if (onInterface.isEmpty) {
      final available = candidates.map((s) => _clean(s, 'interface')).toSet().map((v) => v.isEmpty ? '(غير محدد)' : v).join('، ');
      return HotspotResolutionResult.fail(
        HotspotResolutionFailure(
          code: HotspotResolutionCodes.interfaceNotServed,
          message: 'لا يوجد خادم هوتسبوت نشط على الواجهة ($iface) المحددة لشبكة العملاء — الواجهات المتاحة: $available.$_noChangeNote اختر الواجهة الصحيحة أو اترك الحقل فارغاً.',
          candidates: _toCandidates(candidates),
        ),
      );
    }
    candidates = onInterface;
    selectionBasis = 'client-interface';
  }

  // Ordered EXPLICIT interface hints: narrowing only, and only when at least
  // one candidate actually matches. A hint that matches nothing is ignored
  // (with a note) — a hint must never silently redirect the publish.
  if (iface.isEmpty && preferredIfaces.isNotEmpty) {
    String? matchedHint;
    for (final hint in preferredIfaces) {
      if (candidates.any((s) => _clean(s, 'interface') == hint)) {
        matchedHint = hint;
        break;
      }
    }
    if (matchedHint != null) {
      candidates = candidates.where((s) => _clean(s, 'interface') == matchedHint).toList();
      selectionBasis = 'preferred-interface';
      notes.add('تم ضيّق المرشحين حسب واجهة محددة صراحةً ($matchedHint).');
    } else {
      notes.add('لم يطابق أي مرشح الواجهات المقترحة (${preferredIfaces.join('، ')}) — تم تجاهل الاقتراح والاعتماد على القراءة الحالية.');
    }
  }

  // Ordered EXPLICIT server-name hints: same narrowing-only contract.
  if (preferredServers.isNotEmpty) {
    String? matchedHint;
    for (final hint in preferredServers) {
      if (candidates.any((s) => _clean(s, 'name') == hint)) {
        matchedHint = hint;
        break;
      }
    }
    if (matchedHint != null) {
      candidates = candidates.where((s) => _clean(s, 'name') == matchedHint).toList();
      selectionBasis = 'preferred-server';
      notes.add('تم ضيّق المرشحين حسب اسم خادم محدد صراحةً ($matchedHint).');
    } else {
      notes.add('لم يطابق أي مرشح أسماء الخوادم المقترحة (${preferredServers.join('، ')}) — تم تجاهل الاقتراح والاعتماد على القراءة الحالية.');
    }
  }

  // Rule 6 (opt-in): provenance may only NARROW the candidate set so that a
  // provably-owned, unambiguous target remains. It never widens a choice and
  // never manufactures one: when nothing is provably ours the candidates are
  // left untouched and Rule 4 refuses exactly as before.
  if (autoReconcile && candidates.length > 1) {
    bool isProvenClass(String? cls) => isProvenOwnership(cls ?? HotspotOwnershipClass.unknown);

    final owned = candidates
        .where(
          (s) =>
              isProvenClass(ownershipByProfile?[_clean(s, 'profile')]) ||
              isProvenClass(ownershipByServer?[_clean(s, 'name')]),
        )
        .toList();

    if (owned.isNotEmpty && owned.length < candidates.length) {
      final dropped = candidates.length - owned.length;
      candidates = owned;
      ownershipNarrowed = true;
      selectionBasis = 'ownership';
      final ownedProfileNames = owned.map((s) => _clean(s, 'profile')).toSet().join('، ');
      notes.add('استُبعد $dropped مرشحاً غير مثبت ملكيتها، وتم الاعتماد فقط على ${owned.length} مورد مثبت ملكيته عبر سجلات التطبيق ($ownedProfileNames).');
    } else if (owned.length == candidates.length) {
      ownershipNarrowed = true;
      notes.add('جميع المرشحين مثبت ملكيتها عبر سجلات التطبيق — لا حاجة لاستبعاد أي مرشح.');
    } else {
      notes.add('لم يثبت التطبيق ملكية أي مرشح — لن يُستخدم هذا الدليل لاختيار واحد تلقائياً، وسينطبق قاعدة رفض الغموض أدناه.');
    }
  }

  // Rule 4: different profiles = ambiguous = refused (no arbitrary pick).
  final distinctProfiles = candidates.map((s) => _clean(s, 'profile')).toSet().toList();
  if (distinctProfiles.length > 1) {
    return HotspotResolutionResult.fail(
      HotspotResolutionFailure(
        code: HotspotResolutionCodes.ambiguousServer,
        message: 'تعدد خوادم هوتسبوت نشطة مرتبطة ببروفايلات مختلفة (${distinctProfiles.join('، ')}) — لا يمكن اختيار واحد منها عشوائياً.$_noChangeNote حدّد البروفايل المطلوب أو واجهة شبكة العملاء لإزالة الغموض.',
        candidates: _toCandidates(candidates),
      ),
    );
  }

  final profileName = distinctProfiles.first;
  final profile = profileByName[profileName];
  if (profile == null) {
    return HotspotResolutionResult.fail(
      HotspotResolutionFailure(
        code: HotspotResolutionCodes.routerReadFailed,
        message: 'تعذر قراءة بيانات البروفايل ($profileName) من الراوتر.$_noChangeNote',
      ),
    );
  }

  if (requested.isNotEmpty && resolution == 'requested') {
    notes.add('تم احترام البروفايل المطلوب صراحةً ($requested).');
  }
  if (requested.isEmpty) {
    notes.add('تم اكتشاف البروفايل ($profileName) عبر الخادم النشط المرتبط به.');
  }

  final serverAmbiguous = candidates.length > 1;
  if (serverAmbiguous) {
    final ifaces = candidates
        .map((s) => _clean(s, 'interface'))
        .toSet()
        .map((v) => v.isEmpty ? '(غير محدد)' : v)
        .join('، ');
    notes.add(
      'تنبيه: ${candidates.length} خوادم نشطة مرتبطة بالبروفايل ($profileName) على الواجهات ($ifaces) — لم يتم اختيار خادم واحد عشوائياً؛ تغيير html-directory على البروفايل ينطبق على الجميع.${iface.isEmpty ? ' [REQUIRES_USER_SELECTION]' : ' (حُدِّدت واجهة العملاء صراحةً)'}',
    );
  }

  final primaryServerLocal = candidates.length == 1 ? candidates.first : null;
  final resolvedServerKey = primaryServerLocal == null ? '' : _clean(primaryServerLocal, 'name');
  var resolvedClass = ownershipByProfile?[profileName];
  if (resolvedClass == null && resolvedServerKey.isNotEmpty) {
    resolvedClass = ownershipByServer?[resolvedServerKey];
  }
  final ownershipUncertain = !isProvenOwnership(resolvedClass ?? HotspotOwnershipClass.unknown);

  return HotspotResolutionResult.success(
    ResolvedHotspotTarget(
      resolution: resolution,
      profile: profile,
      profileName: profileName,
      htmlDirectory: _clean(profile, 'html-directory').isEmpty ? 'hotspot' : _clean(profile, 'html-directory'),
      htmlDirectoryOverride: _clean(profile, 'html-directory-override'),
      servers: candidates,
      serverAmbiguous: serverAmbiguous,
      selectionBasis: selectionBasis,
      ownershipNarrowed: ownershipNarrowed,
      ownershipUncertain: ownershipUncertain,
      notes: notes,
    ),
  );
}

// -----------------------------------------------------------------------------
// Staged, honestly-labelled publish verification (mirrors the TS contract)
// -----------------------------------------------------------------------------

class PublishVerificationStage {
  PublishVerificationStage(this.status, [this.detail]);

  static const String pass = 'PASS';
  static const String fail = 'FAIL';
  static const String notTested = 'NOT_TESTED';

  final String status;
  final String? detail;

  Map<String, dynamic> toJson() => {'status': status, if (detail != null) 'detail': detail};
}

PublishVerificationStage notTestedStage(String reason) => PublishVerificationStage(PublishVerificationStage.notTested, reason);

/// ALL ten stages NOT_TESTED with the same reason — the shape of a publish
/// that never reached the router (PENDING / LOCAL_DEPLOY_REQUIRED). Mirrors
/// `pendingPublishVerification` in hotspot-target-resolution.ts: an absent
/// stage can never be read as a pass.
HotspotPublishVerification pendingPublishVerification(String reason) => HotspotPublishVerification(
      filesUploaded: notTestedStage(reason),
      filesVerifiedBySize: notTestedStage(reason),
      filesVerifiedByContent: notTestedStage(reason),
      profileBoundToServer: notTestedStage(reason),
      htmlDirectorySwitch: notTestedStage(reason),
      networkPreconditions: notTestedStage(reason),
      pageServedOverHttp: notTestedStage(reason),
      captiveRedirect: notTestedStage(reason),
      loginPageRendered: notTestedStage(reason),
      authentication: notTestedStage(reason),
    );

const String notTestedNoFieldAccess = 'لم يُجرَ اختبار ميداني: لا يوجد اتصال بالراوتر من موقع التنفيذ.';

class HotspotPublishVerification {
  HotspotPublishVerification({
    required this.filesUploaded,
    required this.filesVerifiedBySize,
    required this.filesVerifiedByContent,
    required this.profileBoundToServer,
    required this.htmlDirectorySwitch,
    required this.pageServedOverHttp,
    required this.authentication,
    // Three INDEPENDENT stages added by the remediation. Optional with a
    // NOT_TESTED default so older call sites/tests keep compiling AND an
    // absent stage can never be read as a pass.
    PublishVerificationStage? networkPreconditions,
    PublishVerificationStage? captiveRedirect,
    PublishVerificationStage? loginPageRendered,
  })  : networkPreconditions = networkPreconditions ?? notTestedStage('لم تُقرأ متطلبات الشبكة في هذه العملية.'),
        captiveRedirect = captiveRedirect ?? notTestedStage('لم يُجرَ اختبار اعتراض الطلبات وإعادة التوجيه.'),
        loginPageRendered = loginPageRendered ?? notTestedStage('لم يُجرَ اختبار عرض نموذج تسجيل الدخول.');

  final PublishVerificationStage filesUploaded;
  final PublishVerificationStage filesVerifiedBySize;
  final PublishVerificationStage filesVerifiedByContent;
  final PublishVerificationStage profileBoundToServer;
  final PublishVerificationStage htmlDirectorySwitch;
  /// Read-only network prerequisites (addresses/interfaces/bridge/DHCP/DNS).
  final PublishVerificationStage networkPreconditions;
  /// The login file can be served over HTTP (NOT proof of interception).
  final PublishVerificationStage pageServedOverHttp;
  /// An unauthenticated plain-HTTP request is intercepted → the portal.
  final PublishVerificationStage captiveRedirect;
  /// The login URL really renders the expected login form.
  final PublishVerificationStage loginPageRendered;
  final PublishVerificationStage authentication;

  List<PublishVerificationStage> get stages => [
        filesUploaded,
        filesVerifiedBySize,
        filesVerifiedByContent,
        profileBoundToServer,
        htmlDirectorySwitch,
        networkPreconditions,
        pageServedOverHttp,
        captiveRedirect,
        loginPageRendered,
        authentication,
      ];

  /// True ONLY when every stage — including the three independent ones — is
  /// proven PASS. The only state allowed to be described as "البوابة تعمل".
  bool get fullyOperational => stages.every((s) => s.status == PublishVerificationStage.pass);

  Map<String, dynamic> toJson() => {
        'filesUploaded': filesUploaded.toJson(),
        'filesVerifiedBySize': filesVerifiedBySize.toJson(),
        'filesVerifiedByContent': filesVerifiedByContent.toJson(),
        'profileBoundToServer': profileBoundToServer.toJson(),
        'htmlDirectorySwitch': htmlDirectorySwitch.toJson(),
        'networkPreconditions': networkPreconditions.toJson(),
        'pageServedOverHttp': pageServedOverHttp.toJson(),
        'captiveRedirect': captiveRedirect.toJson(),
        'loginPageRendered': loginPageRendered.toJson(),
        'authentication': authentication.toJson(),
        'fullyOperational': fullyOperational,
      };

  /// Parses a verification payload produced by the API/Agent (missing new
  /// stages degrade to NOT_TESTED, never to a pass).
  factory HotspotPublishVerification.fromJson(Map<String, dynamic> json) {
    PublishVerificationStage stageOf(String key, String fallbackReason) {
      final raw = json[key];
      if (raw is Map<String, dynamic> && raw['status'] is String) {
        return PublishVerificationStage(raw['status'] as String, raw['detail'] as String?);
      }
      return notTestedStage(fallbackReason);
    }

    return HotspotPublishVerification(
      filesUploaded: stageOf('filesUploaded', 'لم يُرفع الملفات بعد.'),
      filesVerifiedBySize: stageOf('filesVerifiedBySize', 'لم يُتحقق من أحجام الملفات بعد.'),
      filesVerifiedByContent: stageOf('filesVerifiedByContent', 'لم يُتحقق من محتوى الملفات بعد.'),
      profileBoundToServer: stageOf('profileBoundToServer', 'لم يُتحقق من ارتباط البروفايل بعد.'),
      htmlDirectorySwitch: stageOf('htmlDirectorySwitch', 'لم يُتحقق من تبديل html-directory بعد.'),
      networkPreconditions: stageOf('networkPreconditions', 'لم تُقرأ متطلبات الشبكة.'),
      pageServedOverHttp: stageOf('pageServedOverHttp', 'لم يُجرَ اختبار تقديم الصفحة.'),
      captiveRedirect: stageOf('captiveRedirect', 'لم يُجرَ اختبار اعتراض الطلبات.'),
      loginPageRendered: stageOf('loginPageRendered', 'لم يُجرَ اختبار عرض النموذج.'),
      authentication: stageOf('authentication', 'لم تُجرَ مصادقة فعلية.'),
    );
  }
}

/// Honest publish outcome — the ONLY states a UI may render.
/// `FULLY_VERIFIED` is reachable only when EVERY stage is proven PASS.
const String publishOutcomeFullyVerified = 'FULLY_VERIFIED';
const String publishOutcomePartiallyVerified = 'PARTIALLY_VERIFIED';
const String publishOutcomePending = 'PENDING';
const String publishOutcomeFailed = 'FAILED';

/// Mirrors `derivePublishOutcome` in hotspot-target-resolution.ts.
String derivePublishOutcome(HotspotPublishVerification? verification, {String? apiStatus}) {
  final status = (apiStatus ?? '').toUpperCase();
  if (status == 'PENDING') return publishOutcomePending;
  if (status == 'FAILED') return publishOutcomeFailed;
  if (verification == null) return publishOutcomePending;

  const hardFailures = [
    'filesUploaded',
    'filesVerifiedBySize',
    'filesVerifiedByContent',
    'htmlDirectorySwitch',
  ];
  final byKey = <String, PublishVerificationStage>{
    'filesUploaded': verification.filesUploaded,
    'filesVerifiedBySize': verification.filesVerifiedBySize,
    'filesVerifiedByContent': verification.filesVerifiedByContent,
    'profileBoundToServer': verification.profileBoundToServer,
    'htmlDirectorySwitch': verification.htmlDirectorySwitch,
    'networkPreconditions': verification.networkPreconditions,
    'pageServedOverHttp': verification.pageServedOverHttp,
    'captiveRedirect': verification.captiveRedirect,
    'loginPageRendered': verification.loginPageRendered,
    'authentication': verification.authentication,
  };
  if (hardFailures.any((k) => byKey[k]?.status == PublishVerificationStage.fail)) {
    return publishOutcomeFailed;
  }
  if (verification.fullyOperational) return publishOutcomeFullyVerified;
  final anyPass = byKey.values.any((s) => s.status == PublishVerificationStage.pass);
  return anyPass ? publishOutcomePartiallyVerified : publishOutcomePending;
}

/// Arabic label for an outcome — single source of truth for the mobile UI.
String publishOutcomeLabel(String outcome) {
  switch (outcome) {
    case publishOutcomeFullyVerified:
      return 'تم التحقق الكامل من عمل البوابة';
    case publishOutcomePartiallyVerified:
      return 'اكتمل الرفع — لم يُثبت عمل البوابة بعد';
    case publishOutcomePending:
      return 'النشر لم يُنفَّذ بعد';
    case publishOutcomeFailed:
      return 'فشل النشر';
    default:
      return 'حالة نشر غير معروفة';
  }
}
