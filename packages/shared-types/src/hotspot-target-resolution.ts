/**
 * UNIFIED HOTSPOT TARGET RESOLUTION CONTRACT
 * ==========================================
 *
 * This module is the single source of truth for answering one question before
 * any captive-portal publish runs:
 *
 *   "WHICH Hotspot Server + Profile pair will actually serve the login page?"
 *
 * It is consumed by:
 *   - Backend API  : apps/api/src/modules/portal/portal.service.ts
 *   - LAN Agent    : apps/agent/src/router/routeros-worker.ts
 *   - Mobile (Dart): apps/mobile/lib/core/services/hotspot_target_resolution.dart
 *     (a line-for-line mirror — Dart cannot import TypeScript, so the mirror is
 *     covered by its own test suite: apps/mobile/test/hotspot_target_resolution_test.dart)
 *
 * Design rules (all enforced by tests):
 *   1. A read failure of EITHER `/ip/hotspot/print` or
 *      `/ip/hotspot/profile/print` is a HARD failure (`ROUTER_READ_FAILED`).
 *      It is never swallowed and never degrades into a "pick anything" fallback.
 *   2. A Profile that merely exists is NEVER treated as proof that Hotspot is
 *      serving: the chosen Profile must be referenced by an ENABLED Hotspot
 *      Server (`PROFILE_NOT_BOUND_TO_SERVER` / `NO_BOUND_HOTSPOT_SERVER`).
 *   3. Disabled servers are ignored (`NO_HOTSPOT_SERVER` when none remain).
 *   4. When several candidate servers point at DIFFERENT profiles the choice is
 *      ambiguous and therefore refused (`AMBIGUOUS_SERVER`) unless the caller
 *      disambiguates with `clientInterface` (and/or an explicit
 *      `requestedProfileName`). No "first record wins" selection ever happens.
 *   5. When several servers share the ONE resolved profile the publish is safe
 *      (html-directory lives on the profile), but the ambiguity is reported
 *      instead of silently pretending a single server was requested.
 *   6. SMART LEGACY RECONCILIATION (opt-in, `autoReconcile: true`): when the
 *      caller supplies provenance (`ownershipByServer` / `ownershipByProfile`)
 *      the ONLY extra power this resolver gains is narrowing Rule 4 — i.e. it
 *      may drop candidates that are provably NOT ours so that an unambiguous,
 *      provably-owned target remains. It never widens a selection, never
 *      invents a target, and when ownership cannot disambiguate the outcome is
 *      the same `AMBIGUOUS_SERVER` refusal as before. With `autoReconcile`
 *      unset/false the behaviour is byte-for-byte the legacy one.
 *   7. `preferredServerNames` / `preferredInterfaces` are ordered EXPLICIT
 *      hints supplied by the operator/UI. They only ever narrow, and only when
 *      at least one candidate matches; a hint that matches nothing is ignored
 *      (with a note) rather than silently redirecting the publish.
 */

/** Raw RouterOS `!re` attributes (all values are strings on the wire). */
export type RouterAttributes = Record<string, string | undefined>;

import type { HotspotOwnershipClass } from './hotspot-ownership';

export type HotspotTargetErrorCode =
  /** Either the server list or the profile list could not be read. */
  | 'ROUTER_READ_FAILED'
  /** No enabled (non-disabled) Hotspot Server exists on the router. */
  | 'NO_HOTSPOT_SERVER'
  /** Enabled server(s) exist but none of them references an existing Profile. */
  | 'NO_BOUND_HOTSPOT_SERVER'
  /** An explicit applyToProfile was supplied but no such Profile exists. */
  | 'REQUESTED_PROFILE_NOT_FOUND'
  /** The requested Profile exists but no enabled Server uses it. */
  | 'PROFILE_NOT_BOUND_TO_SERVER'
  /** Several candidate Servers remain and they reference different Profiles. */
  | 'AMBIGUOUS_SERVER'
  /** `clientInterface` was supplied but no candidate Server runs on it. */
  | 'INTERFACE_NOT_SERVED';

