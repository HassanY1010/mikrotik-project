/**
 * Plan-derived, read-back verification for RouterOS provisioning.
 *
 * This module is the TypeScript twin of
 * `apps/mobile/lib/core/services/provisioning_verification.dart`. Both sides
 * MUST stay equivalent so the cloud API, the local REST path and the local
 * Binary path share one single definition of "success".
 *
 * The rule enforced everywhere:
 *   sending a command is NOT success, and the absence of an error is NOT
 *   success. Only a fresh read of the router state that matches the signed
 *  plan produces `VERIFIED`.
 */

// Reused (never re-implemented) range semantics — the TS twin must compare
// IP pool ranges the same way the smart path does (see ip-range.util).
import { routerOsRangesEqual } from '../../../core/mikrotik/ip-range.util';

export type CheckState = 'VERIFIED' | 'FAILED' | 'UNKNOWN';

export const PROVISION_STATUS = {
  commandSent: 'COMMAND_SENT',
  commandAccepted: 'COMMAND_ACCEPTED',
  verified: 'VERIFIED',
  skippedVerified: 'SKIPPED_VERIFIED',
  failed: 'FAILED',
  unknown: 'UNKNOWN',
  skipped: 'SKIPPED',
  /** Legacy label produced by older payloads — still rendered as success. */
  legacySuccess: 'SUCCESS',
} as const;

export function isSuccessState(status: string): boolean {
  return (
    status === PROVISION_STATUS.verified ||
    status === PROVISION_STATUS.skippedVerified ||
    status === PROVISION_STATUS.skipped ||
    status === PROVISION_STATUS.legacySuccess
  );
}

export interface PlanExpectation {
  key: string;
  label: string;
  /** RouterOS collection to read (e.g. `/ip/pool`). */
  collection: string;
  /** true => the plan removes this object, so its ABSENCE is desired. */
  absent: boolean;
  /** true => the collection holds a single configuration record. */
  singleton: boolean;
  /** Attributes used to locate the row in a live `print` result. */
  identity: Record<string, string>;
  /** Attributes the live row must equal (identity attributes excluded). */
  desired: Record<string, string>;
  /** false => the object could not be identified, so it can never be verified. */
  identifiable: boolean;
}

export interface ParsedCommand {
  path: string;
  attrs: Record<string, string>;
}

const SINGLETON_COLLECTIONS = new Set(['/ip/dns', '/system/identity', '/system/ntp/client']);

const SECRET_ATTRIBUTES = new Set([
  'password',
  'shared-secret',
  'secret',
  'private-key',
  'preshared-key',
  'passphrase',
  'key',
]);

const LIST_ATTRIBUTES = new Set(['servers', 'dst-port', 'src-port', 'login-by', 'connection-state']);

const DROP_ATTRS = new Set(['.id', 'numbers', 'id']);

/** Splits a CLI-style RouterOS command into its path and `=key=value` pairs. */
export function parseCliCommand(rawCommand: string): ParsedCommand {
  const clean = rawCommand.trim();
  const tokens: string[] = [];
  let buffer = '';
  let inQuotes = false;
  let quoteChar = '';

  for (let i = 0; i < clean.length; i++) {
    const char = clean[i];
    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = '';
    } else if (char === ' ' && !inQuotes) {
      if (buffer.length > 0) {
        tokens.push(buffer);
        buffer = '';
      }
    } else {
      buffer += char;
    }
  }
  if (buffer.length > 0) tokens.push(buffer);

  const pathParts: string[] = [];
  const attrs: Record<string, string> = {};
  let seenArg = false;
  let lastKey: string | null = null;

  for (const token of tokens) {
    if (token.includes('=') || seenArg) {
      seenArg = true;
      if (token.startsWith('=')) {
        const eq = token.indexOf('=', 1);
        if (eq > 1) {
          lastKey = token.substring(1, eq);
          attrs[lastKey] = token.substring(eq + 1);
        }
      } else {
        const eq = token.indexOf('=');
        if (eq > 0) {
          let k = token.substring(0, eq);
          let v = token.substring(eq + 1);
          if (
            (v.startsWith('"') && v.endsWith('"') && v.length > 1) ||
            (v.startsWith("'") && v.endsWith("'") && v.length > 1)
          ) {
            v = v.substring(1, v.length - 1);
          }
          if (k === 'numbers' || k === '.id' || k === 'id') {
            attrs['.id'] = v;
            lastKey = '.id';
          } else {
            attrs[k] = v;
            lastKey = k;
          }
        } else if (lastKey !== null) {
          attrs[lastKey] = `${attrs[lastKey]} ${token}`;
        }
      }
    } else {
      const cleanSub = token.startsWith('/') ? token.substring(1) : token;
      for (const part of cleanSub.split('/')) {
        if (part.length > 0) pathParts.push(part);
      }
    }
  }

  return { path: `/${pathParts.join('/')}`, attrs };
}

function asBoolOrNull(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (v === 'yes' || v === 'true') return 'true';
  if (v === 'no' || v === 'false') return 'false';
  return null;
}

