// =============================================================================
// Canonical Profile Contract — single source of truth for every profile type
// =============================================================================
// Three RouterOS collections are modelled by ONE contract:
//   /ip/hotspot/user/profile   -> ProfileType.HOTSPOT_USER_PROFILE
//   /ip/hotspot/profile        -> ProfileType.HOTSPOT_SERVER_PROFILE
//   /ppp/profile               -> ProfileType.PPP_PROFILE
//
// Design rules enforced here (see ROOT_CAUSE_INVESTIGATION report section 3, 9):
//   1. A profile's identity ALWAYS includes tenantId + deviceId + profileType.
//      Name alone is never a global key.
//   2. RouterOS-origin technical attributes are strictly separated from
//      SudaFi business metadata (price, display name, description, ...).
//   3. An attribute the router did not return stays `absent`. It is never
//      silently rewritten to false / true / 1 / ''.
//   4. A read outcome is explicit: COMPLETE, EMPTY, PARTIAL, FAILED, NOT_READ.
//      A failure is NEVER representable as a successful empty list.
//   5. Every displayed value carries provenance (where it came from).
// =============================================================================

// ---------------------------------------------------------------------------
// 1. Profile identity
// ---------------------------------------------------------------------------

/** The three RouterOS collections modelled by this contract. */
export enum ProfileType {
  /** `/ip/hotspot/user/profile` — Hotspot user profile (rate limit, validity). */
  HOTSPOT_USER_PROFILE = 'HOTSPOT_USER_PROFILE',
  /** `/ip/hotspot/profile` — Hotspot server profile (html-directory, login-by). */
  HOTSPOT_SERVER_PROFILE = 'HOTSPOT_SERVER_PROFILE',
  /** `/ppp/profile` — PPP/PPPoE profile (only-one, local/remote address). */
  PPP_PROFILE = 'PPP_PROFILE',
}

export const PROFILE_TYPES: readonly ProfileType[] = [
  ProfileType.HOTSPOT_USER_PROFILE,
  ProfileType.HOTSPOT_SERVER_PROFILE,
  ProfileType.PPP_PROFILE,
];

/** RouterOS collection path for each profile type (used for logging/provenance). */
export const PROFILE_TYPE_ROUTEROS_PATH: Readonly<Record<ProfileType, string>> = {
  [ProfileType.HOTSPOT_USER_PROFILE]: '/ip/hotspot/user/profile',
  [ProfileType.HOTSPOT_SERVER_PROFILE]: '/ip/hotspot/profile',
  [ProfileType.PPP_PROFILE]: '/ppp/profile',
};

/**
 * RouterOS stores profiles per router. The SAME name on two routers is TWO
 * different profiles — so identity is always (tenant, device, type, name).
 */
export interface ProfileIdentity {
  tenantId: string;
  deviceId: string;
  profileType: ProfileType;
  /** Profile name, scoped to `deviceId`. Never a global key on its own. */
  name: string;
  /** RouterOS `.id` (e.g. `*1`) when the read returned it. */
  routerResourceId?: string | null;
}

/**
 * Stable string form of an identity — safe to use as a map/cache key.
 * JSON encoding guarantees the parts cannot bleed into each other, so two
 * different identities can never produce the same key.
 */
export function profileIdentityKey(identity: ProfileIdentity): string {
  return JSON.stringify([
    identity.tenantId,
    identity.deviceId,
    identity.profileType,
    identity.name,
  ]);
}

/** True when two identities point at the same physical router object. */
export function isSameProfile(a: ProfileIdentity, b: ProfileIdentity): boolean {
  return profileIdentityKey(a) === profileIdentityKey(b);
}

// ---------------------------------------------------------------------------
// 2. Field values — raw vs absent vs derived
// ---------------------------------------------------------------------------

/**
 * A single typed attribute as read from RouterOS.
 *
 * `absent` means "the router did not return this attribute". RouterOS omits
 * attributes that hold their default value, so `absent` is NOT the same as
 * `false`, `0`, `1` or `''`. Consumers that need an effective value must call
 * `effectiveValue()` with an explicitly documented RouterOS-version default.
 */