export type HotspotProfileResolution = 'requested' | 'bound-server';

export interface ResolveHotspotTargetParams {
  /** False when `/ip/hotspot/profile/print` failed. */
  profilesReadOk: boolean;
  /** False when `/ip/hotspot/print` failed. */
  serversReadOk: boolean;
  /** Attribute maps from `/ip/hotspot/profile/print`. */
  profiles: RouterAttributes[];
  /** Attribute maps from `/ip/hotspot/print`. */
  servers: RouterAttributes[];
  /** Explicit profile name requested by the operator/UI (null = discover). */
  requestedProfileName?: string | null;
  /** Interface that serves the client network, when the caller knows it. */
  clientInterface?: string | null;
  /**
   * Ordered EXPLICIT server-name hints (operator/UI selection). Narrowing only.
   */
  preferredServerNames?: string[] | null;
  /** Ordered EXPLICIT interface hints. Narrowing only. */
  preferredInterfaces?: string[] | null;
  /**
   * Provenance classification per server `name` (from the ownership layer).
   * Absent entry == UNKNOWN. Only consulted when `autoReconcile` is true.
   */
  ownershipByServer?: Record<string, HotspotOwnershipClass> | null;
  /**
   * Provenance classification per profile `name`. Only consulted when
   * `autoReconcile` is true.
   */
  ownershipByProfile?: Record<string, HotspotOwnershipClass> | null;
  /**
   * Opt-in: allow provenance to break Rule-4 ties (never to widen a choice).
   * Default false => the exact legacy behaviour.
   */
  autoReconcile?: boolean;
}

/** Which rule actually produced the resolved target (for audit + dialog). */
export type HotspotSelectionBasis =
  | 'requested-profile'
  | 'client-interface'
  | 'preferred-interface'
  | 'preferred-server'
  | 'ownership'
  | 'single-bound';

export interface ResolvedHotspotTarget {
  ok: true;
  resolution: HotspotProfileResolution;
  /** The profile record whose `html-directory` may be switched. */
  profile: RouterAttributes;
  profileId: string;
  profileName: string;
  htmlDirectory: string;
  htmlDirectoryOverride: string;
  /** Every enabled server bound to `profile` (post interface filtering). */
  servers: RouterAttributes[];
  /**
   * The single server, or null when several servers share the profile
   * (never an arbitrary "first" pick).
   */
  primaryServer: RouterAttributes | null;
  serverName: string | null;
  serverInterface: string | null;
  /** True when more than one enabled server is bound to the resolved profile. */
  serverAmbiguous: boolean;
  /** Which narrowing rule finally produced this target. */
  selectionBasis: HotspotSelectionBasis;
  /**
   * True when provenance (`ownershipBy*` + `autoReconcile`) narrowed the
   * candidate set. Never true when the caller supplied no provenance.
   */
  ownershipNarrowed: boolean;
  /**
   * True when the resolved target could NOT be proven to belong to this app.
   * The publish path may still REUSE it, but must not modify it without an
   * explicit human approval (see hotspot-reconciliation.ts).
   */
  ownershipUncertain: boolean;
  notes: string[];
}

export interface HotspotTargetResolutionFailure {
  ok: false;
  code: HotspotTargetErrorCode;
  /** Arabic, actionable, states that nothing was changed and no success is claimed. */
  message: string;
  /** Present for AMBIGUOUS_SERVER / INTERFACE_NOT_SERVED diagnostics. */
  candidates?: Array<{ server: string; interface: string; profile: string }>;
}

export type HotspotTargetResolution = ResolvedHotspotTarget | HotspotTargetResolutionFailure;

const TRUE_VALUES = new Set(['yes', 'true', '1', 'enabled']);

/** RouterOS omits default (false) booleans from `!re` replies. */
function isDisabled(attrs: RouterAttributes): boolean {
  const raw = (attrs['disabled'] ?? '').trim().toLowerCase();
  return TRUE_VALUES.has(raw);
}

