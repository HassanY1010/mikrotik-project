// =============================================================================
// HOTSPOT RESOURCE OWNERSHIP / PROVENANCE (single source of truth)
// =============================================================================
// Consumed by the API (portal.service), the LAN Agent (routeros-worker) and —
// line-for-line mirrored by — the Flutter app
// (apps/mobile/lib/core/services/hotspot_ownership.dart).
//
// WHY THIS EXISTS
//   The Portal publish path must never modify a Hotspot resource it cannot
//   PROVE it owns, and it must never infer ownership from names. A legacy
//   router may carry a server called "Mikrotik" or a profile called
//   "hsp-sudafi" that was created by a human years ago — a name that merely
//   resembles one of our provisioning defaults is NOT evidence.
//
// NON-NEGOTIABLE RULES ENCODED HERE
//   1. Name / prefix / default-name similarity is NEVER evidence. There is
//      deliberately no name-based branch in classifyHotspotOwnership().
//   2. Evidence is one of: a RouterOS `comment` marker written by US, or a
//      persisted provisioning record (configuration / operation / command log)
//      that is bound to the same tenant + device.
//   3. If the tenant/device/router identity binding cannot be proven, the
//      classification collapses to UNKNOWN. Evidence is never trusted across
//      an identity boundary.
//   4. Classification is a rich finding (evidence + class + confidence +
//      Arabic reason), never a bare boolean — callers must be able to explain
//      to a human WHY a resource is (or is not) considered ours.
//   5. Legacy/unknown resources are never retro-marked. We only ever WRITE
//      markers on resources we create ourselves (see SUDAFI_OWNERSHIP_MARKERS).
// =============================================================================

import type { RouterAttributes } from './hotspot-target-resolution';

/** Ownership classes, strongest first. */
export type HotspotOwnershipClass =
  /** Written by us WITH a marker comment, or equivalently strong proof. */
  | 'APP_CANONICAL'
  /** Bound to a persisted ProvisioningConfiguration of this tenant + device. */
  | 'APP_CONFIGURED'
  /** Bound to a persisted ProvisioningOperation / ProvisioningCommandLog. */
  | 'APP_LOGGED'
  /** No admissible proof. MUST NOT be modified automatically. */
  | 'UNKNOWN';

/** Which RouterOS resource the finding is about. */
export type HotspotOwnershipResource =
  | 'HOTSPOT_SERVER'
  | 'HOTSPOT_SERVER_PROFILE'
  | 'HOTSPOT_USER_PROFILE';

export type HotspotOwnershipConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';

/**
 * Markers WE write on resources we create. They contain no secret material.
 * They are applied at creation time only — never retro-fitted onto a legacy
 * resource, because a retro-fitted marker would manufacture proof.
 */
export const SUDAFI_OWNERSHIP_MARKERS: Record<HotspotOwnershipResource, string> = {
  HOTSPOT_SERVER: 'SudaFi-Managed',
  HOTSPOT_SERVER_PROFILE: 'SudaFi-Profile',
  HOTSPOT_USER_PROFILE: 'SudaFi-UserProfile',
};

/** Accepted on any resource (generic marker used by older creation paths). */
export const SUDAFI_GENERIC_OWNERSHIP_MARKER = 'SudaFi-Managed';

export type HotspotOwnershipEvidenceSource =
  /** `comment` field read from the router in THIS request. */
  | 'ROUTER_COMMENT'
  /** provisioning_configurations.hotspotConfig (persisted, tenant+device scoped). */
  | 'PROVISIONING_CONFIGURATION'
  /** provisioning_operations.configSnapshot (persisted, tenant+device scoped). */
  | 'PROVISIONING_OPERATION'
  /** provisioning_command_logs.commandMasked (persisted, tenant+device scoped). */
  | 'PROVISIONING_COMMAND_LOG';

export interface HotspotOwnershipEvidence {
  source: HotspotOwnershipEvidenceSource;
  /** RouterOS `.id`, DB row id, or `tenantId:deviceId` scope key. */
  reference: string;
  /** Short, human-readable, secret-free description of what was observed. */
  detail: string;
  /** ISO-8601 timestamp when the evidence was observed/recorded, if known. */
  observedAt?: string;
}

/**
 * Identity binding that MUST hold before any evidence is admitted.
 * All three flags are computed by the caller; the classifier only trusts
 * evidence when every flag is true.
 */
export interface HotspotOwnershipIdentity {
  /** The evidence rows were queried filtered by this exact tenant. */
  tenantOk: boolean;
  /** The evidence rows were queried filtered by this exact device. */
  deviceOk: boolean;
  /**
   * The RouterOS reads were performed over the connection established for
   * this device in THIS request (not a cached/foreign snapshot).
   */
  routerIdentityOk: boolean;
}

