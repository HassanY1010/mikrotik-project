// =============================================================================
// HOTSPOT NETWORK PRECONDITIONS (read-only)
// =============================================================================
// Why this exists:
//   Portal publishing used to read ONLY `/file/print`, `/ip/hotspot/print` and
//   `/ip/hotspot/profile/print`. Everything that actually decides whether a
//   client device sees the login page — addressing, interfaces, bridge
//   membership, DHCP, DNS — was never read, so "3 files uploaded + html-directory
//   switched" could be reported while the captive portal served nobody.
//
// This module is PURE: it takes already-read RouterOS rows and derives an
// honest stage result. The reads themselves happen on each publish path (API,
// LAN Agent, Flutter) through `readNetworkPreconditionReads`, which is
// deliberately tolerant: a failed read yields NOT_TESTED — never a pass and
// never a publish failure. Nothing here ever writes to the router.
// =============================================================================

import type { PublishVerificationStage } from './hotspot-target-resolution';

export type RouterRow = Record<string, string | undefined>;

export interface NetworkPreconditionReads {
  /** `/ip/address/print` */
  ipAddresses: RouterRow[];
  /** `/interface/print` */
  interfaces: RouterRow[];
  /** `/interface/bridge/port/print` */
  bridgePorts: RouterRow[];
  /** `/ip/dhcp-server/print` */
  dhcpServers: RouterRow[];
  /** `/ip/dhcp-server/network/print` */
  dhcpNetworks: RouterRow[];
  /** `/ip/dns/print` (first row, or null when unreadable) */
  dns: RouterRow | null;
  /** `/ip/hotspot/print` (already read by every publish path) */
  hotspotServers: RouterRow[];
  /** The resolved hotspot profile row (already read by every publish path) */
  profile: RouterRow | null;
  /**
   * Labels of the reads that FAILED (see `readNetworkPreconditionReads`).
   * Without this an empty list is indistinguishable from "the router really
   * has no rows", and a failed read would be misreported as a proven breakage
   * (e.g. `DHCP_MISSING`) instead of NOT_TESTED.
   */
  readFailed?: string[];
}

export interface NetworkPreconditionContext {
  /**
   * Interface of the Hotspot server the resolver picked. Never guessed here:
   * it comes from the resolver (and ultimately from the operator's
   * `clientInterface` when there is ambiguity).
   */
  serverInterface?: string | null;
  /** Explicit operator selection, when the UI provided one. */
  clientInterface?: string | null;
}

export type NetworkPreconditionStatus = 'PASS' | 'FAIL' | 'NOT_TESTED';

export interface NetworkPreconditionCheck {
  /** Stable machine code, e.g. `DHCP_DISABLED`. */
  code: string;
  label: string;
  status: NetworkPreconditionStatus;
  detail: string;
}

export interface NetworkPreconditionResult {
  status: NetworkPreconditionStatus;
  detail: string;
  checks: NetworkPreconditionCheck[];
}

const YES = new Set(['yes', 'true', '1']);

function row(rowValue: RouterRow | null | undefined, key: string): string {
  if (!rowValue) return '';
  return String(rowValue[key] ?? '').trim();
}

function isYes(value: string): boolean {
  return YES.has(value.trim().toLowerCase());
}

/** `192.168.88.1/24` → numeric network + prefix (null when unparsable). */
export function parseCidr(cidr: string): { network: number; prefix: number } | null {
  const [ip, prefixText] = String(cidr ?? '').trim().split('/');
  const octets = ip.split('.').map((o) => Number(o));
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const value =
    ((octets[0] << 24) >>> 0) + ((octets[1] << 16) >>> 0) + ((octets[2] << 8) >>> 0) + (octets[3] >>> 0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: (value & mask) >>> 0, prefix };
}

/** True when `ip` (bare or with prefix) falls inside `cidr`. */
export function ipInCidr(ip: string, cidr: string): boolean {
  const parsedIp = parseCidr(ip.includes('/') ? ip : `${ip}/32`);
  const parsedNet = parseCidr(cidr);
  if (!parsedIp || !parsedNet) return false;
  const mask = parsedNet.prefix === 0 ? 0 : (0xffffffff << (32 - parsedNet.prefix)) >>> 0;
  return ((parsedIp.network & mask) >>> 0) === parsedNet.network;
}