/** Proven ownership classes (mirrors isProvenOwnership in hotspot-ownership). */
function isProvenOwnershipClass(cls: HotspotOwnershipClass | undefined): boolean {
  return cls === 'APP_CANONICAL' || cls === 'APP_CONFIGURED' || cls === 'APP_LOGGED';
}

function failure(
  code: HotspotTargetErrorCode,
  message: string,
  candidates?: HotspotTargetResolutionFailure['candidates'],
): HotspotTargetResolutionFailure {
  return { ok: false, code, message, candidates };
}

const NO_CHANGE_NOTE = ' لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.';

export function resolveHotspotTarget(params: ResolveHotspotTargetParams): HotspotTargetResolution {
  const {
    profilesReadOk,
    serversReadOk,
    profiles,
    servers,
    requestedProfileName = null,
    clientInterface = null,
    preferredServerNames = null,
    preferredInterfaces = null,
    ownershipByServer = null,
    ownershipByProfile = null,
    autoReconcile = false,
  } = params;

  const requested = requestedProfileName ? requestedProfileName.trim() : '';
  const iface = clientInterface ? clientInterface.trim() : '';
  const preferredServers = (preferredServerNames ?? [])
    .map((n) => (n ?? '').trim())
    .filter((n) => n.length > 0);
  const preferredIfaces = (preferredInterfaces ?? [])
    .map((n) => (n ?? '').trim())
    .filter((n) => n.length > 0);

  let selectionBasis: HotspotSelectionBasis = requested ? 'requested-profile' : 'single-bound';
  let ownershipNarrowed = false;
  const notes: string[] = [];

  // Rule 1: read failures are fatal — a silent fallback is a false success.
  if (!profilesReadOk || !serversReadOk) {
    const which = !profilesReadOk && !serversReadOk
      ? 'قائمة الخوادم وقائمة البروفايلات'
      : !profilesReadOk
        ? 'قائمة البروفايلات'
        : 'قائمة خوادم الهوتسبوت';
    return failure(
      'ROUTER_READ_FAILED',
      `تعذر قراءة ${which} من الراوتر عبر RouterOS API — لا يمكن تحديد هدف النشر بدون قراءة موثقة.${NO_CHANGE_NOTE}`,
    );
  }

  const enabledServers = servers.filter((s) => !isDisabled(s));
  if (enabledServers.length === 0) {
    const total = servers.length;
    return failure(
      'NO_HOTSPOT_SERVER',
      total === 0
        ? `لا يوجد أي Hotspot Server على الراوتر — النشر لن يؤدي لعرض صفحة الدخول إطلاقاً.${NO_CHANGE_NOTE} شغّل التزويد (Provisioning) لإنشاء خادم هوتسبوت أولاً.`
        : `جميع خوادم الهوتسبوت المعطّلة على الراوتر (${total} معطّل) — لا يوجد خادم نشط يقدم صفحة الدخول.${NO_CHANGE_NOTE} فعّل خادم هوتسبوت أو أعد التزويد ثم أعد النشر.`,
    );
  }

  // Profiles that cannot be targeted (no name / no .id) are not usable targets.
  const profileByName = new Map<string, RouterAttributes>();
  for (const p of profiles) {
    const name = (p['name'] ?? '').trim();
    const id = (p['.id'] ?? '').trim();
    if (name && id) profileByName.set(name, p);
  }

  // Servers that reference a real, targetable profile.
  const bound = enabledServers.filter((s) => {
    const pName = (s['profile'] ?? '').trim();
    return pName.length > 0 && profileByName.has(pName);
  });

  let candidates = bound;
  let resolution: HotspotProfileResolution;

  if (requested) {
    const requestedProfile = profileByName.get(requested);
    if (!requestedProfile) {
      const known = Array.from(profileByName.keys()).slice(0, 8).join('، ');
      return failure(
        'REQUESTED_PROFILE_NOT_FOUND',
        `البروفايل المطلوب (${requested}) غير موجود على الراوتر.${NO_CHANGE_NOTE} البروفايلات المتاحة: ${known || 'لا توجد'}. اترك الحقل فارغاً للالتحام التلقائي بالخادم النشط أو اكتب اسماً صحيحاً.`,
      );
    }
    candidates = bound.filter((s) => (s['profile'] ?? '').trim() === requested);
    if (candidates.length === 0) {
      const boundNames = Array.from(new Set(bound.map((s) => (s['profile'] ?? '').trim()))).join('، ');
      return failure(
        'PROFILE_NOT_BOUND_TO_SERVER',
        `البروفايل (${requested}) موجود لكن لا يرتبط به أي خادم هوتسبوت نشط — وجود البروفايل وحده ليس دليلاً على أن الصفحة ستُقدَّم.${NO_CHANGE_NOTE} الخوادم النشطة مرتبطة بالبروفايلات: ${boundNames || 'لا يوجد'}.`,
      );
    }
    resolution = 'requested';
  } else {
    if (bound.length === 0) {
      return failure(
        'NO_BOUND_HOTSPOT_SERVER',
        `يوجد ${enabledServers.length} خادم هوتسبوت نشط لكن لا واحد منها يشير إلى بروفايل موجود على الراوتر (تسمية غير متطابقة).${NO_CHANGE_NOTE} راجع اسم البروفايل في /ip/hotspot/print أو أعد التزويد.`,
      );
    }
    resolution = 'bound-server';
  }

  // Interface filter: only when the caller actually knows the client interface.
  if (iface) {
    const onInterface = candidates.filter((s) => (s['interface'] ?? '').trim() === iface);
    if (onInterface.length === 0) {
      const available = Array.from(new Set(candidates.map((s) => (s['interface'] ?? '').trim() || '(غير محدد)')));
      return failure(
        'INTERFACE_NOT_SERVED',
        `لا يوجد خادم هوتسبوت نشط على الواجهة (${iface}) المحددة لشبكة العملاء — الواجهات المتاحة: ${available.join('، ')}.${NO_CHANGE_NOTE} اختر الواجهة الصحيحة أو اترك الحقل فارغاً.`,
        candidates.map(toCandidate),
      );
    }
    candidates = onInterface;
    selectionBasis = 'client-interface';
  }

  // Ordered EXPLICIT interface hints: narrowing only, and only when at least
  // one candidate actually matches. A hint that matches nothing is ignored
  // (with a note) — a hint must never silently redirect the publish.
  if (!iface && preferredIfaces.length > 0) {
    const matchedHint = preferredIfaces.find((hint) =>
      candidates.some((s) => (s['interface'] ?? '').trim() === hint),
    );
    if (matchedHint !== undefined) {
      const hinted = candidates.filter((s) => (s['interface'] ?? '').trim() === matchedHint);
      candidates = hinted;
      selectionBasis = 'preferred-interface';
      notes.push(`تم ضيّق المرشحين حسب واجهة محددة صراحةً (${matchedHint}).`);
    } else {
      notes.push(
        `لم يطابق أي مرشح الواجهات المقترحة (${preferredIfaces.join('، ')}) — تم تجاهل الاقتراح والاعتماد على القراءة الحالية.`,
      );
    }
  }

  // Ordered EXPLICIT server-name hints: same narrowing-only contract.
  if (preferredServers.length > 0) {
    const matchedHint = preferredServers.find((hint) =>
      candidates.some((s) => (s['name'] ?? '').trim() === hint),
    );
    if (matchedHint !== undefined) {
      const hinted = candidates.filter((s) => (s['name'] ?? '').trim() === matchedHint);
      candidates = hinted;
      selectionBasis = 'preferred-server';
      notes.push(`تم ضيّق المرشحين حسب اسم خادم محدد صراحةً (${matchedHint}).`);
    } else {
      notes.push(
        `لم يطابق أي مرشح أسماء الخوادم المقترحة (${preferredServers.join('، ')}) — تم تجاهل الاقتراح والاعتماد على القراءة الحالية.`,
      );
    }
  }

  // Rule 6 (opt-in): provenance may only NARROW the candidate set so that a
  // provably-owned, unambiguous target remains. It never widens a choice and
  // never manufactures one: when nothing is provably ours the candidates are
  // left untouched and Rule 4 refuses exactly as before.
  if (autoReconcile && candidates.length > 1) {
    const owned = candidates.filter((s) =>
      isProvenOwnershipClass(ownershipByProfile?.[(s['profile'] ?? '').trim()]) ||
      isProvenOwnershipClass(ownershipByServer?.[(s['name'] ?? '').trim()]),
    );

    if (owned.length > 0 && owned.length < candidates.length) {
      const dropped = candidates.length - owned.length;
      candidates = owned;
      ownershipNarrowed = true;
      selectionBasis = 'ownership';
      notes.push(
        `استُبعد ${dropped} مرشحاً غير مثبت ملكيتها، وتم الاعتماد فقط على ${owned.length} مورد مثبت ملكيته عبر سجلات التطبيق (${Array.from(new Set(owned.map((s) => (s['profile'] ?? '').trim()))).join('، ')}).`,
      );
    } else if (owned.length === candidates.length) {
      ownershipNarrowed = true;
      notes.push('جميع المرشحين مثبت ملكيتها عبر سجلات التطبيق — لا حاجة لاستبعاد أي مرشح.');
    } else {
      notes.push(
        'لم يثبت التطبيق ملكية أي مرشح — لن يُستخدم هذا الدليل لاختيار واحد تلقائياً، وسينطبق قاعدة رفض الغموض أدناه.',
      );
    }
  }

  // Rule 4: different profiles = ambiguous = refused (no arbitrary pick).
  const distinctProfiles = Array.from(new Set(candidates.map((s) => (s['profile'] ?? '').trim())));
  if (distinctProfiles.length > 1) {
    return failure(
      'AMBIGUOUS_SERVER',
      `تعدد خوادم هوتسبوت نشطة مرتبطة ببروفايلات مختلفة (${distinctProfiles.join('، ')}) — لا يمكن اختيار واحد منها عشوائياً.${NO_CHANGE_NOTE} حدّد البروفايل المطلوب أو واجهة شبكة العملاء لإزالة الغموض.`,
      candidates.map(toCandidate),
    );
  }

  const profileName = distinctProfiles[0];
  const profile = profileByName.get(profileName);
  if (!profile) {
    // Defensive: `bound` already guarantees existence.
    return failure('ROUTER_READ_FAILED', `تعذر قراءة بيانات البروفايل (${profileName}) من الراوتر.${NO_CHANGE_NOTE}`);
  }

  if (requested && resolution === 'requested') {
    notes.push(`تم احترام البروفايل المطلوب صراحةً (${requested}).`);
  }
  if (!requested) {
    notes.push(`تم اكتشاف البروفايل (${profileName}) عبر الخادم النشط المرتبط به.`);
  }

  const serverAmbiguous = candidates.length > 1;
  if (serverAmbiguous) {
    const ifaces = Array.from(new Set(candidates.map((s) => (s['interface'] ?? '').trim() || '(غير محدد)')));
    // Explicit diagnostic state: when the operator did NOT pin an interface,
    // the ambiguity is surfaced as a machine-readable code instead of being
    // silently resolved to an arbitrary server.
    const selectionState = iface ? ' (حُدِّدت واجهة العملاء صراحةً)' : ' [REQUIRES_USER_SELECTION]';
    notes.push(
      `تنبيه: ${candidates.length} خوادم نشطة مرتبطة بالبروفايل (${profileName}) على الواجهات (${ifaces.join('، ')}) — لم يتم اختيار خادم واحد عشوائياً؛ تغيير html-directory على البروفايل ينطبق على الجميع.${selectionState}`,
    );
  }

  const primaryServer = candidates.length === 1 ? candidates[0] : null;
  const resolvedServerKey = primaryServer ? (primaryServer['name'] ?? '').trim() : '';
  const resolvedClass =
    ownershipByProfile?.[profileName] ??
    (resolvedServerKey ? ownershipByServer?.[resolvedServerKey] : undefined);
  const ownershipUncertain = !isProvenOwnershipClass(resolvedClass);

  return {
    ok: true,
    resolution,
    profile,
    profileId: (profile['.id'] ?? '').trim(),
    profileName,
    htmlDirectory: (profile['html-directory'] ?? 'hotspot').trim() || 'hotspot',
    htmlDirectoryOverride: (profile['html-directory-override'] ?? '').trim(),
    servers: candidates,
    primaryServer,
    serverName: primaryServer ? (primaryServer['name'] ?? '').trim() || null : null,
    serverInterface: primaryServer ? (primaryServer['interface'] ?? '').trim() || null : null,
    serverAmbiguous,
    selectionBasis,
    ownershipNarrowed,
    ownershipUncertain,
    notes,
  };
}

