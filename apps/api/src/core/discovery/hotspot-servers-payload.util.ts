import type { RouterHotspotServerItem } from '../mikrotik/interfaces/mikrotik-client.interface';

/**
 * Payload-level proof for the `hotspotServers` collection carried by a
 * discovery SNAPSHOT (client-posted, cached or legacy).
 *
 * The CLEAN_SETUP cleanup and the duplicate-server guard both decide from a
 * server's `interface` (is it on the INTENDED bridge?) and its `id` (may it be
 * removed?). A producer that only ships NAMES — the historical Flutter payload
 * (`{'name': h}`) — provides neither:
 *
 *   * a foreign server cannot be scoped to the intended interface, so the
 *     survivor conflict never fires and a blind `/ip/hotspot/add` would be
 *     planned on top of a server that already runs there;
 *   * there is no id, so nothing may be removed either.
 *
 * Such a payload is therefore NEVER an 'OK' read: the caller must downgrade the
 * collection to an unknown state so BOTH consequences (blind add, blind remove)
 * are withheld (fail-closed), instead of treating missing fields as proof that
 * the router has no server.
 */
export interface HotspotServersPayload {
  /**
   * Rows as received, normalized to `RouterHotspotServerItem` shape.
   *
   * ⚠ Rows may be PARTIAL: a name-only producer yields rows WITHOUT
   * `interface` / `id` / `profile`. Consumers must gate every creation or
   * deletion decision on `proven` (surfaced downstream as the collection read
   * state), never on row shape alone.
   */
  rows: RouterHotspotServerItem[];
  /**
   * True only when the payload is an array whose every row carries a non-empty
   * `name` AND a non-empty `interface` — exactly what is required to decide
   * "does this server sit on the interface this plan targets?".
   *
   * An absent field, a name-only legacy row, a malformed row or a non-array
   * payload all yield `false` (unknown state, never proven absence).
   */
  proven: boolean;
  /** Machine-readable reason the payload could not be proven (for warnings). */
  reason?: 'MISSING_PAYLOAD' | 'NAME_ONLY_ROW' | 'MALFORMED_ROW' | 'MISSING_NAME' | 'MISSING_INTERFACE';
}

const trimString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Normalizes one snapshot row into a `RouterHotspotServerItem`.
 *
 * Only fields the interface declares are copied (nothing else is trusted), the
 * RouterOS `.id` alias is resolved, and `disabled` is coerced from RouterOS
 * `'yes'/'no'` strings — a raw `'no'` must never read as truthy.
 */
function normalizeRow(entry: Record<string, unknown>): RouterHotspotServerItem {
  // `interface` is required by the interface for LIVE router reads, but a
  // snapshot row may legitimately arrive without it (legacy name-only
  // producer). The cast is deliberate and confined here: consumers must gate
  // every decision on `proven`, never on the row shape (see file header).
  const row: RouterHotspotServerItem = { name: trimString(entry.name) } as RouterHotspotServerItem;

  const id = trimString(entry.id) || trimString(entry['.id']);
  if (id) row.id = id;

  const iface = trimString(entry.interface);
  if (iface) row.interface = iface;

  const profile = trimString(entry.profile);
  if (profile) row.profile = profile;

  const addressPool = trimString(entry.addressPool) || trimString(entry['address-pool']);
  if (addressPool) row.addressPool = addressPool;

  const comment = trimString(entry.comment);
  if (comment) row.comment = comment;

  const disabled = entry.disabled;
  if (typeof disabled === 'boolean') {
    row.disabled = disabled;
  } else if (typeof disabled === 'string') {
    row.disabled = disabled === 'yes' || disabled === 'true';
  }

  const invalid = entry.invalid;
  if (typeof invalid === 'boolean') {
    row.invalid = invalid;
  } else if (typeof invalid === 'string') {
    row.invalid = invalid === 'yes' || invalid === 'true';
  }

  return row;
}

/**
 * Resolves the `hotspotServers` collection of an untrusted snapshot payload.
 *
 * Accepts:
 *   * `undefined` / non-array → empty rows, NOT proven (a missing field is
 *     never proof that the router has no server);
 *   * legacy NAME-ONLY entries (`'hs-1'` or `{'name': 'hs-1'}`) → kept as
 *     rows so the operator can still SEE what arrived, but never proven;
 *   * full rows (`name` + `interface`, optional `id`/`profile`/...) → proven.
 *
 * Malformed entries (null / number / array) are dropped from `rows` and make
 * the payload unproven — a list we cannot parse can never prove absence.
 */
export function resolveSnapshotHotspotServers(raw: unknown): HotspotServersPayload {
  if (!Array.isArray(raw)) {
    return { rows: [], proven: false, reason: 'MISSING_PAYLOAD' };
  }

  const rows: RouterHotspotServerItem[] = [];
  let proven = true;
  let reason: HotspotServersPayload['reason'];

  for (const entry of raw) {
    if (typeof entry === 'string') {
      // Legacy producer: identity only — no interface (conflict scope) and no
      // id (removal target). Kept visible, never proven.
      rows.push({ name: entry.trim() } as RouterHotspotServerItem);
      proven = false;
      reason ??= 'NAME_ONLY_ROW';
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      proven = false;
      reason ??= 'MALFORMED_ROW';
      continue;
    }

    const row = normalizeRow(entry as Record<string, unknown>);
    rows.push(row);

    if (!row.name) {
      proven = false;
      reason ??= 'MISSING_NAME';
    } else if (!row.interface) {
      proven = false;
      reason ??= 'MISSING_INTERFACE';
    }
  }

  return reason ? { rows, proven, reason } : { rows, proven };
}

/** Convenience predicate: may this payload authorize an 'OK' read state? */
export function isHotspotServersPayloadProven(raw: unknown): boolean {
  return resolveSnapshotHotspotServers(raw).proven;
}
