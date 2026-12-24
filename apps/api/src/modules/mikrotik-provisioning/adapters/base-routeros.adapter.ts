import type {
  AdapterStageCommandInput,
  IRouterOsAdapter,
} from './routeros-adapter.interface';
import type {
  FullRouterDiscoveryReport,
  PlannedCommandSpec,
  ProvisioningStageId,
  ResourceResolutionIssue,
  RouterOsMajorFamily,
} from '../interfaces/auto-provisioning.interface';
import { isValidIpv4Cidr, isValidRouterOsId } from '../../../core/security/snapshot-integrity.util';
import { resolveReportCollectionReads } from '../../../core/discovery/collection-read.util';
import {
  findOverlappingPool,
  parseRouterOsRangeList,
  routerOsRangesEqual,
} from '../../../core/mikrotik/ip-range.util';
import { maskExecutionWords } from '../utils/secret-redactor.util';
import { CANONICAL_DEFAULTS } from '../constants/canonical-scripts';
import { lintRouterosWords } from '@mikrotik-saas/shared-types';

/**
 * Creation decision for a proven-absent (exact-range) pool — see
 * `resolvePoolTarget`. `null` means "no creation decision may be derived"
 * (unknown read or an exact-range pool already owns the range).
 */
type PoolCreationDecision = {
  rangeValid: boolean;
  overlap: { name: string; token: string; unparseable: boolean } | null;
  nameTaken: boolean;
  existingRanges: string;
  createName: string;
  alternate: boolean;
} | null;

/**
 * Deterministic subnet suffix for alternate resource names: the first three
 * octets of the desired range's first address (`10.5.50.10-…` → `10.5.50`),
 * so the example collision `HOTSPOT` + `10.5.50.0/24` yields `HOTSPOT-10.5.50`.
 * Falls back to `pool` when the range carries no parseable IPv4 address
 * (the invalid-range conflict is raised by the caller in that case anyway).
 */
function poolRangeSuffix(desiredRange: string): string {
  const firstAddress = desiredRange.split(',')[0].split('-')[0].trim();
  const octets = firstAddress.split('.');
  if (octets.length === 4 && octets.every((o) => /^\d{1,3}$/.test(o))) {
    return octets.slice(0, 3).join('.');
  }
  return '';
}

/**
 * First free name in the deterministic sequence `base`, `base-2`, `base-3`, …
 * — never a random suffix, so a re-run against the same router state derives
 * the SAME name (idempotent re-planning, no duplicate resources).
 */
function pickAvailableName(base: string, isTaken: (name: string) => boolean): string {
  if (!isTaken(base)) return base;
  let attempt = 2;
  while (isTaken(`${base}-${attempt}`)) attempt += 1;
  return `${base}-${attempt}`;
}

/**
 * Deterministic base name for the alternate DHCP Server created when the
 * desired name (`Mikrotik`) is held by an independent server on another
 * interface: `DHCP-HOTSPOT`, then `DHCP-HOTSPOT-2`, `-3`, … — chosen by the
 * approved design (2026-12), never random, so a re-run derives the SAME
 * name and reuses the created server instead of duplicating it.
 */
const DHCP_SERVER_ALTERNATE_BASE = 'DHCP-HOTSPOT';

/**
 * Separates NAME COLLISION from RANGE OVERLAP for a proven-absent pool
 * (no exact-range match exists):
 *
 *   1. an unparseable desired range → no creation (caller raises the conflict);
 *   2. ANY existing pool overlapping the desired range — the same-name pool
 *      included — is a REAL overlap and blocks under every name (caller
 *      raises the conflict; `createName` stays the desired name);
 *   3. otherwise a merely TAKEN name yields a deterministic alternate
 *      (`HOTSPOT` + `10.5.50.x` → `HOTSPOT-10.5.50`, then `-2`, …) and the
 *      existing pool is NEVER resized, renamed or deleted.
 */
function resolvePoolTargetCreation(
  pools: Array<{ name: string; ranges?: string }>,
  desiredName: string,
  desiredRange: string,
): PoolCreationDecision {
  const parsed = parseRouterOsRangeList(desiredRange);
  const rangeValid = parsed.invalid.length === 0 && parsed.intervals.length > 0;
  const overlap = rangeValid ? findOverlappingPool(pools, parsed.intervals) : null;
  const sameNamePool = pools.find((p) => p.name === desiredName);

  let createName = desiredName;
  let alternate = false;
  if (sameNamePool && rangeValid && !overlap) {
    const suffix = poolRangeSuffix(desiredRange);
    const base = suffix ? `${desiredName}-${suffix}` : `${desiredName}-pool`;
    const used = new Set(pools.map((p) => p.name));
    createName = pickAvailableName(base, (candidate) => used.has(candidate));
    alternate = true;
  }

  return {
    rangeValid,
    overlap,
    nameTaken: Boolean(sameNamePool),
    existingRanges: sameNamePool ? String(sameNamePool.ranges || '').trim() : '',
    createName,
    alternate,
  };
}

/**
 * Shared base adapter containing version-agnostic network provisioning logic
 * so ROS6 and ROS7 adapters only specialize genuinely divergent RouterOS paths
 * (Wireless vs WiFi/WiFiWave2, NTP client vs servers table, RSC export flags, Scripts).
 */
export abstract class BaseRouterOsAdapter implements IRouterOsAdapter {
  abstract readonly family: RouterOsMajorFamily;

  protected makeCmd(
    order: number,
    stage: ProvisioningStageId,
    description: string,
    executionWords: string[],
    opts?: {
      idempotent?: boolean;
      safeToRetry?: boolean;
      checkExistingStrategy?: string;
      rollbackWords?: string[];
      createdResourceType?: string;
    },
  ): PlannedCommandSpec {
    const maskedWords = maskExecutionWords(executionWords);
    const maskedStr = maskedWords.join(' ');
    return {
      order,
      stage,
      description,
      commandMasked: maskedStr,
      executionWords,
      cliPreview: maskedStr,
      idempotent: opts?.idempotent ?? true,
      safeToRetry: opts?.safeToRetry ?? false,
      checkExistingStrategy: opts?.checkExistingStrategy,
      rollbackWords: opts?.rollbackWords,
      createdResourceType: opts?.createdResourceType,
    };
  }

  protected extractSubnetBase(ipWithCidr?: string | null): string {
    if (!ipWithCidr || !isValidIpv4Cidr(ipWithCidr)) return '10.5.50';
    const parts = ipWithCidr.split('/')[0].split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
  }

  protected extractNetworkCidr(ipWithCidr?: string | null): string {
    if (!ipWithCidr || !isValidIpv4Cidr(ipWithCidr)) return '10.5.50.0/24';
    const [ipPart, cidr = '24'] = ipWithCidr.split('/');
    const octets = ipPart.split('.').map(Number);
    const prefix = Number(cidr);
    if (prefix <= 0 || prefix > 32) return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    const mask = (~((1 << (32 - prefix)) - 1)) >>> 0;
    const ipInt =
      ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
    const netInt = (ipInt & mask) >>> 0;
    return `${(netInt >>> 24) & 255}.${(netInt >>> 16) & 255}.${(netInt >>> 8) & 255}.${netInt & 255}/${prefix}`;
  }

  protected generateDefaultPoolRange(ipWithCidr?: string | null): string {
    const base = this.extractSubnetBase(ipWithCidr);
    return `${base}.10-${base}.254`;
  }

  /** Records a fail-closed resource resolution issue on the planning input. */
  protected pushResolutionIssue(
    input: AdapterStageCommandInput,
    issue: ResourceResolutionIssue,
  ): void {
    input.resolutionIssues?.push(issue);
  }

  /**
   * Records a non-blocking decision notice (a resource safely REUSED, usually
   * under a different name). Surfaced to the operator as an INFO warning so a
   * cross-flow reuse is never a silent no-op — and never a block either.
   */
  protected pushResourceNotice(input: AdapterStageCommandInput, message: string): void {
    input.resourceNotices?.push(message);
  }

  /**
   * PROPERTY-based IP Pool resolution shared by the DHCP and Hotspot stages.
   *
   * The desired RANGE decides which existing pool is usable — a pool NAME
   * never proves ownership (the advanced flow creates `hs-pool-sudafi`, the
   * smart flow looks for `HOTSPOT`; both are legitimate owners of the same
   * range). Exactly one exact-range pool → reuse it under its REAL name so
   * DHCP and Hotspot reference the same pool that actually exists; several →
   * the caller must surface an explicit CONFLICT (never a silent pick);
   * none → the caller applies the creation decision carried in `creation`.
   *
   * NAME COLLISION and RANGE OVERLAP are resolved SEPARATELY (approved
   * design, incident 2026-12): a real overlap always blocks (under any
   * name), while a merely TAKEN name with a non-overlapping range never
   * blocks — it yields a deterministic alternate `createName` and the
   * existing pool is left completely untouched (no resize, no rename, no
   * delete). `creation` is `null` unless the pool list was proven read and
   * no exact-range pool exists (an unknown read can never authorize a
   * name-availability decision).
   */
  protected resolvePoolTarget(input: AdapterStageCommandInput): {
    desiredName: string;
    desiredRange: string;
    effectiveName: string;
    exactMatches: Array<{ name: string; ranges: string }>;
    readState: 'OK' | 'FAILED' | 'NOT_READ';
    creation: PoolCreationDecision;
  } {
    const { config, discovery } = input;
    const gatewayCidr = (config.lan.gatewayIp || CANONICAL_DEFAULTS.GATEWAY_IP).trim();
    const desiredName = (config.lan.poolName || CANONICAL_DEFAULTS.POOL_NAME).trim();
    const desiredRange =
      config.lan.poolRange?.trim() ||
      (gatewayCidr === CANONICAL_DEFAULTS.GATEWAY_IP
        ? CANONICAL_DEFAULTS.POOL_RANGE
        : this.generateDefaultPoolRange(gatewayCidr));
    const readState = this.collectionRead(discovery, 'pools');
    const exactMatches =
      readState === 'OK'
        ? discovery.pools
            .filter((p) => routerOsRangesEqual(String(p.ranges || '').trim(), desiredRange))
            .map((p) => ({ name: p.name, ranges: String(p.ranges || '').trim() }))
        : [];

    let creation: PoolCreationDecision = null;
    if (readState === 'OK' && exactMatches.length === 0) {
      creation = resolvePoolTargetCreation(discovery.pools, desiredName, desiredRange);
    }

    return {
      desiredName,
      desiredRange,
      effectiveName:
        exactMatches.length === 1
          ? exactMatches[0].name
          : creation
            ? creation.createName
            : desiredName,
      exactMatches,
      readState,
      creation,
    };
  }