function toCandidate(s: RouterAttributes): { server: string; interface: string; profile: string } {
  return {
    server: (s['name'] ?? s['.id'] ?? '').trim(),
    interface: (s['interface'] ?? '').trim(),
    profile: (s['profile'] ?? '').trim(),
  };
}

/**
 * Staged, honestly-labelled publish verification.
 *
 * The UI must NEVER show a "portal is working" success when the only proven
 * step is "files were uploaded". Every stage is reported independently and a
 * stage that could not be exercised (no field test, no reachable router) is
 * reported as `NOT_TESTED` with a reason — never as a pass.
 */
export type PublishVerificationStageStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface PublishVerificationStage {
  status: PublishVerificationStageStatus;
  detail?: string;
}

export interface HotspotPublishVerification {
  /** Files were written into the staging directory. */
  filesUploaded: PublishVerificationStage;
  /** Every file exists at its full path with the exact byte size sent. */
  filesVerifiedBySize: PublishVerificationStage;
  /** Contents re-read from the router match what was sent (or NOT_SUPPORTED). */
  filesVerifiedByContent: PublishVerificationStage;
  /** Exactly one target profile was resolved and it is bound to a live server. */
  profileBoundToServer: PublishVerificationStage;
  /** `html-directory` switch confirmed by a read-back of BOTH directory fields. */
  htmlDirectorySwitch: PublishVerificationStage;
  /**
   * Read-only network prerequisites (addresses / interfaces / bridge ports /
   * DHCP / DNS / hotspot-address↔interface consistency). Optional for backward
   * compatibility: an older response without this key must read as
   * NOT_TESTED — never as a pass (see `isPortalFullyOperational`).
   */
  networkPreconditions?: PublishVerificationStage;
  /**
   * The login page answered over HTTP from the probing location.
   *
   * IMPORTANT: this stage proves ONLY that `/login.html` can be served. It is
   * NOT proof that an arbitrary unauthenticated HTTP request is intercepted —
   * that is `captiveRedirect`.
   */
  pageServedOverHttp: PublishVerificationStage;
  /**
   * An unauthenticated request to a controlled plain-HTTP URL was intercepted
   * and redirected to the CONFIGURED login portal (right host + login path).
   * An arbitrary 302 is not a pass; a direct 200 is not a pass.
   */
  captiveRedirect?: PublishVerificationStage;
  /**
   * The page reached through the login URL actually renders the expected
   * login form (markers present). A redirect alone never proves this.
   */
  loginPageRendered?: PublishVerificationStage;
  /** A real credential round-trip (CHAP/PAP/voucher) succeeded. */
  authentication: PublishVerificationStage;
}

