// =============================================================================
// SMART LEGACY RECONCILIATION PLAN (single source of truth)
// =============================================================================
// Line-for-line mirrored by
//   apps/mobile/lib/core/services/hotspot_reconciliation.dart
//
// WHAT IT DOES
//   Given (a) a target that the unified resolver already produced, (b) the
//   provenance findings for that target and its candidates, and (c) the
//   directory the publish wants Hotspot to serve from, it decides ONE of:
//
//     REUSE                  nothing needs to change — publish may proceed
//     UPDATE_OWNED           change html-directory (and/or enable a server we
//                            PROVE we own) — publish may proceed
//     CREATE_NEW             only reachable when the caller explicitly asked to
//                            create a brand-new server and none is enabled.
//                            The Portal path NEVER sets allowCreate.
//     REQUIRE_USER_SELECTION a human must choose / approve before anything is
//                            written — publish is STOPPED with a dialog payload
//     BLOCK_UNSAFE           refuse outright — nothing is written
//
// WHAT IT NEVER DOES (hard rules)
//   * never issues /ip/hotspot/remove or /ip/hotspot/profile/remove
//   * never touches interface, profile, address-pool, hotspot-address, dns-name
//     (or anything DHCP/IP/routing/firewall/NAT) — a request to do so is
//     reported as BLOCK_UNSAFE, never executed
//   * never modifies an UNKNOWN-owned resource without an explicit approval
//     that is BOUND to the exact context it was granted for (see
//     HotspotApprovalBinding below): router identity, tenant, device, server,
//     profile and both html-directory values must all still match at write
//     time — any drift cancels the approval instead of reusing it.
//   * never bypasses a failed/incomplete Discovery (resolution not ok)
//   * never picks "the first record"
// =============================================================================

import type { HotspotTargetResolution } from './hotspot-target-resolution';
import {
  isProvenOwnership,
  type HotspotOwnershipClass,
  type HotspotOwnershipFinding,
} from './hotspot-ownership';

export type ReconciliationAction =
  | 'REUSE'
  | 'UPDATE_OWNED'
  | 'CREATE_NEW'
  | 'REQUIRE_USER_SELECTION'
  | 'BLOCK_UNSAFE';

/** Only these two paths may ever be written by the reconciler. */
export type ReconciliationUpdatePath = 'html-directory' | 'disabled';

export interface ReconciliationUpdate {
  path: ReconciliationUpdatePath;
  from: string;
  to: string;
}

export type ReconciliationAuthorization =
  /** The target is provably ours (marker / provisioning record). */
  | 'PROVEN_OWNERSHIP'
  /** A human explicitly approved this exact change in this session. */
  | 'EXPLICIT_APPROVAL'
  /** No authorization — nothing may be written. */
  | 'NONE';

export interface ReconciliationCandidate {
  server: string;
  interface: string;
  profile: string;
  /** Class of the SERVER's ownership (absent evidence reads as UNKNOWN). */
  ownership: HotspotOwnershipClass;
}

export interface ReconciliationForbiddenRequest {
  /** RouterOS path the caller asked for, e.g. `interface` or `profile`. */
  path: string;
  from?: string;
  to?: string;
  /** Why the Portal path refuses it. */
  reason: string;
}

/**
 * The exact context an operator's approval is bound to. The approval is only
 * valid while EVERY field still matches the live state at write time — a
 * single drifted field (different router, tenant, device, server, profile or
 * html-directory value) cancels it and the publish stops again with
 * REQUIRE_USER_SELECTION so the human is asked anew.
 *
 * Clients never invent these values: the server puts the authoritative
 * expected binding into `plan.approvalBinding` of every
 * TARGET_SELECTION_REQUIRED stop, and the client echoes it back unchanged.
 */