  /** Authoritative read state of a discovery collection for this report. */
  protected collectionRead(
    discovery: FullRouterDiscoveryReport,
    collection: string,
  ): 'OK' | 'FAILED' | 'NOT_READ' {
    return resolveReportCollectionReads(discovery, collection);
  }

  /**
   * Active Hotspot sessions state (OK / FAILED / NOT_READ) for this report.
   * The CLEAN_SETUP cleanup may only remove a foreign Hotspot server after a
   * proven 'OK' read that recorded a ZERO count — an unread or failed read
   * can never prove that nobody is currently connected (fail-closed).
   */
  protected activeSessionsState(
    discovery: FullRouterDiscoveryReport,
  ): 'OK' | 'FAILED' | 'NOT_READ' {
    return this.collectionRead(discovery, 'activeHotspotSessions');
  }

  /** True only when a successful read proved the router has ZERO active sessions. */
  protected areActiveSessionsProvenClear(discovery: FullRouterDiscoveryReport): boolean {
    return (
      this.activeSessionsState(discovery) === 'OK' &&
      typeof discovery.activeHotspotSessionsCount === 'number' &&
      discovery.activeHotspotSessionsCount === 0
    );
  }

  /**
   * R3 — may a Hotspot USER PROFILE be declared UNREFERENCED (and removed)?
   *
   * Zero ACTIVE SESSIONS proves nothing about static users: a card assigned
   * `profile=<name>` keeps that reference while offline, and the provisioning
   * flow never removes `/ip/hotspot/user` rows. The only trusted evidence is a
   * proven read of the GLOBAL users list (`/ip/hotspot/user`).
   *
   * Fail-closed — returns `false` (withhold the removal) when:
   *   * the users collection was not read / not carried (`FAILED`/`NOT_READ`
   *     or `hotspotUsers` missing) — "unread" is never "nobody references it";
   *   * any user carries an EMPTY profile — RouterOS still assigns it some
   *     profile (the default one), so its target is unknown.
   *
   * Deliberately silent: this is an optional CLEAN_SETUP cleanup, so a
   * withheld removal must not block the requested work (same precedent as the
   * sessions gate for user profiles) — nothing unsafe is ever planned.
   */
  protected isUserProfileUnreferenced(
    discovery: FullRouterDiscoveryReport,
    profileName: string,
  ): boolean {
    const usersRead = this.collectionRead(discovery, 'hotspotUsers');
    const users = discovery.hotspotUsers;
    if (usersRead !== 'OK' || !Array.isArray(users)) return false;
    for (const user of users) {
      const profile = String((user as { profile?: unknown } | undefined)?.profile ?? '').trim();
      if (!profile) return false;
      if (profile === profileName) return false;
    }
    return true;
  }

  /** Dependencies that reference the given IP pool (DHCP / Hotspot servers). */
  protected collectPoolDependencies(
    discovery: FullRouterDiscoveryReport,
    poolName: string,
  ): string[] {
    const deps: string[] = [];
    for (const ds of discovery.dhcpServers || []) {
      if (ds.addressPool === poolName) deps.push(`DHCP:${ds.name}`);
    }
    for (const hs of discovery.hotspotServers || []) {
      if (hs.addressPool === poolName) deps.push(`Hotspot:${hs.name}`);
    }
    return deps;
  }

  protected isCleanTemplate(discovery: FullRouterDiscoveryReport, template?: string): boolean {
    return (template || 'CLEAN_SETUP') === 'CLEAN_SETUP' && discovery.interfaces.length >= 0;
  }

  buildWanCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const wanIface = config.wan.interface.trim();
    const dhcpClientsRead = this.collectionRead(discovery, 'dhcpClients');
    const ipAddressesRead = this.collectionRead(discovery, 'ipAddresses');
    const routesRead = this.collectionRead(discovery, 'routes');

    if (config.wan.renameInterfaceTo && config.wan.renameInterfaceTo.trim() !== wanIface) {
      const targetName = config.wan.renameInterfaceTo.trim();
      const targetIfaceObj = discovery.interfaces.find((i) => i.name === wanIface);
      if (targetIfaceObj?.id && isValidRouterOsId(targetIfaceObj.id)) {
        cmds.push(
          this.makeCmd(
            order++,
            'WAN',
            `تسمية واجهة الإنترنت (${wanIface}) إلى (${targetName})`,
            ['/interface/set', `=.id=${targetIfaceObj.id}`, `=name=${targetName}`],
            {
              rollbackWords: ['/interface/set', `=.id=${targetIfaceObj.id}`, `=name=${wanIface}`],
            },
          ),
        );
      }
    }

    const effectiveWan = config.wan.renameInterfaceTo?.trim() || wanIface;

