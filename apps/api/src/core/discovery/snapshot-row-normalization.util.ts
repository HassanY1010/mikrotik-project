import type {
  RouterDhcpNetworkItem,
  RouterDhcpServerItem,
  RouterHotspotServerProfileItem,
  RouterIpPoolItem,
} from '../mikrotik/interfaces/mikrotik-client.interface';

/**
 * kebab-case → camelCase field normalization for RouterOS SNAPSHOT rows.
 *
 * WHY THIS EXISTS (incident: three false "تعارض صريح" blocks, 2026-12):
 * a snapshot producer (the Flutter discovery service) emits RAW RouterOS
 * attribute names — `address-pool`, `hotspot-address`, `dns-name`,
 * `html-directory` — while every backend decision function reads the TYPED
 * camelCase contract (`addressPool`, `hotspotAddress`, `dnsName`,
 * `htmlDirectory`). The typed backend REST clients map these keys at their own
 * boundary (`routeros-rest.client.ts`), but the SNAPSHOT path had no mapping,
 * so the values silently read as `undefined` and:
 *
 *   * a perfectly matching Hotspot profile always compared as
 *     "غير محدد ≠ <desired>" → guaranteed false CONFLICT, dead REUSE path;
 *   * a DHCP server's `address-pool` comparison was skipped (falsy guard),
 *     hiding half of the real mismatch evidence.
 *
 * DESIGN RULES (kept deliberately conservative):
 *   * purely ADDITIVE: kebab keys are never removed, so any consumer that
 *     still reads the raw RouterOS spelling keeps working unchanged;
 *   * when BOTH spellings arrive, the already-camelCase value wins (the
 *     producer that sent camelCase is treated as authoritative);
 *   * `.id` (RouterOS API spelling) is resolved into `id`;
 *   * RouterOS `yes`/`no` strings for boolean-typed fields (`disabled`,
 *     `use-radius`) are coerced to real booleans — a raw `'no'` must never
 *     read as truthy and a raw `'yes'` must never read as falsy;
 *   * malformed rows (null / number / array) are dropped: a row we cannot
 *     parse must never stand as evidence of anything.
 *
 * This is the SINGLE normalization point for snapshot reception — decision
 * functions keep reading camelCase only, and a missing field afterwards means
 * "the producer genuinely did not send it" (UNKNOWN), never "wrong spelling".
 */

type Row = Record<string, unknown>;

interface AliasSpec {
  /** camelCase contract field the kebab-case attribute maps to. */
  target: string;
  /** Coerce RouterOS yes/no strings into a real boolean. */
  booleanish?: boolean;
}

/** `/ip/pool` — only fields the typed contract declares. */
const POOL_ALIASES: Record<string, AliasSpec> = {
  'next-pool': { target: 'nextPool' },
};

/** `/ip/dhcp-server` — the decision-critical `address-pool`. */
const DHCP_SERVER_ALIASES: Record<string, AliasSpec> = {
  'address-pool': { target: 'addressPool' },
};

/** `/ip/dhcp-server/network` — `dns-server` is a typed field. */
const DHCP_NETWORK_ALIASES: Record<string, AliasSpec> = {
  'dns-server': { target: 'dnsServer' },
};

/** `/ip/hotspot/profile` — every attribute the conflict decision compares. */
const HOTSPOT_PROFILE_ALIASES: Record<string, AliasSpec> = {
  'hotspot-address': { target: 'hotspotAddress' },
  'dns-name': { target: 'dnsName' },
  'html-directory': { target: 'htmlDirectory' },
  'login-by': { target: 'loginBy' },
  'http-cookie-lifetime': { target: 'httpCookieLifetime' },
  'use-radius': { target: 'useRadius', booleanish: true },
};

/** RouterOS `yes`/`no` (and `true`/`false`) → boolean; anything else passes through. */
function coerceBooleanish(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'true') return true;
  if (normalized === 'no' || normalized === 'false') return false;
  return value;
}

function normalizeRow(entry: unknown, aliases: Record<string, AliasSpec>): Row | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const source = entry as Row;
  const row: Row = { ...source };

  // `.id` (RouterOS API spelling) → typed `id`, only when `id` is absent.
  const currentId = row.id;
  if (currentId === undefined || currentId === null || currentId === '') {
    const legacyId = source['.id'];
    if (typeof legacyId === 'string' && legacyId.trim()) row.id = legacyId.trim();
  }

  // kebab → camel (additive; the camelCase value already present wins).
  for (const [kebab, spec] of Object.entries(aliases)) {
    const raw = source[kebab];
    if (raw === undefined || raw === null) continue;
    const existing = row[spec.target];
    if (existing !== undefined && existing !== null) continue;
    row[spec.target] = spec.booleanish ? coerceBooleanish(raw) : raw;
  }

  // Boolean-typed `disabled`: a RouterOS yes/no STRING must never be read as
  // a truthy/falsy mistake (`'no' !== true` would wrongly read as enabled).
  if (typeof row.disabled === 'string') {
    const coerced = coerceBooleanish(row.disabled);
    if (typeof coerced === 'boolean') row.disabled = coerced;
  }

  return row;
}

function normalizeRows<T>(raw: unknown, aliases: Record<string, AliasSpec>): T[] {
  if (!Array.isArray(raw)) return [];
  const rows: T[] = [];
  for (const entry of raw) {
    const row = normalizeRow(entry, aliases);
    if (row) rows.push(row as T);
  }
  return rows;
}

/** `/ip/pool` rows → typed `RouterIpPoolItem[]`. */
export function normalizeSnapshotPoolRows(raw: unknown): RouterIpPoolItem[] {
  return normalizeRows<RouterIpPoolItem>(raw, POOL_ALIASES);
}

/** `/ip/dhcp-server` rows → typed `RouterDhcpServerItem[]` (fixes `address-pool`). */
export function normalizeSnapshotDhcpServerRows(raw: unknown): RouterDhcpServerItem[] {
  return normalizeRows<RouterDhcpServerItem>(raw, DHCP_SERVER_ALIASES);
}

/** `/ip/dhcp-server/network` rows → typed `RouterDhcpNetworkItem[]`. */
export function normalizeSnapshotDhcpNetworkRows(raw: unknown): RouterDhcpNetworkItem[] {
  return normalizeRows<RouterDhcpNetworkItem>(raw, DHCP_NETWORK_ALIASES);
}

/** `/ip/hotspot/profile` rows → typed `RouterHotspotServerProfileItem[]`. */
export function normalizeSnapshotHotspotProfileRows(
  raw: unknown,
): RouterHotspotServerProfileItem[] {
  return normalizeRows<RouterHotspotServerProfileItem>(raw, HOTSPOT_PROFILE_ALIASES);
}
