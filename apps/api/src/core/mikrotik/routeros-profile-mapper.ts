// =============================================================================
// RouterOS profile row mapper — ONE mapping shared by every transport
// =============================================================================
// Both `RouterOsApiClient` (binary API) and `RouterosRestClient` (REST) map
// RouterOS profile rows through this module, so the two transports cannot
// drift apart (root cause RC-09: independent mappings + contradictory
// `onlyOne` defaults).
//
// Rules enforced here (shared-types `profile-contract.ts`):
//   * An attribute the router did NOT send stays absent (`undefined`).
//     It is never rewritten to `1`, `false`, `''` or any other substitute.
//   * A row without a usable `name` is REJECTED with a reason instead of being
//     returned as a valid profile called `''` (which the caller would later
//     filter and then prune against).
//   * Attributes that are not modelled are preserved verbatim in `extra`
//     instead of being silently dropped.
//   * A transport failure rejects the promise — it never becomes `[]`.
// =============================================================================

import {
  ProfileType,
  ReadCompleteness,
  RouterosReadResult,
  mapRouterosAttributes,
  isFieldValue,
} from '@mikrotik-saas/shared-types';
import type {
  HotspotProfileItem,
  RouterPppProfileItem,
} from './interfaces/mikrotik-client.interface';

/** Shape returned by the binary client's sentence parser. */
export interface ParsedRouterosSentence {
  type: '!re' | '!done' | '!trap' | '!fatal';
  attributes: Record<string, string>;
}

export interface ProfileRowRejection {
  index: number;
  reason: string;
  raw?: Record<string, string>;
}

/**
 * Read a `FieldValue` into a plain optional value.
 * `absent` / `cleared` / `unreadable` / `unsupported` all become `undefined`
 * so downstream code can tell "router said nothing" from "router said 0".
 */
function optional<T>(field: { state: string; value?: unknown }): T | undefined {
  return field.state === 'value' ? (field.value as T) : undefined;
}

/**
 * Convert parsed `!re` sentences into typed rows plus rejection records.
 *
 * `!trap` / `!fatal` sentences are surfaced as `errors` — they are never
 * treated as "the collection is empty".
 */
function toRows<T>(
  profileType: ProfileType,
  sentences: ParsedRouterosSentence[],
  build: (
    fields: Record<string, { state: string; value?: unknown }>,
    raw: Record<string, string>,
  ) => { row: T; extra: Record<string, string> } | { reject: string },
): { rows: T[]; rejected: ProfileRowRejection[]; errors: string[]; unmapped: string[] } {
  const rows: T[] = [];
  const rejected: ProfileRowRejection[] = [];
  const errors: string[] = [];
  const unmapped = new Set<string>();

  sentences.forEach((sentence, index) => {
    if (sentence.type === '!trap' || sentence.type === '!fatal') {
      errors.push(sentence.attributes['message'] ?? 'RouterOS command failed');
      return;
    }
    if (sentence.type !== '!re') return;

    const mapped = mapRouterosAttributes(profileType, sentence.attributes ?? {});
    for (const attr of mapped.unmapped) unmapped.add(attr);

    const outcome = build(mapped.fields, sentence.attributes ?? {});
    if ('reject' in outcome) {
      rejected.push({ index, reason: outcome.reject, raw: sentence.attributes });
      return;
    }
    rows.push(outcome.row);
  });

  return { rows, rejected, errors, unmapped: [...unmapped] };
}

/** Rows carrying a usable, non-blank `name` are the only valid ones. */
function requireName(raw: Record<string, string>): string | null {
  const name = (raw['name'] ?? '').trim();
  return name.length > 0 ? name : null;
}

/** Map `/ip/hotspot/user/profile` rows. Shared by binary + REST clients. */
export function mapHotspotUserProfileRows(
  sentences: ParsedRouterosSentence[],
): HotspotProfileItem[] {
  return toRows<HotspotProfileItem>(
    ProfileType.HOTSPOT_USER_PROFILE,
    sentences,
    (fields, raw) => {
      const name = requireName(raw);
      if (!name) return { reject: 'row has no usable "name" attribute' };

      const extra: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === '.id' || key === 'name') continue;
        extra[key] = value;
      }

      return {
        row: {
          id: raw['.id'],
          name,
          rateLimit: optional<string>(fields['rateLimit']),
          sessionTimeout: optional<string>(fields['sessionTimeout']),
          idleTimeout: optional<string>(fields['idleTimeout']),
          keepaliveTimeout: optional<string>(fields['keepaliveTimeout']),
          // Absent `shared-users` stays undefined — never fabricated as 1.
          sharedUsers: optional<number>(fields['sharedUsers']),
          addressPool: optional<string>(fields['addressPool']),
          addMacCookie:
            optional<string | boolean>(fields['addMacCookie']) !== undefined
              ? String(optional<string | boolean>(fields['addMacCookie'])).toLowerCase() === 'yes' ||
                String(optional<string | boolean>(fields['addMacCookie'])).toLowerCase() === 'true'
              : undefined,
          macCookieTimeout: optional<string>(fields['macCookieTimeout']),
          onLogin: optional<string>(fields['onLogin']),
          comment: optional<string>(fields['comment']),
          extra,
        },
        extra,
      };
    },
  ).rows;
}