function interfaceExists(interfaces: RouterRow[], name: string): { exists: boolean; disabled: boolean } {
  const match = interfaces.find((r) => row(r, 'name') === name || row(r, '.id') === name);
  if (!match) return { exists: false, disabled: false };
  return { exists: true, disabled: isYes(row(match, 'disabled')) };
}

function isBridgeInterface(interfaces: RouterRow[], name: string): boolean {
  const match = interfaces.find((r) => row(r, 'name') === name);
  return !!match && row(match, 'type') === 'bridge';
}

function bridgeOfPort(bridgePorts: RouterRow[], portName: string): string {
  const match = bridgePorts.find((r) => row(r, 'interface') === portName);
  return match ? row(match, 'bridge') : '';
}

/**
 * Read-only discovery of everything the publish path needs to judge whether
 * the client network can actually be served. Every individual read is
 * isolated: one unsupported/failed command degrades that slice to `null` and
 * is reported as NOT_TESTED instead of failing the publish.
 */
export type RouterCommandExecutor = (command: string[]) => Promise<unknown>;

function asRows(result: unknown): RouterRow[] {
  if (Array.isArray(result)) return result as RouterRow[];
  if (result && typeof result === 'object') return [result as RouterRow];
  return [];
}

export async function readNetworkPreconditionReads(
  execute: RouterCommandExecutor,
  baseline: { hotspotServers: RouterRow[]; profile: RouterRow | null },
): Promise<{ reads: NetworkPreconditionReads; errors: string[] }> {
  const errors: string[] = [];
  const safe = async (label: string, command: string[], single = false): Promise<RouterRow[] | null> => {
    try {
      const result = await execute(command);
      const rows = asRows(result);
      return single ? rows.slice(0, 1) : rows;
    } catch (err) {
      errors.push(`${label}: ${(err as Error)?.message ?? String(err)}`);
      return null;
    }
  };

  const [ipAddresses, interfaces, bridgePorts, dhcpServers, dhcpNetworks, dnsRows] = await Promise.all([
    safe('ip-address', ['/ip/address/print']),
    safe('interface', ['/interface/print']),
    safe('bridge-port', ['/interface/bridge/port/print']),
    safe('dhcp-server', ['/ip/dhcp-server/print']),
    safe('dhcp-network', ['/ip/dhcp-server/network/print']),
    safe('dns', ['/ip/dns/print'], true),
  ]);

  // Which slices are `[]` because the READ FAILED (not because the router
  // has no rows) — the evaluator needs this to stay NOT_TESTED instead of
  // claiming a proven breakage such as DHCP_MISSING.
  const readFailed = errors.map((e) => e.split(':')[0].trim());

  return {
    reads: {
      ipAddresses: ipAddresses ?? [],
      interfaces: interfaces ?? [],
      bridgePorts: bridgePorts ?? [],
      dhcpServers: dhcpServers ?? [],
      dhcpNetworks: dhcpNetworks ?? [],
      dns: dnsRows && dnsRows.length > 0 ? dnsRows[0] : null,
      hotspotServers: baseline.hotspotServers,
      profile: baseline.profile,
      readFailed,
    },
    errors,
  };
}

/**
 * Evaluates the six network preconditions. Never throws, never writes, and
 * never claims PASS on missing evidence: an undeterminable check is
 * NOT_TESTED and carries `UNKNOWN` / `REQUIRES_USER_SELECTION` in its detail
 * so the UI can ask the operator instead of guessing.
 */