function asList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Compares one desired attribute against the live value. */
export function attributeMatches(key: string, desired: string, existingRaw?: string): boolean {
  if (SECRET_ATTRIBUTES.has(key)) return true; // reported separately as unverifiable

  const desiredBool = asBoolOrNull(desired);
  if (desiredBool !== null) {
    if (existingRaw === undefined || existingRaw === null) return desiredBool === 'false';
    const existingBool = asBoolOrNull(existingRaw);
    if (existingBool === null) return false;
    return desiredBool === existingBool;
  }

  if (existingRaw === undefined || existingRaw === null) return false;

  if (LIST_ATTRIBUTES.has(key)) {
    const a = asList(desired);
    const b = asList(existingRaw);
    if (a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  }

  // IP pool ranges: RouterOS accepts equivalent notations for the same
  // address set (interval vs CIDR, reordered tokens). Compare the parsed
  // sets — never the raw text — so a semantically identical range is never
  // rewritten. Unparseable input on either side yields false (fail closed:
  // equality cannot be proven, so the value counts as DIFFERENT).
  if (key === 'ranges') {
    return routerOsRangesEqual(desired, existingRaw);
  }

  return desired.trim() === existingRaw.trim();
}

function ruleIdentity(
  attrs: Record<string, string>,
  idAttr: string | undefined,
  comment: string | undefined,
  candidateKeys: string[],
): Record<string, string> {
  if (idAttr && idAttr.length > 0) return { '.id': idAttr };
  if (comment && comment.length > 0) return { comment };
  const out: Record<string, string> = {};
  for (const k of candidateKeys) {
    const v = attrs[k];
    if (v !== undefined && v.length > 0) out[k] = v;
  }
  return out;
}

function presentExpectation(path: string, attrs: Record<string, string>): PlanExpectation {
  const collection = path.substring(0, path.length - 4); // strip /add or /set
  const desired: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (DROP_ATTRS.has(k)) continue;
    desired[k] = v;
  }
  const idAttr = attrs['.id'];
  const name = attrs['name'];
  const comment = attrs['comment'];

  let key: string;
  let label: string;
  let identity: Record<string, string> = {};
  let identifiable = true;
  const singleton = SINGLETON_COLLECTIONS.has(collection);

  if (collection === '/interface/bridge') {
    const n = name ?? '';
    identity = { name: n };
    key = `BRIDGE:${n}`;
    label = `الجسر (${n})`;
  } else if (collection === '/interface/bridge/port') {
    const iface = attrs['interface'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { bridge: attrs['bridge'] ?? '', interface: iface };
    key = `BRIDGE_PORT:${iface}`;
    label = `ضم المنفذ (${iface}) إلى الجسر`;
  } else if (collection === '/ip/address') {
    const iface = attrs['interface'] ?? '';
    const addr = attrs['address'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { address: addr, interface: iface };
    key = `IP_ADDRESS:${iface || addr}`;
    label = `عنوان IP (${addr}) على الواجهة (${iface})`;
  } else if (collection === '/ip/dhcp-client') {
    const iface = attrs['interface'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { interface: iface };
    key = `DHCP_CLIENT:${iface}`;
    label = `تفعيل DHCP Client على (${iface})`;
  } else if (collection === '/interface/pppoe-client') {
    const n = name ?? attrs['interface'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { name: n };
    key = `PPPOE_CLIENT:${n}`;
    label = `اتصال PPPoE (${n})`;
  } else if (collection === '/ip/route') {
    const dst = attrs['dst-address'] ?? '';
    const gw = attrs['gateway'] ?? '';
    identity = idAttr
      ? { '.id': idAttr }
      : { 'dst-address': dst, ...(gw ? { gateway: gw } : {}) };
    const isDefault = dst === '0.0.0.0/0' || dst === '0.0.0.0';
    key = isDefault ? 'DEFAULT_ROUTE' : `ROUTE:${dst}`;
    label = isDefault ? 'المسار الافتراضي (0.0.0.0/0)' : `المسار (${dst})`;
    // A route only counts as provisioned when it is enabled AND active in the
    // routing table — a disabled or inactive (unreachable) route must never
    // verify as an active path.
    desired['disabled'] = 'no';
    desired['active'] = 'yes';
  } else if (collection === '/ip/pool') {
    const n = name ?? '';
    identity = { name: n };
    key = `POOL:${n}`;
    label = `نطاق توزيع العناوين (${n})`;
  } else if (collection === '/ip/dhcp-server') {
    const n = name ?? '';
    identity = idAttr ? { '.id': idAttr } : { name: n };
    key = `DHCP_SERVER:${n}`;
    label = `خادم DHCP (${n})`;
  } else if (collection === '/ip/dhcp-server/network') {
    const addr = attrs['address'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { address: addr };
    key = `DHCP_NETWORK:${addr}`;
    label = `شبكة DHCP (${addr})`;
  } else if (collection === '/ip/hotspot/profile') {
    const n = name ?? '';
    identity = idAttr ? { '.id': idAttr } : { name: n };
    key = `HOTSPOT_SERVER_PROFILE:${n}`;
    label = `ملف تعريف خادم الهوتسبوت (${n})`;
  } else if (collection === '/ip/hotspot/user/profile') {
    const n = name ?? idAttr ?? '';
    identity = idAttr ? { '.id': idAttr } : { name: n };
    key = `HOTSPOT_USER_PROFILE:${n}`;
    label = `بروفايل مستخدمي الهوتسبوت (${n})`;
  } else if (collection === '/ip/hotspot') {
    const n = name ?? '';
    identity = idAttr ? { '.id': idAttr } : { name: n };
    key = `HOTSPOT_SERVER:${n}`;
    label = `خادم الهوتسبوت (${n})`;
  } else if (collection === '/ip/hotspot/walled-garden/ip') {
    const dst = attrs['dst-address'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { 'dst-address': dst };
    key = `WALLED_GARDEN_IP:${dst}`;
    label = `قاعدة Walled Garden للعنوان (${dst})`;
  } else if (collection === '/ip/hotspot/walled-garden') {
    const dst = attrs['dst-host'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { 'dst-host': dst };
    key = `WALLED_GARDEN_HOST:${dst}`;
    label = `قاعدة Walled Garden للدومين (${dst})`;
  } else if (collection === '/ip/firewall/nat') {
    identity = ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'out-interface', 'in-interface']);
    key = `NAT:${comment ?? `${attrs['chain']}-${attrs['action']}`}`;
    label = `قاعدة NAT (${comment ?? `${attrs['chain']}/${attrs['action']}`})`;
  } else if (collection === '/ip/firewall/mangle') {
    identity = ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'out-interface']);
    key = `MANGLE:${comment ?? `${attrs['chain']}-${attrs['action']}`}`;
    label = `قاعدة Mangle (${comment ?? `${attrs['chain']}/${attrs['action']}`})`;
  } else if (collection === '/ip/firewall/filter') {
    identity = ruleIdentity(attrs, idAttr, comment, ['chain', 'action', 'in-interface', 'out-interface']);
    key = `FILTER:${comment ?? `${attrs['chain']}-${attrs['action']}`}`;
    label = `قاعدة حماية (${comment ?? `${attrs['chain']}/${attrs['action']}`})`;
  } else if (collection === '/system/ntp/client/servers') {
    const addr = attrs['address'] ?? '';
    identity = idAttr ? { '.id': idAttr } : { address: addr };
    key = `NTP_SERVER:${addr}`;
    label = `خادم NTP (${addr})`;
  } else if (singleton) {
    identity = {};
    key = `SETTING:${collection}`;
    label = `إعدادات ${collection}`;
  } else {
    const idKey = idAttr ? '.id' : name ? 'name' : null;
    if (idKey) {
      identity = { [idKey]: idKey === '.id' ? idAttr! : name! };
      key = `SETTING:${collection}:${identity[idKey]}`;
      label = `إعداد ${collection}`;
    } else {
      identifiable = false;
      key = `UNVERIFIABLE:${collection}`;
      label = `تعذر تحديد الإعداد (${collection}) للتحقق منه`;
    }
  }

  return {
    key,
    label,
    collection,
    absent: false,
    singleton,
    identity,
    desired,
    identifiable,
  };
}

export function expectationForCommand(command: string): PlanExpectation | null {
  const parsed = parseCliCommand(command);
  const path = parsed.path;
  if (path.endsWith('/add') || path.endsWith('/set')) {
    return presentExpectation(path, parsed.attrs);
  }
  return null;
}

/** RouterOS collection targeted by a command (`/ip/pool/add` → `/ip/pool`). */
export function collectionForCommand(command: string): string {
  const { path } = parseCliCommand(command);
  for (const suffix of ['/add', '/set', '/remove', '/delete']) {
    if (path.endsWith(suffix)) return path.substring(0, path.length - suffix.length);
  }
  return path;
}

/** Derives every state assertion that must be proven after execution from the signed plan. */
export function extractPlanExpectations(
  commands: Array<{ command: string }>,
): PlanExpectation[] {
  const result: PlanExpectation[] = [];
  const keySeen: Record<string, number> = {};

  for (const cmd of commands) {
    const parsed = parseCliCommand(cmd.command);
    const path = parsed.path;
    if (path.length === 0) continue;
    if (path.endsWith('/print')) continue;
    if (path.endsWith('/backup/save')) continue;

    let exp: PlanExpectation | null = null;
    if (path.endsWith('/remove') || path.endsWith('/delete')) {
      const collection = path.substring(0, path.length - 7);
      const id = parsed.attrs['.id'];
      if (id && id.length > 0) {
        exp = {
          key: `REMOVE:${collection}:${id}`,
          label: `إزالة العنصر (${id}) من ${collection}`,
          collection,
          absent: true,
          singleton: false,
          identity: { '.id': id },
          desired: {},
          identifiable: true,
        };
      }
    } else if (path.endsWith('/add') || path.endsWith('/set')) {
      exp = presentExpectation(path, parsed.attrs);
    }

    if (!exp) continue;
    const seen = (keySeen[exp.key] ?? 0) + 1;
    keySeen[exp.key] = seen;
    result.push(seen === 1 ? exp : { ...exp, key: `${exp.key}#${seen}` });
  }

  return result;
}

export function collectionsForExpectations(expectations: PlanExpectation[]): string[] {
  const out = new Set(expectations.map((e) => e.collection));
  // A connectivity plan must be able to PROVE its default route from the LIVE
  // route table even when it never planned an explicit `/ip/route/add`
  // (DHCP/PPPoE plans receive the default route from the peer), so the route
  // table is always read for such plans.
  if (plansConnectivity(expectations)) out.add('/ip/route');
  return [...out];
}

/** First usable default-route gateway found in a live `/ip/route` read. */
export function liveDefaultRouteGateway(
  rows?: Array<Record<string, string>>,
): string | null {
  if (!rows) return null;
  for (const row of rows) {
    const dst = (row['dst-address'] ?? '').trim();
    if (dst !== '0.0.0.0/0' && dst !== '0.0.0.0') continue;
    const disabled = (row['disabled'] ?? '').trim().toLowerCase();
    if (disabled === 'yes' || disabled === 'true') continue;
    const activeFlag = (row['active'] ?? '').trim().toLowerCase();
    if (activeFlag === 'no' || activeFlag === 'false') continue;
    const status = (row['status'] ?? '').trim().toLowerCase();
    if (status && status !== 'active') continue;
    const gw = (row['gateway'] ?? '').split(',')[0].split('%')[0].trim();
    if (looksLikeIpv4(gw)) return gw;
  }
  return null;
}

/**
 * Default-route proof for connectivity plans that never planned an explicit
 * `/ip/route/add` (DHCP / PPPoE). The verdict comes ONLY from the live route
 * table — `add-default-route=yes` in the plan is never treated as proof that
 * a default route actually exists.
 */
export function liveDefaultRouteCheck(
  rows?: Array<Record<string, string>>,
  readError?: string,
): PlanCheck {
  const label = 'المسار الافتراضي (0.0.0.0/0)';
  if (readError) {
    return {
      key: 'DEFAULT_ROUTE',
      label,
      state: 'UNKNOWN',
      detail: `تعذر قراءة جدول المسارات (/ip/route) من الراوتر: ${readError}`,
      required: true,
    };
  }
  if (!rows) {
    return {
      key: 'DEFAULT_ROUTE',
      label,
      state: 'UNKNOWN',
      detail: 'لم تُقرأ حالة جدول المسارات (/ip/route) من الراوتر — تعذر إثبات المسار الافتراضي.',
      required: true,
    };
  }
  const gw = liveDefaultRouteGateway(rows);
  if (gw) {
    return {
      key: 'DEFAULT_ROUTE',
      label,
      state: 'VERIFIED',
      detail: `يوجد مسار افتراضي نشط فعلياً على الراوتر (البوابة ${gw}) — أُثبت بالقراءة المباشرة لجدول المسارات.`,
      required: true,
    };
  }
  return {
    key: 'DEFAULT_ROUTE',
    label,
    state: 'FAILED',
    detail:
      'الخطة تطلب اتصالاً (WAN) لكن لا يوجد مسار افتراضي 0.0.0.0/0 نشط في القراءة الفعلية لجدول المسارات.',
    required: true,
  };
}

function rowMatchesIdentity(row: Record<string, string>, identity: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(identity)) {
    const actual = row[key];
    if (key === '.id') {
      if (actual === undefined || actual !== value) return false;
    } else if (actual === undefined || actual.trim() !== value.trim()) {
      return false;
    }
  }
  return true;
}

export function findExpectationRow(
  rows: Array<Record<string, string>>,
  identity: Record<string, string>,
): Record<string, string> | null {
  const entries = Object.entries(identity);
  if (entries.length === 0) return rows.length > 0 ? rows[0] : null;
  for (const row of rows) {
    if (rowMatchesIdentity(row, identity)) return row;
  }
  // `.id` may hold a name (RouterOS accepts names in `set .id=`), retry by name.
  if (entries.length === 1 && entries[0][0] === '.id') {
    const value = entries[0][1];
    if (!value.startsWith('*')) {
      for (const row of rows) {
        if ((row['name'] ?? '').trim() === value) return row;
      }
    }
  }
  return null;
}

export interface PlanCheck {
  key: string;
  label: string;
  state: CheckState;
  detail: string;
  required: boolean;
}

export interface PingOutcome {
  state: CheckState;
  packetsReceived: number;
  packetsSent: number;
  detail: string;
  /** The address actually probed (absent when no probe could be executed). */
  target?: string;
}

export const UNKNOWN_PING = (detail: string): PingOutcome => ({
  state: 'UNKNOWN',
  packetsReceived: 0,
  packetsSent: 0,
  detail,
});

function compareWithRow(e: PlanExpectation, row: Record<string, string>): PlanCheck {
  const mismatches: string[] = [];
  const unverifiable: string[] = [];

  for (const [key, desiredValue] of Object.entries(e.desired)) {
    if (SECRET_ATTRIBUTES.has(key)) {
      unverifiable.push(key);
      continue;
    }
    if (!attributeMatches(key, desiredValue, row[key])) {
      mismatches.push(`${key}: (${row[key] ?? 'غير موجود'}) ≠ (${desiredValue})`);
    }
  }

  if (mismatches.length === 0) {
    const note = unverifiable.length
      ? ` — تعذر قراءة: ${unverifiable.join(', ')} من الراوتر`
      : '';
    return {
      key: e.key,
      label: e.label,
      state: 'VERIFIED',
      detail: `القيم الحالية مطابقة للخطة${note}`,
      required: true,
    };
  }

  return {
    key: e.key,
    label: e.label,
    state: 'FAILED',
    detail: `القيم الحالية لا تطابق الخطة → ${mismatches.join('، ')}`,
    required: true,
  };
}

function evaluateExpectation(
  e: PlanExpectation,
  liveRows: Record<string, Array<Record<string, string>>>,
  readErrors: Record<string, string>,
): PlanCheck {
  const err = readErrors[e.collection];
  if (err) {
    return {
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: `تعذر قراءة ${e.collection} من الراوتر: ${err}`,
      required: true,
    };
  }

  const rows = liveRows[e.collection];
  if (!rows) {
    return {
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: `لم تُقرأ الحالة الفعلية لـ ${e.collection}`,
      required: true,
    };
  }

  if (e.singleton) {
    if (rows.length === 0) {
      return {
        key: e.key,
        label: e.label,
        state: 'UNKNOWN',
        detail: `لم تُرجع قراءة ${e.collection} أي إعدادات`,
        required: true,
      };
    }
    return compareWithRow(e, rows[0]);
  }

  if (!e.identifiable) {
    return {
      key: e.key,
      label: e.label,
      state: 'UNKNOWN',
      detail: `لا يمكن تحديد هوية الإعداد المطلوب في ${e.collection} للتحقق منه`,
      required: true,
    };
  }

  const row = findExpectationRow(rows, e.identity);

  if (e.absent) {
    if (!row) {
      return {
        key: e.key,
        label: e.label,
        state: 'VERIFIED',
        detail: 'العنصر غير موجود على الراوتر (الحالة المطلوبة)',
        required: true,
      };
    }
    return {
      key: e.key,
      label: e.label,
      state: 'FAILED',
      detail: `العنصر لا يزال موجوداً في ${e.collection} رغم أمر الإزالة`,
      required: true,
    };
  }

  if (!row) {
    return {
      key: e.key,
      label: e.label,
      state: 'FAILED',
      detail: `الإعداد المطلوب غير موجود عند القراءة الفعلية من ${e.collection}`,
      required: true,
    };
  }

  return compareWithRow(e, row);
}

export function isSecurityCheckKey(key: string): boolean {
  return key.startsWith('NAT:') || key.startsWith('MANGLE:') || key.startsWith('FILTER:');
}

export function isHotspotCheckKey(key: string): boolean {
  return key.startsWith('HOTSPOT_');
}

/** True when the plan provisions connectivity (WAN + default route). */
export function plansConnectivity(expectations: PlanExpectation[]): boolean {
  let bridgeName: string | undefined;
  for (const e of expectations) {
    if (e.key.startsWith('BRIDGE:')) {
      bridgeName = e.desired['name'];
      break;
    }
  }
  for (const e of expectations) {
    if (e.key === 'DEFAULT_ROUTE') return true;
    if (e.key.startsWith('DHCP_CLIENT:')) return true;
    if (e.key.startsWith('PPPOE_CLIENT:')) return true;
    if (e.key.startsWith('IP_ADDRESS:')) {
      const iface = e.desired['interface'] ?? '';
      if (iface.length > 0 && iface !== bridgeName) return true;
    }
  }
  return false;
}

export interface PlanVerificationOutcome {
  checks: PlanCheck[];
  /**
   * INTERNET evidence: ping to the EXPLICIT public-IPv4 "internet test
   * destination" only. A gateway / LAN address is never accepted as internet
   * proof. Without a valid external target this stays UNKNOWN.
   */
  ping: PingOutcome;
  pingRequired: boolean;
  /**
   * GATEWAY_REACHABLE evidence: ping to the plan / live default-route
   * gateway. Diagnostic only — it proves the FIRST HOP, never the internet,
   * and never raises `internetReachable` on its own.
   */
  gatewayPing: PingOutcome;
  hasFailedRequired: boolean;
  hasUnknownRequired: boolean;
  pingBlockingFailure: boolean;
  /**
   * pingRequired && ping UNKNOWN — the internet probe could not be executed
   * (no explicit external target, unsupported transport, command error).
   * UNKNOWN is neither a proven success nor a proven network failure: it
   * blocks VERIFIED_READY and downgrades the verdict to PARTIALLY_VERIFIED
   * with an explicit reason.
   */
  pingBlockingUnknown: boolean;
  canDeclareFullSuccess: boolean;
  verifiedCount: number;
  overallStatus: 'VERIFIED_READY' | 'PARTIALLY_VERIFIED' | 'VERIFICATION_FAILED';
  blockingLabels: string[];
  diagnosticsMessage: string;
}

/** Default when the caller did not run a gateway probe at all. */
const UNKNOWN_GATEWAY_PING = UNKNOWN_PING(
  'لم يُنفَّذ فحص بوابة المسار الافتراضي — GATEWAY_REACHABLE غير مثبت.',
);

/**
 * Aggregated, honest verdict of the post-execution verification pass.
 *
 * `ping` is the INTERNET probe (external target only); `gatewayPing` is the
 * GATEWAY probe (first hop). They are deliberately separate: a reachable
 * gateway proves GATEWAY_REACHABLE and nothing more, and a failed gateway
 * probe is never reported as an internet/connection failure.
 */
export function buildOutcome(
  checks: PlanCheck[],
  ping: PingOutcome,
  pingRequired: boolean,
  gatewayPing: PingOutcome = UNKNOWN_GATEWAY_PING,
): PlanVerificationOutcome {
  const hasFailedRequired = checks.some((c) => c.required && c.state === 'FAILED');
  const hasUnknownRequired = checks.some((c) => c.required && c.state === 'UNKNOWN');
  const pingBlockingFailure = pingRequired && ping.state === 'FAILED';
  const pingBlockingUnknown = pingRequired && ping.state === 'UNKNOWN';
  // A required internet proof must be PROVEN (VERIFIED) — neither FAILED nor
  // UNKNOWN may ever be declared as a full, proven success. The gateway probe
  // is diagnostic and never blocks (and never promotes) full success.
  const canDeclareFullSuccess =
    !hasFailedRequired && !hasUnknownRequired && !pingBlockingFailure && !pingBlockingUnknown;
  const verifiedCount = checks.filter((c) => c.state === 'VERIFIED').length;

  const overallStatus: PlanVerificationOutcome['overallStatus'] = canDeclareFullSuccess
    ? 'VERIFIED_READY'
    : verifiedCount > 0 || ping.state === 'VERIFIED'
      ? 'PARTIALLY_VERIFIED'
      : 'VERIFICATION_FAILED';

  const blockingLabels: string[] = [];
  for (const c of checks) {
    if (c.required && (c.state === 'FAILED' || c.state === 'UNKNOWN')) {
      blockingLabels.push(`${c.label} (${c.state === 'FAILED' ? 'غير مطابق' : 'لم يتم التحقق'})`);
    }
  }
  if (pingBlockingFailure) blockingLabels.push('فحص الاتصال الخارجي (Ping) فشل');
  if (pingBlockingUnknown) {
    blockingLabels.push(`تعذر إثبات الاتصال الخارجي (Ping): ${ping.detail}`);
  }

  // Non-blocking gateway note: a failed/unknown GATEWAY probe is recorded as
  // a gateway-only result — never as an internet or connection failure.
  const gatewayNote =
    gatewayPing.state === 'FAILED'
      ? ` — ملاحظة GATEWAY_REACHABLE: بوابة المسار الافتراضي لا تستجيب للـ Ping (${gatewayPing.detail})، وهذه نتيجة فحص البوابة فقط وليست دليلاً على انقطاع الإنترنت.`
      : gatewayPing.state === 'UNKNOWN'
        ? ` — GATEWAY_REACHABLE غير مثبت: ${gatewayPing.detail}`
        : '';

  let diagnosticsMessage: string;
  if (canDeclareFullSuccess) {
    const pingNote =
      ping.state === 'VERIFIED'
        ? ` وإثبات الإنترنت بالفحص الخارجي (${ping.detail})`
        : ping.state === 'UNKNOWN'
          ? ` — لم يتم التحقق من الاتصال الخارجي (Ping): ${ping.detail}`
          : '';
    diagnosticsMessage = `تمت قراءة الحالة الفعلية للراوتر ومطابقتها للخطة: ${verifiedCount}/${checks.length} إعداد متحقق${pingNote}.`;
  } else if (blockingLabels.length === 0) {
    diagnosticsMessage = 'تعذر التحقق من إعدادات الراوتر بعد البرمجة.';
  } else {
    diagnosticsMessage = `تعذر إعلان نجاح كامل: ${blockingLabels.join('، ')}.`;
  }

  return {
    checks,
    ping,
    pingRequired,
    gatewayPing,
    hasFailedRequired,
    hasUnknownRequired,
    pingBlockingFailure,
    pingBlockingUnknown,
    canDeclareFullSuccess,
    verifiedCount,
    overallStatus,
    blockingLabels,
    diagnosticsMessage: diagnosticsMessage + gatewayNote,
  };
}

/** Evaluates the whole plan against live router rows (already read by caller). */
export function evaluatePlanVerification(input: {
  expectations: PlanExpectation[];
  liveRows: Record<string, Array<Record<string, string>>>;
  readErrors: Record<string, string>;
  /** INTERNET evidence — explicit external target only. */
  ping: PingOutcome;
  /** GATEWAY evidence — first-hop diagnostic, optional. */
  gatewayPing?: PingOutcome;
}): PlanVerificationOutcome {
  const checks = input.expectations.map((e) =>
    evaluateExpectation(e, input.liveRows, input.readErrors),
  );
  // Connectivity plans without an explicit `/ip/route/add` (DHCP / PPPoE)
  // still must prove their default route from the live route table instead of
  // reporting a permanent UNKNOWN badge.
  const hasDefaultRouteExpectation = input.expectations.some((e) => e.key === 'DEFAULT_ROUTE');
  if (!hasDefaultRouteExpectation && plansConnectivity(input.expectations)) {
    checks.push(
      liveDefaultRouteCheck(input.liveRows['/ip/route'], input.readErrors['/ip/route']),
    );
  }
  return buildOutcome(
    checks,
    input.ping,
    plansConnectivity(input.expectations),
    input.gatewayPing ?? UNKNOWN_GATEWAY_PING,
  );
}

export interface ReconcileOutcome {
  kind: 'MATCHED_EXISTING' | 'UPDATED_VERIFIED' | 'NOT_FOUND' | 'BLOCKED_ACTIVE_CLIENTS' | 'ERROR';
  message: string;
  changed: Record<string, string>;
  id?: string;
}

export function isReconcileVerified(outcome: ReconcileOutcome): boolean {
  return outcome.kind === 'MATCHED_EXISTING' || outcome.kind === 'UPDATED_VERIFIED';
}

/** Collections where changing an object can disrupt live clients. */
const DISRUPTIVE_COLLECTIONS = new Set([
  '/ip/pool',
  '/ip/dhcp-server',
  '/ip/dhcp-server/network',
  '/ip/address',
  '/ip/hotspot',
  '/ip/hotspot/profile',
  '/ip/hotspot/user/profile',
]);

/**
 * Shared "already exists" reconciliation: read the live object, compare it
 * attribute-by-attribute with the signed plan, and either confirm the match,
 * push a supported update + re-read, or fail. Never a blind success.
 */
export async function reconcileExistingObject(input: {
  collection: string;
  exp: PlanExpectation;
  readRows: (collection: string) => Promise<Array<Record<string, string>>>;
  applySet: (
    collection: string,
    id: string,
    attrs: Record<string, string>,
  ) => Promise<void>;
  countActiveClients?: () => Promise<number>;
}): Promise<ReconcileOutcome> {
  const { collection, exp } = input;

  let rows: Array<Record<string, string>>;
  try {
    rows = await input.readRows(collection);
  } catch (e) {
    return {
      kind: 'ERROR',
      message: `تعذر قراءة ${collection} من الراوتر: ${e instanceof Error ? e.message : String(e)}.`,
      changed: {},
    };
  }

  const existing = findExpectationRow(rows, exp.identity);
  if (!existing) {
    return {
      kind: 'NOT_FOUND',
      message: `أبلغ الراوتر أن العنصر موجود لكن تعذر العثور عليه بالقراءة الفعلية من ${collection}.`,
      changed: {},
    };
  }

  const mismatches: string[] = [];
  for (const [key, desiredValue] of Object.entries(exp.desired)) {
    if (DROP_ATTRS.has(key)) continue;
    if (SECRET_ATTRIBUTES.has(key)) continue;
    if (!attributeMatches(key, desiredValue, existing[key])) {
      mismatches.push(`${key}: (${existing[key] ?? 'غير موجود'}) ≠ (${desiredValue})`);
    }
  }

  if (mismatches.length === 0) {
    return {
      kind: 'MATCHED_EXISTING',
      message: `العنصر موجود مسبقاً وخصائصه الحالية مطابقة للخطة (تم التحقق بالقراءة الفعلية من ${collection}).`,
      changed: {},
    };
  }

  if (DISRUPTIVE_COLLECTIONS.has(collection) && input.countActiveClients) {
    let active: number;
    try {
      active = await input.countActiveClients();
    } catch (e) {
      return {
        kind: 'ERROR',
        message: `تعذر التأكد من عدم وجود مستخدمين نشطين قبل تحديث ${collection}: ${
          e instanceof Error ? e.message : String(e)
        }.`,
        changed: {},
      };
    }
    if (active > 0) {
      return {
        kind: 'BLOCKED_ACTIVE_CLIENTS',
        message: `العنصر موجود بوقيم مختلفة عن الخطة (${mismatches.join('، ')}) ويوجد ${active} مستخدم/تأجير نشط. تم إيقاف التعديل لحماية المشتركين.`,
        changed: {},
      };
    }
  }

  const liveId = existing['.id'];
  if (!liveId) {
    return {
      kind: 'ERROR',
      message: `العنصر موجود بوقيم مختلفة (${mismatches.join('، ')}) لكن تعذر تحديد معرفه (.id) لتحديثه بأمان.`,
      changed: {},
    };
  }

  const changed: Record<string, string> = {};
  for (const [key, desiredValue] of Object.entries(exp.desired)) {
    if (DROP_ATTRS.has(key)) continue;
    if (SECRET_ATTRIBUTES.has(key)) continue;
    if (!attributeMatches(key, desiredValue, existing[key])) changed[key] = desiredValue;
  }

  if (Object.keys(changed).length === 0) {
    return {
      kind: 'MATCHED_EXISTING',
      message: 'العنصر موجود مسبقاً ومطابق للخطة بعد المقارنة الفعلية.',
      changed: {},
    };
  }

  try {
    await input.applySet(collection, liveId, changed);
  } catch (e) {
    return {
      kind: 'ERROR',
      message: `فشل تحديث ${collection}: ${e instanceof Error ? e.message : String(e)}.`,
      changed,
    };
  }

  let rowsAfter: Array<Record<string, string>>;
  try {
    rowsAfter = await input.readRows(collection);
  } catch (e) {
    return {
      kind: 'ERROR',
      message: `تم التحديث لكن تعذر إعادة قراءة ${collection} للتحقق منه: ${
        e instanceof Error ? e.message : String(e)
      }.`,
      changed,
    };
  }

  const after = findExpectationRow(rowsAfter, exp.identity);
  const recheckMismatches: string[] = [];
  if (after) {
    for (const [key, desiredValue] of Object.entries(exp.desired)) {
      if (DROP_ATTRS.has(key)) continue;
      if (SECRET_ATTRIBUTES.has(key)) continue;
      if (!attributeMatches(key, desiredValue, after[key])) {
        recheckMismatches.push(`${key}: (${after[key] ?? 'غير موجود'}) ≠ (${desiredValue})`);
      }
    }
  }

  if (!after || recheckMismatches.length > 0) {
    return {
      kind: 'ERROR',
      message: !after
        ? `فشل التحقق بعد تحديث ${collection}: العنصر غير موجود عند إعادة القراءة.`
        : `فشل التحقق بعد تحديث ${collection}: القيم الحالية لا تطابق الخطة (${recheckMismatches.join('، ')}).`,
      changed,
    };
  }

  return {
    kind: 'UPDATED_VERIFIED',
    message: `العنصر موجود مسبقاً بقيم مختلفة (${Object.keys(changed).join(', ')}) — تم تحديثه بأمان وإعادة قراءته ومطابقته للخطة.`,
    changed,
    id: liveId,
  };
}

/** Binary-API word form of the `set` command used by reconciliation. */
export function buildSetCommandWords(
  collection: string,
  id: string,
  attrs: Record<string, string>,
): string[] {
  const words = [`${collection}/set`, `=.id=${id}`];
  for (const [key, value] of Object.entries(attrs)) {
    if (DROP_ATTRS.has(key)) continue;
    words.push(`=${key}=${value}`);
  }
  return words;
}

/** Normalizes one REST row (dynamic values) into the string map used above. */
export function restRowToStrings(row: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      out[key] = value.map((v) => String(v)).join(',');
    } else if (typeof value === 'boolean') {
      out[key] = value ? 'yes' : 'no';
    } else {
      out[key] = String(value);
    }
  }
  return out;
}