/** Map `/ppp/profile` rows. Shared by binary + REST clients. */
export function mapPppProfileRows(sentences: ParsedRouterosSentence[]): RouterPppProfileItem[] {
  return toRows<RouterPppProfileItem>(
    ProfileType.PPP_PROFILE,
    sentences,
    (fields, raw) => {
      const name = requireName(raw);
      if (!name) return { reject: 'row has no usable "name" attribute' };

      const extra: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === '.id' || key === 'name') continue;
        extra[key] = value;
      }

      return {
        row: {
          id: raw['.id'],
          name,
          localAddress: optional<string>(fields['localAddress']),
          remoteAddress: optional<string>(fields['remoteAddress']),
          rateLimit: optional<string>(fields['rateLimit']),
          dnsServer: optional<string>(fields['dnsServers']),
          // Absent `only-one` stays undefined: RouterOS omits defaulted
          // booleans, so `=== 'yes'` used to report `false` for a value the
          // router never sent (and Flutter defaulted the same absence to
          // `true`). Neither side may invent it.
          onlyOne: optional<boolean>(fields['onlyOne']),
          comment: optional<string>(fields['comment']),
          extra,
        },
        extra,
      };
    },
  ).rows;
}

/**
 * Build an explicit read verdict for a profile collection.
 *
 * Distinguishes COMPLETE / EMPTY / FAILED. A read that produced `!trap`
 * sentences is FAILED with `rows: []` — callers must never interpret that as
 * "the router has no profiles".
 */
export function buildReadResult<T>(
  profileType: ProfileType,
  deviceId: string,
  sentences: ParsedRouterosSentence[],
  build: (
    fields: Record<string, { state: string; value?: unknown }>,
    raw: Record<string, string>,
  ) => { row: T; extra: Record<string, string> } | { reject: string },
): RouterosReadResult<T> {
  const { rows, rejected, errors, unmapped } = toRows(profileType, sentences, build);

  const completeness =
    errors.length > 0
      ? ReadCompleteness.FAILED
      : rows.length > 0
        ? ReadCompleteness.COMPLETE
        : ReadCompleteness.EMPTY;

  return {
    profileType,
    deviceId,
    completeness,
    rows: completeness === ReadCompleteness.FAILED ? [] : rows,
    unmappedAttributes: unmapped,
    rejectedRows: rejected,
    errors,
    readAt: new Date().toISOString(),
  };
}

/** `buildReadResult` bound to the hotspot user-profile builder. */
export function buildHotspotUserProfileRead(
  deviceId: string,
  sentences: ParsedRouterosSentence[],
): RouterosReadResult<HotspotProfileItem> {
  const { rows, rejected, errors, unmapped } = toRows<HotspotProfileItem>(
    ProfileType.HOTSPOT_USER_PROFILE,
    sentences,
    (fields, raw) => {
      const name = requireName(raw);
      if (!name) return { reject: 'row has no usable "name" attribute' };
      const extra: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === '.id' || key === 'name') continue;
        extra[key] = value;
      }
      return {
        row: {
          id: raw['.id'],
          name,
          rateLimit: optional<string>(fields['rateLimit']),
          sessionTimeout: optional<string>(fields['sessionTimeout']),
          idleTimeout: optional<string>(fields['idleTimeout']),
          keepaliveTimeout: optional<string>(fields['keepaliveTimeout']),
          sharedUsers: optional<number>(fields['sharedUsers']),
          addressPool: optional<string>(fields['addressPool']),
          comment: optional<string>(fields['comment']),
          extra,
        },
        extra,
      };
    },
  );

  return {
    profileType: ProfileType.HOTSPOT_USER_PROFILE,
    deviceId,
    completeness:
      errors.length > 0
        ? ReadCompleteness.FAILED
        : rows.length > 0
          ? ReadCompleteness.COMPLETE
          : ReadCompleteness.EMPTY,
    rows: errors.length > 0 ? [] : rows,
    unmappedAttributes: unmapped,
    rejectedRows: rejected,
    errors,
    readAt: new Date().toISOString(),
  };
}

/** `buildReadResult` bound to the PPP profile builder. */
export function buildPppProfileRead(
  deviceId: string,
  sentences: ParsedRouterosSentence[],
): RouterosReadResult<RouterPppProfileItem> {
  const { rows, rejected, errors, unmapped } = toRows<RouterPppProfileItem>(
    ProfileType.PPP_PROFILE,
    sentences,
    (fields, raw) => {
      const name = requireName(raw);
      if (!name) return { reject: 'row has no usable "name" attribute' };
      const extra: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === '.id' || key === 'name') continue;
        extra[key] = value;
      }
      return {
        row: {
          id: raw['.id'],
          name,
          localAddress: optional<string>(fields['localAddress']),
          remoteAddress: optional<string>(fields['remoteAddress']),
          rateLimit: optional<string>(fields['rateLimit']),
          dnsServer: optional<string>(fields['dnsServers']),
          onlyOne: optional<boolean>(fields['onlyOne']),
          comment: optional<string>(fields['comment']),
          extra,
        },
        extra,
      };
    },
  );

  return {
    profileType: ProfileType.PPP_PROFILE,
    deviceId,
    completeness:
      errors.length > 0
        ? ReadCompleteness.FAILED
        : rows.length > 0
          ? ReadCompleteness.COMPLETE
          : ReadCompleteness.EMPTY,
    rows: errors.length > 0 ? [] : rows,
    unmappedAttributes: unmapped,
    rejectedRows: rejected,
    errors,
    readAt: new Date().toISOString(),
  };
}

/** Re-export so callers only need this module for profile reads. */
export { isFieldValue, ProfileType, ReadCompleteness };