/**
 * The four honestly-derived publish outcomes the UI is allowed to show.
 * `FULLY_VERIFIED` is reachable only when EVERY stage is proven PASS.
 */
export type PublishOutcome = 'FULLY_VERIFIED' | 'PARTIALLY_VERIFIED' | 'PENDING' | 'FAILED';

const REQUIRED_STAGE_KEYS: (keyof HotspotPublishVerification)[] = [
  'filesUploaded',
  'filesVerifiedBySize',
  'filesVerifiedByContent',
  'profileBoundToServer',
  'htmlDirectorySwitch',
  'networkPreconditions',
  'pageServedOverHttp',
  'captiveRedirect',
  'loginPageRendered',
  'authentication',
];

function stageStatus(v: HotspotPublishVerification, key: keyof HotspotPublishVerification): PublishVerificationStageStatus | undefined {
  const stage = v[key] as PublishVerificationStage | undefined;
  return stage ? stage.status : undefined;
}

/**
 * Derives what the UI may claim from the evidence actually present.
 *
 * - `apiStatus === 'PENDING'` (agent command not executed yet) → PENDING.
 * - No verification object at all → PENDING (no evidence is never success).
 * - Any upload/switch stage FAILED → FAILED.
 * - Every stage PASS → FULLY_VERIFIED.
 * - At least one stage PASS → PARTIALLY_VERIFIED (upload-only ≠ operational).
 * - Nothing proven yet → PENDING.
 */