export type FieldValue<T> =
  | { readonly state: 'value'; readonly value: T }
  /** Attribute omitted by RouterOS (typically: holds the default). */
  | { readonly state: 'absent' }
  /** Attribute is not supported by this RouterOS version / transport. */
  | { readonly state: 'unsupported' }
  /** The read failed for this attribute — value unknown, not "empty". */
  | { readonly state: 'unreadable' }
  /** RouterOS returned an explicit empty value (attribute present, cleared). */
  | { readonly state: 'cleared' };

export const ABSENT: FieldValue<never> = { state: 'absent' };
export const UNSUPPORTED: FieldValue<never> = { state: 'unsupported' };
export const UNREADABLE: FieldValue<never> = { state: 'unreadable' };

/** Attribute present with a usable value. */
export function fieldValue<T>(value: T): FieldValue<T> {
  return { state: 'value', value };
}

/** Attribute present but explicitly cleared by RouterOS. */
export function clearedField<T>(): FieldValue<T> {
  return { state: 'cleared' };
}

export function isFieldValue<T>(
  field: FieldValue<T>,
): field is { readonly state: 'value'; readonly value: T } {
  return field.state === 'value';
}

/**
 * The raw value, or `null` when the router did not provide one.
 * Never invents a substitute.
 */
export function rawValueOrNull<T>(field: FieldValue<T>): T | null {
  return field.state === 'value' ? field.value : null;
}

// ---------------------------------------------------------------------------
// 3. Read outcomes — a failure is never an empty success
// ---------------------------------------------------------------------------

/** Outcome of reading one RouterOS collection. */
export enum ReadCompleteness {
  /** Read finished, no transport/protocol error, rows returned. */
  COMPLETE = 'COMPLETE',
  /** Read finished successfully and the collection is genuinely empty. */
  EMPTY = 'EMPTY',
  /** Read started but returned fewer rows than required to be trusted. */
  PARTIAL = 'PARTIAL',
  /** The read failed (trap, timeout, auth, malformed reply). */
  FAILED = 'FAILED',
  /** The read was never attempted. */
  NOT_READ = 'NOT_READ',
}

/** Readings for which deleting local rows is forbidden. */
const NON_AUTHORITATIVE: ReadonlySet<ReadCompleteness> = new Set([
  ReadCompleteness.PARTIAL,
  ReadCompleteness.FAILED,
  ReadCompleteness.NOT_READ,
]);

/**
 * A read may only authorise deletion of local rows when it is COMPLETE or
 * EMPTY. PARTIAL / FAILED / NOT_READ must never delete anything.
 */
export function readAuthorisesDeletion(completeness: ReadCompleteness): boolean {
  return !NON_AUTHORITATIVE.has(completeness);
}

/** Presence of a single object within a router collection. */
export enum ProfilePresence {
  /** Seen in an authoritative (COMPLETE/EMPTY) read. */
  CONFIRMED_PRESENT = 'CONFIRMED_PRESENT',
  /** Absent from an authoritative read — safe to prune. */
  CONFIRMED_ABSENT = 'CONFIRMED_ABSENT',
  /** No read was attempted. */
  NOT_READ = 'NOT_READ',
  /** The read failed; absence is unknown. */
  READ_FAILED = 'READ_FAILED',
  /** Insufficient information. */
  UNKNOWN = 'UNKNOWN',
}

/**
 * Derive presence for an object that was NOT seen in a read.
 * Only an authoritative read may produce CONFIRMED_ABSENT.
 */
export function presenceWhenMissing(completeness: ReadCompleteness): ProfilePresence {
  switch (completeness) {
    case ReadCompleteness.COMPLETE:
    case ReadCompleteness.EMPTY:
      return ProfilePresence.CONFIRMED_ABSENT;
    case ReadCompleteness.FAILED:
      return ProfilePresence.READ_FAILED;
    case ReadCompleteness.NOT_READ:
      return ProfilePresence.NOT_READ;
    default:
      return ProfilePresence.UNKNOWN;
  }
}