export interface HotspotApprovalBinding {
  /** Router identity (connection host) this publish targets. */
  routerIdentity: string;
  /** Tenant of the authenticated session that granted the approval. */
  tenantId: string;
  /** Device (router record) of the authenticated session. */
  deviceId: string;
  /** Stable RouterOS `.id` of the resolved Hotspot Server ('' when none). */
  serverId: string;
  /** Name of the resolved Hotspot Server ('' when ambiguous/none). */
  serverName: string;
  /** Server Profile name the approval was granted for. */
  profileName: string;
  /** Stable RouterOS `.id` of that Server Profile. */
  profileId: string;
  /** `html-directory` value AT THE MOMENT the human approved. */
  currentHtmlDirectory: string;
  /** `html-directory` value the publish wants to write. */
  desiredHtmlDirectory: string;
}

/** Server-side identity of the session performing the publish. */
export interface HotspotPublishContext {
  routerIdentity: string;
  tenantId: string;
  deviceId: string;
}

export interface ReconciliationPlanInput {
  /** Result of resolveHotspotTarget — a failure blocks unconditionally. */
  resolution: HotspotTargetResolution;
  /** Provenance of the RESOLVED profile (drives UPDATE_OWNED vs selection). */
  profileOwnership: HotspotOwnershipFinding | null;
  /** Provenance of each candidate server, keyed by server `name`. */
  serverOwnership?: Record<string, HotspotOwnershipFinding> | null;
  /** Directory the publish wants Hotspot to serve from (staging dir), if any. */
  desiredHtmlDirectory?: string | null;
  /**
   * True when a human already approved the html-directory switch in this
   * session (the Flutter disambiguation dialog / admin confirmation).
   * An approval alone is NEVER enough: it only counts when `approvalBinding`
   * below still matches the live state exactly.
   */
  htmlDirectoryApproved?: boolean;
  /**
   * The context-bound confirmation the human granted (echoed from
   * `plan.approvalBinding`). Missing or drifted ⇒ the approval is void and
   * the plan returns REQUIRE_USER_SELECTION — nothing is written.
   */
  approvalBinding?: HotspotApprovalBinding | null;
  /** Identity of the session performing the publish (the server's own view). */
  publishContext?: HotspotPublishContext | null;
  /**
   * Server name the caller explicitly wants ENABLED (`disabled=no`).
   * Only ever honoured when that server is provably ours.
   */
  enableServerName?: string | null;
  /** Caller explicitly requested creating a new server (Portal: never). */
  allowCreate?: boolean;
  /** Any request to touch a forbidden field — reported, never executed. */
  forbiddenRequests?: ReconciliationForbiddenRequest[];
}

export interface ReconciliationPlan {
  action: ReconciliationAction;
  profileName: string | null;
  serverName: string | null;
  interfaceName: string | null;
  htmlDirectoryFrom: string | null;
  htmlDirectoryTo: string | null;
  updates: ReconciliationUpdate[];
  candidates: ReconciliationCandidate[];
  authorization: ReconciliationAuthorization;
  /** True when a human must choose/approve before anything is written. */
  requiresUserSelection: boolean;
  /**
   * The authoritative binding a client must echo back to approve the
   * html-directory switch on this exact target (present whenever resolution
   * succeeded). Present even on the FIRST refusal — that is what the
   * disambiguation dialog hands to the client.
   */
  approvalBinding?: HotspotApprovalBinding | null;
  /**
   * Set when a submitted approval was refused: 'MISSING' when no binding was
   * sent, otherwise the name of the field that drifted from the approval.
   */
  approvalBindingMismatch?: string | null;
  /** Machine-readable short reason (stable for tests and logs). */
  reason: string;
  /** Arabic, actionable — safe to render verbatim in the disambiguation dialog. */
  message: string;
}

const FORBIDDEN_DEFAULT_REASON =
  'المسار الآمن للنشر لا يغيّر إعدادات الواجهات أو البروفايلات أو DHCP/NAT/الجدول — هذا الطلب مرفوض ولم يُنفَّذ أي أمر.';

function emptyPlan(
  action: ReconciliationAction,
  reason: string,
  message: string,
  overrides: Partial<ReconciliationPlan> = {},
): ReconciliationPlan {
  return {
    action,
    profileName: null,
    serverName: null,
    interfaceName: null,
    htmlDirectoryFrom: null,
    htmlDirectoryTo: null,
    updates: [],
    candidates: [],
    authorization: 'NONE',
    requiresUserSelection: action === 'REQUIRE_USER_SELECTION',
    reason,
    message,
    ...overrides,
  };
}