export interface HotspotOwnershipInput {
  resource: HotspotOwnershipResource;
  /** Exact RouterOS `name` of the resource. Used ONLY as a lookup key. */
  name: string;
  /** `comment` read from the router, if the resource carries one. */
  comment?: string | null;
  /** Persisted records that mention this exact resource name. */
  evidence?: HotspotOwnershipEvidence[];
  identity: HotspotOwnershipIdentity;
}

export interface HotspotOwnershipFinding {
  resource: HotspotOwnershipResource;
  name: string;
  classification: HotspotOwnershipClass;
  confidence: HotspotOwnershipConfidence;
  evidence: HotspotOwnershipEvidence[];
  /** Arabic, actionable, states explicitly why the class was chosen. */
  reason: string;
}

const IDENTITY_FAILURE_REASON =
  'تعذر إثبات هوية الراوتر/الجهاز/المستأجر لهذه القراءة، لذا تُعامَل الممتلكية على أنها غير معروفة (لا تعديل تلقائي).';

const UNKNOWN_REASON =
  'لا يوجد دليل مقبول على أن هذا الإنشاء تمت إجراؤه عبر التطبيق (لا تعليق مُدار ولا سجل تزويد مطابق) — الممتلكية غير معروفة ويُمنع أي تعديل تلقائي.';

function isManagedComment(resource: HotspotOwnershipResource, comment: string | null | undefined): boolean {
  const raw = (comment ?? '').trim();
  if (!raw) return false;
  const specific = SUDAFI_OWNERSHIP_MARKERS[resource];
  return raw === specific || raw === SUDAFI_GENERIC_OWNERSHIP_MARKER;
}

/** True when a class allows an automatic (non-user-approved) modification. */
export function isProvenOwnership(classification: HotspotOwnershipClass): boolean {
  return (
    classification === 'APP_CANONICAL' ||
    classification === 'APP_CONFIGURED' ||
    classification === 'APP_LOGGED'
  );
}

/**
 * Classifies a single Hotspot resource from admissible evidence.
 *
 * Pure and total: it never throws, never reads the network, and never invents
 * evidence. Ordering (strongest first):
 *   identity binding  ->  RouterOS comment marker  ->  provisioning configuration
 *   ->  provisioning operation / command log  ->  UNKNOWN
 */
export function classifyHotspotOwnership(input: HotspotOwnershipInput): HotspotOwnershipFinding {
  const { resource, name, comment, identity } = input;
  const evidence = (input.evidence ?? []).filter(
    (e) => e && typeof e.source === 'string' && typeof e.reference === 'string',
  );

  const base = { resource, name };

  // Rule: no identity, no trust — regardless of how tempting the evidence is.
  if (!identity || !identity.tenantOk || !identity.deviceOk || !identity.routerIdentityOk) {
    return {
      ...base,
      classification: 'UNKNOWN',
      confidence: 'NONE',
      evidence: [],
      reason: IDENTITY_FAILURE_REASON,
    };
  }

  // Rule: a marker comment WE wrote is the strongest proof.
  if (isManagedComment(resource, comment)) {
    return {
      ...base,
      classification: 'APP_CANONICAL',
      confidence: 'HIGH',
      evidence: [
        {
          source: 'ROUTER_COMMENT',
          reference: `comment:${name}`,
          detail: `تعليق الإدارة (${SUDAFI_OWNERSHIP_MARKERS[resource]}) موجود على المورد في الراوتر.`,
        },
        ...evidence,
      ],
      reason: `المورد يحمل تعليق الإدارة (${SUDAFI_OWNERSHIP_MARKERS[resource]}) الذي يكتبه التطبيق عند الإنشاء فقط — ملكية مثبتة.`,
    };
  }

  const configuration = evidence.filter((e) => e.source === 'PROVISIONING_CONFIGURATION');
  if (configuration.length > 0) {
    return {
      ...base,
      classification: 'APP_CONFIGURED',
      confidence: 'HIGH',
      evidence: configuration,
      reason: `مطابق مع إعداد تزويد محفوظ (${configuration[0].reference}) لهذا الجهاز والمستأجر — ملكية مثبتة عبر سجل التطبيق لا عبر الاسم.`,
    };
  }

  const logged = evidence.filter(
    (e) => e.source === 'PROVISIONING_OPERATION' || e.source === 'PROVISIONING_COMMAND_LOG',
  );
  if (logged.length > 0) {
    return {
      ...base,
      classification: 'APP_LOGGED',
      confidence: 'MEDIUM',
      evidence: logged,
      reason: `مذكور في سجل تنفيذ تزويد محفوظ (${logged[0].reference}) لهذا الجهاز والمستأجر — ملكية مثبتة عبر سجل التطبيق.`,
    };
  }

  return {
    ...base,
    classification: 'UNKNOWN',
    confidence: 'NONE',
    evidence: [],
    reason: UNKNOWN_REASON,
  };
}

