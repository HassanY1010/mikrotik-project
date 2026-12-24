import type { HotspotUserItem } from './interfaces/mikrotik-client.interface';
import type { ParsedRouterosSentence } from './routeros-profile-mapper';

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (trimmed === '') return undefined;
  const parsed = parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function parseOptionalBool(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === 'yes') return true;
  if (s === 'false' || s === 'no') return false;
  return undefined;
}

function optionalNonEmpty(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  return s.length > 0 ? s : undefined;
}

/**
 * Lossless mapper for a single `/ip/hotspot/user` row (binary or REST).
 * - Absent attributes stay `undefined` (never fabricated as `0`, `false`, or `'default'`).
 * - Rows without a usable `name` return `null`.
 */
export function mapHotspotUserRow(raw: Record<string, unknown>): HotspotUserItem | null {
  const name = optionalNonEmpty(raw['name']);
  if (!name) return null;

  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) {
      extra[k] = String(v);
    }
  }

  return {
    id: optionalNonEmpty(raw['.id']),
    name,
    password: optionalNonEmpty(raw['password']),
    profile: optionalNonEmpty(raw['profile']),
    server: optionalNonEmpty(raw['server']),
    macAddress: optionalNonEmpty(raw['mac-address']),
    limitUptime: optionalNonEmpty(raw['limit-uptime']),
    limitBytesTotal: parseOptionalInt(raw['limit-bytes-total'] as string | undefined),
    comment: optionalNonEmpty(raw['comment']),
    disabled: parseOptionalBool(raw['disabled']),
    uptime: optionalNonEmpty(raw['uptime']),
    bytesIn: parseOptionalInt(raw['bytes-in'] as string | undefined),
    bytesOut: parseOptionalInt(raw['bytes-out'] as string | undefined),
    extra,
  };
}

/**
 * Map `/ip/hotspot/user/print` binary API sentences.
 * Throws if any `!trap` or `!fatal` sentence is present.
 */
export function mapHotspotUserSentences(
  sentences: ParsedRouterosSentence[],
): HotspotUserItem[] {
  const users: HotspotUserItem[] = [];
  for (const s of sentences) {
    if (s.type === '!trap' || s.type === '!fatal') {
      throw new Error(s.attributes?.['message'] ?? 'RouterOS /ip/hotspot/user/print failed');
    }
    if (s.type !== '!re') continue;
    const mapped = mapHotspotUserRow(s.attributes ?? {});
    if (mapped) users.push(mapped);
  }
  return users;
}