    if (config.wan.mode === 'DHCP') {
      // Existence check independent of the template; an unreadable collection
      // can never prove that the DHCP client is absent.
      if (dhcpClientsRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'dhcpClients',
          resourceType: 'DHCP Client',
          identifier: effectiveWan,
          message: `تعذر قراءة عملاء DHCP من الراوتر (الحالة: ${dhcpClientsRead}) — لا يمكن إثبات غياب عميل DHCP على (${effectiveWan})، ولم تُخطط أي إضافة له.`,
        });
      } else if (!discovery.dhcpClients.some((c) => c.interface === effectiveWan)) {
        cmds.push(
          this.makeCmd(
            order++,
            'WAN',
            `تفعيل عميل DHCP لاستقبال الإنترنت تلقائياً على (${effectiveWan})`,
            [
              '/ip/dhcp-client/add',
              `=interface=${effectiveWan}`,
              '=add-default-route=yes',
              '=use-peer-dns=yes',
              '=use-peer-ntp=yes',
              '=disabled=no',
              '=comment=SudaFi WAN DHCP',
            ],
            {
              idempotent: true,
              safeToRetry: false,
              checkExistingStrategy: 'ip.dhcp-client interface match',
              createdResourceType: 'dhcp-client',
            },
          ),
        );
      }
    } else if (config.wan.mode === 'PPPOE') {
      // Unique resource name: only planned when discovery proves absence.
      const pppoeRead = this.collectionRead(discovery, 'pppoeClients');
      if (pppoeRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'pppoeClients',
          resourceType: 'PPPoE Client',
          identifier: 'pppoe-out1',
          message: `تعذر قراءة اتصالات PPPoE من الراوتر (الحالة: ${pppoeRead}) — لا يمكن إثبات غياب اتصال (pppoe-out1)، ولم تُخطط أي إضافة له.`,
        });
      } else if (!discovery.pppoeClients?.some((p) => p.name === 'pppoe-out1')) {
        cmds.push(
          this.makeCmd(
            order++,
            'WAN',
            `إنشاء اتصال PPPoE Client على (${effectiveWan})`,
            [
              '/interface/pppoe-client/add',
              '=name=pppoe-out1',
              `=interface=${effectiveWan}`,
              `=user=${config.wan.pppoeUser ?? ''}`,
              `=password=${config.wan.pppoePassword ?? ''}`,
              '=add-default-route=yes',
              '=use-peer-dns=yes',
              '=disabled=no',
              '=comment=SudaFi WAN PPPoE',
            ],
            {
              idempotent: false,
              safeToRetry: false,
              createdResourceType: 'pppoe-client',
            },
          ),
        );
      }
    } else if (config.wan.mode === 'STATIC') {
      if (config.wan.staticIp) {
        if (ipAddressesRead !== 'OK') {
          this.pushResolutionIssue(input, {
            kind: 'DISCOVERY_UNKNOWN',
            collection: 'ipAddresses',
            resourceType: 'IP Address',
            identifier: `${config.wan.staticIp}@${effectiveWan}`,
            message: `تعذر قراءة عناوين IP من الراوتر (الحالة: ${ipAddressesRead}) — لا يمكن إثبات غياب العنوان الثابت (${config.wan.staticIp})، ولم تُخطط أي إضافة له.`,
          });
        } else if (
          !discovery.ipAddresses.some(
            (ip) => ip.interface === effectiveWan && ip.address === config.wan.staticIp,
          )
        ) {
          cmds.push(
            this.makeCmd(
              order++,
              'WAN',
              `تعيين عنوان IP ثابت (${config.wan.staticIp}) لواجهة WAN (${effectiveWan})`,
              [
                '/ip/address/add',
                `=address=${config.wan.staticIp}`,
                `=interface=${effectiveWan}`,
                '=comment=SudaFi WAN Static',
              ],
              { createdResourceType: 'ip-address' },
            ),
          );
        }
      }
      if (config.wan.staticGateway) {
        if (routesRead !== 'OK') {
          this.pushResolutionIssue(input, {
            kind: 'DISCOVERY_UNKNOWN',
            collection: 'routes',
            resourceType: 'IP Route',
            identifier: `0.0.0.0/0 via ${config.wan.staticGateway}`,
            message: `تعذر قراءة المسارات من الراوتر (الحالة: ${routesRead}) — لا يمكن إثبات غياب المسار الافتراضي عبر (${config.wan.staticGateway})، ولم تُخطط أي إضافة له.`,
          });
        } else if (
          !discovery.routes.some(
            (r) =>
              (r.dstAddress === '0.0.0.0/0' || r.dstAddress === '0.0.0.0') &&
              r.gateway === config.wan.staticGateway,
          )
        ) {
          cmds.push(
            this.makeCmd(
              order++,
              'WAN',
              `إضافة المسار الافتراضي عبر البوابة (${config.wan.staticGateway})`,
              [
                '/ip/route/add',
                '=dst-address=0.0.0.0/0',
                `=gateway=${config.wan.staticGateway}`,
                '=comment=SudaFi Default Route',
              ],
              { createdResourceType: 'ip-route' },
            ),
          );
        }
      }
    }

    return cmds;
  }

  buildLanBridgeCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const bridgeName = (config.lan.bridgeName || CANONICAL_DEFAULTS.BRIDGE_NAME).trim();
    const isClean = (config.template || 'CLEAN_SETUP') === 'CLEAN_SETUP';
    const memberPorts = (config.lan.memberInterfaces || []).map((p) => p.trim()).filter(Boolean);
    const bridgesRead = this.collectionRead(discovery, 'bridges');
    const bridgePortsRead = this.collectionRead(discovery, 'bridgePorts');
    const lanIpAddressesRead = this.collectionRead(discovery, 'ipAddresses');

    if (isClean && lanIpAddressesRead === 'OK' && bridgePortsRead === 'OK') {
      // Safe per-ID removal ONLY for non-management static direct IPs & non-target bridge ports
      for (const port of memberPorts) {
        const directIps = discovery.ipAddresses.filter((ip) => ip.interface === port);
        const hasUnsafe = directIps.some((ip) => {
          const clean = ip.address.split('/')[0];
          const isMgmt = clean === discovery.device.host;
          const isDyn = ip.dynamic === true || ip.dynamic === 'true';
          return isMgmt || isDyn || !ip.id || !isValidRouterOsId(ip.id);
        });
        if (!hasUnsafe) {
          for (const ip of directIps) {
            if (!ip.id) continue;
            const rbWords = [
              '/ip/address/add',
              `=address=${ip.address}`,
              `=interface=${ip.interface}`,
            ];
            if (ip.network) rbWords.push(`=network=${ip.network}`);
            if (ip.comment) rbWords.push(`=comment=${ip.comment}`);
            if (ip.disabled) rbWords.push('=disabled=yes');
            cmds.push(
              this.makeCmd(
                order++,
                'LAN_BRIDGE',
                `إزالة عنوان IP السابق (${ip.address}) من المنفذ (${port}) قبل ضمه للجسر`,
                ['/ip/address/remove', `=.id=${ip.id}`],
                {
                  safeToRetry: false,
                  rollbackWords: rbWords,
                },
              ),
            );
          }
        }

        const prevBp = discovery.bridgePorts.find(
          (bp) => bp.interface === port && bp.bridge !== bridgeName,
        );
        if (prevBp?.id && isValidRouterOsId(prevBp.id)) {
          const bpRbWords = [
            '/interface/bridge/port/add',
            `=bridge=${prevBp.bridge}`,
            `=interface=${port}`,
          ];
          if (prevBp.horizon) bpRbWords.push(`=horizon=${prevBp.horizon}`);
          if (prevBp.comment) bpRbWords.push(`=comment=${prevBp.comment}`);
          if (prevBp.disabled) bpRbWords.push('=disabled=yes');
          cmds.push(
            this.makeCmd(
              order++,
              'LAN_BRIDGE',
              `فصل المنفذ (${port}) من الجسر السابق (${prevBp.bridge})`,
              ['/interface/bridge/port/remove', `=.id=${prevBp.id}`],
              {
                safeToRetry: false,
                rollbackWords: bpRbWords,
              },
            ),
          );
        }
      }
    }

    if (bridgesRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'bridges',
        resourceType: 'Bridge',
        identifier: bridgeName,
        message: `تعذر قراءة الواجهات الجسرية من الراوتر (الحالة: ${bridgesRead}) — لا يمكن إثبات غياب الجسر (${bridgeName})، ولم تُخطط أي إضافة له.`,
      });
    } else if (!discovery.bridges.some((b) => b.name === bridgeName)) {
      const bridgeWords = [
        '/interface/bridge/add',
        `=name=${bridgeName}`,
        '=auto-mac=yes',
        '=comment=SudaFi Hotspot Bridge',
      ];
      cmds.push(
        this.makeCmd(
          order++,
          'LAN_BRIDGE',
          `إنشاء جسر شبكة المشتركين (${bridgeName}) بدون MAC ثابت مكرر`,
          bridgeWords,
          { createdResourceType: 'bridge' },
        ),
      );
    }

    // Bind member ports safely (with optional horizon=1 client isolation)
    const horizonEnabled = config.securityPolicies?.clientIsolation !== false;
    if (memberPorts.length > 0 && bridgePortsRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'bridgePorts',
        resourceType: 'Bridge Port',
        identifier: memberPorts.join(', '),
        message: `تعذر قراءة منافذ الجسر من الراوتر (الحالة: ${bridgePortsRead}) — لا يمكن إثبات غياب المنافذ (${memberPorts.join(', ')}) في الجسر (${bridgeName})، ولم تُخطط أي إضافة لها.`,
      });
      return cmds;
    }
    for (const port of memberPorts) {
      const existsOnTarget = discovery.bridgePorts.find(
        (bp) => bp.bridge === bridgeName && bp.interface === port,
      );

      if (!existsOnTarget) {
        const words = ['/interface/bridge/port/add', `=bridge=${bridgeName}`, `=interface=${port}`];
        if (horizonEnabled) words.push('=horizon=1');
        words.push('=comment=SudaFi LAN Member');
        cmds.push(
          this.makeCmd(
            order++,
            'LAN_BRIDGE',
            `ضم المنفذ (${port}) إلى الجسر (${bridgeName})${horizonEnabled ? ' مع عزل Horizon=1' : ''}`,
            words,
            { createdResourceType: 'bridge-port' },
          ),
        );
      } else if (horizonEnabled && Number(existsOnTarget.horizon) !== 1 && existsOnTarget.id) {
        cmds.push(
          this.makeCmd(
            order++,
            'LAN_BRIDGE',
            `تحديث عزل المشتركين (Horizon=1) للمنفذ (${port})`,
            ['/interface/bridge/port/set', `=.id=${existsOnTarget.id}`, '=horizon=1'],
            {
              rollbackWords: [
                '/interface/bridge/port/set',
                `=.id=${existsOnTarget.id}`,
                '=horizon=none',
              ],
            },
          ),
        );
      }
    }

    return cmds;
  }

  buildIpAddressingCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    const bridgeName = (config.lan.bridgeName || CANONICAL_DEFAULTS.BRIDGE_NAME).trim();
    const gatewayIp = (config.lan.gatewayIp || CANONICAL_DEFAULTS.GATEWAY_IP).trim();

    // The gateway address may only be planned from a proven read; an unknown
    // read can never prove that the address is absent (CLEAN_SETUP included).
    const ipAddressesRead = this.collectionRead(discovery, 'ipAddresses');
    if (ipAddressesRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'ipAddresses',
        resourceType: 'IP Address',
        identifier: `${gatewayIp}@${bridgeName}`,
        message: `تعذر قراءة عناوين IP من الراوتر (الحالة: ${ipAddressesRead}) — لا يمكن إثبات غياب عنوان البوابة (${gatewayIp}) على (${bridgeName})، ولم تُخطط أي إضافة له.`,
      });
      return [];
    }

    const exists = discovery.ipAddresses.some(
      (ip) => ip.interface === bridgeName && ip.address === gatewayIp,
    );

    if (exists) return [];

    return [
      this.makeCmd(
        input.startOrder,
        'IP_ADDRESSING',
        `تعيين عنوان البوابة (${gatewayIp}) على الجسر (${bridgeName})`,
        [
          '/ip/address/add',
          `=address=${gatewayIp}`,
          `=interface=${bridgeName}`,
          '=comment=SudaFi Hotspot Gateway',
        ],
        { createdResourceType: 'ip-address' },
      ),
    ];
  }

  buildDhcpCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const bridgeName = (config.lan.bridgeName || CANONICAL_DEFAULTS.BRIDGE_NAME).trim();
    const gatewayCidr = (config.lan.gatewayIp || CANONICAL_DEFAULTS.GATEWAY_IP).trim();
    const cleanGatewayIp = gatewayCidr.split('/')[0];
    const networkCidr = this.extractNetworkCidr(gatewayCidr);
    const leaseTime = config.lan.dhcpLeaseTime?.trim() || CANONICAL_DEFAULTS.DHCP_LEASE_TIME;
    const dhcpServerName = (config.lan.dhcpServerName || CANONICAL_DEFAULTS.DHCP_SERVER_NAME).trim();
    const dnsList =
      config.lan.dnsServers && config.lan.dnsServers.length > 0
        ? config.lan.dnsServers.join(',')
        : `${cleanGatewayIp},8.8.8.8`;

    const isClean = (config.template || 'CLEAN_SETUP') === 'CLEAN_SETUP';

    // Property-based pool resolution: `poolName` is the pool this plan will
    // REFERENCE — the existing exact-range pool under its real name, or the
    // desired name when the pool must be created. `poolRange` is the desired
    // range (never applied to an existing pool).
    const poolTarget = this.resolvePoolTarget(input);
    const poolName = poolTarget.effectiveName;
    const poolRange = poolTarget.desiredRange;

    const poolsRead = poolTarget.readState;
    const dhcpServersRead = this.collectionRead(discovery, 'dhcpServers');
    const dhcpNetworksRead = this.collectionRead(discovery, 'dhcpNetworks');

    // Unknown reads are hard issues up front: no DHCP-stage creation or
    // removal may be planned from state we could not prove.
    if (dhcpServersRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'dhcpServers',
        resourceType: 'DHCP Server',
        identifier: dhcpServerName,
        message: `تعذر قراءة قائمة خوادم DHCP من الراوتر (الحالة: ${dhcpServersRead}) — لا يمكن إثبات غياب الخادم (${dhcpServerName}) أو مطابقته، ولم تُخطط أي إضافة أو إزالة في مرحلة DHCP.`,
      });
    }
    if (dhcpNetworksRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'dhcpNetworks',
        resourceType: 'DHCP Network',
        identifier: networkCidr,
        message: `تعذر قراءة شبكات DHCP من الراوتر (الحالة: ${dhcpNetworksRead}) — لا يمكن إثبات غياب شبكة (${networkCidr})، ولم تُخطط أي إضافة لها.`,
      });
    }

    // ---- IP Pool: verified PROPERTY-based resolution. CLEAN_SETUP NEVER
    // bypasses this. The range decides reuse; the name never does. ----
    // poolAllowed = exactly one exact-range pool (REUSE) or proven absent
    // with no overlap (CREATE).
    let poolAllowed = false;
    if (poolsRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'pools',
        resourceType: 'IP Pool',
        identifier: poolTarget.desiredName,
        message: `تعذر قراءة قائمة IP Pools من الراوتر (الحالة: ${poolsRead}) — لا يمكن إثبات غياب النطاق (${poolTarget.desiredName}) أو مطابقته، ولم تُخطط أي إضافة أو تعديل للـPool.`,
      });
    } else if (poolTarget.exactMatches.length > 1) {
      // More than one existing pool already carries the desired range: never
      // pick one silently — the operator must resolve the duplication.
      this.pushResolutionIssue(input, {
        kind: 'CONFLICT',
        collection: 'pools',
        resourceType: 'IP Pool',
        identifier: poolTarget.desiredName,
        message: `توجد أكثر من IP Pool بنفس النطاق المطلوب (${poolRange}): [${poolTarget.exactMatches
          .map((m) => `${m.name}: ${m.ranges}`)
          .join('، ')}] — لا يمكن اختيار مورد واحد تلقائياً؛ احذف أو ادمج المتداخل يدوياً ثم أعد التزويد.`,
      });
    } else if (poolTarget.exactMatches.length === 1) {
      // Exactly one pool carries the desired range → REUSE it under its real
      // name (whatever created it). It is never created, renamed, resized or
      // deleted by this plan.
      poolAllowed = true;
      if (poolName !== poolTarget.desiredName) {
        this.pushResourceNotice(
          input,
          `إعادة استخدام IP Pool الموجود (${poolName}) لأنه يطابق النطاق المطلوب (${poolRange}) تماماً — ستستخدمه أوامر DHCP والهوتسبوت بنفس هذا الاسم، ولن يُنشأ أو يُعدّل أو يُحذف أي Pool.`,
        );
      }
    } else {
      // Proven absent, no exact-range match. NAME COLLISION and RANGE
      // OVERLAP are decided SEPARATELY (never one for the other):
      //   * real overlap (same-name pool included) → hard CONFLICT, under
      //     every name — creation stays blocked;
      //   * taken name with a NON-overlapping range → NOT a conflict: a
      //     deterministic alternate name is created and the existing pool is
      //     left byte-for-byte untouched (no resize, no rename, no delete).
      const creation = poolTarget.creation;
      if (!creation || !creation.rangeValid) {
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'pools',
          resourceType: 'IP Pool',
          identifier: poolTarget.desiredName,
          message: `نطاق الـPool المطلوب (${poolRange}) غير صالح كنطاق IPv4 — تم إيقاف إنشاء النطاق (${poolTarget.desiredName}).`,
        });
      } else if (creation.overlap) {
        // The overlapping pool's dependencies travel with the conflict so the
        // operator sees what still references the blocking range (§9).
        const overlapDeps = this.collectPoolDependencies(discovery, creation.overlap.name);
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'pools',
          resourceType: 'IP Pool',
          identifier: poolTarget.desiredName,
          message: `لا يمكن إنشاء النطاق (${poolTarget.desiredName}: ${poolRange})${creation.overlap.unparseable ? ' (تعذّر تحليل نطاق قائم)' : ''} لأنه يتداخل مع الـPool القائم (${creation.overlap.name}: ${creation.overlap.token})${overlapDeps.length ? ` — الارتباطات: [${overlapDeps.join('، ')}]` : ''}.`,
        });
      } else {
        if (creation.alternate) {
          // Name collision only: explain WHY the plan creates under another
          // name and that the current pool (and its dependencies) stay as-is.
          const deps = this.collectPoolDependencies(discovery, poolTarget.desiredName);
          this.pushResourceNotice(
            input,
            `تعذّر استخدام اسم الـPool المطلوب (${poolTarget.desiredName}) لأنه مستخدم حالياً بنطاق مختلف (${creation.existingRanges || 'غير محدد'}) لا يتداخل مع النطاق المطلوب (${poolRange}) — سيتم إنشاء نطاق عناوين جديد باسم متاح (${creation.createName})، والاحتفاظ بالـPool الحالي دون أي تعديل أو حذف أو إعادة تسمية${deps.length ? ` (ارتباطاته الحالية: [${deps.join('، ')}] تبقى كما هي)` : ''}.`,
          );
        }
        cmds.push(
          this.makeCmd(
            order++,
            'DHCP',
            `إنشاء نطاق عناوين IP Pool (${creation.createName}: ${poolRange})`,
            ['/ip/pool/add', `=name=${creation.createName}`, `=ranges=${poolRange}`, '=comment=SudaFi Hotspot Pool'],
            { createdResourceType: 'ip-pool' },
          ),
        );
        poolAllowed = true;
      }
    }

    // Functional DHCP candidates: bound to the TARGET bridge AND to the
    // resolved pool (live properties — never the name), proven only when
    // BOTH collections were read successfully.
    const functionalDhcpServers =
      poolsRead === 'OK' && dhcpServersRead === 'OK'
        ? discovery.dhcpServers.filter(
            (s) =>
              s.interface === bridgeName &&
              s.addressPool === poolName &&
              s.disabled !== true,
          )
        : [];
    const reusableDhcpServerIds = new Set(
      functionalDhcpServers
        .map((s) => s.id)
        .filter((id): id is string => Boolean(id) && isValidRouterOsId(id as string)),
    );

    const memberInterfaces = config.lan.memberInterfaces || [];
    // Target scope = the intended bridge AND its member ports (exactly the
    // cleanup scope): a DHCP server bound anywhere on the new segment clashes
    // with the server this plan creates once the ports are bridged.
    const isInTargetScope = (iface: string | undefined): boolean =>
      Boolean(iface) && (iface === bridgeName || memberInterfaces.includes(iface as string));
    const cleanupRemovedIds = new Set<string>();
    if (isClean && dhcpServersRead === 'OK') {
      // Scoped cleanup: remove previous conflicting DHCP servers on target bridge/ports
      for (const ds of discovery.dhcpServers) {
        if (
          isInTargetScope(ds.interface) &&
          ds.name !== dhcpServerName &&
          // A functionally matching server this plan REUSES is never removed.
          !reusableDhcpServerIds.has(ds.id ?? '') &&
          ds.id &&
          isValidRouterOsId(ds.id)
        ) {
          cleanupRemovedIds.add(ds.id);
          cmds.push(
            this.makeCmd(
              order++,
              'DHCP',
              `إزالة خادم DHCP السابق (${ds.name}) لمنع تعارض توزيع العناوين`,
              ['/ip/dhcp-server/remove', `=.id=${ds.id}`],
              { safeToRetry: false },
            ),
          );
        }
      }
    }

    // ---- DHCP Server: functional reuse on the target bridge first; a
    // same-name server on ANOTHER interface never blocks (it is left
    // untouched and the plan creates an independent server under a
    // deterministic alternate name); a real clash ON the target segment stays
    // an explicit CONFLICT. Ownership is proven by interface + address-pool,
    // never by the name, and a failed read can never authorize any of these
    // decisions (fail-closed: UNKNOWN, never a silent pick or a fake match). ----
    const existingDhcpServer = discovery.dhcpServers.find((s) => s.name === dhcpServerName);
    if (functionalDhcpServers.length > 1) {
      this.pushResolutionIssue(input, {
        kind: 'CONFLICT',
        collection: 'dhcpServers',
        resourceType: 'DHCP Server',
        identifier: dhcpServerName,
        message: `توجد أكثر من خادم DHCP مرتبط بالجسر (${bridgeName}) وبمصدر العناوين (${poolName}): [${functionalDhcpServers
          .map((s) => s.name)
          .join('، ')}] — لا يمكن اختيار واحد تلقائياً؛ عالجها يدوياً ثم أعد التزويد.`,
      });
    } else if (functionalDhcpServers.length === 1) {
      const reusedServer = functionalDhcpServers[0];
      if (reusedServer.name !== dhcpServerName) {
        this.pushResourceNotice(
          input,
          `إعادة استخدام خادم DHCP الموجود (${reusedServer.name}) لأنه مرتبط فعلياً بالجسر (${bridgeName}) ومصدر العناوين (${poolName}) — لن يُنشأ خادم جديد ولن يُنقل أو يُعدّل الموجود.`,
        );
      }
      // else: exact functional + name match → silent reuse (no command).
    } else if (dhcpServersRead !== 'OK') {
      // The unknown read was already surfaced above. No name-availability,
      // occupancy or alternate-name decision may be derived from a list we
      // could not prove — nothing is planned here (fail-closed).
    } else if (existingDhcpServer && !String(existingDhcpServer.interface ?? '').trim()) {
      // The row exists but carries no interface: where it binds is UNKNOWN,
      // so neither "different interface → alternate" nor "same segment →
      // conflict" may be concluded from it (a missing field is never a match
      // and never a mismatch).
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'dhcpServers',
        resourceType: 'DHCP Server',
        identifier: dhcpServerName,
        message: `بيانات خادم DHCP (${dhcpServerName}) تفتقد حقل الواجهة (interface) — لا يمكن إثبات أنه بعيد عن الجسر (${bridgeName}) أو متطابق معه، ولم تُخطط أي إضافة أو تعديل (Fail-Closed).`,
      });
    } else if (existingDhcpServer && isInTargetScope(existingDhcpServer.interface)) {
      // Same name inside the TARGET SEGMENT → a real property decision; the
      // server is never rebound, renamed, modified or removed by this plan.
      if (existingDhcpServer.interface !== bridgeName) {
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'dhcpServers',
          resourceType: 'DHCP Server',
          identifier: dhcpServerName,
          message: `خادم DHCP (${dhcpServerName}) موجود على منفذ تابع للجسر (${existingDhcpServer.interface}) وهو ضمن نفس قطاع الشبكة المستهدف (${bridgeName}) — إنشاء خادم آخر هنا يعني توزيعاً مزدوجاً للعناوين، ولن يُحذف أو يُعاد ربطه أو يُعدّل تلقائياً.`,
        });
      } else {
        const poolField = String(existingDhcpServer.addressPool ?? '').trim();
        if (!poolField) {
          // Read succeeded but the row carries no address-pool: match and
          // mismatch are both unprovable → UNKNOWN, never a silent reuse.
          this.pushResolutionIssue(input, {
            kind: 'DISCOVERY_UNKNOWN',
            collection: 'dhcpServers',
            resourceType: 'DHCP Server',
            identifier: dhcpServerName,
            message: `بيانات خادم DHCP (${dhcpServerName}) على (${bridgeName}) تفتقد حقل مصدر العناوين (address-pool) — لا يمكن إثبات مطابقته للمخطط (${poolName}) أو اختلافه، ولم تُخطط أي إضافة أو تعديل (Fail-Closed).`,
          });
        } else if (poolField !== poolName) {
          this.pushResolutionIssue(input, {
            kind: 'CONFLICT',
            collection: 'dhcpServers',
            resourceType: 'DHCP Server',
            identifier: dhcpServerName,
            message: `خادم DHCP (${dhcpServerName}) موجود بإعدادات مختلفة: مصدر العناوين (${poolField} ≠ ${poolName}) — لن يتم تعديله أو حذفه تلقائياً.`,
          });
        }
        // else: interface + address-pool match but the server is not in the
        // functional set (e.g. disabled) → left exactly as it is (no command).
      }
    } else {
      // The desired name is free on the target segment — the INTERFACE must
      // be free too: any other server that SURVIVES this plan's cleanup
      // occupies the segment and blocks a second server (never two DHCP
      // servers on one segment on a guess).
      const occupying = discovery.dhcpServers.filter(
        (s) =>
          isInTargetScope(s.interface) &&
          s.name !== dhcpServerName &&
          !reusableDhcpServerIds.has(s.id ?? '') &&
          !cleanupRemovedIds.has(s.id ?? ''),
      );
      if (occupying.length > 0) {
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'dhcpServers',
          resourceType: 'DHCP Server',
          identifier: dhcpServerName,
          message: `خوادم DHCP أخرى تشغل الواجهة المستهدفة (${bridgeName}): [${occupying
            .map((s) => `${s.name}${s.interface ? `@${s.interface}` : ''}`)
            .join('، ')}] — لن يُحذف أو يُعدّل أي منها تلقائياً، ولن يُنشأ خادم ثانٍ فوقه؛ عالجها يدوياً ثم أعد التزويد.`,
        });
      } else {
        // Name taken on a FOREIGN interface → keep it byte-for-byte and
        // create the independent server under a deterministic available name
        // (`DHCP-HOTSPOT`, then `-2`, `-3`, … — a re-run derives the same
        // name and reuses the created server instead of duplicating it).
        const nameTakenElsewhere = Boolean(existingDhcpServer);
        const effectiveDhcpName = nameTakenElsewhere
          ? pickAvailableName(DHCP_SERVER_ALTERNATE_BASE, (candidate) =>
              discovery.dhcpServers.some((s) => s.name === candidate),
            )
          : dhcpServerName;
        if (poolAllowed) {
          if (nameTakenElsewhere) {
            this.pushResourceNotice(
              input,
              `اسم خادم DHCP المطلوب (${dhcpServerName}) مستخدم حالياً على واجهة أخرى (${existingDhcpServer?.interface}) — لن يُعاد ربطه أو يُحذف أو يُعدّل؛ سيتم إنشاء خادم DHCP جديد باسم متاح (${effectiveDhcpName}) على (${bridgeName}) بمصدر العناوين (${poolName}) والشبكة (${networkCidr}).`,
            );
          }
          cmds.push(
            this.makeCmd(
              order++,
              'DHCP',
              `إنشاء خادم DHCP (${effectiveDhcpName}) على (${bridgeName})`,
              [
                '/ip/dhcp-server/add',
                `=name=${effectiveDhcpName}`,
                `=interface=${bridgeName}`,
                `=address-pool=${poolName}`,
                `=lease-time=${leaseTime}`,
                '=disabled=no',
                '=comment=SudaFi DHCP Server',
              ],
              { createdResourceType: 'dhcp-server' },
            ),
          );
        }
      }
    }
    // poolAllowed === false (pool blocked) → dependent add withheld; the pool
    // issue already blocks the plan.

    // ---- DHCP Network: reuse on address match, conflict on gateway change. ----
    const existingDhcpNetwork = discovery.dhcpNetworks.find((n) => n.address === networkCidr);
    if (existingDhcpNetwork) {
      if (existingDhcpNetwork.gateway && existingDhcpNetwork.gateway !== cleanGatewayIp) {
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'dhcpNetworks',
          resourceType: 'DHCP Network',
          identifier: networkCidr,
          message: `شبكة DHCP (${networkCidr}) موجودة ببوابة مختلفة (${existingDhcpNetwork.gateway} ≠ ${cleanGatewayIp}) — لن يتم تعديلها تلقائياً.`,
        });
      }
      // else: functional match → REUSE (dns/domain/comment differences are left untouched).
    } else if (dhcpNetworksRead === 'OK') {
      cmds.push(
        this.makeCmd(
          order++,
          'DHCP',
          `إعداد شبكة DHCP (${networkCidr}) مع البوابة (${cleanGatewayIp}) و DNS`,
          [
            '/ip/dhcp-server/network/add',
            `=address=${networkCidr}`,
            `=gateway=${cleanGatewayIp}`,
            `=dns-server=${dnsList}`,
            '=comment=SudaFi DHCP Network',
          ],
          { createdResourceType: 'dhcp-network' },
        ),
      );
    }

    return cmds;
  }

  buildDnsCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config } = input;
    const servers =
      config.dns?.servers && config.dns.servers.length > 0
        ? config.dns.servers
        : config.wan.staticDns && config.wan.staticDns.length > 0
          ? config.wan.staticDns
          : ['8.8.8.8', '1.1.1.1'];
    const allowRemote = config.dns?.allowRemoteRequests !== false ? 'yes' : 'no';

    return [
      this.makeCmd(
        input.startOrder,
        'DNS',
        `تفعيل خدمة DNS وتعيين الخوادم (${servers.join(', ')}) لصفحة الدخول`,
        ['/ip/dns/set', `=servers=${servers.join(',')}`, `=allow-remote-requests=${allowRemote}`],
        { safeToRetry: true },
      ),
    ];
  }

  buildFirewallCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const bridgeName = (config.lan.bridgeName || 'bridge-hotspot').trim();
    const wanIface = (config.wan.renameInterfaceTo || config.wan.interface).trim();
    const sec = config.securityPolicies || {};
    const mangleRead = this.collectionRead(discovery, 'mangleRules');
    const filterRead = this.collectionRead(discovery, 'filterRules');

    if (sec.antiTethering !== false) {
      // Existence check is independent of the template: a rule that already
      // exists is reused (never duplicated), and an unreadable collection can
      // never prove absence.
      if (mangleRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'mangleRules',
          resourceType: 'Mangle Rule',
          identifier: 'SudaFi_Anti_Tethering_TTL',
          message: `تعذر قراءة قواعد Mangle من الراوتر (الحالة: ${mangleRead}) — لا يمكن إثبات غياب قاعدة منع تثبيت TTL، ولم تُخطط أي إضافة لها.`,
        });
      } else if (!discovery.mangleRules.some((r) => r.comment === 'SudaFi_Anti_Tethering_TTL')) {
        cmds.push(
          this.makeCmd(
            order++,
            'FIREWALL',
            `تثبيت TTL=1 على شبكة (${bridgeName}) لمنع بث ومشاركة الكروت`,
            [
              '/ip/firewall/mangle/add',
              '=chain=postrouting',
              `=out-interface=${bridgeName}`,
              '=action=change-ttl',
              '=new-ttl=set:1',
              '=passthrough=yes',
              '=comment=SudaFi_Anti_Tethering_TTL',
            ],
            { createdResourceType: 'firewall-mangle' },
          ),
        );
      }
    }

    if (sec.protectManagementAccess !== false) {
      if (filterRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'filterRules',
          resourceType: 'Filter Rule',
          identifier: 'SudaFi_Drop_Subscriber_Admin_Ports',
          message: `تعذر قراءة قواعد Firewall Filter من الراوتر (الحالة: ${filterRead}) — لا يمكن إثبات غياب قاعدة حجب منافذ الإدارة للمشتركين، ولم تُخطط أي إضافة لها.`,
        });
      } else if (!discovery.filterRules.some((r) => r.comment === 'SudaFi_Drop_Subscriber_Admin_Ports')) {
        cmds.push(
          this.makeCmd(
            order++,
            'FIREWALL',
            `حجب منافذ الإدارة (22,23,8291,8728,8729) عن شبكة المشتركين (${bridgeName})`,
            [
              '/ip/firewall/filter/add',
              '=chain=input',
              `=in-interface=${bridgeName}`,
              '=protocol=tcp',
              '=dst-port=22,23,8291,8728,8729',
              '=action=drop',
              '=comment=SudaFi_Drop_Subscriber_Admin_Ports',
            ],
            { createdResourceType: 'firewall-filter' },
          ),
        );
      }
    }

    if (sec.protectWanAccess) {
      if (filterRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'filterRules',
          resourceType: 'Filter Rule',
          identifier: 'SudaFi_Accept_Established_Related / SudaFi_Drop_WAN_Admin_Ports',
          message: `تعذر قراءة قواعد Firewall Filter من الراوتر (الحالة: ${filterRead}) — لا يمكن إثبات غياب قواعد حماية WAN/الجلسة الإدارية، ولم تُخطط أي إضافة لها.`,
        });
      } else {
        const acceptExists = discovery.filterRules.some(
          (r) => r.comment === 'SudaFi_Accept_Established_Related',
        );
        if (!acceptExists) {
          cmds.push(
            this.makeCmd(
              order++,
              'FIREWALL',
              'السماح للاتصالات القائمة (established,related) لحماية جلسة الإدارة عن بُعد',
              [
                '/ip/firewall/filter/add',
                '=chain=input',
                '=connection-state=established,related',
                '=action=accept',
                '=comment=SudaFi_Accept_Established_Related',
              ],
              { createdResourceType: 'firewall-filter' },
            ),
          );
        }
        const wanDropExists = discovery.filterRules.some(
          (r) => r.comment === 'SudaFi_Drop_WAN_Admin_Ports',
        );
        if (!wanDropExists) {
          cmds.push(
            this.makeCmd(
              order++,
              'FIREWALL',
              `حجب منافذ الإدارة غير المصرح بها من جهة WAN (${wanIface})`,
              [
                '/ip/firewall/filter/add',
                '=chain=input',
                `=in-interface=${wanIface}`,
                '=protocol=tcp',
                '=dst-port=22,23,8291,8728,8729',
                '=action=drop',
                '=comment=SudaFi_Drop_WAN_Admin_Ports',
              ],
              { createdResourceType: 'firewall-filter' },
            ),
          );
        }
      }
    }

    return cmds;
  }

  buildNatCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const bridgeName = (config.lan.bridgeName || 'bridge-hotspot').trim();
    const wanIface = (config.wan.renameInterfaceTo || config.wan.interface).trim();
    const outIface = config.wan.mode === 'PPPOE' ? 'pppoe-out1' : wanIface;
    const natRead = this.collectionRead(discovery, 'natRules');

    if (config.wan.enableNat !== false) {
      if (natRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'natRules',
          resourceType: 'NAT Rule',
          identifier: `masquerade@${outIface}`,
          message: `تعذر قراءة قواعد NAT من الراوتر (الحالة: ${natRead}) — لا يمكن إثبات غياب قاعدة Masquerade على (${outIface})، ولم تُخطط أي إضافة لها.`,
        });
      } else if (
        !discovery.natRules.some((r) => r.action === 'masquerade' && r.outInterface === outIface)
      ) {
        cmds.push(
          this.makeCmd(
            order++,
            'NAT',
            `تفعيل تحويل العناوين NAT Masquerade نحو (${outIface})`,
            [
              '/ip/firewall/nat/add',
              '=chain=srcnat',
              `=out-interface=${outIface}`,
              '=action=masquerade',
              '=comment=SudaFi NAT Masquerade',
            ],
            { createdResourceType: 'firewall-nat' },
          ),
        );
      }
    }

    if (config.securityPolicies?.forceRouterDns !== false) {
      if (natRead !== 'OK') {
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'natRules',
          resourceType: 'NAT Rule',
          identifier: 'SudaFi_Force_DNS_UDP/TCP',
          message: `تعذر قراءة قواعد NAT من الراوتر (الحالة: ${natRead}) — لا يمكن إثبات غياب قواعد إعادة توجيه DNS (Force DNS)، ولم تُخطط أي إضافة لها.`,
        });
      } else {
        if (!discovery.natRules.some((r) => r.comment === 'SudaFi_Force_DNS_UDP')) {
          cmds.push(
            this.makeCmd(
              order++,
              'NAT',
              'إعادة توجيه طلبات DNS (UDP 53) إلى كاش الراوتر',
              [
                '/ip/firewall/nat/add',
                '=chain=dstnat',
                `=in-interface=${bridgeName}`,
                '=protocol=udp',
                '=dst-port=53',
                '=action=redirect',
                '=comment=SudaFi_Force_DNS_UDP',
              ],
              { createdResourceType: 'firewall-nat' },
            ),
          );
        }
        if (!discovery.natRules.some((r) => r.comment === 'SudaFi_Force_DNS_TCP')) {
          cmds.push(
            this.makeCmd(
              order++,
              'NAT',
              'إعادة توجيه طلبات DNS (TCP 53) لمنع تجاوز صفحة الدخول',
              [
                '/ip/firewall/nat/add',
                '=chain=dstnat',
                `=in-interface=${bridgeName}`,
                '=protocol=tcp',
                '=dst-port=53',
                '=action=redirect',
                '=comment=SudaFi_Force_DNS_TCP',
              ],
              { createdResourceType: 'firewall-nat' },
            ),
          );
        }
      }
    }

    return cmds;
  }

  abstract buildWirelessCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];

  buildHotspotCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const bridgeName = (config.lan.bridgeName || CANONICAL_DEFAULTS.BRIDGE_NAME).trim();
    const cleanGatewayIp = (config.lan.gatewayIp || CANONICAL_DEFAULTS.GATEWAY_IP).trim().split('/')[0];
    const serverProfileName = config.hotspot?.serverProfileName?.trim() || CANONICAL_DEFAULTS.HOTSPOT_PROFILE_NAME;
    const hsServerName = config.hotspot?.serverName?.trim() || CANONICAL_DEFAULTS.HOTSPOT_SERVER_NAME;
    // The pool this plan REFERENCES: the existing exact-range pool under its
    // real name (property-based resolution shared with the DHCP stage), so
    // the Hotspot server always points at the pool that actually exists.
    const poolTarget = this.resolvePoolTarget(input);
    const poolName = poolTarget.effectiveName;
    const dnsName = config.hotspot?.dnsName?.trim() || 'login.sudafi.net';
    const htmlDir = config.hotspot?.htmlDirectory?.trim() || 'hotspot';
    const loginBy = config.hotspot?.loginBy?.trim() || 'mac,cookie,http-chap,http-pap,mac-cookie';
    const cookieLifetime = config.hotspot?.cookieLifetime?.trim() || CANONICAL_DEFAULTS.COOKIE_TIMEOUT;
    const isClean = (config.template || 'CLEAN_SETUP') === 'CLEAN_SETUP';
    const hsProfilesRead = this.collectionRead(discovery, 'hotspotServerProfiles');
    const hsServersRead = this.collectionRead(discovery, 'hotspotServers');

    // ---- Property-based profile resolution (BEFORE the CLEAN_SETUP cleanup:
    // a profile this plan will REFUSE to duplicate and instead reuse must
    // never be scheduled for removal) ----
    // Field semantics (incident 2026-12): a field the snapshot row does NOT
    // carry is UNKNOWN — it can prove neither a match nor a mismatch, and it
    // must NEVER be rendered as "غير محدد ≠ <desired>" (that was the false
    // CONFLICT). Only a field that was READ and DIFFERS is a confirmed
    // mismatch. A functional match requires every compared field present and
    // equal — proven, not assumed.
    const profileMismatchesOf = (
      p: (typeof discovery.hotspotServerProfiles)[number],
    ): string[] => {
      const mismatches: string[] = [];
      const hotspotAddress = String(p.hotspotAddress ?? '').trim();
      if (hotspotAddress && hotspotAddress !== cleanGatewayIp) {
        mismatches.push(`العنوان (${hotspotAddress} ≠ ${cleanGatewayIp})`);
      }
      const profileDnsName = String(p.dnsName ?? '').trim();
      if (profileDnsName && profileDnsName !== dnsName) {
        mismatches.push(`الدومين (${profileDnsName} ≠ ${dnsName})`);
      }
      const profileHtmlDir = String(p.htmlDirectory ?? '').trim();
      if (profileHtmlDir && profileHtmlDir !== htmlDir) {
        mismatches.push(`مجلد القوالب (${profileHtmlDir} ≠ ${htmlDir})`);
      }
      return mismatches;
    };
    // Fields absent from the row → unprovable (UNKNOWN, fail-closed).
    // `html-directory` is deliberately NOT required: RouterOS treats it as a
    // cosmetic/optional attribute (the pre-incident code only compared it
    // when present) — its absence can never confirm or deny a match. The
    // two decision-critical fields are required: without them a match is
    // unprovable.
    const profileMissingFieldsOf = (
      p: (typeof discovery.hotspotServerProfiles)[number],
    ): string[] => {
      const missing: string[] = [];
      if (!String(p.hotspotAddress ?? '').trim()) missing.push('hotspot-address');
      if (!String(p.dnsName ?? '').trim()) missing.push('dns-name');
      return missing;
    };

    let effectiveProfileName = serverProfileName;
    let profileDecision: 'NAME_MATCH' | 'REUSE' | 'CREATE' | 'AMBIGUOUS' | 'NAME_MISMATCH' | 'UNKNOWN_READ' =
      'UNKNOWN_READ';
    let profileAmbiguousNames: string[] = [];
    let profileUnknownFields: string[] = [];
    if (hsProfilesRead === 'OK') {
      const nameMatched = discovery.hotspotServerProfiles.find(
        (p) => p.name === serverProfileName,
      );
      // A profile is functionally compatible when its LIVE properties are all
      // PRESENT and match the desired hotspot-address / dns-name /
      // html-directory — whatever its name is (the advanced flow creates
      // `hsp-sudafi`, the smart flow looks for `Mikrotik`).
      const fullyProven = (p: (typeof discovery.hotspotServerProfiles)[number]): boolean =>
        profileMismatchesOf(p).length === 0 && profileMissingFieldsOf(p).length === 0;
      const functionalMatches = discovery.hotspotServerProfiles.filter(fullyProven);
      if (nameMatched) {
        if (fullyProven(nameMatched)) {
          profileDecision = 'NAME_MATCH'; // ours, properties match → reuse
        } else if (profileMismatchesOf(nameMatched).length === 0) {
          // Present fields all match but some are ABSENT: match and mismatch
          // are both unprovable → UNKNOWN (never a confirmed mismatch, never
          // a silent reuse, never a rewrite of the existing profile).
          profileDecision = 'UNKNOWN_READ';
          profileUnknownFields = profileMissingFieldsOf(nameMatched);
        } else if (functionalMatches.length === 1) {
          // Our canonical name exists with DIFFERENT properties while exactly
          // one other profile is fully compatible: reuse the compatible one
          // instead of blocking — and never rewrite either profile.
          profileDecision = 'REUSE';
          effectiveProfileName = functionalMatches[0].name;
        } else if (functionalMatches.length > 1) {
          profileDecision = 'AMBIGUOUS';
          profileAmbiguousNames = functionalMatches.map((p) => p.name);
        } else {
          profileDecision = 'NAME_MISMATCH'; // → explicit conflict below
        }
      } else {
        if (functionalMatches.length === 1) {
          profileDecision = 'REUSE';
          effectiveProfileName = functionalMatches[0].name;
        } else if (functionalMatches.length > 1) {
          profileDecision = 'AMBIGUOUS';
          profileAmbiguousNames = functionalMatches.map((p) => p.name);
        } else {
          profileDecision = 'CREATE';
        }
      }
      if (profileDecision === 'REUSE') {
        this.pushResourceNotice(
          input,
          `إعادة استخدام بروفايل الهوتسبوت الموجود (${effectiveProfileName}) لأنه مطابق وظيفياً للإعدادات المطلوبة (العنوان ${cleanGatewayIp} / الدومين ${dnsName} / مجلد القوالب ${htmlDir}) — لن يُنشأ بروفايل جديد ولن تُعدَّل خصائصه.`,
        );
      }
    }

    // Functional Hotspot servers: bound to the TARGET interface AND to the
    // resolved profile/pool (live properties — never the name), proven only
    // when BOTH the server list and the pool list were read successfully.
    const functionalServers =
      hsServersRead === 'OK' && poolTarget.readState === 'OK'
        ? discovery.hotspotServers.filter(
            (s) =>
              s.interface === bridgeName &&
              s.profile === effectiveProfileName &&
              s.addressPool === poolName &&
              s.disabled !== true &&
              s.invalid !== true,
          )
        : [];
    const functionalServerIds = new Set(
      functionalServers
        .map((s) => s.id)
        .filter((id): id is string => Boolean(id) && isValidRouterOsId(id as string)),
    );

    // ---- CLEAN_SETUP removal safety: two hard gates ----
    // 1. SCOPE: only a foreign server on the INTENDED interface (bridgeName)
    //    conflicts with this plan; a foreign server on ANOTHER interface
    //    belongs to a different site/segment and is never touched here.
    // 2. SESSIONS: a removal may run only after a proven 'OK' read recorded
    //    ZERO active Hotspot sessions — an unread/failed read or any active
    //    session withholds the removal (never delete config that may be in
    //    use right now; the survivor then surfaces as an explicit conflict).
    //    A functionally matching server this plan REUSES is NEVER removed.
    const activeSessionsState = this.activeSessionsState(discovery);
    const activeSessionsClear = this.areActiveSessionsProvenClear(discovery);
    const mayRemoveForeign = isClean && activeSessionsClear;
    const isRemovableForeignServer = (
      hs: (typeof discovery.hotspotServers)[number],
    ): boolean =>
      hs.name !== hsServerName &&
      hs.interface === bridgeName &&
      !functionalServerIds.has(hs.id ?? '') &&
      Boolean(hs.id) &&
      isValidRouterOsId(hs.id as string);

    if (isClean && hsServersRead === 'OK') {
      // Scoped cleanup of prior conflicting hotspot servers to prevent duplicate
      // running instances — restricted to the intended interface AND to a
      // router proven idle (see gates above).
      if (activeSessionsClear) {
        for (const hs of discovery.hotspotServers) {
          if (isRemovableForeignServer(hs)) {
            cmds.push(
              this.makeCmd(
                order++,
                'HOTSPOT',
                `إزالة خادم الهوتسبوت السابق (${hs.name}) لتفادي تكرار وتشابك البرمجة`,
                ['/ip/hotspot/remove', `=.id=${hs.id}`],
                { safeToRetry: false },
              ),
            );
          }
        }
      } else {
        // A foreign server whose removal was WITHHELD must be surfaced — but
        // only when the sessions read itself is UNKNOWN (§3 vocabulary). When
        // the read SUCCEEDED and recorded active sessions, the explicit
        // survivor conflict below already carries the block (with the count).
        const sessionsProvenKnown =
          activeSessionsState === 'OK' &&
          typeof discovery.activeHotspotSessionsCount === 'number';
        const withheld = discovery.hotspotServers.find(isRemovableForeignServer);
        if (withheld && !sessionsProvenKnown) {
          this.pushResolutionIssue(input, {
            kind: 'DISCOVERY_UNKNOWN',
            collection: 'activeHotspotSessions',
            resourceType: 'Active Hotspot Sessions',
            identifier: withheld.name || hsServerName,
            message: `تعذر قراءة الجلسات النشطة للهوتسبوت من الراوتر (الحالة: ${activeSessionsState}) — لا يمكن إثبات خلو الخادم الأجنبي (${withheld.name || 'بدون اسم'}) من المستخدمين، وأُلغي حذفه لحماية الإعداد القائم.`,
          });
        }
      }
    }
    if (isClean && hsServersRead === 'OK' && hsProfilesRead === 'OK' && activeSessionsClear) {
      // A server-profile referenced by any server this plan KEEPS (ours, a
      // foreign server on another interface, or a withheld survivor) is in
      // use and must never be removed — the router must be proven idle, AND
      // the server list itself must have been read ('OK'): an unknown server
      // discovery can never prove that a profile is unreferenced (§4
      // fail-closed — withheld profile deletion is already surfaced as the
      // hotspotServers DISCOVERY_UNKNOWN issue below).
      const keptServers = discovery.hotspotServers.filter(
        (hs) => !isRemovableForeignServer(hs),
      );
      const removableProfiles = discovery.hotspotServerProfiles.filter(
        (prof) =>
          prof.name !== 'default' &&
          prof.name !== serverProfileName &&
          // A profile this plan REUSES (possibly under a different name) is
          // never a removal candidate.
          prof.name !== effectiveProfileName &&
          Boolean(prof.id) &&
          isValidRouterOsId(prof.id),
      );
      // R2 — a KEPT server that carries NO profile cannot be proven not to
      // reference one of those profiles (RouterOS reports `default` when the
      // property is unset and a partial snapshot may simply not carry it).
      // Deleting on that assumption could remove a profile a running server
      // still points at, so the removal is withheld AND surfaced as an
      // unknown-discovery block — the plan may not proceed on a guess.
      const keptServerWithoutProfile =
        removableProfiles.length > 0 &&
        keptServers.some((hs) => !String(hs.profile ?? '').trim());
      if (keptServerWithoutProfile) {
        const unprofiled = keptServers.find((hs) => !String(hs.profile ?? '').trim());
        this.pushResolutionIssue(input, {
          kind: 'DISCOVERY_UNKNOWN',
          collection: 'hotspotServerProfiles',
          resourceType: 'Hotspot Server Profile',
          identifier: unprofiled?.name || serverProfileName,
          message: `الخادم المُبقي (${unprofiled?.name || 'بدون اسم'}) لا يحمل حقل الملف التعريفي في البيانات المقروءة — لا يمكن إثبات أن بروفايلات خوادم الهوتسبوت القديمة غير مستخدمة، وأُلغي حذفها (Fail-Closed) — أعد قراءة الخوادم من الراوتر ثم أعد التزويد.`,
        });
      } else {
        for (const prof of removableProfiles) {
          if (keptServers.some((s) => s.profile === prof.name)) continue;
          cmds.push(
            this.makeCmd(
              order++,
              'HOTSPOT',
              `إزالة بروفايل خادم الهوتسبوت القديم (${prof.name})`,
              ['/ip/hotspot/profile/remove', `=.id=${prof.id}`],
              { safeToRetry: false },
            ),
          );
        }
      }
    }

    // ---- Server profile: act on the property-based resolution decided above
    // (reuse our own compatible profile, reuse a compatible profile under its
    // real name, create ours, or fail closed on ambiguity/mismatch). ----
    if (hsProfilesRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'hotspotServerProfiles',
        resourceType: 'Hotspot Server Profile',
        identifier: serverProfileName,
        message: `تعذر قراءة ملفات تعريف الهوتسبوت من الراوتر (الحالة: ${hsProfilesRead}) — لا يمكن إثبات غياب الملف (${serverProfileName})، ولم تُخطط أي إضافة له.`,
      });
    } else if (profileDecision === 'AMBIGUOUS') {
      // More than one fully compatible profile: never pick one silently.
      this.pushResolutionIssue(input, {
        kind: 'CONFLICT',
        collection: 'hotspotServerProfiles',
        resourceType: 'Hotspot Server Profile',
        identifier: serverProfileName,
        message: `توجد أكثر من بروفايل هوتسبوت مطابق وظيفياً للإعدادات المطلوبة: [${profileAmbiguousNames.join(
          '، ',
        )}] — لا يمكن اختيار واحد تلقائياً؛ حدد البروفايل المطلوب يدوياً في الإعدادات ثم أعد التزويد.`,
      });
    } else if (profileDecision === 'UNKNOWN_READ') {
      // The named profile exists and its PRESENT fields match, but some
      // compared fields are absent from the snapshot row: neither a match
      // nor a mismatch is provable → fail-closed UNKNOWN. It is NOT a
      // conflict (no difference was ever read), and no create / set / remove
      // is planned for it (the existing profile stays byte-for-byte).
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'hotspotServerProfiles',
        resourceType: 'Hotspot Server Profile',
        identifier: serverProfileName,
        message: `بيانات بروفايل الهوتسبوت (${serverProfileName}) تفتقد الحقول [${profileUnknownFields.join(
          '، ',
        )}] — لا يمكن إثبات مطابقته للمطلوب أو اختلافه، ولم تُخطط أي إضافة أو تعديل أو حذف له (Fail-Closed).`,
      });
    } else if (profileDecision === 'CREATE') {
      cmds.push(
        this.makeCmd(
          order++,
          'HOTSPOT',
          `إنشاء ملف تعريف خادم الهوتسبوت (${serverProfileName}) مع تفعيل Cookie (${cookieLifetime})`,
          [
            '/ip/hotspot/profile/add',
            `=name=${serverProfileName}`,
            `=hotspot-address=${cleanGatewayIp}`,
            `=dns-name=${dnsName}`,
            `=html-directory=${htmlDir}`,
            `=login-by=${loginBy}`,
            `=http-cookie-lifetime=${cookieLifetime}`,
            '=use-radius=no',
            // NO `=comment=` on purpose: /ip/hotspot/profile/add provably
            // rejects `comment` (incident 2026-12-21, FIELD_REJECTED) and this
            // path is registered UNSUPPORTED in `routeros-resource-contract`.
            // Ownership is proven by persisted provisioning records instead.
          ],
          { createdResourceType: 'hotspot-profile' },
        ),
      );
    } else if (profileDecision === 'NAME_MISMATCH') {
      // §7/§10 — attribute-aware reuse, mirroring the advanced path's
      // reconcile of the same profile (hotspot-address / dns-name /
      // html-directory): the old existence-only check silently reused a
      // profile carrying a DIFFERENT hotspot address or login domain. The
      // smart path never plans `/ip/hotspot/profile/set`, so a mismatch
      // cannot be silently fixed — it must surface as an explicit conflict
      // (unless a DIFFERENT profile is fully compatible, in which case the
      // resolution above already switched to reusing that one).
      // Unrelated profile settings (login-by, cookie, radius, ...) are
      // preserved untouched — never rewritten.
      const mismatchedProfile = discovery.hotspotServerProfiles.find(
        (p) => p.name === serverProfileName,
      );
      const profMismatches = mismatchedProfile ? profileMismatchesOf(mismatchedProfile) : [];
      this.pushResolutionIssue(input, {
        kind: 'CONFLICT',
        collection: 'hotspotServerProfiles',
        resourceType: 'Hotspot Server Profile',
        identifier: serverProfileName,
        message: `ملف تعريف خادم الهوتسبوت (${serverProfileName}) موجود بإعدادات مختلفة${
          profMismatches.length > 0 ? `: ${profMismatches.join('، ')}` : ''
        } — لن يتم تعديله أو حذفه تلقائياً، ولا يوجد بروفايل بديل مطابق وظيفياً يمكن إعادته استخدامه.`,
      });
    }
    // NAME_MATCH (ours, compatible) / REUSE (a compatible profile under its
    // real name): no command, no conflict — the reuse notice was recorded
    // during the resolution step above.

    // ---- Hotspot server: PROPERTY-based resolution independent of the
    // template. Identity is interface + profile + pool (live properties),
    // never the name — the advanced flow creates `hs-sudafi`, the smart flow
    // looks for `Mikrotik`, yet either may legitimately own this segment:
    //   * a functionally matching server (interface+profile+pool) → REUSE
    //     under its REAL name (no second server on the same interface, no
    //     auto-delete, no auto-rebind; >1 match → explicit CONFLICT requiring
    //     a selection, never a silent pick)
    //   * a foreign server surviving this plan on our interface → explicit
    //     CONFLICT (CLEAN_SETUP removed foreign servers with a valid id ONLY
    //     when scoped to this interface and the router was proven idle —
    //     otherwise the survivor conflicts; nothing is rebound or deleted)
    //   * a server carrying our name → reuse when interface/profile/pool
    //     match, explicit CONFLICT on mismatch (the smart path never plans
    //     `set`, so a mismatch cannot be silently fixed — it must be surfaced)
    //   * proven absence → add
    if (hsServersRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'hotspotServers',
        resourceType: 'Hotspot Server',
        identifier: hsServerName,
        message: `تعذر قراءة خوادم الهوتسبوت من الراوتر (الحالة: ${hsServersRead}) — لا يمكن إثبات غياب الخادم (${hsServerName}) على (${bridgeName})، ولم تُخطط أي إضافة له.`,
      });
    } else if (functionalServers.length > 1) {
      // Several servers already carry the full functional identity on this
      // interface: never pick one silently — the operator must choose.
      this.pushResolutionIssue(input, {
        kind: 'CONFLICT',
        collection: 'hotspotServers',
        resourceType: 'Hotspot Server',
        identifier: hsServerName,
        message: `توجد أكثر من خادم هوتسبوت مطابق وظيفياً على الواجهة (${bridgeName}) بالملف (${effectiveProfileName}) ومصدر العناوين (${poolName}): [${functionalServers
          .map((s) => s.name || 'بدون اسم')
          .join('، ')}] — لا يمكن اختيار واحد تلقائياً؛ حدد الخادم المطلوب يدوياً ثم أعد التزويد.`,
      });
    } else if (functionalServers.length === 1) {
      // Fully compatible server under a DIFFERENT name → REUSE it: a second
      // server on the same interface is never planned, and the existing one
      // is never deleted, rebound or modified.
      const reusedServer = functionalServers[0];
      if (reusedServer.name !== hsServerName) {
        this.pushResourceNotice(
          input,
          `إعادة استخدام خادم الهوتسبوت الموجود (${reusedServer.name || 'بدون اسم'}) لأنه مطابق وظيفياً للإعدادات المطلوبة (الواجهة ${bridgeName} / الملف ${effectiveProfileName} / مصدر العناوين ${poolName}) — لن يُنشأ خادم ثاني على نفس الواجهة ولن يُحذف أو يُعدّل الموجود.`,
        );
      }
      // else: exact functional + name match → silent reuse (no command).
    } else {
      const foreignSurvivorOnIface = discovery.hotspotServers.find(
        (s) =>
          s.name !== hsServerName &&
          s.interface === bridgeName &&
          !(mayRemoveForeign && s.id && isValidRouterOsId(s.id)),
      );
      const sameNameServer = discovery.hotspotServers.find((s) => s.name === hsServerName);
      if (foreignSurvivorOnIface) {
        // When the survivor was a removable candidate whose deletion was
        // withheld by the sessions gate, say so explicitly — the operator
        // must see WHY the documented CLEAN_SETUP cleanup did not run.
        const wasRemovable =
          isClean &&
          Boolean(foreignSurvivorOnIface.id) &&
          isValidRouterOsId(foreignSurvivorOnIface.id as string);
        let sessionsNote = '';
        if (wasRemovable && !activeSessionsClear) {
          const sessionsCount = discovery.activeHotspotSessionsCount;
          const sessionsProvenKnown =
            activeSessionsState === 'OK' && typeof sessionsCount === 'number';
          sessionsNote = sessionsProvenKnown
            ? ` — ولم يُحذف لوجود جلسات نشطة وقت الاكتشاف (${sessionsCount})`
            : activeSessionsState !== 'OK'
              ? ` — ولم يُحذف لتعذر إثبات خلو الجلسات النشطة (الحالة: ${activeSessionsState})`
              : ' — ولم يُحذف لتعذر إثبات خلو الجلسات النشطة (العدّاد غير متاح رغم نجاح القراءة)';
        }
        this.pushResolutionIssue(input, {
          kind: 'CONFLICT',
          collection: 'hotspotServers',
          resourceType: 'Hotspot Server',
          identifier: hsServerName,
          message: `خادم هوتسبوت آخر (${foreignSurvivorOnIface.name || 'بدون اسم'}) يشغل الواجهة (${bridgeName}) ولن يُعاد ربطه أو حذفه أو استبداله تلقائياً${sessionsNote} — عالج الخادم الموجود يدوياً ثم أعد التزويد.`,
        });
      } else if (sameNameServer) {
        const mismatches: string[] = [];
        if (sameNameServer.interface && sameNameServer.interface !== bridgeName) {
          mismatches.push(`الواجهة (${sameNameServer.interface} ≠ ${bridgeName})`);
        }
        if (sameNameServer.profile && sameNameServer.profile !== effectiveProfileName) {
          mismatches.push(`الملف التعريفي (${sameNameServer.profile} ≠ ${effectiveProfileName})`);
        }
        if (sameNameServer.addressPool && sameNameServer.addressPool !== poolName) {
          mismatches.push(`مصدر العناوين (${sameNameServer.addressPool} ≠ ${poolName})`);
        }
        if (mismatches.length > 0) {
          this.pushResolutionIssue(input, {
            kind: 'CONFLICT',
            collection: 'hotspotServers',
            resourceType: 'Hotspot Server',
            identifier: hsServerName,
            message: `خادم الهوتسبوت (${hsServerName}) موجود بإعدادات مختلفة: ${mismatches.join('، ')} — لن يتم تعديله أو حذفه تلقائياً.`,
          });
        }
        // else: functional match → REUSE (no command).
      } else {
        cmds.push(
          this.makeCmd(
            order++,
            'HOTSPOT',
            `تشغيل خادم الهوتسبوت (${hsServerName}) على (${bridgeName})`,
            [
              '/ip/hotspot/add',
              `=name=${hsServerName}`,
              `=interface=${bridgeName}`,
              `=address-pool=${poolName}`,
              // The plan REFERENCES the resolved profile (ours or the one
              // reused under its real name) — never a name that does not
              // exist on the router.
              `=profile=${effectiveProfileName}`,
              '=disabled=no',
              // NO `=comment=`: /ip/hotspot/add is registered UNSUPPORTED for
              // ownership comments in `routeros-resource-contract.ts`
              // (evidence: commit-4f81a6b). Decided from this resource's own
              // evidence, not by copying the Hotspot Profile fix.
            ],
            { createdResourceType: 'hotspot-server' },
          ),
        );
      }
    }

    cmds.push(
      this.makeCmd(
        order++,
        'HOTSPOT',
        `السماح بالوصول لبوابة الدخول (${cleanGatewayIp}) في Walled Garden`,
        [
          '/ip/hotspot/walled-garden/ip/add',
          `=dst-address=${cleanGatewayIp}`,
          '=action=accept',
          '=comment=SudaFi Allow Gateway',
        ],
        { createdResourceType: 'walled-garden-ip' },
      ),
    );
    cmds.push(
      this.makeCmd(
        order++,
        'HOTSPOT',
        'السماح بنطاق منصة SudaFi السحابية في Walled Garden',
        [
          '/ip/hotspot/walled-garden/add',
          '=dst-host=*sudafi*',
          '=action=allow',
          '=comment=SudaFi Allow Platform',
        ],
        { createdResourceType: 'walled-garden' },
      ),
    );

    return this.enforceRouterosParamContract(cmds);
  }

  /**
   * SINGLE ENFORCEMENT POINT for RouterOS parameter compatibility (smart /
   * auto-provisioning path). Mirrors
   * `RouterProvisioningService.enforceRouterosParamContract` so the SAME
   * resource cannot receive different unsupported parameters depending on
   * which planner produced the plan.
   *
   * Only application ownership metadata (`comment`) can be removed, and only
   * when the resource contract proves the resource rejects it. Business
   * parameters are never dropped; a missing required one is logged so the
   * contract tests can fail on it instead of the router discovering it.
   */
  private enforceRouterosParamContract(cmds: PlannedCommandSpec[]): PlannedCommandSpec[] {
    return cmds.map((cmd) => {
      const lint = lintRouterosWords(cmd.executionWords ?? []);
      if (!lint.changed && lint.missingRequiredParams.length === 0) return cmd;

      for (const violation of lint.removedOwnershipMarkers) {
        // Structured, actionable notice — the marker is dropped BEFORE the
        // transport and the reason travels with the plan.
        console.warn(`[RouterOS Param Contract] ${cmd.stage} ${violation.path}: ${violation.reason}`);
      }
      if (lint.missingRequiredParams.length > 0) {
        console.warn(
          `[RouterOS Param Contract] ${cmd.stage} ${lint.path} is missing required parameter(s): ${lint.missingRequiredParams.join(', ')}`,
        );
      }
      if (!lint.changed) return cmd;

      const masked = maskExecutionWords(lint.words).join(' ');
      return {
        ...cmd,
        executionWords: lint.words,
        commandMasked: masked,
        cliPreview: masked,
      };
    });
  }

  abstract buildUserProfileCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];

  buildQueueCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    if (config.queues?.enabled === false) return [];

    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const customName = config.queues?.customQueueName?.trim() || CANONICAL_DEFAULTS.SFQ_QUEUE_NAME;

    if (!discovery.queueTypes.some((q) => q.name === customName)) {
      cmds.push(
        this.makeCmd(
          order++,
          'QUEUES',
          `إنشاء نوع طابور عادل (SFQ) باسم (${customName}) لمنع احتكار السرعة`,
          ['/queue/type/add', `=name=${customName}`, '=kind=sfq'],
          { createdResourceType: 'queue-type' },
        ),
      );
    }

    if (config.queues?.applySfqToDefaults) {
      const candidateDefaults = ['default', 'default-small', 'hotspot-default'];
      for (const qName of candidateDefaults) {
        const found = discovery.queueTypes.find((q) => q.name === qName);
        if (found && found.kind !== 'sfq' && found.id && isValidRouterOsId(found.id)) {
          cmds.push(
            this.makeCmd(
              order++,
              'QUEUES',
              `ضبط نوع الطابور القائم (${qName}) إلى SFQ لتوزيع العدالة`,
              ['/queue/type/set', `=.id=${found.id}`, '=kind=sfq'],
              {
                rollbackWords: ['/queue/type/set', `=.id=${found.id}`, `=kind=${found.kind}`],
              },
            ),
          );
        }
      }
    }

    return cmds;
  }

  abstract buildSchedulerAndSystemCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
}