function candidateOwnership(
  serverName: string,
  profileName: string,
  serverOwnership: Record<string, HotspotOwnershipFinding> | null | undefined,
  profileOwnership: HotspotOwnershipFinding | null,
): HotspotOwnershipClass {
  const fromServer = serverOwnership?.[serverName];
  if (fromServer) return fromServer.classification;
  if (profileOwnership && profileOwnership.name === profileName) {
    return profileOwnership.classification;
  }
  return 'UNKNOWN';
}

function buildCandidates(
  resolution: HotspotTargetResolution,
  input: ReconciliationPlanInput,
): ReconciliationCandidate[] {
  const rows: Array<{ server: string; interface: string; profile: string }> = [];
  if (resolution.ok) {
    for (const s of resolution.servers) {
      rows.push({
        server: (s['name'] ?? s['.id'] ?? '').trim(),
        interface: (s['interface'] ?? '').trim(),
        profile: (s['profile'] ?? '').trim(),
      });
    }
  } else {
    for (const c of resolution.candidates ?? []) {
      rows.push({ server: c.server, interface: c.interface, profile: c.profile });
    }
  }
  return rows.map((r) => ({
    ...r,
    ownership: candidateOwnership(
      r.server,
      r.profile,
      input.serverOwnership,
      input.profileOwnership,
    ),
  }));
}

function hasOwnership(ownership: HotspotOwnershipFinding | null | undefined): boolean {
  return !!ownership && isProvenOwnership(ownership.classification) && ownership.confidence !== 'NONE';
}