export function evaluateNetworkPreconditions(
  reads: NetworkPreconditionReads,
  context: NetworkPreconditionContext = {},
): NetworkPreconditionResult {
  const checks: NetworkPreconditionCheck[] = [];
  const serverInterface = String(context.serverInterface ?? '').trim();
  const clientInterface = String(context.clientInterface ?? '').trim();
  const profile = reads.profile;
  const hotspotAddress = row(profile, 'hotspot-address');
  const dnsName = row(profile, 'dns-name');
  // Reads that failed outright: their empty lists must degrade to NOT_TESTED,
  // never be misread as "the router proved the row is absent".
  const failedReads = new Set(reads.readFailed ?? []);

  // 1) The hotspot server's interface must exist and be enabled.
  if (!serverInterface) {
    checks.push({
      code: 'UNKNOWN_SERVER_INTERFACE',
      label: 'واجهة خادم الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لم يُحدَّد اسم واجهة خادم الهوتسبوت — لا يمكن إثبات وجودها.',
    });
  } else if (reads.interfaces.length === 0) {
    checks.push({
      code: 'INTERFACE_READ_FAILED',
      label: 'واجهة خادم الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: تعذرت قراءة /interface/print — لا يمكن إثبات حالة الواجهة.',
    });
  } else {
    const found = interfaceExists(reads.interfaces, serverInterface);
    if (!found.exists) {
      checks.push({
        code: 'INTERFACE_MISSING',
        label: 'واجهة خادم الهوتسبوت',
        status: 'FAIL',
        detail: `الواجهة (${serverInterface}) غير موجودة في /interface/print — الخادم لا يمكن أن يخدم أي عميل.`,
      });
    } else if (found.disabled) {
      checks.push({
        code: 'INTERFACE_DISABLED',
        label: 'واجهة خادم الهوتسبوت',
        status: 'FAIL',
        detail: `الواجهة (${serverInterface}) موجودة لكنها معطّلة (disabled=yes).`,
      });
    } else {
      checks.push({
        code: 'INTERFACE_OK',
        label: 'واجهة خادم الهوتسبوت',
        status: 'PASS',
        detail: `الواجهة (${serverInterface}) موجودة ومفعّلة.`,
      });
    }
  }

  // 2) The interface must be structurally associated with the client network.
  if (clientInterface && serverInterface && clientInterface !== serverInterface) {
    checks.push({
      code: 'CLIENT_INTERFACE_MISMATCH',
      label: 'مطابقة واجهة العملاء',
      status: 'FAIL',
      detail: `واجهة العملاء المختارة (${clientInterface}) لا تطابق واجهة خادم الهوتسبوت (${serverInterface}).`,
    });
  } else if (!serverInterface || reads.interfaces.length === 0) {
    checks.push({
      code: 'UNKNOWN_CLIENT_NETWORK',
      label: 'مطابقة واجهة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا توجد بيانات كافية لإثبات ارتباط الواجهة بشبكة العملاء.',
    });
  } else if (isBridgeInterface(reads.interfaces, serverInterface)) {
    checks.push({
      code: 'CLIENT_NETWORK_BRIDGE',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: `(${serverInterface}) جسر (bridge) — الجسر هو شبكة L2 الخاصة بالعملاء.`,
    });
  } else if (bridgeOfPort(reads.bridgePorts, serverInterface)) {
    const bridge = bridgeOfPort(reads.bridgePorts, serverInterface);
    checks.push({
      code: 'CLIENT_NETWORK_BRIDGE_PORT',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: `(${serverInterface}) عضو في الجسر (${bridge}) — مرتبط بشبكة العملاء.`,
    });
  } else if (reads.ipAddresses.some((a) => row(a, 'interface') === serverInterface)) {
    checks.push({
      code: 'CLIENT_NETWORK_DIRECT',
      label: 'مطابقة واجهة العملاء',
      status: 'PASS',
      detail: `(${serverInterface}) واجهة L3 مباشرة تحمل عنواناً — مرتبطة بالشبكة المحلية.`,
    });
  } else {
    checks.push({
      code: 'REQUIRES_USER_SELECTION',
      label: 'مطابقة واجهة العملاء',
      status: 'NOT_TESTED',
      detail:
        'REQUIRES_USER_SELECTION: الواجهة ليست جسراً ولا عضو جسر ولا تحمل عنواناً — ' +
        'لا يمكن إثبات ارتباطها بشبكة العملاء دون اختيار صريح من المشغّل.',
    });
  }

  // 3) `hotspot-address` must be assigned to that interface (or its bridge).
  if (!profile) {
    checks.push({
      code: 'PROFILE_READ_FAILED',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لم تُقرأ بروفايل الهوتسبوت — لا يمكن التحقق من hotspot-address.',
    });
  } else if (!hotspotAddress) {
    checks.push({
      code: 'HOTSPOT_ADDRESS_NOT_SET',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: البروفايل لا يحدد hotspot-address — لا يمكن إثبات العنونة.',
    });
  } else if (reads.ipAddresses.length === 0) {
    checks.push({
      code: 'ADDRESS_READ_FAILED',
      label: 'عنوان الهوتسبوت',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: تعذرت قراءة /ip/address/print — لا يمكن التحقق من وجود العنوان.',
    });
  } else {
    const owner = reads.ipAddresses.find((a) => ipInCidr(hotspotAddress, row(a, 'address')));
    if (!owner) {
      checks.push({
        code: 'HOTSPOT_ADDRESS_NOT_LOCAL',
        label: 'عنوان الهوتسبوت',
        status: 'FAIL',
        detail: `hotspot-address (${hotspotAddress}) غير مُسنَد إلى أي واجهة في /ip/address — لا يمكن الوصول إليه من العملاء.`,
      });
    } else {
      const ownerInterface = row(owner, 'interface');
      const ownerBridge = bridgeOfPort(reads.bridgePorts, ownerInterface);
      const serverBridge = bridgeOfPort(reads.bridgePorts, serverInterface);
      if (!serverInterface) {
        // The address exists, but the Hotspot server's interface is unknown:
        // alignment cannot be judged either way — UNKNOWN, never a FAIL.
        checks.push({
          code: 'HOTSPOT_ADDRESS_ALIGNMENT_UNKNOWN',
          label: 'عنوان الهوتسبوت',
          status: 'NOT_TESTED',
          detail: `UNKNOWN: hotspot-address (${hotspotAddress}) مُسنَد على (${ownerInterface}) لكن واجهة خادم الهوتسبوت غير معروفة — لا يمكن إثبات التوافق أو نفيه.`,
        });
      } else {
        const aligned =
          ownerInterface === serverInterface ||
          (serverBridge !== '' && ownerInterface === serverBridge) ||
          (ownerBridge !== '' && ownerBridge === serverInterface);
        checks.push(
          aligned
            ? {
                code: 'HOTSPOT_ADDRESS_ON_INTERFACE',
                label: 'عنوان الهوتسبوت',
                status: 'PASS',
                detail: `hotspot-address (${hotspotAddress}) مُسنَد على (${ownerInterface}) وهو نفس واجهة الخادم/جسرها.`,
              }
            : {
                code: 'HOTSPOT_ADDRESS_WRONG_INTERFACE',
                label: 'عنوان الهوتسبوت',
                status: 'FAIL',
                detail: `hotspot-address (${hotspotAddress}) مُسنَد على (${ownerInterface}) بينما خادم الهوتسبوت على (${serverInterface}) — الشبكات غير متسقة.`,
              },
        );
      }
    }
  }

  // 4) DHCP must exist and be enabled for the client network.
  if (reads.dhcpServers.length === 0) {
    checks.push(
      failedReads.has('dhcp-server')
        ? {
            code: 'DHCP_READ_FAILED',
            label: 'خادم DHCP',
            status: 'NOT_TESTED',
            detail: 'UNKNOWN: تعذرت قراءة /ip/dhcp-server/print — لا يمكن إثبات وجود DHCP أو نفيه.',
          }
        : {
            code: 'DHCP_MISSING',
            label: 'خادم DHCP',
            status: 'FAIL',
            detail: 'لا يوجد أي خادم DHCP (/ip/dhcp-server) — العميل لن يحصل على عنوان ولن يرى الصفحة أصلاً.',
          },
    );
  } else {
    const related = reads.dhcpServers.filter((d) => {
      const dhcpIface = row(d, 'interface');
      if (!serverInterface) return false;
      return (
        dhcpIface === serverInterface ||
        dhcpIface === bridgeOfPort(reads.bridgePorts, serverInterface) ||
        bridgeOfPort(reads.bridgePorts, dhcpIface) === serverInterface
      );
    });
    const enabledRelated = related.filter((d) => !isYes(row(d, 'disabled')));
    if (related.length > 0 && enabledRelated.length === 0) {
      checks.push({
        code: 'DHCP_DISABLED',
        label: 'خادم DHCP',
        status: 'FAIL',
        detail: `خوادم DHCP على واجهة (${serverInterface}) موجودة لكنها معطّلة (disabled=yes).`,
      });
    } else if (enabledRelated.length > 0) {
      checks.push({
        code: 'DHCP_OK',
        label: 'خادم DHCP',
        status: 'PASS',
        detail: `يوجد خادم DHCP مفعّل (${row(enabledRelated[0], 'name')}) على شبكة العملاء.`,
      });
    } else {
      checks.push({
        code: 'REQUIRES_USER_SELECTION',
        label: 'خادم DHCP',
        status: 'NOT_TESTED',
        detail:
          'REQUIRES_USER_SELECTION: يوجد خوادم DHCP لكن لا واحد منها على واجهة خادم الهوتسبوت — ' +
          'قد تكون DHCP على شبكة أخرى؛ يلزم تأكيد الواجهة من المشغّل.',
      });
    }
  }

  // 5) The DHCP network must cover the hotspot address.
  if (!hotspotAddress || reads.ipAddresses.length === 0) {
    checks.push({
      code: 'CLIENT_NETWORK_UNKNOWN',
      label: 'اتساق شبكة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا يتوفر hotspot-address أو قراءة العناوين لمقارنة شبكة DHCP.',
    });
  } else if (reads.dhcpNetworks.length === 0) {
    checks.push({
      code: 'DHCP_NETWORK_MISSING',
      label: 'اتساق شبكة العملاء',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: لا توجد شبكات DHCP (/ip/dhcp-server/network) للمقارنة.',
    });
  } else {
    const covering = reads.dhcpNetworks.find((n) => ipInCidr(hotspotAddress, row(n, 'network')));
    checks.push(
      covering
        ? {
            code: 'CLIENT_NETWORK_CONSISTENT',
            label: 'اتساق شبكة العملاء',
            status: 'PASS',
            detail: `شبكة DHCP (${row(covering, 'network')}) تغطي hotspot-address (${hotspotAddress}).`,
          }
        : {
            code: 'HOTSPOT_ADDRESS_OUTSIDE_DHCP_NETWORK',
            label: 'اتساق شبكة العملاء',
            status: 'FAIL',
            detail: `hotspot-address (${hotspotAddress}) خارج كل شبكات DHCP (${reads.dhcpNetworks
              .map((n) => row(n, 'network'))
              .filter(Boolean)
              .join('، ')}) — العميل على شبكة DHCP لن يصل إلى صفحة الدخول.`,
          },
    );
  }

  // 6) DNS must be able to answer for the configured portal hostname.
  if (!dnsName) {
    checks.push({
      code: 'DNS_NAME_NOT_SET',
      label: 'اسم مضيف البوابة',
      status: 'NOT_TESTED',
      detail: 'UNKNOWN: البروفايل لا يحدد dns-name — لا يوجد اسم مضيف للاختبار.',
    });
  } else if (!reads.dns) {
    checks.push({
      code: 'DNS_READ_FAILED',
      label: 'اسم مضيف البوابة',
      status: 'NOT_TESTED',
      detail: `UNKNOWN: تعذرت قراءة /ip/dns/print — لا يمكن إثبات قدرة الراوتر على حل (${dnsName}).`,
    });
  } else if (isYes(row(reads.dns, 'allow-remote-requests'))) {
    checks.push({
      code: 'DNS_SERVING',
      label: 'اسم مضيف البوابة',
      status: 'PASS',
      detail: `الراوتر يخدم DNS (allow-remote-requests=yes) ويمكنه حل (${dnsName}).`,
    });
  } else {
    checks.push({
      code: 'DNS_NOT_SERVING_CLIENTS',
      label: 'اسم مضيف البوابة',
      status: 'FAIL',
      detail: `allow-remote-requests=no — الراوتر لا يخدم DNS للعملاء، لذا لن يُحل (${dnsName}) ولن يصل العميل إلى الرابط.`,
    });
  }

  const failed = checks.filter((c) => c.status === 'FAIL');
  const untested = checks.filter((c) => c.status === 'NOT_TESTED');
  const status: NetworkPreconditionStatus =
    failed.length > 0 ? 'FAIL' : untested.length > 0 ? 'NOT_TESTED' : 'PASS';
  const summary =
    failed.length > 0
      ? `فشل ${failed.length} من ${checks.length} فحص شبكة: ${failed.map((c) => c.code).join('، ')}`
      : untested.length > 0
        ? `لم يُثبَت ${untested.length} من ${checks.length} فحص شبكة: ${untested
            .map((c) => c.code)
            .join('، ')}`
        : `اجتاز ${checks.length} فحص شبكة (العنونة، الواجهة، DHCP، DNS).`;

  return { status, detail: summary, checks };
}

/** Converts the evaluation into the shared publish-verification stage shape. */
export function networkPreconditionStage(result: NetworkPreconditionResult): PublishVerificationStage {
  const perCheck = result.checks
    .map((c) => `• [${c.status}] ${c.code}: ${c.detail}`)
    .join('\n');
  return { status: result.status, detail: `${result.detail}\n${perCheck}` };
}