export function looksLikeIpv4(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value.trim());
}

/**
 * True only for a PUBLIC IPv4 address. The external internet-evidence target
 * must be routable on the internet — private (RFC1918), loopback, link-local,
 * CGNAT (100.64/10), TEST-NET, benchmarking, multicast and reserved ranges
 * are all rejected so a gateway or LAN address can never masquerade as proof
 * of internet access.
 */
export function isPublicIpv4(value: string): boolean {
  const parts = value.trim().split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n > 255) return false;
    octets.push(n);
  }
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false; // 0/8, 10/8, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a === 192 && b === 168) return false; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IANA + TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51) return false; // TEST-NET-2
  if (a === 203 && b === 0) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast (224/4) + reserved (240/4) + broadcast
  return true;
}

export interface InternetProbeTarget {
  /** The validated external target, or null when no reliable test is possible. */
  target: string | null;
  /** Explicit reason why no external probe can run (null when target is valid). */
  reason: string | null;
}

/**
 * Validates the EXPLICIT "internet test destination". It is never defaulted:
 * without a supplied public IPv4 there is no internet evidence and the verdict
 * stays UNKNOWN (never a success, never a proven failure). Private/loopback/
 * link-local/CGNAT addresses are rejected with an explicit reason, and domains
 * are rejected too — resolving one would mix DNS health into the internet
 * verdict (a DNS outage must not be reported as an internet outage).
 */