function normBinding(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/**
 * The binding the CURRENT live state demands: built from the server's own
 * publish context plus the freshly resolved target. A client approval is
 * valid only if it equals this value field-by-field.
 */
export function buildExpectedApprovalBinding(
  input: ReconciliationPlanInput,
): HotspotApprovalBinding | null {
  if (!input.resolution.ok) return null;
  const target = input.resolution;
  const ctx = input.publishContext;
  return {
    routerIdentity: normBinding(ctx?.routerIdentity),
    tenantId: normBinding(ctx?.tenantId),
    deviceId: normBinding(ctx?.deviceId),
    serverId: normBinding(target.primaryServer?.['.id']),
    serverName: normBinding(target.serverName),
    profileName: normBinding(target.profileName),
    profileId: normBinding(target.profileId),
    currentHtmlDirectory: normBinding(target.htmlDirectory),
    desiredHtmlDirectory: normBinding(input.desiredHtmlDirectory),
  };
}

/**
 * Returns null when the submitted approval matches the live state exactly,
 * 'MISSING' when no binding was submitted at all, otherwise the name of the
 * first field that drifted (router identity compares case-insensitively —
 * hosts are, every other identity is exact).
 */
export function findApprovalBindingMismatch(
  expected: HotspotApprovalBinding | null,
  submitted: HotspotApprovalBinding | null | undefined,
): string | null {
  if (!submitted) return 'MISSING';
  if (!expected) return 'MISSING';
  const fields: Array<keyof HotspotApprovalBinding> = [
    'routerIdentity',
    'tenantId',
    'deviceId',
    'serverId',
    'serverName',
    'profileName',
    'profileId',
    'currentHtmlDirectory',
    'desiredHtmlDirectory',
  ];
  for (const field of fields) {
    const want = normBinding(expected[field]);
    const got = normBinding(submitted[field]);
    const same =
      field === 'routerIdentity' ? want.toLowerCase() === got.toLowerCase() : want === got;
    if (!same) return field;
  }
  return null;
}

/**
 * Builds the reconciliation plan. Pure, total, and fail-closed: any doubt
 * becomes REQUIRE_USER_SELECTION or BLOCK_UNSAFE — never a silent write.
 */
export function planHotspotReconciliation(
  input: ReconciliationPlanInput,
): ReconciliationPlan {
  const { resolution, profileOwnership } = input;
  const candidates = buildCandidates(resolution, input);

  // 0. Forbidden requests always win: they are reported, never executed.
  const forbidden = (input.forbiddenRequests ?? []).filter((f) => f && f.path);
  if (forbidden.length > 0) {
    const first = forbidden[0];
    return emptyPlan(
      'BLOCK_UNSAFE',
      'FORBIDDEN_FIELD_REQUEST',
      `${first.reason || FORBIDDEN_DEFAULT_REASON} (الحقل: ${first.path})`,
      {
        candidates,
        profileName: resolution.ok ? resolution.profileName : null,
        reason: 'FORBIDDEN_FIELD_REQUEST',
        message: `${first.reason || FORBIDDEN_DEFAULT_REASON} (الحقل: ${first.path})`,
      },
    );
  }

  // 1. Discovery/resolution failure is never bypassed.
  if (!resolution.ok) {
    if (resolution.code === 'NO_HOTSPOT_SERVER' && input.allowCreate === true) {
      return emptyPlan(
        'CREATE_NEW',
        'NO_ENABLED_SERVER_AND_CREATION_REQUESTED',
        'لا يوجد خادم هوتسبوت نشط، وطُلب إنشاء خادم جديد صراحةً — الإنشاء يتم عبر مسار التزويد لا عبر النشر.',
        { candidates },
      );
    }
    return emptyPlan('BLOCK_UNSAFE', resolution.code, resolution.message, { candidates });
  }

  const profileName = resolution.profileName;
  const serverName = resolution.serverName;
  const interfaceName = resolution.serverInterface;
  const currentHtmlDirectory = resolution.htmlDirectory;
  const desiredHtmlDirectory = (input.desiredHtmlDirectory ?? '').trim() || null;

  const base: Partial<ReconciliationPlan> = {
    profileName,
    serverName,
    interfaceName,
    htmlDirectoryFrom: currentHtmlDirectory,
    htmlDirectoryTo: desiredHtmlDirectory,
    candidates,
    // The authoritative binding for THIS live state — echoed to the client so
    // its approval can be validated against the exact target it saw.
    approvalBinding: buildExpectedApprovalBinding(input),
  };

  // 2. Defensive: the resolver guarantees a single profile among its servers.
  const distinctProfiles = Array.from(
    new Set(candidates.map((c) => c.profile).filter((p) => p.length > 0)),
  );
  if (distinctProfiles.length > 1) {
    return emptyPlan(
      'BLOCK_UNSAFE',
      'AMBIGUOUS_INPUT_TO_RECONCILER',
      `تعدد البروفايلات (${distinctProfiles.join('، ')}) يصل إلى مخطط التوفيق — توقف آمن دون أي تعديل.`,
      base,
    );
  }

  const ownershipProven = hasOwnership(profileOwnership);

  // 3. Nothing to change -> REUSE. (No write happens, so UNKNOWN is fine here.)
  const needsHtmlSwitch =
    desiredHtmlDirectory !== null && desiredHtmlDirectory !== currentHtmlDirectory;

  // 4. Optional explicit enable of a server we PROVE we own.
  const updates: ReconciliationUpdate[] = [];
  const enableServerName = (input.enableServerName ?? '').trim();
  if (enableServerName) {
    const enableFinding = input.serverOwnership?.[enableServerName] ?? null;
    if (hasOwnership(enableFinding)) {
      updates.push({ path: 'disabled', from: 'yes', to: 'no' });
    } else {
      return emptyPlan(
        'BLOCK_UNSAFE',
        'ENABLE_UNKNOWN_SERVER_REFUSED',
        `لا يمكن تفعيل الخادم (${enableServerName}) تلقائياً: ملكيته غير مثبتة — لم يُغيَّر أي إعداد.`,
        base,
      );
    }
  }

  if (!needsHtmlSwitch) {
    if (updates.length > 0) {
      return emptyPlan('UPDATE_OWNED', 'ENABLE_OWNED_SERVER', 'تفعيل خادم مُثبت ملكيته فقط — لا تغيير آخر.', {
        ...base,
        updates,
        authorization: 'PROVEN_OWNERSHIP',
      });
    }
    return emptyPlan(
      'REUSE',
      'HTML_DIRECTORY_ALREADY_MATCHES',
      `الدليل (${currentHtmlDirectory}) يطابق الهدف بالفعل — لا حاجة لأي تغيير في إعدادات الهوتسبوت، والنشر يكمل بنفس المورد.`,
      base,
    );
  }

  // 5. html-directory must change.
  if (ownershipProven) {
    updates.push({ path: 'html-directory', from: currentHtmlDirectory, to: desiredHtmlDirectory as string });
    return emptyPlan(
      'UPDATE_OWNED',
      'HTML_DIRECTORY_UPDATE_ON_PROVEN_RESOURCE',
      `تحديث html-directory من (${currentHtmlDirectory}) إلى (${desiredHtmlDirectory}) على بروفايل مُثبت ملكيته فقط.`,
      { ...base, updates, authorization: 'PROVEN_OWNERSHIP' },
    );
  }

  if (input.htmlDirectoryApproved === true) {
    // The approval is only honoured when it is bound to THIS context: same
    // router, tenant, device, server, profile and both html-directory values.
    // Any drift (or a missing binding) cancels it — the human is asked again
    // instead of the old consent being silently reused.
    const expectedBinding = base.approvalBinding ?? null;
    const mismatch = findApprovalBindingMismatch(expectedBinding, input.approvalBinding);
    if (mismatch === null) {
      updates.push({ path: 'html-directory', from: currentHtmlDirectory, to: desiredHtmlDirectory as string });
      return emptyPlan(
        'UPDATE_OWNED',
        'HTML_DIRECTORY_UPDATE_ON_APPROVED_RESOURCE',
        `تحديث html-directory من (${currentHtmlDirectory}) إلى (${desiredHtmlDirectory}) بعد موافقة صريحة من المستخدم على هذا التغيير تحديداً.`,
        { ...base, updates, authorization: 'EXPLICIT_APPROVAL' },
      );
    }

    const mismatchLabel =
      mismatch === 'MISSING'
        ? 'الموافقة المرسلة لا تحمل ربطاً بالسياق (هوية الراوتر والجهاز والخادم والبروفايل وقيمة الدليل)'
        : `الموافقة المرسلة كانت لهدف آخر — الحقل (${mismatch}) تغيّر عن قيمة الموافقة`;
    return emptyPlan(
      'REQUIRE_USER_SELECTION',
      mismatch === 'MISSING' ? 'APPROVAL_BINDING_MISSING' : 'APPROVAL_BINDING_MISMATCH',
      `${mismatchLabel} — أُلغيت الموافقة ولم يتغيّر أي إعداد. أعد النشر ليُعرض تأكيد جديد على القيم الحالية.`,
      {
        ...base,
        authorization: 'NONE',
        requiresUserSelection: true,
        approvalBindingMismatch: mismatch,
      },
    );
  }

  // 6. Unknown ownership + a real change is required -> a human must decide.
  return emptyPlan(
    'REQUIRE_USER_SELECTION',
    'UNKNOWN_OWNERSHIP_HTML_DIRECTORY_CHANGE',
    `البروفايل (${profileName}) ملكيته غير مثبتة، وتغيير html-directory من (${currentHtmlDirectory}) إلى (${desiredHtmlDirectory}) تعديل على مورد غير مؤكد — لم يتغيّر أي إعداد. اختر "استخدام المقترح" للمتابعة أو ألغِ العملية.`,
    { ...base, authorization: 'NONE', requiresUserSelection: true },
  );
}

/**
 * Convenience guard used by all three publish paths right before writing.
 * A plan that is not REUSE / UPDATE_OWNED must stop the publish.
 */
export function reconciliationAllowsPublish(plan: ReconciliationPlan): boolean {
  return plan.action === 'REUSE' || plan.action === 'UPDATE_OWNED' || plan.action === 'CREATE_NEW';
}