/** Result envelope for any RouterOS collection read. */
export interface RouterosReadResult<T> {
  profileType: ProfileType;
  deviceId: string;
  completeness: ReadCompleteness;
  rows: T[];
  /** Attributes seen but not mapped into typed fields (kept, never dropped silently). */
  unmappedAttributes: string[];
  /** Rows rejected during parsing, with the reason (e.g. empty name). */
  rejectedRows: Array<{ index: number; reason: string; raw?: Record<string, string> }>;
  /** RouterOS `!trap` / `!fatal` messages when completeness === FAILED. */
  errors: string[];
  /** RouterOS version reported for this read, when known. */
  routerosVersion?: string;
  readAt: string;
}

/** Build a FAILED read result — never an empty success. */
export function failedRead<T>(
  profileType: ProfileType,
  deviceId: string,
  errors: string[],
  extra: Partial<RouterosReadResult<T>> = {},
): RouterosReadResult<T> {
  return {
    profileType,
    deviceId,
    completeness: ReadCompleteness.FAILED,
    rows: [],
    unmappedAttributes: [],
    rejectedRows: [],
    errors,
    readAt: new Date().toISOString(),
    ...extra,
  };
}

/** Classify a finished read into COMPLETE / EMPTY / FAILED. */
export function classifyRead<T>(
  profileType: ProfileType,
  deviceId: string,
  rows: T[],
  errors: string[],
  extra: Partial<RouterosReadResult<T>> = {},
): RouterosReadResult<T> {
  const completeness =
    errors.length > 0 ? ReadCompleteness.FAILED : rows.length > 0 ? ReadCompleteness.COMPLETE : ReadCompleteness.EMPTY;
  return {
    profileType,
    deviceId,
    completeness,
    rows: errors.length > 0 ? [] : rows,
    unmappedAttributes: [],
    rejectedRows: [],
    errors,
    readAt: new Date().toISOString(),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 4. Provenance — where did this value come from?
// ---------------------------------------------------------------------------

export enum ProfileValueOrigin {
  /** Returned by RouterOS for this exact device. */
  ROUTEROS = 'ROUTEROS',
  /** Stored/maintained by SudaFi (price, display name, description, ...). */
  SUDAFI = 'SUDAFI',
  /** Calculated from other values (e.g. dataLimitGb from bytes). */
  COMPUTED = 'COMPUTED',
  /** Derived by the client for display only. */
  DERIVED = 'DERIVED',
}

/** Provenance attached to every value the system exposes. */
export interface ValueProvenance {
  origin: ProfileValueOrigin;
  /** RouterOS attribute name this value was read from (origin ROUTEROS). */
  routerosAttribute?: string;
  /** RouterOS version used when origin === COMPUTED. */
  routerosVersion?: string;
  /** ISO timestamp of the last reliable read that produced this value. */
  lastReliableReadAt?: string;
  /** Free-text note (e.g. why a value is computed). */
  note?: string;
}

// ---------------------------------------------------------------------------
// 5. SudaFi business metadata — kept strictly apart from RouterOS data
// ---------------------------------------------------------------------------

/**
 * Commercial/operational data owned by SudaFi. None of it exists on RouterOS,
 * and it must never be presented as a router-returned property.
 */
export interface ProfileBusinessMetadata {
  /** Selling price. `null`/undefined means "not set" — never a fabricated number. */
  price?: number | null;
  /** Commercial display name shown to end users. */
  displayName?: string | null;
  /** Package description / marketing copy. */
  description?: string | null;
  /** Free-form category or tag. */
  category?: string | null;
  /** Arbitrary SudaFi-only settings. */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 6. Lifecycle — imported vs created vs verified
// ---------------------------------------------------------------------------

/**
 * Where a profile row came from and how far its router write has been proven.
 * "Accepted by the router" and "verified on the router" are different states.
 */
export enum ProfileVerificationState {
  /** Read from RouterOS by reconciliation/import. */
  IMPORTED_FROM_ROUTEROS = 'IMPORTED_FROM_ROUTEROS',
  /** Created through SudaFi and read back from the router successfully. */
  CREATED_BY_SUDAFI = 'CREATED_BY_SUDAFI',
  /** An update was requested but not yet dispatched. */
  UPDATE_REQUESTED = 'UPDATE_REQUESTED',
  /** Command accepted by the router, read-back NOT yet proven. */
  COMMAND_ACCEPTED_UNVERIFIED = 'COMMAND_ACCEPTED_UNVERIFIED',
  /** A follow-up read proved the router holds the expected values. */
  VERIFIED_ON_ROUTEROS = 'VERIFIED_ON_ROUTEROS',
  /** The router rejected the command / verification failed. */
  FAILED = 'FAILED',
  /** Confirmed absent from the router after an authoritative read. */
  DELETED_ON_ROUTEROS = 'DELETED_ON_ROUTEROS',
  /** Local state is ahead/behind the router and awaits reconciliation. */
  PENDING_RECONCILIATION = 'PENDING_RECONCILIATION',
}

/** True only when a read-back actually proved the router state. */
export function isRouterProven(state: ProfileVerificationState): boolean {
  return (
    state === ProfileVerificationState.VERIFIED_ON_ROUTEROS ||
    state === ProfileVerificationState.IMPORTED_FROM_ROUTEROS ||
    state === ProfileVerificationState.CREATED_BY_SUDAFI
  );
}

// ---------------------------------------------------------------------------
// 7. Synchronisation status
// ---------------------------------------------------------------------------

export enum ProfileSyncState {
  /** Last read was authoritative and adopted. */
  SYNCED = 'SYNCED',
  /** A sync is currently running for this device+type. */
  SYNCING = 'SYNCING',
  /** Local copy older than the last known router change. */
  STALE = 'STALE',
  /** Last sync attempt failed (read was not authoritative). */
  ERROR = 'ERROR',
  /** Local business edits not yet written to the router. */
  PENDING = 'PENDING',
  /** Concurrent writers disagree. */
  CONFLICT = 'CONFLICT',
  /** Nothing has ever been synced. */
  NEVER_SYNCED = 'NEVER_SYNCED',
}

export enum DataFreshness {
  FRESH = 'FRESH',
  STALE = 'STALE',
  UNKNOWN = 'UNKNOWN',
}

/** Status object exposed by the API so clients never present stale data as fresh. */
export interface ProfileSyncStatus {
  tenantId: string;
  deviceId: string;
  profileType: ProfileType;
  state: ProfileSyncState;
  /** ISO time of the last sync whose read was COMPLETE or EMPTY. */
  lastSuccessfulSyncAt?: string | null;
  /** ISO time of the last attempt regardless of outcome. */
  lastAttemptAt?: string | null;
  lastReadCompleteness?: ReadCompleteness | null;
  lastError?: string | null;
  /** Rows present locally but not confirmed by the last authoritative read. */
  hasUnadoptedChanges: boolean;
  freshness: DataFreshness;
  /** Generation/sequence of the last adopted snapshot (stale-write guard). */
  generation: number;
}

// ---------------------------------------------------------------------------
// 8. Read DTOs — one per role, no cross-contamination
// ---------------------------------------------------------------------------

/**
 * RouterOS READ DTO: exactly what the router returned, nothing invented.
 * Optional fields are absent when the router did not send them.
 */
export interface RouterosHotspotUserProfileRead {
  name: string;
  id?: string;
  rateLimit?: string;
  sessionTimeout?: string;
  idleTimeout?: string;
  keepaliveTimeout?: string;
  sharedUsers?: number;
  addressPool?: string;
  comment?: string;
  /** Every attribute returned but not modelled above — preserved verbatim. */
  extra?: Record<string, string>;
}

export interface RouterosHotspotServerProfileRead {
  name: string;
  id?: string;
  htmlDirectory?: string;
  htmlDirectoryOverride?: string;
  loginBy?: string;
  loginPassword?: string;
  loginUsername?: string;
  comment?: string;
  extra?: Record<string, string>;
}

export interface RouterosPppProfileRead {
  name: string;
  id?: string;
  rateLimit?: string;
  localAddress?: string;
  remoteAddress?: string;
  dnsServers?: string;
  /** `only-one` — absent stays undefined; never coerced to false. */
  onlyOne?: boolean;
  comment?: string;
  extra?: Record<string, string>;
}

export type RouterosProfileRead =
  | RouterosHotspotUserProfileRead
  | RouterosHotspotServerProfileRead
  | RouterosPppProfileRead;

/**
 * API RESPONSE DTO: identity + provenance-tagged fields + business metadata.
 * `routeros` carries only what was actually read; `business` carries SudaFi
 * data; `provenance` says where each came from.
 */
export interface ApiProfileDto {
  identity: ProfileIdentity;
  /** Effective RouterOS technical attributes (only those actually present). */
  routeros: Record<string, FieldValue<unknown>>;
  /** SudaFi-owned commercial data — never presented as router data. */
  business: ProfileBusinessMetadata;
  /** Provenance per logical field name. */
  provenance: Record<string, ValueProvenance>;
  verification: ProfileVerificationState;
  sync: ProfileSyncStatus;
  /** Completeness of the read that produced `routeros`. */
  readCompleteness: ReadCompleteness;
  /** ISO time of the read that produced `routeros`. */
  readAt?: string;
  /** RouterOS version for this device at read time. */
  routerosVersion?: string;
}

/** Snapshot DTO persisted/returned by sync endpoints. */
export interface ProfileSyncSnapshot {
  tenantId: string;
  deviceId: string;
  profileType: ProfileType;
  completeness: ReadCompleteness;
  generation: number;
  capturedAt: string;
  /** Identity keys present in the snapshot. */
  presentKeys: string[];
  routerosVersion?: string;
}

// ---------------------------------------------------------------------------
// 9. Shared RouterOS attribute mapping (Binary API + REST must agree)
// ---------------------------------------------------------------------------

/** RouterOS attribute name -> canonical camelCase field, per profile type. */
export const HOTSPOT_USER_PROFILE_ATTRS: Readonly<Record<string, string>> = {
  'rate-limit': 'rateLimit',
  'session-timeout': 'sessionTimeout',
  'idle-timeout': 'idleTimeout',
  'keepalive-timeout': 'keepaliveTimeout',
  'shared-users': 'sharedUsers',
  'address-pool': 'addressPool',
  'add-mac-cookie': 'addMacCookie',
  'mac-cookie-timeout': 'macCookieTimeout',
  'on-login': 'onLogin',
  comment: 'comment',
};

export const HOTSPOT_SERVER_PROFILE_ATTRS: Readonly<Record<string, string>> = {
  'html-directory': 'htmlDirectory',
  'html-directory-override': 'htmlDirectoryOverride',
  'login-by': 'loginBy',
  'login-password': 'loginPassword',
  'login-username': 'loginUsername',
  comment: 'comment',
};

export const PPP_PROFILE_ATTRS: Readonly<Record<string, string>> = {
  'rate-limit': 'rateLimit',
  'local-address': 'localAddress',
  'remote-address': 'remoteAddress',
  'dns-server': 'dnsServers',
  'only-one': 'onlyOne',
  comment: 'comment',
};

export const PROFILE_ATTR_MAP: Readonly<Record<ProfileType, Readonly<Record<string, string>>>> = {
  [ProfileType.HOTSPOT_USER_PROFILE]: HOTSPOT_USER_PROFILE_ATTRS,
  [ProfileType.HOTSPOT_SERVER_PROFILE]: HOTSPOT_SERVER_PROFILE_ATTRS,
  [ProfileType.PPP_PROFILE]: PPP_PROFILE_ATTRS,
};

/** Attributes that always mean "this profile" regardless of transport. */
export const PROFILE_IDENTITY_ATTRS: Readonly<Record<ProfileType, string>> = {
  [ProfileType.HOTSPOT_USER_PROFILE]: 'name',
  [ProfileType.HOTSPOT_SERVER_PROFILE]: 'name',
  [ProfileType.PPP_PROFILE]: 'name',
};

/** Fields whose type needs parsing beyond `String(...)`. */
type AttrParser = (raw: string) => unknown;

const ATTR_PARSERS: Readonly<Record<string, AttrParser>> = {
  sharedUsers: (raw) => {
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : undefined;
  },
  onlyOne: (raw) => {
    const v = raw.trim().toLowerCase();
    if (v === 'yes' || v === 'true' || v === '1') return true;
    if (v === 'no' || v === 'false' || v === '0') return false;
    return undefined;
  },
};

/**
 * Map a raw RouterOS attribute bag onto typed fields WITHOUT inventing data.
 *
 * - Keys are preserved verbatim in `unmapped` when not mapped.
 * - An omitted key yields `absent`, never a default.
 * - An empty string yields `cleared`.
 * - Unparseable values are reported in `malformed` and yield `unreadable`.
 *
 * This function is shared by the Binary API client, the REST client and the
 * agent so all three produce identical interpretations.
 */
export interface MappedRouterosAttributes {
  fields: Record<string, FieldValue<unknown>>;
  /** Raw values that were present but could not be parsed. */
  malformed: Array<{ attribute: string; raw: string; reason: string }>;
  /** Raw attribute names present but not in the mapping table. */
  unmapped: string[];
  /** Raw attribute bag exactly as received. */
  raw: Record<string, string>;
}

export function mapRouterosAttributes(
  profileType: ProfileType,
  attributes: Record<string, string>,
): MappedRouterosAttributes {
  const mapping = PROFILE_ATTR_MAP[profileType];
  const fields: Record<string, FieldValue<unknown>> = {};
  const malformed: MappedRouterosAttributes['malformed'] = [];
  const unmapped: string[] = [];

  for (const [attr, value] of Object.entries(attributes)) {
    const target = mapping[attr];
    if (!target) {
      unmapped.push(attr);
      continue;
    }

    if (value === '') {
      fields[target] = clearedField();
      continue;
    }

    const parser = ATTR_PARSERS[target];
    if (parser) {
      const parsed = parser(value);
      if (parsed === undefined) {
        malformed.push({ attribute: attr, raw: value, reason: 'unparseable value' });
        fields[target] = UNREADABLE as FieldValue<unknown>;
        continue;
      }
      fields[target] = fieldValue(parsed);
      continue;
    }

    fields[target] = fieldValue(value);
  }

  // Every mapped attribute the router did NOT send stays explicitly absent.
  for (const target of Object.values(mapping)) {
    if (!(target in fields)) {
      fields[target] = ABSENT as FieldValue<unknown>;
    }
  }

  return { fields, malformed, unmapped, raw: attributes };
}

// ---------------------------------------------------------------------------
// 10. Reconciliation policy — one policy for every sync entry point
// ---------------------------------------------------------------------------

/** What to do with a local row that the router no longer reports. */
export enum ReconcileDeletePolicy {
  /** Never delete (legacy behaviour of `reconcileRouter`). */
  NEVER = 'NEVER',
  /** Delete only after an authoritative COMPLETE read of the right device+type. */
  WHEN_AUTHORITATIVE = 'WHEN_AUTHORITATIVE',
}

export interface ReconcilePolicy {
  profileType: ProfileType;
  deletePolicy: ReconcileDeletePolicy;
  /** RouterOS built-in names that must never be imported/pruned. */
  reservedNames: readonly string[];
}

export const DEFAULT_RECONCILE_POLICIES: Readonly<Record<ProfileType, ReconcilePolicy>> = {
  [ProfileType.HOTSPOT_USER_PROFILE]: {
    profileType: ProfileType.HOTSPOT_USER_PROFILE,
    deletePolicy: ReconcileDeletePolicy.WHEN_AUTHORITATIVE,
    reservedNames: ['default'],
  },
  [ProfileType.HOTSPOT_SERVER_PROFILE]: {
    profileType: ProfileType.HOTSPOT_SERVER_PROFILE,
    deletePolicy: ReconcileDeletePolicy.WHEN_AUTHORITATIVE,
    reservedNames: ['default'],
  },
  [ProfileType.PPP_PROFILE]: {
    profileType: ProfileType.PPP_PROFILE,
    deletePolicy: ReconcileDeletePolicy.WHEN_AUTHORITATIVE,
    reservedNames: ['default', 'default-encryption'],
  },
};