export function resolveInternetProbeTarget(raw?: string | null): InternetProbeTarget {
  const value = (raw ?? '').trim();
  if (!value) {
    return {
      target: null,
      reason:
        'لم يُحدد هدف فحص خارجي صريح (وجهة اختبار الإنترنت) — إثبات الإنترنت يبقى UNKNOWN دون فحص خارجي موثوق.',
    };
  }
  if (!looksLikeIpv4(value)) {
    return {
      target: null,
      reason: `وجهة اختبار الإنترنت «${value}» ليست عنوان IPv4 صالحاً — يُقبل IPv4 عام فقط (بدون DNS حتى لا يُخلط بين عطل DNS وانقطاع الإنترنت).`,
    };
  }
  if (!isPublicIpv4(value)) {
    return {
      target: null,
      reason: `وجهة اختبار الإنترنت «${value}» ليست عنواناً عاماً — العناوين الخاصة/الحلقة المحلية/المرحلية لا تصلح دليلاً على الوصول للإنترنت.`,
    };
  }
  return { target: value, reason: null };
}

/**
 * GATEWAY ping target derived from the plan (default-route gateway, then WAN
 * address). Diagnostic first-hop probe only — never internet evidence.
 */
export function derivePingTarget(expectations: PlanExpectation[]): string | null {
  for (const e of expectations) {
    if (e.key === 'DEFAULT_ROUTE') {
      const gw = (e.desired['gateway'] ?? '').split('%')[0].trim();
      if (looksLikeIpv4(gw)) return gw;
    }
  }
  let bridgeName: string | undefined;
  for (const e of expectations) {
    if (e.key.startsWith('BRIDGE:')) {
      bridgeName = e.desired['name'];
      break;
    }
  }
  for (const e of expectations) {
    if (e.key.startsWith('IP_ADDRESS:')) {
      const iface = e.desired['interface'] ?? '';
      if (iface.length > 0 && iface !== bridgeName) {
        const addr = (e.desired['address'] ?? '').split('/')[0].trim();
        if (looksLikeIpv4(addr)) return addr;
      }
    }
  }
  return null;
}