export function derivePublishOutcome(
  verification: HotspotPublishVerification | null | undefined,
  apiStatus?: string | null,
): PublishOutcome {
  const normalizedStatus = (apiStatus ?? '').toUpperCase();
  if (normalizedStatus === 'PENDING') return 'PENDING';
  if (normalizedStatus === 'FAILED') return 'FAILED';
  if (!verification) return 'PENDING';

  const hardFailureKeys: (keyof HotspotPublishVerification)[] = [
    'filesUploaded',
    'filesVerifiedBySize',
    'filesVerifiedByContent',
    'htmlDirectorySwitch',
  ];
  if (hardFailureKeys.some((k) => stageStatus(verification, k) === 'FAIL')) return 'FAILED';

  if (isPortalFullyOperational(verification)) return 'FULLY_VERIFIED';

  const anyPass = REQUIRED_STAGE_KEYS.some((k) => stageStatus(verification, k) === 'PASS');
  return anyPass ? 'PARTIALLY_VERIFIED' : 'PENDING';
}

/** Arabic label for an outcome — single source of truth for every UI. */
export function publishOutcomeLabel(outcome: PublishOutcome): string {
  switch (outcome) {
    case 'FULLY_VERIFIED':
      return 'تم التحقق الكامل من عمل البوابة';
    case 'PARTIALLY_VERIFIED':
      return 'اكتمل الرفع — لم يُثبت عمل البوابة بعد';
    case 'PENDING':
      return 'النشر لم يُنفَّذ بعد';
    case 'FAILED':
      return 'فشل النشر';
  }
}

export const NOT_TESTED_NO_FIELD_ACCESS =
  'لم يُجرَ اختبار ميداني: لا يوجد اتصال بالراوتر من موقع التنفيذ.';

export function notTestedStage(reason: string = NOT_TESTED_NO_FIELD_ACCESS): PublishVerificationStage {
  return { status: 'NOT_TESTED', detail: reason };
}

/**
 * Verification snapshot for a publish that has NOT touched the router yet
 * (`LOCAL_DEPLOY_REQUIRED`, agent `PENDING`). Nothing is proven, so every
 * stage is NOT_TESTED — the UI must never render this as a working portal.
 */
export function pendingPublishVerification(reason: string): HotspotPublishVerification {
  return {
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
  };
}

/**
 * True only when EVERY stage — including the three independent ones
 * (`networkPreconditions`, `captiveRedirect`, `loginPageRendered`) — is
 * proven PASS. The check is explicit on purpose: an absent optional stage
 * (older response) must count as NOT proven, never as a pass.
 */
export function isPortalFullyOperational(v: HotspotPublishVerification): boolean {
  return REQUIRED_STAGE_KEYS.every((key) => stageStatus(v, key) === 'PASS');
}