/**
 * Merges findings about the SAME resource keeping the strongest class.
 * Used when several evidence sources are collected independently.
 */
export function mergeHotspotOwnership(
  findings: HotspotOwnershipFinding[],
): HotspotOwnershipFinding[] {
  const rank: Record<HotspotOwnershipClass, number> = {
    APP_CANONICAL: 3,
    APP_CONFIGURED: 2,
    APP_LOGGED: 1,
    UNKNOWN: 0,
  };

  const byKey = new Map<string, HotspotOwnershipFinding>();
  for (const finding of findings) {
    if (!finding) continue;
    const key = `${finding.resource} ${finding.name}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...finding, evidence: [...(finding.evidence ?? [])] });
      continue;
    }
    if (rank[finding.classification] > rank[existing.classification]) {
      byKey.set(key, { ...finding, evidence: [...(finding.evidence ?? [])] });
    } else if (finding.classification === existing.classification) {
      existing.evidence = [...existing.evidence, ...(finding.evidence ?? [])];
    }
  }
  return Array.from(byKey.values());
}

/**
 * Convenience: builds a name -> classification map for the resolver, which only
 * needs the class (evidence stays with the finding for the UI/dialog).
 * Resources without a finding are simply absent — absent means UNKNOWN.
 */
export function ownershipClassMap(
  findings: HotspotOwnershipFinding[],
  resource?: HotspotOwnershipResource,
): Record<string, HotspotOwnershipClass> {
  const out: Record<string, HotspotOwnershipClass> = {};
  for (const f of findings) {
    if (!f) continue;
    if (resource && f.resource !== resource) continue;
    out[f.name] = f.classification;
  }
  return out;
}

export interface HotspotOwnershipMaps {
  byServer: Record<string, HotspotOwnershipClass>;
  byProfile: Record<string, HotspotOwnershipClass>;
  findings: HotspotOwnershipFinding[];
}

/**
 * Classifies every Hotspot row read from the router, merging router `comment`
 * markers (strongest, admissible on their own) with any persisted evidence
 * keyed `${resource} ${name}`.
 *
 * Shared by the API, the Agent and (mirrored) Flutter so that all three apply
 * the exact same provenance rules. `evidence` may be null/empty — that is the
 * normal case for the LAN Agent and for Flutter, which have no database.
 */
export function classifyRouterRows(params: {
  tenantId: string;
  deviceId: string;
  routerIdentityOk: boolean;
  servers: RouterAttributes[];
  profiles: RouterAttributes[];
  evidence?: Map<string, HotspotOwnershipEvidence[]> | null;
}): HotspotOwnershipMaps {
  const { tenantId, deviceId, routerIdentityOk, servers, profiles } = params;
  const evidence = params.evidence ?? null;

  const identity = {
    tenantOk: Boolean(tenantId),
    deviceOk: Boolean(deviceId),
    routerIdentityOk: Boolean(routerIdentityOk),
  };

  const findings: HotspotOwnershipFinding[] = [];

  for (const server of servers ?? []) {
    const name = (server['name'] ?? '').trim();
    if (!name) continue;
    findings.push(
      classifyHotspotOwnership({
        resource: 'HOTSPOT_SERVER',
        name,
        comment: server['comment'],
        evidence: evidence?.get(`HOTSPOT_SERVER ${name}`) ?? [],
        identity,
      }),
    );
  }

  for (const profile of profiles ?? []) {
    const name = (profile['name'] ?? '').trim();
    if (!name) continue;
    findings.push(
      classifyHotspotOwnership({
        resource: 'HOTSPOT_SERVER_PROFILE',
        name,
        comment: profile['comment'],
        evidence: evidence?.get(`HOTSPOT_SERVER_PROFILE ${name}`) ?? [],
        identity,
      }),
    );
  }

  const merged = mergeHotspotOwnership(findings);
  return {
    byServer: ownershipClassMap(merged, 'HOTSPOT_SERVER'),
    byProfile: ownershipClassMap(merged, 'HOTSPOT_SERVER_PROFILE'),
    findings: merged,
  };
}
