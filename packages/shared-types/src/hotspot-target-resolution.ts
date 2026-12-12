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
 *      instead of silently pretending a single server was targeted.
 */

/** Raw RouterOS `!re` attributes (all values are strings on the wire). */
export type RouterAttributes = Record<string, string | undefined>;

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
}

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
  } = params;

  const requested = requestedProfileName ? requestedProfileName.trim() : '';
  const iface = clientInterface ? clientInterface.trim() : '';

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

  const notes: string[] = [];
  if (requested && resolution === 'requested') {
    notes.push(`تم احترام البروفايل المطلوب صراحةً (${requested}).`);
  }
  if (!requested) {
    notes.push(`تم اكتشاف البروفايل (${profileName}) عبر الخادم النشط المرتبط به.`);
  }

  const serverAmbiguous = candidates.length > 1;
  if (serverAmbiguous) {
    const ifaces = Array.from(new Set(candidates.map((s) => (s['interface'] ?? '').trim() || '(غير محدد)')));
    notes.push(
      `تنبيه: ${candidates.length} خوادم نشطة مرتبطة بالبروفايل (${profileName}) على الواجهات (${ifaces.join('، ')}) — لم يتم اختيار خادم واحد عشوائياً؛ تغيير html-directory على البروفايل ينطبق على الجميع.`,
    );
  }

  const primaryServer = candidates.length === 1 ? candidates[0] : null;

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
  /** The login page answered over HTTP from the probing location. */
  pageServedOverHttp: PublishVerificationStage;
  /** A real credential round-trip (CHAP/PAP/voucher) succeeded. */
  authentication: PublishVerificationStage;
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
    pageServedOverHttp: notTestedStage(reason),
    authentication: notTestedStage(reason),
  };
}

/** True only when EVERY stage is proven — the only state allowed to be called "البوابة تعمل". */
export function isPortalFullyOperational(v: HotspotPublishVerification): boolean {
  return Object.values(v).every((s) => s.status === 'PASS');
}
