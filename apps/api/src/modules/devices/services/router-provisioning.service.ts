import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  BadGatewayException,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  validateSnapshotIntegrity,
  computeAuthoritativeSnapshotHash,
  isValidRouterOsId,
  isValidIpv4Cidr,
} from '../../../core/security/snapshot-integrity.util';
import {
  normalizeCollectionReads,
  resolveSnapshotCollectionRead,
  type CollectionReadMap,
  type CollectionReadState,
} from '../../../core/discovery/collection-read.util';
// Reused (never re-implemented) range semantics: the advanced path must
// classify overlaps and range equality exactly like the smart path.
import {
  findOverlappingPool,
  parseRouterOsRangeList,
  routerOsRangesEqual,
} from '../../../core/mikrotik/ip-range.util';
import { classifyRouterOsDuplicateError } from '../../../core/mikrotik/routeros-error.util';
import { lintRouterosCliCommand, contractFor } from '@mikrotik-saas/shared-types';
import { PrismaService } from '../../../core/database/prisma.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { EncryptionService } from '../../../core/security/encryption.service';
import { PlanSigningService } from '../../../core/security/signing.service';
import { resolveSnapshotHotspotServers } from '../../../core/discovery/hotspot-servers-payload.util';
import {
  normalizeSnapshotDhcpNetworkRows,
  normalizeSnapshotDhcpServerRows,
  normalizeSnapshotHotspotProfileRows,
  normalizeSnapshotPoolRows,
} from '../../../core/discovery/snapshot-row-normalization.util';
import {
  IMikrotikClient,
  RouterResource,
  HotspotProfileItem,
  RouterIpAddressItem,
  RouterBridgePortItem,
} from '../../../core/mikrotik/interfaces/mikrotik-client.interface';
import { OWNERSHIP_PROVENANCE_CONFIG_NAME } from '../../portal/hotspot-ownership.service';
import { ProvisionPreviewDto } from '../dto/provision-preview.dto';
import { ProvisionApplyDto } from '../dto/provision-apply.dto';
import { DeviceStatus } from '@prisma/client';
import {
  RouterDiscoverySnapshot,
  ProvisioningConflict,
  ProvisioningWarning,
  PlannedProvisioningStep,
  PlannedResourceAudit,
  GeneratedCommandItem,
  ProvisioningPreviewResponse,
  ExecutedStageLog,
  ProvisioningVerificationResult,
  ProvisioningApplyResult,
  SecurityPolicyReportItem,
} from '../interfaces/provisioning.interface';
import { DevicesService } from '../devices.service';
import {
  PROVISION_STATUS,
  buildOutcome,
  buildSetCommandWords,
  collectionForCommand,
  collectionsForExpectations,
  derivePingTarget,
  evaluatePlanVerification,
  extractPlanExpectations,
  expectationForCommand,
  isReconcileVerified,
  liveDefaultRouteGateway,
  resolveInternetProbeTarget,
  restRowToStrings,
  reconcileExistingObject,
  type PingOutcome,
  type PlanCheck,
  type PlanExpectation,
  type ReconcileOutcome,
} from './provisioning-verification';
import { ADVANCED_RESOURCE_DEFAULTS } from '../../mikrotik-provisioning/constants/resource-identity';

@Injectable()
export class RouterProvisioningService {
  private readonly logger = new Logger(RouterProvisioningService.name);

  // In-memory cache for router discovery snapshots: key is `${tenantId}:${deviceId}`
  private readonly discoveryCache = new Map<
    string,
    { snapshot: RouterDiscoverySnapshot; cachedAt: number }
  >();

  // In-memory set of applied local session keys for replay attack prevention
  private readonly appliedLocalSessions = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly clientFactory: MikrotikClientFactory,
    private readonly encryptionService: EncryptionService,
    @Optional() private readonly planSigningService?: PlanSigningService,
  ) {}

  /**
   * Saves or synchronizes a client-discovered snapshot
   */
  async saveDiscoverySnapshot(
    tenantId: string,
    deviceId: string,
    snapshot: RouterDiscoverySnapshot,
  ): Promise<RouterDiscoverySnapshot> {
    await this.getValidDevice(tenantId, deviceId);
    this.discoveryCache.set(`${tenantId}:${deviceId}`, {
      snapshot,
      cachedAt: Date.now(),
    });
    this.logger.log(
      `Synchronized discovery snapshot for device ${deviceId} (${snapshot.interfaces?.length ?? 0} interfaces)`,
    );
    return snapshot;
  }

  private async getValidDevice(tenantId: string, deviceId: string) {
    const device = await this.prisma.mikroTikDevice.findFirst({
      where: { id: deviceId, tenantId, deletedAt: null },
    });
    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `MikroTik device with ID ${deviceId} not found for this tenant`,
      });
    }
    return device;
  }

  private async getConnectedClient(device: any): Promise<IMikrotikClient> {
    const client = await this.clientFactory.getClient({
      id: device.id,
      name: device.name,
      host: device.host,
      apiPort: device.apiPort,
      restPort: device.restPort,
      useSsl: device.useSsl,
      username: device.username,
      passwordEncrypted: device.passwordEncrypted,
      iv: device.iv,
      authTag: device.authTag,
      rosVersion: device.rosVersion,
    });
    return client;
  }

  /**
   * Normalizes discovery snapshot ensuring all arrays and fields are non-null and safe
   */
  private normalizeSnapshot(raw: Partial<RouterDiscoverySnapshot> | any | undefined): RouterDiscoverySnapshot {
    const normalizeEntry = <T>(item: T): T => {
      if (!item || typeof item !== 'object') return item;
      const record = item as Record<string, any>;
      const resolvedId =
        typeof record.id === 'string' && record.id.trim().length > 0
          ? record.id
          : typeof record['.id'] === 'string' && record['.id'].trim().length > 0
            ? record['.id'].trim()
            : undefined;
      if (resolvedId !== undefined && record.id !== resolvedId) {
        return { ...record, id: resolvedId } as T;
      }
      return item;
    };
    const normalizeArray = <T>(arr: any): T[] =>
      Array.isArray(arr) ? arr.filter(Boolean).map(normalizeEntry) : [];

    return {
      resource: raw?.resource || {
        uptime: raw?.uptime || '0s',
        version: raw?.version || 'unknown',
        cpuLoad: typeof raw?.cpuLoad === 'number' ? raw.cpuLoad : 0,
        freeMemory: 0,
        totalMemory: 0,
        freeHdd: 0,
        totalHdd: 0,
      },
      interfaces: normalizeArray(raw?.interfaces),
      bridges: Array.isArray(raw?.bridges)
        ? raw.bridges
            .map((b: any) => (typeof b === 'string' ? { name: b } : normalizeEntry(b)))
            .filter(Boolean)
        : [],
      bridgePorts: normalizeArray(raw?.bridgePorts),
      ipAddresses: normalizeArray(raw?.ipAddresses),
      dhcpClients: normalizeArray(raw?.dhcpClients),
      // Reception-boundary normalization (shared with the discovery engine):
      // raw RouterOS kebab-case rows (`address-pool`, `dns-name`, ...) are
      // mapped additively onto the typed camelCase contract so downstream
      // decisions never read a spelling difference as a missing value.
      dhcpServers: normalizeSnapshotDhcpServerRows(normalizeArray(raw?.dhcpServers)),
      natRules: normalizeArray(raw?.natRules),
      routes: normalizeArray(raw?.routes),
      // R1: rows are normalized AND the payload is proven (name + interface on
      // every row) before `resolveSnapshotCollectionReads` below may report an
      // 'OK' state for this collection — a name-only legacy row yields an
      // unknown state, so neither a blind `/ip/hotspot/add` nor a removal can
      // be planned from it.
      hotspotServers: resolveSnapshotHotspotServers(raw?.hotspotServers).rows,
      mangleRules: normalizeArray(raw?.mangleRules),
      filterRules: normalizeArray(raw?.filterRules),
      hotspotUserProfiles: normalizeArray(raw?.hotspotUserProfiles),
      pools: normalizeSnapshotPoolRows(normalizeArray(raw?.pools ?? raw?.ipPools)),
      // Explicit PPPoE evidence carried through every snapshot path (live
      // discovery, cached snapshot, client-posted snapshot). A legacy input
      // WITHOUT the field stays NOT_READ in `collectionReads` (resolved from
      // the original input below) — the empty array here is never treated as
      // a proven empty collection because readers consult the read state.
      pppoeClients: normalizeArray(raw?.pppoeClients),
      dhcpNetworks: normalizeSnapshotDhcpNetworkRows(normalizeArray(raw?.dhcpNetworks)),
      // R2: legacy clients send the rows under `hotspotProfiles`; the NEW key
      // wins whenever it carries an array (explicit precedence, never a merge
      // of two possibly contradicting lists).
      hotspotServerProfiles: normalizeSnapshotHotspotProfileRows(
        normalizeArray(RouterProvisioningService.resolveHotspotServerProfileRows(raw)),
      ),
      // R3: `undefined` when the snapshot carries no user rows — "not
      // carried" must never read as "no user references this profile".
      hotspotUsers: Array.isArray(raw?.hotspotUsers)
        ? normalizeArray(raw.hotspotUsers)
        : undefined,
      dns: raw?.dns && typeof raw.dns === 'object' ? raw.dns : undefined,
      walledGarden:
        raw?.walledGarden && typeof raw.walledGarden === 'object'
          ? {
              ip: normalizeArray(raw.walledGarden.ip),
              host: normalizeArray(raw.walledGarden.host),
            }
          : undefined,
      activeHotspotSessionsCount:
        typeof raw?.activeHotspotSessionsCount === 'number' ? raw.activeHotspotSessionsCount : undefined,
      activeDhcpLeasesCount:
        typeof raw?.activeDhcpLeasesCount === 'number' ? raw.activeDhcpLeasesCount : undefined,
      collectionReads: this.resolveSnapshotCollectionReads(raw),
    };
  }

  /** Collections whose read state gates unique-resource creation decisions. */
  private static readonly SNAPSHOT_COLLECTION_KEYS = [
    'interfaces',
    'bridges',
    'bridgePorts',
    'ipAddresses',
    'dhcpClients',
    'dhcpServers',
    'dhcpNetworks',
    'natRules',
    'mangleRules',
    'filterRules',
    'routes',
    'pools',
    'hotspotServers',
    'hotspotServerProfiles',
    'hotspotUserProfiles',
    // Global Hotspot users: gates the CLEAN_SETUP user-profile cleanup (see
    // base/routeros adapters) — a profile may only be declared unreferenced
    // after a proven read of the users that could still point at it.
    'hotspotUsers',
    // PPPoE read state gates the smart PPPoE planning path (see
    // base-routeros.adapter): only an 'OK' read may prove the router has no
    // PPPoE client, so a snapshot without this key can never authorize an add.
    'pppoeClients',
    // Active Hotspot sessions read state gates the smart CLEAN_SETUP
    // foreign-server cleanup: only a proven 'OK' read carrying a zero count
    // may authorise removing a foreign Hotspot server (never on "unread").
    'activeHotspotSessions',
  ] as const;

  /**
   * R2 — resolved Hotspot SERVER-profile rows.
   *
   * The NEW key `hotspotServerProfiles` is the contract; older clients still
   * send `hotspotProfiles`. Precedence is explicit — the new key wins whenever
   * it carries an array — and the two lists are NEVER merged (merging two
   * possibly contradicting lists would fabricate a state nobody read).
   * Returns `undefined` when neither key carries an array.
   */
  private static resolveHotspotServerProfileRows(
    raw: Record<string, unknown> | undefined,
  ): unknown[] | undefined {
    if (Array.isArray(raw?.['hotspotServerProfiles'])) return raw['hotspotServerProfiles'];
    if (Array.isArray(raw?.['hotspotProfiles'])) return raw['hotspotProfiles'];
    return undefined;
  }

  /**
   * R1/R2/R3 — payload-trust gate: an 'OK' claim must be backed by a usable
   * payload. Field presence alone is never proof.
   *
   *  * `hotspotServers`: name-only rows cannot be scoped to the intended
   *    interface, so a blind `/ip/hotspot/add` (duplicate server) and an
   *    unscoped removal both become possible → state becomes FAILED and BOTH
   *    are withheld downstream (fail-closed);
   *  * `hotspotServerProfiles`: 'OK' with no rows under either key would fake
   *    a proven-empty profile list (duplicate `/ip/hotspot/profile/add`);
   *  * `hotspotUsers`: 'OK' with no rows would fake "no user references this
   *    profile" and authorise deleting a profile still in use.
   */
  private applySnapshotPayloadTrust(
    raw: Record<string, unknown> | undefined,
    out: CollectionReadMap,
  ): void {
    const profileRows = RouterProvisioningService.resolveHotspotServerProfileRows(raw);
    const gates: Array<[key: string, proven: boolean]> = [
      ['hotspotServers', resolveSnapshotHotspotServers(raw?.['hotspotServers']).proven],
      ['hotspotServerProfiles', Array.isArray(profileRows)],
      ['hotspotUsers', Array.isArray(raw?.['hotspotUsers'])],
    ];
    for (const [key, proven] of gates) {
      if (out[key] === 'OK' && !proven) out[key] = 'FAILED';
    }
  }

  /**
   * Resolves the per-collection read state carried by a snapshot:
   *  1. explicit `collectionReads` metadata wins (filled per tracked key with
   *     NOT_READ so a partial map can never look complete);
   *  2. a snapshot the client declared incomplete without per-collection
   *     detail proves nothing (clientSnapshotIncomplete = FAILED);
   *  3. legacy snapshots derive strictly from field presence — a missing
   *     field is NOT_READ, never "proven empty";
   *  4. in every branch the payload-trust gate may still DOWNGRADE an 'OK'
   *     claim that is not backed by usable rows (see applySnapshotPayloadTrust).
   */
  private resolveSnapshotCollectionReads(
    raw: Record<string, unknown> | undefined,
  ): CollectionReadMap {
    const out: CollectionReadMap = {};
    const explicit = normalizeCollectionReads(raw?.['collectionReads']);
    if (explicit) {
      for (const key of RouterProvisioningService.SNAPSHOT_COLLECTION_KEYS) {
        out[key] = explicit[key] ?? 'NOT_READ';
      }
      for (const [key, state] of Object.entries(explicit)) {
        if (!(key in out)) out[key] = state;
      }
    } else if (raw && raw['isComplete'] === false) {
      out['clientSnapshotIncomplete'] = 'FAILED';
    } else {
      for (const key of RouterProvisioningService.SNAPSHOT_COLLECTION_KEYS) {
        // R2: profile rows may arrive under the legacy `hotspotProfiles` key —
        // presence is evaluated on the RESOLVED rows.
        const carried =
          key === 'hotspotServerProfiles'
            ? RouterProvisioningService.resolveHotspotServerProfileRows(raw) !== undefined
            : Array.isArray(raw?.[key]);
        out[key] = carried ? 'OK' : 'NOT_READ';
      }
    }
    this.applySnapshotPayloadTrust(raw, out);
    return out;
  }

  /**
   * Discovers the current network state of the router
   */
  async discover(
    tenantId: string,
    deviceId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<RouterDiscoverySnapshot> {
    const cacheKey = `${tenantId}:${deviceId}`;
    if (!options?.forceRefresh) {
      const cached = this.discoveryCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < 30 * 60 * 1000) {
        this.logger.log(
          `[Discovery Cache Hit] Using cached snapshot for device ${deviceId} (Age: ${Math.round((Date.now() - cached.cachedAt) / 1000)}s, Interfaces: ${cached.snapshot.interfaces?.length ?? 0})`,
        );
        return this.normalizeSnapshot(cached.snapshot);
      }
    }

    const device = await this.getValidDevice(tenantId, deviceId);

    let client: IMikrotikClient;
    try {
      client = await this.getConnectedClient(device);
    } catch (err: unknown) {
      // Check if we have a valid cached snapshot (e.g. from local discovery)
      const cached = this.discoveryCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < 30 * 60 * 1000) {
        this.logger.log(
          `Router direct connection failed, returning cached discovery snapshot for device ${deviceId}`,
        );
        return this.normalizeSnapshot(cached.snapshot);
      }

      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed router connection for discovery on ${device.host}: ${msg}`);
      throw new BadGatewayException({
        code: 'ROUTER_CONNECTION_FAILED',
        message: `تعذر الاتصال بالراوتر (${device.host}:${device.apiPort ?? device.restPort ?? 8728}): ${msg}`,
        host: device.host,
        port: device.apiPort ?? device.restPort,
      });
    }

    try {
      // Authoritative per-collection read state: a query that fails (or is
      // not attempted) can never later be mistaken for "the router has no
      // objects in this collection".
      const collectionReads: Record<string, 'OK' | 'FAILED' | 'NOT_READ'> = {};
      const safeQuery = async <T>(name: string, fn?: () => Promise<T>, fallback: T = [] as unknown as T, timeoutMs = 8000): Promise<T> => {
        if (!fn) {
          collectionReads[name] = 'NOT_READ';
          return fallback;
        }
        try {
          const result = await Promise.race([
            fn(),
            new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`Query timeout (${timeoutMs}ms)`)), timeoutMs)),
          ]);
          collectionReads[name] = 'OK';
          return result;
        } catch (queryErr) {
          const errMsg = queryErr instanceof Error ? queryErr.message : String(queryErr);
          collectionReads[name] = 'FAILED';
          this.logger.warn(`[Discovery Query Warn] Query "${name}" on ${device.host} (${device.rosVersion || 'ROS'}): ${errMsg}`);
          return fallback;
        }
      };

      const [
        resource,
        interfaces,
        bridges,
        bridgePorts,
        ipAddresses,
        dhcpClients,
        dhcpServers,
        natRules,
        routes,
        hotspotServers,
        mangleRules,
        filterRules,
        hotspotUserProfiles,
        dhcpNetworks,
        hotspotServerProfiles,
        dnsConfig,
        activeSessions,
        dhcpLeases,
        rawPools,
        walledGardenIp,
        walledGardenHost,
        pppoeClients,
      ] = await Promise.all([
        safeQuery(
          'systemResource',
          () => client.getSystemResource(),
          {
            uptime: '0s',
            version: device.rosVersion || 'unknown',
            cpuLoad: 0,
            freeMemory: 0,
            totalMemory: 0,
            freeHdd: 0,
            totalHdd: 0,
          } as RouterResource,
          8000,
        ),
        safeQuery('interfaces', () => (client.listInterfaces ? client.listInterfaces() : Promise.resolve([])), []),
        safeQuery('bridges', () => (client.listBridges ? client.listBridges() : Promise.resolve([])), []),
        safeQuery('bridgePorts', () => (client.listBridgePorts ? client.listBridgePorts() : Promise.resolve([])), []),
        safeQuery('ipAddresses', () => (client.listIpAddresses ? client.listIpAddresses() : Promise.resolve([])), []),
        safeQuery('dhcpClients', () => (client.listDhcpClients ? client.listDhcpClients() : Promise.resolve([])), []),
        safeQuery('dhcpServers', () => (client.listDhcpServers ? client.listDhcpServers() : Promise.resolve([])), []),
        safeQuery('natRules', () => (client.listNatRules ? client.listNatRules() : Promise.resolve([])), []),
        safeQuery('routes', () => (client.listRoutes ? client.listRoutes() : Promise.resolve([])), []),
        safeQuery('hotspotServers', () => (client.listHotspotServers ? client.listHotspotServers() : Promise.resolve([])), []),
        safeQuery('mangleRules', () => (client.listMangleRules ? client.listMangleRules() : Promise.resolve([])), []),
        safeQuery('filterRules', () => (client.listFilterRules ? client.listFilterRules() : Promise.resolve([])), []),
        safeQuery('hotspotUserProfiles', () => (client.listHotspotProfiles ? client.listHotspotProfiles() : Promise.resolve([])), []),
        safeQuery('dhcpNetworks', () => (client.listDhcpNetworks ? client.listDhcpNetworks() : Promise.resolve([])), []),
        safeQuery('hotspotServerProfiles', () => (client.listHotspotServerProfiles ? client.listHotspotServerProfiles() : Promise.resolve([])), []),
        safeQuery('dns', () => (client.getDnsConfig ? client.getDnsConfig() : Promise.resolve(undefined)), undefined),
        safeQuery('activeSessions', () => (client.listActiveSessions ? client.listActiveSessions() : Promise.resolve([])), []),
        safeQuery('dhcpLeases', () => (client.listDhcpLeases ? client.listDhcpLeases() : Promise.resolve([])), []),
        safeQuery('pools', async () => {
          if (typeof (client as any).listIpPools === 'function') {
            return await (client as any).listIpPools();
          }
          if (typeof (client as any).executeCommand === 'function') {
            const res = await (client as any).executeCommand(['/ip/pool/print']);
            if (Array.isArray(res)) {
              return res
                .filter((r: any) => !r?.type || r.type === '!re')
                .map((r: any) => (r?.attributes ? { id: r.attributes['.id'], ...r.attributes } : r));
            }
          }
          return [];
        }, []),
        // Walled-garden IP + host entries (rule B): read so the provisioning
        // step can prove an entry is MISSING before adding it — no duplicate
        // additions, and no change at all when the list could not be read.
        safeQuery(
          'walledGardenIp',
          async () => {
            if (typeof (client as any).executeCommand !== 'function') return [];
            const res = await (client as any).executeCommand(['/ip/hotspot/walled-garden/ip/print']);
            if (!Array.isArray(res)) return [];
            return res
              .filter((r: any) => !r?.type || r.type === '!re')
              .map((r: any) =>
                r?.attributes
                  ? {
                      id: r.attributes['.id'],
                      dstAddress: r.attributes['dst-address'],
                      action: r.attributes['action'],
                      comment: r.attributes['comment'],
                    }
                  : r,
              );
          },
          [],
        ),
        safeQuery(
          'walledGardenHost',
          async () => {
            if (typeof (client as any).executeCommand !== 'function') return [];
            const res = await (client as any).executeCommand(['/ip/hotspot/walled-garden/print']);
            if (!Array.isArray(res)) return [];
            return res
              .filter((r: any) => !r?.type || r.type === '!re')
              .map((r: any) =>
                r?.attributes
                  ? {
                      id: r.attributes['.id'],
                      dstHost: r.attributes['dst-host'],
                      action: r.attributes['action'],
                      comment: r.attributes['comment'],
                    }
                  : r,
              );
          },
          [],
        ),
        // PPPoE clients: explicit read evidence for the smart PPPoE planning
        // gate. A client without the method records NOT_READ (never a fake
        // "read OK but empty"), preserving the fail-closed contract.
        safeQuery(
          'pppoeClients',
          client.listPppoeClients ? () => client.listPppoeClients!() : undefined,
          [],
        ),
      ]);

      const snapshot: RouterDiscoverySnapshot = this.normalizeSnapshot({
        resource,
        interfaces,
        bridges,
        bridgePorts,
        ipAddresses,
        dhcpClients,
        dhcpServers,
        natRules,
        routes,
        hotspotServers,
        mangleRules,
        filterRules,
        hotspotUserProfiles,
        dhcpNetworks,
        hotspotServerProfiles,
        dns: dnsConfig,
        walledGarden: {
          ip: walledGardenIp,
          host: walledGardenHost,
        },
        activeHotspotSessionsCount: Array.isArray(activeSessions) ? activeSessions.length : 0,
        activeDhcpLeasesCount: Array.isArray(dhcpLeases) ? dhcpLeases.length : 0,
        pools: rawPools,
        pppoeClients,
        collectionReads,
      });

      // Cache snapshot for future steps
      this.discoveryCache.set(cacheKey, {
        snapshot,
        cachedAt: Date.now(),
      });

      return snapshot;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadGatewayException({
        code: 'ROUTER_DISCOVERY_QUERY_FAILED',
        message: `حدث خطأ أثناء قراءة منافذ وبيانات الراوتر (${device.host}): ${msg}`,
      });
    }
  }

  /**
   * Generates a preview with conflict detection, warnings, and exact commands.
   * Completely defensive: NEVER throws HTTP 500 under any circumstances.
   */
  async preview(
    tenantId: string,
    deviceId: string,
    dto: ProvisionPreviewDto,
  ): Promise<ProvisioningPreviewResponse> {
    const previewStartTime = Date.now();
    let device: any = null;

    try {
      device = await this.getValidDevice(tenantId, deviceId);
      this.logger.log(`[Preview Start] Generating preview for router "${device.name}" (${device.host}) [ID: ${deviceId}]`);

      const discoveryStartTime = Date.now();
      let rawDiscovery: RouterDiscoverySnapshot;
      let authoritativeSnapshotHash = '';

      // 1. If client sent a locally-discovered snapshot, prioritize it over cloud direct connection
      if (dto.snapshot && typeof dto.snapshot === 'object') {
        this.logger.log(
          `[Preview Discovery] Using client-discovered snapshot for router ${deviceId} (${Array.isArray(dto.snapshot.interfaces) ? dto.snapshot.interfaces.length : 0} interfaces)`,
        );

        // Authoritative Validation: Freshness, Structure, Completeness, and Cryptographic Hash
        const validation = validateSnapshotIntegrity(dto.snapshot, dto.discoveredAt, dto.snapshotHash);
        authoritativeSnapshotHash = validation.authoritativeHash;

        rawDiscovery = this.normalizeSnapshot(dto.snapshot);
        // Cache snapshot so any follow-up actions can utilize it
        this.discoveryCache.set(`${tenantId}:${deviceId}`, {
          snapshot: rawDiscovery,
          cachedAt: Date.now(),
        });
      } else {
        try {
          rawDiscovery = await this.discover(tenantId, deviceId, { forceRefresh: false });
          authoritativeSnapshotHash = computeAuthoritativeSnapshotHash(rawDiscovery);
        } catch (discErr) {
          const dMsg = discErr instanceof Error ? discErr.message : String(discErr);
          this.logger.error(
            `[Preview Discovery Error] Direct discovery failed for ${device.host}: ${dMsg}`,
          );
          throw new BadGatewayException({
            code: 'ROUTER_DISCOVERY_FAILED',
            message: `تعذر قراءة إعدادات الراوتر (${device.host}) من الخادم: ${dMsg}. يرجى فحص الراوتر من التطبيق أولاً.`,
          });
        }
      }

      const discovery = this.normalizeSnapshot(rawDiscovery);
      const discoveryDuration = Date.now() - discoveryStartTime;
      this.logger.log(
        `[Preview Discovery] Retrieved router state in ${discoveryDuration}ms (Interfaces: ${discovery.interfaces?.length ?? 0}, Bridges: ${discovery.bridges?.length ?? 0}, IPs: ${discovery.ipAddresses?.length ?? 0})`,
      );

      const mgmtCtx = this.resolveEffectiveManagementContext(device.host || '', discovery, dto);
      const effectiveHost = mgmtCtx.effectiveHost;
      const effectiveDevice = { ...device, host: effectiveHost };

      // Address binding: if the client declares the router it intends to
      // program, the signed plan must be for exactly that address.
      const declaredTarget = String(dto.targetHost || '').trim();
      if (declaredTarget && effectiveHost && declaredTarget !== effectiveHost) {
        throw new BadRequestException({
          code: 'PLAN_HOST_MISMATCH',
          message: `العنوان المُعلن (${declaredTarget}) لا يطابق عنوان الراوتر المستهدف (${effectiveHost})؛ لن يتم توقيع خطة لهذا الجهاز.`,
        });
      }

      const conflicts: ProvisioningConflict[] = [];
      const warnings: ProvisioningWarning[] = [];
      let requiresCleanConfirmation = false;

      // 1. Validate WAN interface existence, topology, and conflicts
      try {
        const wanIfaceName = (dto.wan?.interface || 'ether1').trim();
        const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
        const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);
        const proposedGateway = (dto.lan?.gatewayIp || '').trim();
        const proposedSubnet = this.extractSubnetBase(proposedGateway);

        const wanMode = dto.wan?.mode;
        const wanCheck = this.verifyWanTopology(discovery, wanIfaceName, memberPorts, proposedSubnet, wanMode);
        if (!wanCheck.isValid) {
          const isBridgeConflict = wanCheck.failureReason?.includes('مرتبط بالجسر');
          const isOverlap = wanCheck.failureReason?.includes('مشتركين (LAN)');
          conflicts.push({
            resource: isBridgeConflict ? 'WAN_BRIDGE_CONFLICT' : isOverlap ? 'WAN_LAN_OVERLAP' : 'WAN_BRIDGE_CONFLICT',
            existingValue: `منفذ الإنترنت (${wanIfaceName}) به تعارض طوبولوجي أو بنيوي`,
            proposedValue: `تعيين ${wanIfaceName} كمنفذ إنترنت مستقل وآمن`,
            details: wanCheck.failureReason || 'تعذر إثبات استقلالية وسلامة منفذ الإنترنت WAN.',
          });
          warnings.push({
            type: 'WAN_TOPOLOGY_INVALID',
            severity: 'CRITICAL',
            message: wanCheck.failureReason || `تعارض في مسار الإنترنت على المنفذ (${wanIfaceName}).`,
            suggestedAction: 'تأكد من اختيار منفذ WAN مستقل وغير مدمج في جسور محلية أو مرتبط بمنافذ المشتركين.',
          });
        }
      } catch (wanErr) {
        this.logger.warn(`[Preview Warning] Error during WAN conflict check: ${wanErr instanceof Error ? wanErr.message : String(wanErr)}`);
      }

      // 2. Validate LAN Member Ports
      try {
        const wanIfaceName = (dto.wan?.interface || 'ether1').trim();
        const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
        const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);

        if (memberPorts.includes(wanIfaceName)) {
          conflicts.push({
            resource: 'WAN_LAN_OVERLAP',
            existingValue: `المنفذ ${wanIfaceName} تم اختياره للإنترنت (WAN)`,
            proposedValue: `إضافة ${wanIfaceName} إلى منافذ خروج المشتركين (LAN)`,
            details: 'لا يمكن لمنفذ واحد أن يعمل كمنفذ إنترنت خارجي ومنفذ مشتركين داخلي في آن واحد.',
          });
        }

        for (const port of memberPorts) {
          const existingBridgePort = discovery.bridgePorts.find((p) => p?.interface === port);
          if (existingBridgePort && existingBridgePort.bridge !== (dto.lan?.bridgeName || 'bridge-hotspot')) {
            warnings.push({
              type: 'PORT_IN_OTHER_BRIDGE',
              severity: 'WARNING',
              message: `المنفذ (${port}) موجود مسبقاً داخل الجسر [${existingBridgePort.bridge}].`,
              suggestedAction: 'سيتم نقله تلقائياً إلى جسر الهوتسبوت الجديد عند الموافقة.',
            });
          }

          // Check if port has direct IP assigned (classic RouterOS lockout risk)
          const portDirectIp = discovery.ipAddresses.find((ip) => ip?.interface === port);
          if (portDirectIp && portDirectIp.address) {
            const rawAddress = String(portDirectIp.address).trim();
            const ipClean = rawAddress.includes('/') ? rawAddress.split('/')[0] : rawAddress;
            const isManagementHost = ipClean === effectiveHost;
            warnings.push({
              type: 'PORT_DIRECT_IP_RISK',
              severity: 'CRITICAL',
              message: isManagementHost
                ? `المنفذ (${port}) يحمل عنوان IP الحالي للراوتر (${effectiveHost}) المستخدم للاتصال بالنظام. ضم هذا المنفذ إلى الجسر قد يسبب انقطاع الاتصال بالإدارة فوراً.`
                : `المنفذ (${port}) يحمل عنوان IP مباشر (${rawAddress}) قد يكون مخصصاً للإدارة الاحتياطية أو شبكة خارج النطاق. ضم هذا المنفذ إلى جسر المشتركين يجعله تابعاً (Slave) وقد يسبب انقطاع الوصول إليه وعزله (Client Isolation).`,
              suggestedAction: isManagementHost
                ? 'تأكد من إمكانية الوصول للراوتر عبر منفذ آخر أو استثنِ هذا المنفذ من منافذ المشتركين.'
                : 'استثنِ هذا المنفذ من قائمة منافذ الجسر للحفاظ على مسار الإدارة المستقل أو انقل العنوان إلى الجسر يدوياً.',
            });
            conflicts.push({
              resource: isManagementHost ? 'MANAGEMENT_PORT_BRIDGED' : 'DIRECT_IP_PORT_BRIDGED',
              existingValue: `${rawAddress} معين مباشرة على المنفذ ${port}`,
              proposedValue: `ضم المنفذ ${port} إلى الجسر ${dto.lan?.bridgeName || 'bridge-hotspot'}`,
              details: isManagementHost
                ? 'ضم منفذ الإدارة المباشر إلى جسر دون تحويل العنوان قد يؤدي لفقدان الاتصال بالراوتر فورياً.'
                : `المنفذ ${port} يحمل عنوان IP مستقل (${rawAddress}). ضم المنفذ إلى جسر المشتركين يهدد بفقدان مسار الإدارة الاحتياطي وعزل المنفذ عبر Horizon.`,
            });
          }
        }
      } catch (lanErr) {
        this.logger.warn(`[Preview Warning] Error during LAN ports conflict check: ${lanErr instanceof Error ? lanErr.message : String(lanErr)}`);
      }

      // 3. Subnet Overlap Detection
      try {
        const proposedGateway = (dto.lan?.gatewayIp || '').trim();
        const proposedSubnet = this.extractSubnetBase(proposedGateway);
        if (proposedSubnet) {
          for (const existingIp of discovery.ipAddresses) {
            if (!existingIp || !existingIp.address) continue;
            const existingSubnet = this.extractSubnetBase(existingIp.address);
            if (existingSubnet && proposedSubnet && existingSubnet === proposedSubnet) {
              if (existingIp.interface !== (dto.lan?.bridgeName || 'bridge-hotspot')) {
                const wanIfaceName = (dto.wan?.interface || 'ether1').trim();
                const isWan = existingIp.interface === wanIfaceName;
                const isMgmt = this.isManagementIpOrInterface(existingIp, discovery, effectiveHost);
                const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
                const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);
                const isMember = memberPorts.includes(existingIp.interface);
                const isUnknownRole = !isWan && !isMgmt && !isMember;

                let roleDesc = '';
                if (isWan) roleDesc = ' (منفذ الإنترنت WAN)';
                else if (isMgmt) roleDesc = ' (واجهة إدارة الراوتر)';
                else if (isUnknownRole) roleDesc = ' (واجهة ذات دور غير محدد)';

                conflicts.push({
                  resource: isWan ? 'WAN_LAN_OVERLAP' : 'IP_SUBNET_OVERLAP',
                  existingValue: `${existingIp.address} على المنفذ [${existingIp.interface}]${roleDesc}`,
                  proposedValue: `${proposedGateway} على [${dto.lan?.bridgeName || 'bridge-hotspot'}]`,
                  details: isWan
                    ? `منفذ الإنترنت (${existingIp.interface}) يقع في نفس نطاق شبكة المشتركين (${proposedSubnet}). هذا تعارض حرج يمنع التوجيه وعزل الشبكات.`
                    : isMgmt
                    ? `عنوان إدارة الراوتر (${existingIp.address}) يقع ضمن نفس نطاق شبكة المشتركين المقترحة. هذا تعارض مانع يهدد أمان وعزل الإدارة.`
                    : isUnknownRole
                    ? `الواجهة [${existingIp.interface}] ذات دور غير معروف في النظام وتحمل عنواناً ضمن نطاق المشتركين المقترح. لا يمكن حذف العنوان أو تجاهله تلقائياً.`
                    : `الشبكة المقترحة (${proposedSubnet}) تتعارض مع عنوان IP مستخدم حالياً على منفذ آخر.`,
                });
              }
            }
          }
        }
      } catch (subnetErr) {
        this.logger.warn(`[Preview Warning] Error during subnet overlap check: ${subnetErr instanceof Error ? subnetErr.message : String(subnetErr)}`);
      }

      // 4. Hotspot Server Duplicate Check
      try {
        const proposedHsName = dto.hotspot?.serverName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_SERVER_NAME;
        const existingHs = discovery.hotspotServers.find(
          (h) => h?.name === proposedHsName || h?.interface === (dto.lan?.bridgeName || 'bridge-hotspot'),
        );
        if (existingHs) {
          if (dto.template === 'CLEAN_SETUP') {
            warnings.push({
              type: 'HOTSPOT_OVERWRITE_CLEAN',
              severity: 'WARNING',
              message: `يوجد خادم هوتسبوت قائم بالفعل باسم [${existingHs.name}] على الواجهة [${existingHs.interface}].`,
              suggestedAction: 'سيتم تحديثه وربطه بحزمة SudaFi.',
            });
          } else {
            warnings.push({
              type: 'HOTSPOT_ALREADY_EXISTS',
              severity: 'INFO',
              message: `تم اكتشاف خادم هوتسبوت سابق [${existingHs.name}]. يمكنك دمجه وربطه بالتطبيق.`,
            });
          }
        }
      } catch (hsErr) {
        this.logger.warn(`[Preview Warning] Error during hotspot duplicate check: ${hsErr instanceof Error ? hsErr.message : String(hsErr)}`);
      }

      // 5. Clean Setup Warning & Confirmation Requirement
      try {
        if (dto.template === 'CLEAN_SETUP') {
          const hasActiveConfig =
            discovery.ipAddresses.length > 1 ||
            discovery.bridges.length > 0 ||
            discovery.hotspotServers.length > 0;
          if (hasActiveConfig) {
            requiresCleanConfirmation = true;
            warnings.push({
              type: 'CLEAN_SETUP_IN_USE_ROUTER',
              severity: 'CRITICAL',
              message:
                'الراوتر يحتوي على إعدادات سابقة (عناوين IP أو خوادم شبكة). اختيار "Clean Setup" سيقوم بإعادة تشكيل البنية التحتية لشبكة المشتركين.',
              suggestedAction:
                'يجب تأكيد الموافقة الصريحة (cleanSetupConfirmed) قبل تنفيذ هذا القالب على راوتر مستخدم حالياً.',
            });
          }
        }
      } catch (cleanErr) {
        this.logger.warn(`[Preview Warning] Error during clean setup check: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`);
      }

      // 6. Rigorous Multi-Layer Management Path Verification
      try {
        const currentHost = effectiveHost;
        const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
        const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);
        const wanIfaceName = (dto.wan?.interface || 'ether1').trim();
        const protectWanAccess = !!(dto.securityPolicies as any)?.protectWanAccess;

        const mgmtTopo = this.resolveManagementTopology(
          discovery,
          currentHost,
          memberPorts,
          wanIfaceName,
          protectWanAccess,
          mgmtCtx.overrideMgmtInterface,
        );

        if (!mgmtTopo.isDetermined) {
          const resolutionOptions: Array<{
            type: 'SELECT_HOST' | 'SELECT_INTERFACE';
            label: string;
            host?: string;
            interfaceName?: string;
          }> = [];

          // Only offer path selection when failure is simply missing host IP (not malformed bridge/bonding)
          if (!mgmtTopo.mgmtInterface) {
            const seenHosts = new Set<string>();
            for (const ip of discovery.ipAddresses || []) {
              if (!ip?.address || ip.disabled === true || (ip.disabled as any) === 'true') continue;
              const cleanIp = String(ip.address).trim().split('/')[0];
              const ifaceName = String(ip.interface || '').trim();
              if (!cleanIp || seenHosts.has(cleanIp)) continue;
              if (ifaceName && memberPorts.includes(ifaceName)) continue;
              seenHosts.add(cleanIp);
              resolutionOptions.push({
                type: 'SELECT_HOST',
                label: `استخدام عنوان الراوتر ${cleanIp} (${ifaceName || 'غير محدد'})`,
                host: cleanIp,
                interfaceName: ifaceName || undefined,
              });
            }
            if (
              wanIfaceName &&
              !memberPorts.includes(wanIfaceName) &&
              !protectWanAccess &&
              (discovery.interfaces || []).some((i) => i?.name === wanIfaceName)
            ) {
              resolutionOptions.push({
                type: 'SELECT_INTERFACE',
                label: `الإدارة عبر منفذ الإنترنت / NAT (${wanIfaceName})`,
                interfaceName: wanIfaceName,
              });
            }
          }

          const ipsSummary = (discovery.ipAddresses || [])
            .filter((ip) => ip?.address)
            .map((ip) => `${ip.address} (${ip.interface || 'غير محدد'})`)
            .join('، ');

          conflicts.push({
            resource: 'MANAGEMENT_PATH_INDETERMINATE',
            existingValue: ipsSummary
              ? `العنوان المسجل: ${currentHost || 'غير محدد'} | عناوين الراوتر: ${ipsSummary}`
              : `العنوان المسجل: ${currentHost || 'غير محدد'}`,
            proposedValue: 'تحديد مسار الإدارة الصحيح للراوتر',
            details: mgmtTopo.errorMessage || 'تعذر تحديد مسار الإدارة بصورة موثوقة عبر واجهات الراوتر، مما يمنع ضمان استمرارية الاتصال.',
            ...(resolutionOptions.length > 0 ? { resolutionOptions } : {}),
          });
          warnings.push({
            type: 'MANAGEMENT_PATH_INDETERMINATE',
            severity: 'CRITICAL',
            message: `عنوان الراوتر المسجل (${currentHost}) غير موجود على أي واجهة من واجهات الراوتر الحالية. قد يؤدي الاستمرار لفقدان الاتصال بالراوتر تماماً.`,
            suggestedAction: 'تأكد من عنوان IP الفعلي للراوتر أو أعد فحص الراوتر من الواجهة الصحيحة.',
          });
        } else if (mgmtTopo.isSevered) {
          if (mgmtTopo.conflictType === 'MANAGEMENT_PORT_BRIDGED') {
            if (!conflicts.some((c) => c.resource === 'MANAGEMENT_PORT_BRIDGED')) {
              conflicts.push({
                resource: 'MANAGEMENT_PORT_BRIDGED',
                existingValue: `${currentHost} معين مباشرة على المنفذ ${mgmtTopo.mgmtInterface}`,
                proposedValue: `ضم المنفذ ${mgmtTopo.mgmtInterface} إلى جسر المشتركين`,
                details: mgmtTopo.errorMessage || `ضم منفذ الإدارة المباشر (${mgmtTopo.mgmtInterface}) إلى جسر المشتركين يؤدي لفقدان الاتصال بالراوتر فورياً.`,
              });
            }
          } else if (mgmtTopo.conflictType === 'WAN_MANAGEMENT_LOCKOUT') {
            conflicts.push({
              resource: 'WAN_MANAGEMENT_LOCKOUT',
              existingValue: `عنوان الإدارة (${currentHost}) يقع على منفذ الإنترنت (${wanIfaceName})`,
              proposedValue: `حظر منافذ الإدارة على WAN`,
              details: mgmtTopo.errorMessage || 'تفعيل حظر منافذ الإدارة على منفذ WAN سيعزل النظام عن الراوتر تماماً.',
            });
          } else if (mgmtTopo.conflictType === 'MANAGEMENT_BRIDGE_DEPLETED') {
            conflicts.push({
              resource: 'MANAGEMENT_BRIDGE_DEPLETED',
              existingValue: `الجسر (${mgmtTopo.mgmtInterface}) الحامل لعنوان الإدارة (${currentHost}) يضم المنافذ [${mgmtTopo.bridgePhysicalPorts?.join(', ')}]`,
              proposedValue: `سحب كافة منافذ الجسر (${mgmtTopo.stolenBridgePorts?.join(', ')}) لمنافذ المشتركين أو الإنترنت`,
              details: mgmtTopo.errorMessage || `سحب كافة منافذ جسر الإدارة يفرغ الجسر (${mgmtTopo.mgmtInterface}) من أي منفذ فيزيائي، مما يعزل الراوتر ويفقد الاتصال به تماماً.`,
            });
            warnings.push({
              type: 'MANAGEMENT_BRIDGE_DEPLETED',
              severity: 'CRITICAL',
              message: `سحب كافة منافذ جسر الإدارة (${mgmtTopo.mgmtInterface}) سيؤدي لفقدان الاتصال بالراوتر تماماً.`,
              suggestedAction: 'أبقِ على الأقل منفذاً فيزيائياً واحداً داخل جسر الإدارة أو استخدم منفذاً مخصصاً للإدارة.',
            });
          }
        } else if (mgmtTopo.stolenBridgePorts && mgmtTopo.stolenBridgePorts.length > 0) {
          warnings.push({
            type: 'MANAGEMENT_BRIDGE_PORT_REMOVAL',
            severity: 'CRITICAL',
            message: `المنافذ [${mgmtTopo.stolenBridgePorts.join(', ')}] سيتم سحبها من جسر الإدارة الحالي (${mgmtTopo.mgmtInterface}). إذا كان اتصالك بالراوتر يتم عبر أحد هذه المنافذ سينقطع الاتصال.`,
            suggestedAction: `تأكد من أنك متصل بالراوتر عبر منفذ آخر مثل [${mgmtTopo.bridgePhysicalPorts?.filter((p) => !mgmtTopo.stolenBridgePorts?.includes(p)).join(', ')}].`,
          });
        }
      } catch (mgmtErr) {
        this.logger.warn(`[Preview Warning] Error during management path analysis: ${mgmtErr instanceof Error ? mgmtErr.message : String(mgmtErr)}`);
      }

      // Generate Planned Steps
      let plannedSteps: PlannedProvisioningStep[] = [];
      try {
        plannedSteps = this.buildPlannedSteps(dto);
      } catch (stepErr) {
        this.logger.warn(`[Preview Warning] Error building planned steps: ${stepErr instanceof Error ? stepErr.message : String(stepErr)}`);
      }

      const isV7 = (device.rosVersion || '').toUpperCase().includes('V7');

      // Build Security Policies Report
      let securityPoliciesReport: SecurityPolicyReportItem[] = [];
      try {
        securityPoliciesReport = this.buildSecurityPoliciesReport(dto, isV7, discovery);
      } catch (secErr) {
        this.logger.warn(`[Preview Warning] Error building security policies report: ${secErr instanceof Error ? secErr.message : String(secErr)}`);
      }

      // Generate RouterOS commands for preview (with unified inspect-compare-classify reconciliation)
      let generatedCommands: GeneratedCommandItem[] = [];
      const resolvedConflictKeys = new Set<string>();
      const resourceAudits: PlannedResourceAudit[] = [];
      const reconcileConflicts: ProvisioningConflict[] = [];
      try {
        generatedCommands = this.generateRouterCommands(
          dto,
          isV7,
          discovery,
          effectiveDevice,
          resolvedConflictKeys,
          resourceAudits,
          reconcileConflicts,
        );
      } catch (cmdErr) {
        this.logger.error(`[Preview Error] Error generating router commands: ${cmdErr instanceof Error ? cmdErr.message : String(cmdErr)}`);
        warnings.push({
          type: 'COMMANDS_GENERATION_PARTIAL',
          severity: 'WARNING',
          message: 'حدث تعذر جزئي أثناء توليد بعض الأوامر المتوافقة مع إعدادات الراوتر القديمة.',
        });
      }

      // Mask passwords for preview to prevent credentials leakage
      const sanitizedCommands = (generatedCommands || []).map((c) => ({
        ...c,
        command: this.sanitizeCommandForDisplay(c.command || ''),
      }));

      // Check if router has existing data (programmed / in-use router)
      const hasProgrammedData =
        (discovery.bridges?.length ?? 0) > 0 ||
        (discovery.hotspotServers?.length ?? 0) > 0 ||
        (discovery.dhcpServers?.length ?? 0) > 0 ||
        (discovery.ipAddresses?.length ?? 0) > 1;

      const rosVersion = (device.rosVersion || 'V7').toUpperCase();
      const bridgesCount = discovery.bridges?.length ?? 0;
      const hsCount = discovery.hotspotServers?.length ?? 0;
      const dhcpCount = discovery.dhcpServers?.length ?? 0;
      const ipsCount = discovery.ipAddresses?.length ?? 0;
      const interfacesCount = discovery.interfaces?.length ?? 0;

      // Mandatory diagnostic log for RouterOS 7 and router state
      this.logger.log(
        `[Preview Diagnosis] Router: "${device.name}" (${device.host}) | ROS Version: ${rosVersion} | ` +
          `Discovered: Bridges=${bridgesCount}, Hotspots=${hsCount}, DHCP=${dhcpCount}, IPs=${ipsCount}, Interfaces=${interfacesCount} | ` +
          `Template: ${dto.template} | Generated Commands: ${sanitizedCommands.length} | Planned Steps: ${plannedSteps.length}`,
      );

      // Rule 1 (fixed): 0 commands while the router already has data means an
      // IDEMPOTENT MATCH — every requested resource exists and matches. The
      // old behavior injected "baseline" /add commands generated from an
      // EMPTY snapshot, which is precisely what produced duplicate-resource
      // failures (`failure: pool with such name exists`). The plan now stays
      // at 0 commands with an explicit reason; nothing is created blindly.
      if (hasProgrammedData && sanitizedCommands.length === 0) {
        const zeroReason =
          'جميع الموارد المطلوبة موجودة ومطابقة بالفعل على الراوتر — لا توجد تغييرات جديدة (مطابقة تامة/idempotent)، ولم تُخطط أي إضافة لتفادي التكرار.';
        this.logger.warn(
          `[Preview Diagnosis Zero Commands] Router "${device.name}" has existing data but 0 commands were generated. Reason: ${zeroReason} No baseline commands are injected: planning /add commands from an empty snapshot against proven-existing resources would duplicate them.`,
        );
        warnings.push({
          type: 'ZERO_COMMAND_IDEMPOTENT_MATCH',
          severity: 'INFO',
          message: zeroReason,
          suggestedAction: 'لا يلزم تنفيذ أي أوامر — الراوتر متطابق بالفعل مع الإعداد المطلوب.',
        });
      }

      const HARD_BLOCKING_CONFLICTS = new Set([
        'MANAGEMENT_PORT_BRIDGED',
        'MANAGEMENT_BRIDGE_DEPLETED',
        'MANAGEMENT_PATH_INDETERMINATE',
        'WAN_MANAGEMENT_LOCKOUT',
        'WAN_LAN_OVERLAP',
        'WAN_BRIDGE_CONFLICT',
      ]);

      const activeHardConflicts = conflicts.filter((c) => {
        if (HARD_BLOCKING_CONFLICTS.has(c.resource)) return true;
        if (dto.template === 'CLEAN_SETUP') {
          // Under CLEAN_SETUP, non-management direct IPs and subnet overlaps are ONLY resolved
          // if an exact, verified PRE_CLEANUP command was generated for that specific resource.
          if (c.resource === 'DIRECT_IP_PORT_BRIDGED') {
            const match = c.existingValue.match(/على المنفذ\s+(\S+)/);
            const port = match ? match[1] : '';
            if (port && resolvedConflictKeys.has(`DIRECT_IP_PORT_BRIDGED:${port}`)) {
              return false; // Safely resolved by PRE_CLEANUP
            }
            return true; // Not resolved or dynamic/management -> REMAINS HARD BLOCKING!
          }
          if (c.resource === 'IP_SUBNET_OVERLAP') {
            const match = c.existingValue.match(/^(\S+)\s+على المنفذ\s+\[(.*?)\]/);
            if (match) {
              const addr = match[1];
              const iface = match[2];
              if (resolvedConflictKeys.has(`IP_SUBNET_OVERLAP:${iface}:${addr}`)) {
                return false; // Safely resolved by PRE_CLEANUP
              }
            }
            return true; // Not resolved or dynamic/management -> REMAINS HARD BLOCKING!
          }
        }
        return true;
      });

      const activeHardConflictSet = new Set(activeHardConflicts);
      const annotatedConflicts = conflicts.map((c) => ({
        ...c,
        isOverridable: !HARD_BLOCKING_CONFLICTS.has(c.resource) && !activeHardConflictSet.has(c),
      }));

      const canProceed =
        activeHardConflicts.length === 0 &&
        sanitizedCommands.length > 0 &&
        plannedSteps.length > 0;

      const totalDuration = Date.now() - previewStartTime;
      this.logger.log(
        `[Preview Complete] Router "${device.name}" (${device.host}) finished in ${totalDuration}ms: ` +
          `${sanitizedCommands.length} commands, ${conflicts.length} conflicts (${activeHardConflicts.length} hard), ${warnings.length} warnings (RequiresCleanConfirmation: ${requiresCleanConfirmation}, CanProceed: ${canProceed})`,
      );

      const signService = this.planSigningService || new PlanSigningService();
      const expiresAt =
        (dto as any).planToken?.expiresAt &&
        new Date((dto as any).planToken.expiresAt).getTime() > Date.now()
          ? (dto as any).planToken.expiresAt
          : new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const signPayload = {
        tenantId,
        deviceId,
        // Bind the signature to the exact router address this preview targets.
        host: (effectiveHost || device.host || '').trim(),
        sessionId: dto.sessionId,
        nonce: dto.nonce,
        fencingToken: (dto as any).fencingToken,
        snapshotHash: authoritativeSnapshotHash || dto.snapshotHash || '',
        expiresAt,
        commands: sanitizedCommands.map((c) => ({ stage: c.stage, command: c.command })),
      };
      const signResult = signService.signPlan(signPayload);
      const { commandsHash } = signService.buildCanonicalPayload(signPayload);

      const allConflicts = [...annotatedConflicts, ...reconcileConflicts];
      const finalCanProceed =
        activeHardConflicts.length === 0 &&
        reconcileConflicts.every((c) => c.isOverridable && Boolean((dto as any).allowOverwrite)) &&
        sanitizedCommands.length > 0 &&
        plannedSteps.length > 0;

      return {
        template: dto.template,
        routerVersion: device.rosVersion || 'V7',
        discovery,
        plannedSteps,
        securityPoliciesReport,
        generatedCommands: sanitizedCommands,
        resourceAudits,
        warnings,
        conflicts: allConflicts,
        canProceed: finalCanProceed,
        requiresCleanConfirmation,
        backupRecommended: true,
        planToken: {
          tenantId,
          deviceId,
          host: (effectiveHost || device.host || '').trim(),
          sessionId: dto.sessionId || 'session-default',
          snapshotHash: authoritativeSnapshotHash || dto.snapshotHash || '',
          commandsHash,
          expiresAt,
          canonicalPayload: signResult.canonicalPayload,
          signature: signResult.signature,
          publicKey: signResult.publicKey,
        },
      };
    } catch (topLevelErr: unknown) {
      if (
        topLevelErr instanceof ConflictException ||
        topLevelErr instanceof NotFoundException ||
        topLevelErr instanceof BadRequestException ||
        topLevelErr instanceof BadGatewayException
      ) {
        throw topLevelErr;
      }
      const error = topLevelErr instanceof Error ? topLevelErr : new Error(String(topLevelErr));
      this.logger.error(
        `[Preview Failure] Unexpected error while generating preview for device ${deviceId}: ${error.message}`,
        error.stack,
      );
      throw new BadGatewayException({
        code: 'PREVIEW_GENERATION_FAILED',
        message: `تعذر إتمام خطة المعاينة للراوتر: ${error.message}`,
      });
    }
  }


  /**
   * Applies the provisioning changes step-by-step with structured logs and verification
   */
  async apply(
    tenantId: string,
    deviceId: string,
    dto: ProvisionApplyDto,
    _userId: string,
  ): Promise<ProvisioningApplyResult> {
    if (DevicesService.activeDeviceOperations.has(deviceId)) {
      throw new ConflictException({
        code: 'DEVICE_OPERATION_IN_PROGRESS',
        message: 'توجد عملية جارية حالياً (برمجة أو نسخ أو استعادة) على هذا الراوتر. يرجى الانتظار حتى اكتمالها.',
      });
    }

    DevicesService.activeDeviceOperations.add(deviceId);
    try {
      const device = await this.getValidDevice(tenantId, deviceId);
      const previewRes = await this.preview(tenantId, deviceId, dto);

    // Enforce safety validations
    if (previewRes.requiresCleanConfirmation && dto.cleanSetupConfirmed !== true) {
      throw new ConflictException({
        code: 'CLEAN_CONFIRMATION_REQUIRED',
        message:
          'يتطلب تطبيق الإعداد الكامل (Clean Setup) تأكيداً صريحاً بأنك توافق على تعديل شبكة الراوتر الحالي.',
        warnings: previewRes.warnings,
      });
    }

    // Critical Management Conflicts: CANNOT be bypassed by generic allowOverwrite!
    const criticalLockoutConflict = previewRes.conflicts.find(
      (c) =>
        c.resource === 'MANAGEMENT_PORT_BRIDGED' ||
        c.resource === 'MANAGEMENT_BRIDGE_DEPLETED' ||
        c.resource === 'MANAGEMENT_PATH_INDETERMINATE' ||
        c.resource === 'WAN_LAN_OVERLAP' ||
        c.resource === 'WAN_MANAGEMENT_LOCKOUT',
    );
    if (criticalLockoutConflict) {
      throw new ConflictException({
        code: 'CRITICAL_MANAGEMENT_CONFLICT_BLOCKED',
        message: `تم منع التنفيذ لحماية مسار إدارة الراوتر ومنع الانقطاع (Lockout): ${criticalLockoutConflict.details} لا يمكن تجاوز هذا التعارض الحرج عبر السماح بالتجاوز العام (allowOverwrite). يرجى استثناء المنفذ المعني من منافذ المشتركين.`,
        conflicts: [criticalLockoutConflict],
      });
    }

    if (!previewRes.canProceed && !dto.allowOverwrite) {
      throw new ConflictException({
        code: 'PROVISIONING_CANNOT_PROCEED',
        message: 'لا يمكن متابعة تنفيذ الإعداد لوجود تعارضات مانعة غير محلولة في خطة المعاينة.',
        conflicts: previewRes.conflicts,
      });
    }

    const unresolvedConflicts = previewRes.conflicts.filter((c) => {
      if (dto.template === 'CLEAN_SETUP' && dto.cleanSetupConfirmed) {
        if (c.resource === 'DIRECT_IP_PORT_BRIDGED' || c.resource === 'IP_SUBNET_OVERLAP') {
          return false;
        }
      }
      return true;
    });

    if (unresolvedConflicts.length > 0 && !dto.allowOverwrite) {
      throw new ConflictException({
        code: 'PROVISIONING_CONFLICTS_DETECTED',
        message: 'تم اكتشاف تعارضات في إعدادات الراوتر تمنع التنفيذ التلقائي دون إذن صريح.',
        conflicts: unresolvedConflicts,
      });
    }

    // =========================================================================
    // LOCAL EXECUTION MODE: Executed by mobile client directly on LAN
    // Prevents Render from attempting connection to RFC1918 private IPs
    // =========================================================================
    if (dto.executionMode === 'LOCAL') {
      const sessionKey = `${tenantId}:${deviceId}:${dto.sessionId || 'session-default'}`;
      if (this.appliedLocalSessions.has(sessionKey)) {
        throw new ConflictException({
          code: 'SESSION_REPLAY_DETECTED',
          message: 'تم تطبيق نتيجة هذه الجلسة مسبقاً على الراوتر، ولا يمكن إعادة استخدامها (Replay Attack Prevention).',
        });
      }

      if (previewRes.planToken) {
        const exp = new Date(previewRes.planToken.expiresAt).getTime();
        if (Date.now() > exp) {
          throw new ConflictException({
            code: 'PLAN_EXPIRED',
            message: 'انتهت صلاحية خطة البرمجة الموقعة (تجاوزت 30 دقيقة). يرجى إعادة فحص المعاينة.',
          });
        }
      }

      // Cryptographic verification of client-submitted planToken upon Apply
      if (dto.planToken) {
        const token = dto.planToken;
        if (token.tenantId && token.tenantId !== tenantId) {
          throw new ConflictException({
            code: 'CROSS_TENANT_PLAN_REJECTED',
            message: 'الخطة المقدمة تابعة لمستأجر آخر ولا يمكن تطبيقها على هذا الحساب.',
          });
        }
        if (token.deviceId && token.deviceId !== deviceId) {
          throw new ConflictException({
            code: 'WRONG_DEVICE_PLAN_REJECTED',
            message: 'الخطة المقدمة تم توقيعها لجهاز راوتر آخر ولا يمكن تطبيقها على هذا الجهاز.',
          });
        }
        // Identity binding: refuse a plan signed for a different router address
        // (covers a host that changed between preview and apply, or a plan
        // lifted from another device record).
        const tokenHost = typeof token.host === 'string' ? token.host.trim() : '';
        const signedHost =
          typeof previewRes.planToken?.host === 'string' ? previewRes.planToken.host.trim() : '';
        const targetHost = (device.host || '').trim();
        if (tokenHost && targetHost && tokenHost !== targetHost) {
          throw new ConflictException({
            code: 'PLAN_HOST_MISMATCH',
            message: `الخطة الموقعة موجّهة للعنوان (${tokenHost}) بينما هذا الجهاز هو (${targetHost})؛ يرجى إعادة توليد المعاينة لهذا الجهاز.`,
          });
        }
        if (tokenHost && signedHost && tokenHost !== signedHost) {
          throw new ConflictException({
            code: 'PLAN_HOST_MISMATCH',
            message: 'عنوان الخطة المقدمة لا يطابق العنوان الذي وُقّعت عليه المعاينة؛ يرجى إعادة فحص المعاينة.',
          });
        }
        if (token.expiresAt) {
          const expTime = new Date(token.expiresAt).getTime();
          if (Date.now() > expTime) {
            throw new ConflictException({
              code: 'PLAN_EXPIRED',
              message: 'انتهت صلاحية خطة البرمجة الموقعة (تجاوزت 30 دقيقة). يرجى إعادة فحص المعاينة.',
            });
          }
        }
        const signService = this.planSigningService || new PlanSigningService();

        // 1. Enforce trusted backend public key: Strictly reject any client-substituted or foreign public key
        if (token.publicKey && token.publicKey.toLowerCase() !== signService.getPublicKeyHex().toLowerCase()) {
          throw new ConflictException({
            code: 'UNTRUSTED_PUBLIC_KEY',
            message: 'المفتاح العام المرفق مع الخطة غير موثوق ولا يطابق المفتاح الرسمي المعتمد لـ SudaFi.',
          });
        }

        // 2. Reject untrusted canonical payload text from client: Re-verify against authoritative server-computed canonical payload
        if (previewRes.planToken?.canonicalPayload && token.canonicalPayload) {
          if (token.canonicalPayload !== previewRes.planToken.canonicalPayload) {
            throw new ConflictException({
              code: 'PLAN_PAYLOAD_MISMATCH',
              message: 'نص الخطة المعياري (Canonical Payload) لا يطابق الخطة المحسوبة على الخادم لهذا الجهاز.',
            });
          }
        }

        // 2b. Re-verify snapshot hash: Ensure router state did not drift between preview and apply
        if (token.snapshotHash && previewRes.planToken?.snapshotHash) {
          if (token.snapshotHash !== previewRes.planToken.snapshotHash) {
            throw new ConflictException({
              code: 'ROUTER_STATE_DRIFT_DETECTED',
              message: 'هاش لقطة الراوتر في الخطة لا يطابق الهاش المعتمد من الخادم (State Drift Detected). يرجى إعادة فحص المعاينة.',
            });
          }
        }

        // 3. Cryptographically verify signature against authoritative server canonical payload using SudaFi trusted public key
        const authoritativePayload = previewRes.planToken?.canonicalPayload || token.canonicalPayload;
        if (authoritativePayload && token.signature) {
          const isSigValid = signService.verifyPlan(authoritativePayload, token.signature);
          if (!isSigValid) {
            throw new ConflictException({
              code: 'PLAN_SIGNATURE_INVALID',
              message: 'فشل التحقق التشفيري من توقيع الخطة (Ed25519 Signature Invalid). تم التلاعب بالخطة أو توقيعها بمفتاح غير مصرح.',
            });
          }
        }
      }

      const clientRes = dto.clientExecutionResult || {};
      const backupFilename = clientRes.backupFilename;
      const executedStages: ExecutedStageLog[] = clientRes.executedStages || [];
      const verification: ProvisioningVerificationResult = clientRes.verification || {
        internetReachable: false,
        wanConfigured: false,
        defaultRouteActive: false,
        hotspotOperational: false,
        securityPoliciesVerified: false,
        pingPacketsReceived: 0,
        overallStatus: 'VERIFICATION_FAILED',
        diagnosticsMessage: clientRes.failureReason || 'لم يتم استلام تقرير تحقق صالح من الراوتر.',
      };

      // =========================================================================
      // Unified LOCAL success gate — the relationship between `success` and
      // `overallStatus` is now fixed and consistent with the shared engine:
      //   * VERIFIED_READY + success:true  → full success (all evidence proven)
      //   * anything else                  → not a full success
      //   * the API may NEVER return success:false while still declaring
      //     VERIFIED_READY: when the extra evidence gates (Ping / WAN) are not
      //     proven, the status is downgraded to PARTIALLY_VERIFIED AND a
      //     specific failure reason names the missing evidence.
      // UNKNOWN (not proven) is never a success and never a proven failure.
      // =========================================================================
      const declaredStatus = verification.overallStatus;
      const gateGaps: string[] = [];
      if (clientRes.success === true && declaredStatus === 'VERIFIED_READY') {
        if (verification.internetReachable !== true) {
          gateGaps.push('فحص الاتصال الخارجي (Ping) غير مؤكد (UNKNOWN)');
        }
        if (verification.wanConfigured !== true) {
          gateGaps.push('إعداد WAN غير مؤكد (غير مثبت بقراءة فعلية)');
        }
      }
      const isFullyVerified =
        clientRes.success === true && declaredStatus === 'VERIFIED_READY' && gateGaps.length === 0;

      // Never ship success:false with a VERIFIED_READY declaration: either the
      // gates hold (success) or the declared status is corrected downward with
      // a traceable reason.
      let effectiveStatus = declaredStatus;
      if (!isFullyVerified && effectiveStatus === 'VERIFIED_READY') {
        effectiveStatus = 'PARTIALLY_VERIFIED';
      }
      const responseVerification: ProvisioningVerificationResult = isFullyVerified
        ? verification
        : { ...verification, overallStatus: effectiveStatus };

      // Alternative ownership provenance (comment markers are rejected by
      // /ip/hotspot/profile and /ip/hotspot/add — see routeros-resource-contract).
      // Gated PER RESOURCE on: an `/add` this run actually SENT and RouterOS
      // ACCEPTED (COMMAND_ACCEPTED + exact `=name=` binding — adoption/update
      // stages never qualify) + read back VERIFIED. A failed, adopted or
      // unverified run records nothing (fail closed).
      await this.persistOwnershipProvenance({
        tenantId,
        deviceId: device.id,
        userId: _userId,
        dto,
        executedStages,
        verification: responseVerification,
      });

      // A specific reason always wins over any generic fallback; the generic
      // sentence can only appear when the client sent no reason at all AND no
      // gate gap / diagnostics message exists.
      const specificFailureReason =
        clientRes.failureReason ||
        (gateGaps.length > 0
          ? `اكتمل تنفيذ الأوامر لكن التحقق النهائي لم يثبت: ${gateGaps.join('؛ ')} — ${verification.diagnosticsMessage || 'راجع شارات التحقق أدناه.'}`
          : verification.diagnosticsMessage) ||
        undefined;

      if (clientRes.success === true) {
        this.appliedLocalSessions.add(sessionKey);

        try {
          const profileName = dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
          const validityStr = dto.hotspot?.defaultSessionTimeout || '1d';

          await this.prisma.hotspotProfile.upsert({
            where: {
              tenantId_deviceId_name: {
                tenantId,
                deviceId: device.id,
                name: profileName,
              },
            },
            create: {
              tenantId,
              deviceId: device.id,
              name: profileName,
              rateLimit: dto.hotspot?.defaultRateLimit || '2M/5M',
              sessionTimeout: validityStr,
              sharedUsers: 1,
            },
            update: {
              rateLimit: dto.hotspot?.defaultRateLimit || '2M/5M',
              sessionTimeout: validityStr,
            },
          });

          // Strict online promotion: update isOnline AND status consistently ONLY if router was physically verified
          const clientResource = clientRes.resource as Record<string, any> | undefined;
          const now = new Date();
          await this.prisma.mikroTikDevice.update({
            where: { id: device.id },
            data: {
              isOnline: isFullyVerified,
              status: isFullyVerified ? DeviceStatus.ONLINE : DeviceStatus.ERROR,
              lastSyncAt: now,
              lastError: isFullyVerified
                ? null
                : (specificFailureReason ||
                  'اكتمل تنفيذ الأوامر دون إثبات التحقق النهائي من جاهزية الراوتر.'),
              ...(isFullyVerified && clientResource
                ? {
                    ...(typeof clientResource.cpuLoad === 'number'
                      ? { cpuLoad: Math.round(clientResource.cpuLoad) }
                      : {}),
                    ...(typeof clientResource.freeMemory === 'number'
                      ? { memoryFree: BigInt(Math.round(clientResource.freeMemory)) }
                      : {}),
                    ...(typeof clientResource.totalMemory === 'number'
                      ? { memoryTotal: BigInt(Math.round(clientResource.totalMemory)) }
                      : {}),
                    ...(typeof clientResource.freeHdd === 'number'
                      ? { diskFree: BigInt(Math.round(clientResource.freeHdd)) }
                      : {}),
                    ...(typeof clientResource.totalHdd === 'number'
                      ? { diskTotal: BigInt(Math.round(clientResource.totalHdd)) }
                      : {}),
                    ...(typeof clientResource.uptime === 'string' && clientResource.uptime
                      ? { uptime: clientResource.uptime }
                      : {}),
                    ...(typeof clientResource.boardName === 'string' && clientResource.boardName
                      ? { modelName: clientResource.boardName }
                      : {}),
                  }
                : {}),
              ...(dto.updateRouterHostIfChanged && dto.lan?.gatewayIp
                ? { host: dto.lan.gatewayIp.split('/')[0] }
                : {}),
            },
          });

          DevicesService.updateChannelState(device.id, {
            localStatus: isFullyVerified ? 'ONLINE' : 'ERROR',
            localCheckedAt: now,
            ...(isFullyVerified
              ? {
                  lastVerifiedSource: 'LOCAL_LAN',
                  lastVerifiedAt: now,
                }
              : {}),
          });
        } catch (syncErr) {
          this.logger.warn(`Failed to synchronize platform DB after client provisioning: ${syncErr}`);
        }
      }

      return {
        success: isFullyVerified,
        deviceId: device.id,
        deviceName: device.name,
        backupFilename,
        executedStages,
        failedStage: isFullyVerified ? undefined : (clientRes.failedStage || 'ROUTER_VERIFICATION'),
        failureReason: isFullyVerified ? undefined : specificFailureReason,
        recoveryInstructions: clientRes.recoveryInstructions,
        verification: responseVerification,
      };
    }

    const client = await this.getConnectedClient(device);
    const executedStages: ExecutedStageLog[] = [];
    let backupFilename: string | undefined;

    // =========================================================================
    // STAGE 0: Pre-Execution State Drift & Precondition Verification
    // Verifies that live router state has not drifted since preview before any changes
    // =========================================================================
    const isV7 = (device.rosVersion || '').toUpperCase().includes('V7');
    const applyMgmtCtx = this.resolveEffectiveManagementContext(device.host || '', previewRes.discovery, dto);
    const effectiveApplyDevice = { ...device, host: applyMgmtCtx.effectiveHost };

    // Address binding at apply time: the signed plan must still target the
    // address we are actually about to connect to (host may have changed
    // between preview and apply).
    {
      const applyTargetHost = (applyMgmtCtx.effectiveHost || '').trim();
      const signedApplyHost =
        typeof previewRes.planToken?.host === 'string' ? previewRes.planToken.host.trim() : '';
      const declaredApplyHost = String(dto.targetHost || '').trim();
      if (signedApplyHost && applyTargetHost && signedApplyHost !== applyTargetHost) {
        throw new ConflictException({
          code: 'PLAN_HOST_MISMATCH',
          message: `الخطة الموقعة للعنوان (${signedApplyHost}) بينما جلسة التنفيذ تستهدف (${applyTargetHost}) بعد تغير المسار؛ يرجى إعادة توليد المعاينة.`,
        });
      }
      if (declaredApplyHost && applyTargetHost && declaredApplyHost !== applyTargetHost) {
        throw new ConflictException({
          code: 'PLAN_HOST_MISMATCH',
          message: `العنوان المُعلن (${declaredApplyHost}) لا يطابق عنوان الراوتر المستهدف (${applyTargetHost}).`,
        });
      }
    }

    // Record any resources that were already MATCHED & verified in discovery
    const matchedAudits: PlannedResourceAudit[] = [];
    const commands = this.generateRouterCommands(
      dto,
      isV7,
      previewRes.discovery,
      effectiveApplyDevice,
      undefined,
      matchedAudits,
    );
    const cleanupCommands = commands.filter((c) => c.stage === 'PRE_CLEANUP');

    let liveIps: RouterIpAddressItem[] = [];
    let liveBridgePorts: RouterBridgePortItem[] = [];
    let liveBridges: any[] = [];
    let liveInterfaces: any[] = [];
    let liveRoutes: any[] = [];
    let liveDhcpClients: any[] = [];
    try {
      if (
        !client.listIpAddresses ||
        !client.listBridgePorts ||
        !client.listBridges ||
        !client.listInterfaces ||
        !client.listRoutes
      ) {
        throw new Error('العميل المتصل بالراوتر لا يدعم جميع دوال الفحص الحيوية المطلوبة (IP, Bridge, Ports, Interfaces, Routes).');
      }
      liveIps = await client.listIpAddresses();
      liveBridgePorts = await client.listBridgePorts();
      liveBridges = await client.listBridges();
      liveInterfaces = await client.listInterfaces();
      liveRoutes = await client.listRoutes();
      if (client.listDhcpClients) {
        try {
          liveDhcpClients = await client.listDhcpClients();
        } catch { /* optional read — keep the previous value */ }
      }

      if (
        !Array.isArray(liveIps) ||
        !Array.isArray(liveBridgePorts) ||
        !Array.isArray(liveBridges) ||
        !Array.isArray(liveInterfaces) ||
        !Array.isArray(liveRoutes)
      ) {
        throw new Error('أحد أقسام حالة الراوتر الحية غير متوفر أو ليس مصفوفة صالحة.');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[Pre-Verification Error] Failed to read current router state: ${msg}`);
      return {
        success: false,
        deviceId: device.id,
        deviceName: device.name,
        executedStages,
        failedStage: 'PRE_VERIFICATION',
        failureReason: `فشل التحقق من حالة الراوتر الحالية قبل البدء بالتنفيذ: ${msg}`,
        recoveryInstructions: 'تحقق من اتصال الراوتر وأعد المحاولة.',
        verification: {
          internetReachable: false,
          wanConfigured: false,
          defaultRouteActive: false,
          hotspotOperational: false,
          securityPoliciesVerified: false,
          pingPacketsReceived: 0,
          overallStatus: 'VERIFICATION_FAILED',
          diagnosticsMessage: 'توقفت العملية قبل إجراء أي تعديل على الراوتر.',
        },
      };
    }

    // 0A. Verify targeted PRE_CLEANUP resources still exist and match expected state
    for (const cmdItem of cleanupCommands) {
      const idMatch = cmdItem.command.match(/=\.id=(\S+)/);
      const targetId = idMatch ? idMatch[1] : undefined;

      if (cmdItem.command.includes('/ip/address/remove')) {
        const matchedLiveIp = liveIps.find((ip) => ip.id === targetId);
        if (!matchedLiveIp) {
          this.logger.warn(`[State Drift] Targeted IP id (${targetId}) not found in live router state`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف تغير في حالة الراوتر (State Drift): عنوان IP المستهدف للحذف بالمعرف (${targetId || 'غير محدد'}) لم يعد موجوداً في الراوتر. تم إيقاف التنفيذ فوراً قبل إجراء أي تعديل.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير حالة الراوتر.',
            },
          };
        }

        // Check if address, interface, or dynamic status changed
        const originalIp = previewRes.discovery.ipAddresses.find((ip) => ip.id === targetId);
        if (!originalIp) {
          this.logger.warn(`[State Drift] Targeted IP id (${targetId}) was not present in original preview snapshot`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف خطأ في هوية المورد (Pre-Cleanup Identity): عنوان IP بالمعرف (${targetId}) غير موجود في لقطة المعاينة الأصلية (Preview Snapshot). تم إيقاف التنفيذ فوراً لحماية الراوتر من حذف موارد غير معتمدة.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب غياب المورد الأصلي من المعاينة.',
            },
          };
        }

        if (originalIp.address !== matchedLiveIp.address || originalIp.interface !== matchedLiveIp.interface) {
          this.logger.warn(`[State Drift] Targeted IP value changed: original=${originalIp.address}@${originalIp.interface}, live=${matchedLiveIp.address}@${matchedLiveIp.interface}`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف تغير في إعدادات الراوتر (State Drift): عنوان IP بالمعرف (${targetId}) تم تعديله (كان ${originalIp.address} على ${originalIp.interface}، والآن ${matchedLiveIp.address} على ${matchedLiveIp.interface}). تم إيقاف التنفيذ فوراً لحماية الراوتر.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمراجعة التغييرات الجديدة.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب عدم تطابق قيم المورد.',
            },
          };
        }

        // Strict dynamic state matching: PRE_CLEANUP must never remove dynamic addresses
        const isLiveDynamic = matchedLiveIp.dynamic === true || (matchedLiveIp as any).dynamic === 'true';
        const wasOriginalDynamic = originalIp.dynamic === true || (originalIp as any).dynamic === 'true';
        if (isLiveDynamic || wasOriginalDynamic !== isLiveDynamic) {
          this.logger.warn(`[State Drift] Targeted IP dynamic state changed: id=${targetId}, wasDynamic=${wasOriginalDynamic}, liveDynamic=${isLiveDynamic}`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف تغير في حالة عنوان IP (State Drift): عنوان IP بالمعرف (${targetId}) أصبح ديناميكياً (Dynamic) في الراوتر ولا يمكن حذفه تلقائياً. تم إيقاف التنفيذ فوراً لحماية الراوتر.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تحول العنوان إلى ديناميكي.',
            },
          };
        }
      } else if (cmdItem.command.includes('/interface/bridge/port/remove')) {
        const matchedPort = liveBridgePorts.find((bp) => bp.id === targetId);
        if (!matchedPort) {
          this.logger.warn(`[State Drift] Targeted bridge port id (${targetId}) not found in live router state`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف تغير في حالة الراوتر (State Drift): منفذ الجسر (${targetId}) لم يعد موجوداً. تم إيقاف التنفيذ فوراً قبل إجراء أي تعديل.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير منافذ الجسور.',
            },
          };
        }

        const originalBp = previewRes.discovery.bridgePorts.find((bp) => bp.id === targetId);
        if (!originalBp) {
          this.logger.warn(`[State Drift] Targeted bridge port id (${targetId}) was not present in original preview snapshot`);
          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            executedStages,
            failedStage: 'PRE_VERIFICATION',
            failureReason: `اكتشاف خطأ في هوية المورد (Pre-Cleanup Identity): منفذ الجسر بالمعرف (${targetId}) غير موجود في لقطة المعاينة الأصلية (Preview Snapshot). تم إيقاف التنفيذ فوراً لحماية الراوتر من حذف موارد غير معتمدة.`,
            recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'VERIFICATION_FAILED',
              diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب غياب منفذ الجسر من المعاينة.',
            },
          };
        }
          if (originalBp.interface !== matchedPort.interface) {
            this.logger.warn(`[State Drift] Targeted bridge port interface changed: original=${originalBp.interface}, live=${matchedPort.interface}`);
            return {
              success: false,
              deviceId: device.id,
              deviceName: device.name,
              executedStages,
              failedStage: 'PRE_VERIFICATION',
              failureReason: `اكتشاف تغير في إعدادات منفذ الجسر (State Drift): منفذ الجسر بالمعرف (${targetId}) تغيرت واجهته (كانت ${originalBp.interface} والآن ${matchedPort.interface}). تم إيقاف التنفيذ فوراً لحماية الراوتر.`,
              recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
              verification: {
                internetReachable: false,
                wanConfigured: false,
                defaultRouteActive: false,
                hotspotOperational: false,
                securityPoliciesVerified: false,
                pingPacketsReceived: 0,
                overallStatus: 'VERIFICATION_FAILED',
                diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير واجهة منفذ الجسر.',
              },
            };
          }
          if (originalBp.bridge !== matchedPort.bridge) {
            this.logger.warn(`[State Drift] Targeted bridge port bridge changed: original=${originalBp.bridge}, live=${matchedPort.bridge}`);
            return {
              success: false,
              deviceId: device.id,
              deviceName: device.name,
              executedStages,
              failedStage: 'PRE_VERIFICATION',
              failureReason: `اكتشاف تغير في عضوية الجسور وإعدادات منفذ الجسر (Bridge Membership Drift): منفذ الجسر بالمعرف (${targetId}) تغير الجسر المرتبط به (كان ${originalBp.bridge} والآن ${matchedPort.bridge}). تم إيقاف التنفيذ فوراً لحماية الراوتر.`,
              recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
              verification: {
                internetReachable: false,
                wanConfigured: false,
                defaultRouteActive: false,
                hotspotOperational: false,
                securityPoliciesVerified: false,
                pingPacketsReceived: 0,
                overallStatus: 'VERIFICATION_FAILED',
                diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير الجسر التابع له المنفذ.',
              },
            };
          }
        }
      }

    // 0B. Holistic WAN Topology & Independence Invariant
    const wanIfaceName = (dto.wan?.interface || 'ether1').trim();
    const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
    const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);
    const proposedGateway = (dto.lan?.gatewayIp || '').trim();
    const proposedSubnet = this.extractSubnetBase(proposedGateway);

    const liveWanCheck = this.verifyWanTopology(
      {
        interfaces: liveInterfaces,
        ipAddresses: liveIps,
        bridgePorts: liveBridgePorts,
        bridges: liveBridges,
        routes: liveRoutes,
        dhcpClients: liveDhcpClients,
      },
      wanIfaceName,
      memberPorts,
      proposedSubnet,
      dto.wan?.mode,
    );

    if (!liveWanCheck.isValid) {
      this.logger.warn(`[State Drift] Live WAN topology compromised: ${liveWanCheck.failureReason}`);
      return {
        success: false,
        deviceId: device.id,
        deviceName: device.name,
        executedStages,
        failedStage: 'PRE_VERIFICATION',
        failureReason: `اكتشاف تغير حرج في مسار الإنترنت WAN (State Drift): ${liveWanCheck.failureReason}. تم إيقاف التنفيذ فوراً قبل إجراء أي تعديل.`,
        recoveryInstructions: 'تحقق من إعدادات منفذ WAN واستقلاليته عن منافذ المشتركين وأعد طلب المعاينة Preview.',
        verification: {
          internetReachable: false,
          wanConfigured: false,
          defaultRouteActive: false,
          hotspotOperational: false,
          securityPoliciesVerified: false,
          pingPacketsReceived: 0,
          overallStatus: 'VERIFICATION_FAILED',
          diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير بنية WAN.',
        },
      };
    }

    // 0C. Re-verify Management Topology on Live State: Management path must remain determined & unsevered
    const liveMgmtCtx = this.resolveEffectiveManagementContext(
      device.host || '',
      { ipAddresses: liveIps, interfaces: liveInterfaces },
      dto,
    );
    const currentHost = liveMgmtCtx.effectiveHost;
    const protectWanAccess = !!(dto.securityPolicies as any)?.protectWanAccess;

    const liveMgmtTopo = this.resolveManagementTopology(
      {
        ipAddresses: liveIps,
        bridgePorts: liveBridgePorts,
        bridges: liveBridges,
        interfaces: liveInterfaces,
      },
      currentHost,
      memberPorts,
      wanIfaceName,
      protectWanAccess,
      liveMgmtCtx.overrideMgmtInterface,
    );

    if (!liveMgmtTopo.isDetermined || liveMgmtTopo.isSevered) {
      this.logger.warn(`[State Drift] Live management path compromised: ${liveMgmtTopo.errorMessage}`);
      return {
        success: false,
        deviceId: device.id,
        deviceName: device.name,
        executedStages,
        failedStage: 'PRE_VERIFICATION',
        failureReason: `اكتشاف تغير حرج في مسار الإدارة (State Drift): ${liveMgmtTopo.errorMessage || 'تعذر إثبات مسار الإدارة في حالة الراوتر الحية'}. تم إيقاف التنفيذ فوراً لحماية الراوتر من الانعزال.`,
        recoveryInstructions: 'تحقق من مسار الإدارة النشط للراوتر وأعد طلب المعاينة Preview.',
        verification: {
          internetReachable: false,
          wanConfigured: false,
          defaultRouteActive: false,
          hotspotOperational: false,
          securityPoliciesVerified: false,
          pingPacketsReceived: 0,
          overallStatus: 'VERIFICATION_FAILED',
          diagnosticsMessage: 'توقف الإعداد لحماية مسار إدارة الراوتر من الانقطاع.',
        },
      };
    }

    // 0D. Default Route Invariant: If preview had default route, live router must still have it with matching gateway
    const previewRoutes = previewRes.discovery.routes || [];
    const previewDefaultRoute = previewRoutes.find(
      (r: any) => r?.dstAddress === '0.0.0.0/0' || r?.['dst-address'] === '0.0.0.0/0',
    );
    if (previewDefaultRoute) {
      const liveDefaultRoute = (liveRoutes || []).find(
        (r: any) => r?.dstAddress === '0.0.0.0/0' || r?.['dst-address'] === '0.0.0.0/0',
      );
      if (!liveDefaultRoute) {
        this.logger.warn('[State Drift] Default route (0.0.0.0/0) vanished in live router state!');
        return {
          success: false,
          deviceId: device.id,
          deviceName: device.name,
          executedStages,
          failedStage: 'PRE_VERIFICATION',
          failureReason: 'اكتشاف تغير في المسار الافتراضي (Default Route Drift): مسار الإنترنت 0.0.0.0/0 لم يعد موجوداً في الراوتر.',
          recoveryInstructions: 'تحقق من اتصال الإنترنت الافتراضي للراوتر وأعد طلب المعاينة Preview.',
          verification: {
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب اختفاء المسار الافتراضي.',
          },
        };
      }

      const prevGw = (previewDefaultRoute.gateway || (previewDefaultRoute as any)['gateway-status'] || '').trim();
      const liveGw = (liveDefaultRoute.gateway || (liveDefaultRoute as any)['gateway-status'] || '').trim();
      if (prevGw && liveGw && prevGw !== liveGw) {
        this.logger.warn(`[State Drift] Default route gateway changed: prev=${prevGw}, live=${liveGw}`);
        return {
          success: false,
          deviceId: device.id,
          deviceName: device.name,
          executedStages,
          failedStage: 'PRE_VERIFICATION',
          failureReason: `اكتشاف تغير في بوابة المسار الافتراضي (Default Route Gateway Drift): البوابة كانت (${prevGw}) وتغيرت إلى (${liveGw}). تم إيقاف التنفيذ فوراً.`,
          recoveryInstructions: 'أعد فحص المعاينة (Preview) لمراجعة مسار الإنترنت.',
          verification: {
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير بوابة المسار الافتراضي.',
          },
        };
      }
    }

    // 0E. Bridge Membership Drift: Verify that no member port joined another bridge between preview and apply
    for (const port of memberPorts) {
      const previewBp = (previewRes.discovery.bridgePorts || []).find((bp) => bp?.interface === port);
      const liveBp = liveBridgePorts.find((bp) => bp?.interface === port);
      if (liveBp && (!previewBp || liveBp.bridge !== previewBp.bridge)) {
        this.logger.warn(
          `[State Drift] Port ${port} bridge membership changed: prev=${previewBp?.bridge || 'none'}, live=${liveBp.bridge}`,
        );
        return {
          success: false,
          deviceId: device.id,
          deviceName: device.name,
          executedStages,
          failedStage: 'PRE_VERIFICATION',
          failureReason: `اكتشاف تغير في عضوية الجسور (Bridge Membership Drift): المنفذ (${port}) تغيرت عضويته في الجسور بعد المعاينة (أصبح في الجسر [${liveBp.bridge}]). تم إيقاف التنفيذ فوراً لحماية الراوتر.`,
          recoveryInstructions: 'أعد فحص المعاينة (Preview) لمزامنة أحدث حالة للراوتر.',
          verification: {
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقف الإعداد قبل تنفيذ أي أمر بسبب تغير عضوية الجسور.',
          },
        };
      }
    }

    // =========================================================================
    // STAGE 1: Automatic Pre-Configuration Backup
    // =========================================================================
    const nowStr = new Date().toISOString().replace(/[:.]/g, '-');
    const safeBackupName = (dto.customBackupName || `pre-sudafi-${nowStr}`).substring(0, 30);

    try {
      if (client.createBackup) {
        const backupPassword =
          (dto as any).customBackupPassword ||
          this.encryptionService.deriveDeterministicSecret(
            `sudafi-router-backup:${tenantId}:${device.id}`,
            24,
          );
        const backupRes = await client.createBackup(safeBackupName, backupPassword);
        backupFilename = backupRes.filename;
        executedStages.push({
          stage: 'PRE_BACKUP',
          command: `/system backup save name=${safeBackupName} password=******`,
          status: 'SUCCESS',
          timestamp: new Date().toISOString(),
        });
        this.logger.log(`Created encrypted pre-provisioning backup "${backupFilename}" on device "${device.name}"`);
      } else if (!dto.skipBackupOnError) {
        throw new Error('العميل الحالي لا يدعم إنشاء نسخة احتياطية آمنة (createBackup method unavailable)');
      } else {
        executedStages.push({
          stage: 'PRE_BACKUP',
          status: 'SKIPPED',
          error: 'Client does not support createBackup method (skipped explicitly)',
          timestamp: new Date().toISOString(),
        });
      }
    } catch (bErr) {
      const bMsg = bErr instanceof Error ? bErr.message : String(bErr);
      executedStages.push({
        stage: 'PRE_BACKUP',
        status: 'FAILED',
        error: bMsg,
        timestamp: new Date().toISOString(),
      });

      if (!dto.skipBackupOnError) {
        return {
          success: false,
          deviceId: device.id,
          deviceName: device.name,
          executedStages,
          failedStage: 'PRE_BACKUP',
          failureReason: `فشل أخذ نسخة احتياطية آمنة قبل تطبيق الإعدادات: ${bMsg}. تم إيقاف العملية تلقائياً لمنع أي أضرار بالراوتر.`,
          recoveryInstructions: 'تحقق من المساحة المتوفرة في ذاكرة الراوتر (Disk Space) أو فعّل تجاوز النسخ الاحتياطي بحذر.',
          verification: {
            internetReachable: false,
            wanConfigured: false,
            defaultRouteActive: false,
            hotspotOperational: false,
            securityPoliciesVerified: false,
            pingPacketsReceived: 0,
            overallStatus: 'VERIFICATION_FAILED',
            diagnosticsMessage: 'توقفت العملية قبل إجراء أي تعديل على الراوتر.',
          },
        };
      }
    }

    // =========================================================================
    // STAGE 2: Execute Commands Step-by-Step
    // =========================================================================
    for (const item of commands) {
      try {
        const words = this.commandStringToWords(item.command);
        if (typeof client.runRawCommand !== 'function') {
          // No raw command channel means the command was NEVER sent — this is
          // a hard failure, never a silent skip.
          throw new Error(
            'عميل الراوتر لا يدعم تنفيذ الأوامر الخام (runRawCommand) — لم يُرسل أي أمر لهذا الإعداد.',
          );
        }
        await client.runRawCommand(words);
        executedStages.push({
          stage: item.stage,
          command: this.sanitizeCommandForDisplay(item.command),
          // Accepted by RouterOS; STAGE 3 is what turns this into VERIFIED.
          status: PROVISION_STATUS.commandAccepted,
          timestamp: new Date().toISOString(),
        });
      } catch (cmdErr: any) {
        const errMsg = cmdErr instanceof Error ? cmdErr.message : String(cmdErr);
        // Idempotent & Safe Verification error handling: if resource already exists, NEVER assume success blindly.
        // Classification uses the SHARED RouterOS duplicate taxonomy (the same
        // one the smart executor uses) instead of an inline wording list: the
        // old list silently missed real duplicate variants — e.g.
        // `failure: duplicate address` — and turned a genuine duplicate into a
        // hard failure without ever attempting the fresh-read verification.
        const duplicateClassification = classifyRouterOsDuplicateError(errMsg);
        if (duplicateClassification.isDuplicate) {
          // Special verification for DHCP_POOL (e.g. pool with such name exists)
          if (item.stage === 'DHCP_POOL' && item.command.includes('/ip/pool/add')) {
            const poolName = ADVANCED_RESOURCE_DEFAULTS.POOL_NAME;
            const desiredRange = dto.lan?.poolRange || this.generateDefaultPoolRange((dto.lan?.gatewayIp || '10.5.50.1/24').trim());
            let matchedPool: any;
            if (typeof client.runRawCommand === 'function') {
              try {
                const poolsRes = await client.runRawCommand(['/ip/pool/print']);
                if (Array.isArray(poolsRes)) {
                  const normalizedPools = poolsRes.map((r: any) => (r?.attributes ? { id: r.attributes['.id'], ...r.attributes } : r));
                  matchedPool = normalizedPools.find((p: any) => p?.name === poolName);
                }
              } catch { /* optional read — keep the previous value */ }
            }

            if (!matchedPool) {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: 'FAILED',
                action: 'FAILED',
                verified: false,
                error: `تعذر قراءة نطاق العناوين (${poolName}) من الراوتر للتحقق بعد الخطأ: ${errMsg}`,
                timestamp: new Date().toISOString(),
              });
              return {
                success: false,
                deviceId: device.id,
                deviceName: device.name,
                backupFilename,
                executedStages,
                failedStage: item.stage,
                failureReason: `النطاق (${poolName}) موجود مسبقاً وتعذر التحقق من خصائصه الفعلية. الخطأ الأصلي: ${errMsg}`,
                recoveryInstructions: backupFilename
                  ? `تم إجراء تغييرات سابقة؟ ${executedStages.some((s) => s.stage !== 'PRE_BACKUP' && s.status === 'SUCCESS') ? 'نعم' : 'لا'}. يمكنك استعادة النسخة الاحتياطية (${backupFilename}) أو مراجعة IP Pools في WinBox.`
                  : 'راجع IP Pools في WinBox يدوياً.',
                verification: {
                  internetReachable: false,
                  wanConfigured: false,
                  defaultRouteActive: false,
                  hotspotOperational: false,
                  pingPacketsReceived: 0,
                  securityPoliciesVerified: false,
                  overallStatus: 'VERIFICATION_FAILED',
                  diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}] لعدم إمكانية التحقق من [${poolName}].`,
                },
              };
            }

            const existingRange = String(matchedPool.ranges || '').trim();
            // Semantic equality (not raw text): an equivalent notation — e.g.
            // CIDR vs interval, reordered tokens — proves the router already
            // holds the desired address set, so no /ip/pool/set is issued.
            if (routerOsRangesEqual(existingRange, desiredRange)) {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: PROVISION_STATUS.skippedVerified,
                action: 'MATCHED_EXISTING',
                previousValue: existingRange,
                verified: true,
                error: `Notice: النطاق (${poolName}) موجود مسبقاً ومطابق (${existingRange}) — تم التحقق بالقراءة الفعلية`,
                timestamp: new Date().toISOString(),
              });
            } else {
              // Check active subscribers/leases before modifying existing pool
              let activeCount = 0;
              try {
                if (client.listActiveSessions) {
                  activeCount += (await client.listActiveSessions()).length;
                }
                if (client.listDhcpLeases) {
                  activeCount += (await client.listDhcpLeases()).length;
                }
              } catch { /* optional read — keep the previous value */ }

              if (activeCount > 0 && !dto.allowOverwrite) {
                executedStages.push({
                  stage: item.stage,
                  command: this.sanitizeCommandForDisplay(item.command),
                  status: 'FAILED',
                  action: 'CONFLICT_BLOCKED',
                  previousValue: existingRange,
                  verified: false,
                  error: `تعارض في النطاق (${poolName}): الحالي (${existingRange}) والمطلوب (${desiredRange}) مع وجود ${activeCount} جلسة/تأجير نشط.`,
                  timestamp: new Date().toISOString(),
                });
                return {
                  success: false,
                  deviceId: device.id,
                  deviceName: device.name,
                  backupFilename,
                  executedStages,
                  failedStage: item.stage,
                  failureReason: `تعارض في IP Pool (${poolName}): النطاق الحالي (${existingRange}) يختلف عن المطلوب (${desiredRange}) ومرتبط بـ ${activeCount} مشترك/جهاز نشط.`,
                  recoveryInstructions: `تم إيقاف التعديل لحماية المشتركين. راجع النطاق أو استعد النسخة (${backupFilename ?? 'غير متوفرة'}).`,
                  verification: {
                    internetReachable: false,
                    wanConfigured: false,
                    defaultRouteActive: false,
                    hotspotOperational: false,
                    pingPacketsReceived: 0,
                    securityPoliciesVerified: false,
                    overallStatus: 'VERIFICATION_FAILED',
                    diagnosticsMessage: `توقف الإعداد عند [${item.stage}] بسبب تعارض نطاق IP Pool.`,
                  },
                };
              }

              // Safe to update via set (requires a raw command channel)
              if (typeof client.runRawCommand !== 'function') {
                throw new Error(
                  `النطاق (${poolName}) موجود بقيم مختلفة ولا يدعم العميل تنفيذ أوامر التحديث — تعذر إصلاحه.`,
                );
              }
              const poolTarget = matchedPool.id ? `=.id=${matchedPool.id}` : `=.id=${poolName}`;
              await client.runRawCommand([
                '/ip/pool/set',
                poolTarget,
                `=ranges=${desiredRange}`,
                '=comment=SudaFi Hotspot Pool',
              ]);
              // Re-read the pool so the update is proven, not assumed.
              let recheckPool: any;
              try {
                const poolsRes2 = await client.runRawCommand(['/ip/pool/print']);
                if (Array.isArray(poolsRes2)) {
                  const normalized2 = poolsRes2.map((r: any) =>
                    r?.attributes ? { id: r.attributes['.id'], ...r.attributes } : r,
                  );
                  recheckPool = normalized2.find((p: any) => p?.name === poolName);
                }
              } catch {
                recheckPool = undefined;
              }
              // Post-write proof: the re-read must describe the same address
              // SET as the desired range (semantic, not textual equality).
              if (
                !recheckPool ||
                !routerOsRangesEqual(String(recheckPool.ranges || ''), desiredRange)
              ) {
                executedStages.push({
                  stage: item.stage,
                  command: `/ip/pool/set ${poolTarget} =ranges=${desiredRange}`,
                  status: PROVISION_STATUS.failed,
                  action: 'FAILED',
                  previousValue: existingRange,
                  verified: false,
                  error: `فشل التحقق بعد تحديث النطاق (${poolName}): القيمة الحالية (${recheckPool?.ranges ?? '-'}) لا تطابق (${desiredRange}).`,
                  timestamp: new Date().toISOString(),
                });
                return {
                  success: false,
                  deviceId: device.id,
                  deviceName: device.name,
                  backupFilename,
                  executedStages,
                  failedStage: item.stage,
                  failureReason: `تم إرسال تحديث النطاق (${poolName}) لكن إعادة القراءة تُظهر قيمة غير مطابقة (${recheckPool?.ranges ?? 'غير مقروءة'}) بدلاً من (${desiredRange}).`,
                  recoveryInstructions: backupFilename
                    ? `يمكنك استعادة النسخة الاحتياطية (${backupFilename}).`
                    : 'راجع IP Pools في WinBox يدوياً.',
                  verification: {
                    internetReachable: false,
                    wanConfigured: false,
                    defaultRouteActive: false,
                    hotspotOperational: false,
                    pingPacketsReceived: 0,
                    securityPoliciesVerified: false,
                    overallStatus: 'VERIFICATION_FAILED',
                    diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}]: تحديث النطاق لم ينعكس على الراوتر.`,
                  },
                };
              }
              executedStages.push({
                stage: item.stage,
                command: `/ip/pool/set ${poolTarget} =ranges=${desiredRange}`,
                status: PROVISION_STATUS.verified,
                action: 'UPDATED',
                previousValue: existingRange,
                verified: true,
                error: `Notice: تم تحديث النطاق (${poolName}) من (${existingRange}) إلى (${desiredRange}) وإعادة قراءته للتحقق`,
                timestamp: new Date().toISOString(),
              });
            }
          } else if (item.stage === 'HOTSPOT_PROFILE' && item.command.includes('/ip/hotspot/user/profile/add')) {
            const hsProfileName = dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
            const desiredRateLimit = dto.hotspot?.defaultRateLimit || '2M/5M';
            let matchedProfile: HotspotProfileItem | undefined;
            if (client.listHotspotProfiles) {
              try {
                const profiles = await client.listHotspotProfiles();
                matchedProfile = profiles.find((p) => p.name === hsProfileName);
              } catch { /* optional read — keep the previous value */ }
            }

            if (!matchedProfile) {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: 'FAILED',
                error: `تعذر التحقق من خصائص البروفايل الموجود مسبقاً (${hsProfileName}) بعد ظهور خطأ already exists`,
                timestamp: new Date().toISOString(),
              });
              this.logger.error(`Provisioning halted: Profile ${hsProfileName} already exists but cannot be verified.`);
              return {
                success: false,
                deviceId: device.id,
                deviceName: device.name,
                backupFilename,
                executedStages,
                failedStage: item.stage,
                failureReason: `البروفايل (${hsProfileName}) موجود مسبقاً على الراوتر وتعذر التحقق من خصائصه وسرعته الفعلية.`,
                recoveryInstructions: backupFilename
                  ? `يمكنك استعادة النسخة الاحتياطية (${backupFilename}) أو مراجعة بروفايلات الهوتسبوت يدوياً.`
                  : 'راجع إعدادات الراوتر يدوياً.',
                verification: {
                  internetReachable: false,
                  wanConfigured: false,
                  defaultRouteActive: false,
                  hotspotOperational: false,
                  pingPacketsReceived: 0,
                  securityPoliciesVerified: false,
                  overallStatus: 'VERIFICATION_FAILED',
                  diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}].`,
                },
              };
            }

            const currentRate = matchedProfile.rateLimit ? matchedProfile.rateLimit.trim() : '';
            const rateMatches = currentRate === desiredRateLimit.trim();
            if (rateMatches) {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: PROVISION_STATUS.skippedVerified,
                error: `Notice: البروفايل (${hsProfileName}) موجود مسبقاً وتطابقت خصائصه وسرعته الفعلية (${desiredRateLimit}) — تم التحقق بالقراءة الفعلية`,
                timestamp: new Date().toISOString(),
              });
            } else {
              // Attempt safe explicit update
              try {
                if (client.updateHotspotProfile) {
                  await client.updateHotspotProfile(hsProfileName, { rateLimit: desiredRateLimit });
                } else if (client.runRawCommand) {
                  const profTarget = matchedProfile.id ? `=.id=${matchedProfile.id}` : `=.id=${hsProfileName}`;
                  const setWords = this.commandStringToWords(
                    `/ip/hotspot/user/profile/set ${profTarget} =rate-limit=${desiredRateLimit}`,
                  );
                  await client.runRawCommand(setWords);
                } else {
                  throw new Error('العميل لا يدعم تحديث بروفايل الهوتسبوت');
                }

                // Verify update took effect on router
                if (client.listHotspotProfiles) {
                  const recheckProfiles = await client.listHotspotProfiles();
                  const updatedProf = recheckProfiles.find((p) => p.name === hsProfileName);
                  if (updatedProf && updatedProf.rateLimit && updatedProf.rateLimit.trim() !== desiredRateLimit.trim()) {
                    throw new Error(`لم يقم الراوتر بتطبيق السرعة الجديدة (السرعة الحالية: ${updatedProf.rateLimit}، المطلوبة: ${desiredRateLimit})`);
                  }
                }

                executedStages.push({
                  stage: item.stage,
                  command: this.sanitizeCommandForDisplay(item.command),
                  status: PROVISION_STATUS.verified,
                  error: `Notice: تم تحديث البروفايل الموجود مسبقاً وتأكيد السرعة المطلوبة (${desiredRateLimit}) من الراوتر`,
                  timestamp: new Date().toISOString(),
                });
              } catch (updateErr: any) {
                const uMsg = updateErr instanceof Error ? updateErr.message : String(updateErr);
                executedStages.push({
                  stage: item.stage,
                  command: this.sanitizeCommandForDisplay(item.command),
                  status: 'FAILED',
                  error: `فشل تحديث سرعة البروفايل الموجود مسبقاً (${hsProfileName}) من (${currentRate || 'افتراضية'}) إلى (${desiredRateLimit}): ${uMsg}`,
                  timestamp: new Date().toISOString(),
                });
                return {
                  success: false,
                  deviceId: device.id,
                  deviceName: device.name,
                  backupFilename,
                  executedStages,
                  failedStage: item.stage,
                  failureReason: `تعارض في سرعة البروفايل: البروفايل (${hsProfileName}) موجود مسبقاً بسرعة مختلفة وفشل تحديثه (${uMsg}).`,
                  recoveryInstructions: backupFilename
                    ? `يمكنك استعادة النسخة الاحتياطية (${backupFilename}).`
                    : 'راجع إعدادات الراوتر.',
                  verification: {
                    internetReachable: false,
                    wanConfigured: false,
                    defaultRouteActive: false,
                    hotspotOperational: false,
                    pingPacketsReceived: 0,
                    securityPoliciesVerified: false,
                    overallStatus: 'VERIFICATION_FAILED',
                    diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}]: فشل تحديث سرعة البروفايل.`,
                  },
                };
              }
            }
          } else {
            // "already exists" is NEVER an automatic success: read the live
            // object and compare it with the signed plan.
            const exp = expectationForCommand(item.command);
            const collection = collectionForCommand(item.command);
            if (!exp) {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: PROVISION_STATUS.failed,
                error: `أبلغ الراوتر أن العنصر موجود مسبقاً لكن تعذر تحديد الإعداد المقابل للتحقق منه (${collection}). الخطأ الأصلي: ${errMsg}`,
                timestamp: new Date().toISOString(),
              });
              return {
                success: false,
                deviceId: device.id,
                deviceName: device.name,
                backupFilename,
                executedStages,
                failedStage: item.stage,
                failureReason: `العنصر موجود مسبقاً ولا يمكن التحقق من مطابقته للخطة (${collection}). الخطأ الأصلي: ${errMsg}`,
                recoveryInstructions: backupFilename
                  ? `يمكنك استعادة النسخة الاحتياطية (${backupFilename}).`
                  : 'راجع الإعدادات المذكورة في WinBox يدوياً.',
                verification: {
                  internetReachable: false,
                  wanConfigured: false,
                  defaultRouteActive: false,
                  hotspotOperational: false,
                  pingPacketsReceived: 0,
                  securityPoliciesVerified: false,
                  overallStatus: 'VERIFICATION_FAILED',
                  diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}]: تعذر التحقق من العنصر الموجود مسبقاً.`,
                },
              };
            }

            const outcome = await this.reconcileExisting(client, collection, exp);
            if (isReconcileVerified(outcome)) {
              executedStages.push({
                stage: item.stage,
                command:
                  outcome.kind === 'UPDATED_VERIFIED'
                    ? this.sanitizeCommandForDisplay(
                        `${collection}/set =.id=${outcome.id ?? ''} ${Object.entries(
                          outcome.changed,
                        )
                          .map(([k, v]) => `=${k}=${v}`)
                          .join(' ')}`.trim(),
                      )
                    : this.sanitizeCommandForDisplay(item.command),
                status:
                  outcome.kind === 'UPDATED_VERIFIED'
                    ? PROVISION_STATUS.verified
                    : PROVISION_STATUS.skippedVerified,
                action: outcome.kind === 'UPDATED_VERIFIED' ? 'UPDATED' : 'MATCHED_EXISTING',
                verified: true,
                error: outcome.message,
                timestamp: new Date().toISOString(),
              });
            } else {
              executedStages.push({
                stage: item.stage,
                command: this.sanitizeCommandForDisplay(item.command),
                status: PROVISION_STATUS.failed,
                action: 'FAILED',
                verified: false,
                error: `${outcome.message} الخطأ الأصلي: ${errMsg}`,
                timestamp: new Date().toISOString(),
              });
              return {
                success: false,
                deviceId: device.id,
                deviceName: device.name,
                backupFilename,
                executedStages,
                failedStage: item.stage,
                failureReason: `${outcome.message} الخطأ الأصلي: ${errMsg}`,
                recoveryInstructions: backupFilename
                  ? `يمكنك استعادة النسخة الاحتياطية (${backupFilename}).`
                  : 'راجع الإعدادات المذكورة في WinBox يدوياً.',
                verification: {
                  internetReachable: false,
                  wanConfigured: false,
                  defaultRouteActive: false,
                  hotspotOperational: false,
                  pingPacketsReceived: 0,
                  securityPoliciesVerified: false,
                  overallStatus: 'VERIFICATION_FAILED',
                  diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}]: ${outcome.message}`,
                },
              };
            }
          }
        } else {
          executedStages.push({
            stage: item.stage,
            command: this.sanitizeCommandForDisplay(item.command),
            status: 'FAILED',
            error: errMsg,
            timestamp: new Date().toISOString(),
          });

          this.logger.error(
            `Provisioning halted on device "${device.name}" during stage ${item.stage}: ${errMsg}`,
          );

          return {
            success: false,
            deviceId: device.id,
            deviceName: device.name,
            backupFilename,
            executedStages,
            failedStage: item.stage,
            failureReason: `تعذر تطبيق الأمر [${this.sanitizeCommandForDisplay(item.command)}]: ${errMsg}`,
            recoveryInstructions: backupFilename
              ? `تم أخذ نسخة احتياطية مسبقاً باسم [${backupFilename}]. يمكنك استعادتها مباشرة عبر قائمة النسخ الاحتياطية أو WinBox.`
              : 'لم يتم حفظ نسخة احتياطية. راجع سجل الأوامر المنفذة وتأكد من صلاحيات مستخدم الراوتر.',
            verification: {
              internetReachable: false,
              wanConfigured: false,
              defaultRouteActive: false,
              hotspotOperational: false,
              securityPoliciesVerified: false,
              pingPacketsReceived: 0,
              overallStatus: 'PARTIALLY_VERIFIED',
              diagnosticsMessage: `توقف الإعداد عند مرحلة [${item.stage}].`,
            },
          };
        }
      }
    }

    // =========================================================================
    // STAGE 3: Multi-Point Verification
    // =========================================================================
    for (const audit of matchedAudits) {
      if (audit.state === 'MATCHED' && !executedStages.some((s) => s.stage === audit.stage)) {
        executedStages.push({
          stage: audit.stage,
          status: PROVISION_STATUS.skippedVerified,
          action: 'MATCHED_EXISTING',
          previousValue: audit.previousValue,
          verified: true,
          error: `Notice: ${audit.reason}`,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const verification = await this.verifyProvisioning(client, dto, commands);

    // =========================================================================
    // STAGE 4: Platform & DB Synchronization
    // =========================================================================
    try {
      const profileName = dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
      const validityStr = dto.hotspot?.defaultSessionTimeout || '1d';

      // Upsert default profile in SudaFi so cards can be generated immediately
      await this.prisma.hotspotProfile.upsert({
        where: {
          tenantId_deviceId_name: {
            tenantId,
            deviceId: device.id,
            name: profileName,
          },
        },
        create: {
          tenantId,
          deviceId: device.id,
          name: profileName,
          rateLimit: dto.hotspot?.defaultRateLimit || '2M/5M',
          sessionTimeout: validityStr,
          sharedUsers: 1,
        },
        update: {
          rateLimit: dto.hotspot?.defaultRateLimit || '2M/5M',
          sessionTimeout: validityStr,
        },
      });

      // Alternative ownership provenance for the Hotspot resources this run
      // created (the RouterOS `comment` marker is unsupported on two of them).
      // Per-resource gate: created by this run AND read back VERIFIED.
      await this.persistOwnershipProvenance({
        tenantId,
        deviceId: device.id,
        userId: _userId,
        dto,
        executedStages,
        verification,
      });

      // Fetch fresh telemetry on completion so dashboard gauges are immediately populated
      let liveResource: RouterResource | null = null;
      try {
        if (typeof client.getSystemResource === 'function') {
          liveResource = await client.getSystemResource();
        }
      } catch {
        // Non-fatal: keep provisioning completion intact
      }

      const syncedAt = new Date();
      // Update router last seen, unified status, and online state
      await this.prisma.mikroTikDevice.update({
        where: { id: device.id },
        data: {
          isOnline: true,
          status: DeviceStatus.ONLINE,
          lastSyncAt: syncedAt,
          lastError: null,
          ...(liveResource
            ? {
                cpuLoad: liveResource.cpuLoad,
                memoryFree: BigInt(liveResource.freeMemory),
                memoryTotal: BigInt(liveResource.totalMemory),
                diskFree: BigInt(liveResource.freeHdd),
                diskTotal: BigInt(liveResource.totalHdd),
                modelName: liveResource.boardName ?? null,
                uptime: liveResource.uptime,
              }
            : {}),
          ...(dto.updateRouterHostIfChanged && dto.lan.gatewayIp
            ? { host: dto.lan.gatewayIp.split('/')[0] }
            : {}),
        },
      });
      DevicesService.updateChannelState(device.id, {
        cloudStatus: 'ONLINE',
        cloudCheckedAt: syncedAt,
        lastVerifiedSource: 'PROVISIONING',
        lastVerifiedAt: syncedAt,
      });
    } catch (syncErr) {
      this.logger.warn(`Failed to synchronize platform DB after provisioning: ${syncErr}`);
    }

    // =========================================================================
    // STAGE 5: Honest success gate — a full success requires every required
    // setting to be VERIFIED on a live read (and a ping that really worked
    // when the plan provisions connectivity).
    // =========================================================================
    const fullSuccess =
      verification.overallStatus === 'VERIFIED_READY' &&
      (verification.allRequiredVerified ?? false);

    if (!fullSuccess) {
      this.logger.warn(
        `Provisioning verification incomplete on device "${device.name}": ${verification.diagnosticsMessage}`,
      );
      return {
        success: false,
        deviceId: device.id,
        deviceName: device.name,
        backupFilename,
        executedStages,
        failedStage: 'VERIFICATION',
        failureReason: verification.diagnosticsMessage,
        recoveryInstructions: backupFilename
          ? `تم أخذ نسخة احتياطية باسم [${backupFilename}]. راجع الإعدادات غير المتحقق منها أدناه قبل إعادة المحاولة.`
          : 'راجع الإعدادات غير المتحقق منها أدناه قبل إعادة المحاولة.',
        verification,
      };
    }

    return {
      success: true,
      deviceId: device.id,
      deviceName: device.name,
      backupFilename,
      executedStages,
      verification,
    };
    } finally {
      DevicesService.activeDeviceOperations.delete(deviceId);
    }
  }

  /** Reads a RouterOS collection as plain string rows (used for verification). */
  private async readCollectionRows(
    client: IMikrotikClient,
    collection: string,
  ): Promise<Array<Record<string, string>>> {
    if (typeof client.runRawCommand !== 'function') {
      throw new Error('runRawCommand غير متوفر على هذا العميل');
    }
    const res = await client.runRawCommand([`${collection}/print`]);
    const rows: Array<Record<string, string>> = [];
    if (Array.isArray(res)) {
      for (const r of res) {
        if (r && r.type === '!re' && r.attributes) {
          rows.push({ ...r.attributes });
        } else if (r && !r.type && typeof r === 'object') {
          rows.push(restRowToStrings(r));
        }
      }
    }
    return rows;
  }

  /** Applies the attribute diff produced by reconciliation. */
  private async applySetAttrs(
    client: IMikrotikClient,
    collection: string,
    id: string,
    attrs: Record<string, string>,
  ): Promise<void> {
    if (typeof client.runRawCommand !== 'function') {
      throw new Error('runRawCommand غير متوفر على هذا العميل');
    }
    await client.runRawCommand(buildSetCommandWords(collection, id, attrs));
  }

  /**
   * Number of live clients that would be dropped by changing a disruptive
   * object. Throws when it cannot be determined — never assumes "zero".
   */
  private async countActiveRouterClients(client: IMikrotikClient): Promise<number> {
    const hasLeases = typeof client.listDhcpLeases === 'function';
    const hasSessions = typeof client.listActiveSessions === 'function';
    if (!hasLeases && !hasSessions) {
      throw new Error('لا يوفر العميل قراءة التأجيرات/الجلسات النشطة للتحقق من السلامة');
    }
    let n = 0;
    if (hasLeases) n += (await client.listDhcpLeases!()).length;
    if (hasSessions) n += (await client.listActiveSessions!()).length;
    return n;
  }

  /** Shared "already exists" handling: read → compare → update → re-read. */
  private async reconcileExisting(
    client: IMikrotikClient,
    collection: string,
    exp: PlanExpectation,
  ): Promise<ReconcileOutcome> {
    return reconcileExistingObject({
      collection,
      exp,
      readRows: (c) => this.readCollectionRows(client, c),
      applySet: (c, id, attrs) => this.applySetAttrs(client, c, id, attrs),
      countActiveClients: () => this.countActiveRouterClients(client),
    });
  }

  /**
   * Verifies multiple aspects: WAN, Default Route, Ping, and Hotspot operational state
   */
  private async verifyProvisioning(
    client: IMikrotikClient,
    dto: ProvisionPreviewDto & { internetProbeTarget?: string },
    commands: GeneratedCommandItem[] = [],
  ): Promise<ProvisioningVerificationResult> {
    let profileSpeedVerified = true;

    // 1-3. WAN / default route / ping are proven by the plan-derived engine
    //      at the end of this method (same rules as the mobile app), so no
    //      legacy booleans are maintained here.

    // 4. Hotspot profile speed must be read back from the router.
    if (dto.hotspot?.defaultRateLimit) {
      const desiredRateLimit = dto.hotspot.defaultRateLimit.trim();
      if (typeof client.listHotspotProfiles !== 'function') {
        profileSpeedVerified = false;
      } else {
        try {
          const profiles = await client.listHotspotProfiles();
          const hsProfileName = dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
          const targetProf = profiles.find((p) => p.name === hsProfileName);
          profileSpeedVerified =
            !!targetProf &&
            !!targetProf.rateLimit &&
            targetProf.rateLimit.trim() === desiredRateLimit;
        } catch {
          profileSpeedVerified = false;
        }
      }
    }

    // 5. Verify Security Policies against actual router configuration
    //    (never defaulted to true: a check that cannot run is NOT verified)
    let securityPoliciesVerified = true;
    try {
      if (dto.securityPolicies?.antiTethering !== false) {
        if (typeof client.listMangleRules !== 'function') {
          securityPoliciesVerified = false;
        } else {
          const mangle = await client.listMangleRules();
          const hasTtlRule = mangle.some(
            (r) =>
              !r.disabled &&
              (r.comment === 'SudaFi_Anti_Tethering_TTL' ||
                (r.chain === 'postrouting' && r.action === 'change-ttl')),
          );
          if (!hasTtlRule) {
            securityPoliciesVerified = false;
          }
        }
      }

      if (dto.securityPolicies?.protectManagementAccess !== false) {
        if (typeof client.listFilterRules !== 'function') {
          securityPoliciesVerified = false;
        } else {
          const filters = await client.listFilterRules();
          const hasAdminDrop = filters.some(
            (r) =>
              !r.disabled &&
              (r.comment === 'SudaFi_Drop_Subscriber_Admin_Ports' ||
                (r.chain === 'input' && r.action === 'drop')),
          );
          if (!hasAdminDrop) {
            securityPoliciesVerified = false;
          }
        }
      }
    } catch {
      securityPoliciesVerified = false;
    }

    // 6. Verify Captive Portal Files presence (login.html and alogin.html)
    //    Stays false unless the files are actually read from the router.
    let portalFilesVerified = false;
    const htmlDir = dto.hotspot?.htmlDirectory || 'hotspot';
    try {
      if (typeof (client as any).executeCommand === 'function') {
        const fileRes = await (client as any).executeCommand(['/file/print']);
        const fileRecs = (fileRes || []).filter((r: any) => r.type === '!re');
        const names: string[] = fileRecs.map((r: any) => r.attributes?.['name'] ?? '');
        const hasLogin = names.some(
          (f) =>
            f === `${htmlDir}/login.html` ||
            f === `flash/${htmlDir}/login.html` ||
            f.endsWith(`/${htmlDir}/login.html`) ||
            f.endsWith('/login.html'),
        );
        const hasAlogin = names.some(
          (f) =>
            f === `${htmlDir}/alogin.html` ||
            f === `flash/${htmlDir}/alogin.html` ||
            f.endsWith(`/${htmlDir}/alogin.html`) ||
            f.endsWith('/alogin.html'),
        );
        portalFilesVerified = hasLogin && hasAlogin;
      }
    } catch {
      portalFilesVerified = false;
    }

    // =========================================================================
    // Plan-derived live verification — the SAME engine the mobile app uses.
    // Every assertion comes from the signed plan and is compared against a
    // fresh read of the router. Nothing is assumed, nothing is defaulted.
    // =========================================================================
    const expectations = extractPlanExpectations(commands);
    const collections = collectionsForExpectations(expectations);
    const liveRows: Record<string, Array<Record<string, string>>> = {};
    const readErrors: Record<string, string> = {};

    for (const collection of collections) {
      try {
        liveRows[collection] = await this.readCollectionRows(client, collection);
      } catch (e) {
        // A failed read is a hard UNKNOWN — it is never swallowed.
        readErrors[collection] = e instanceof Error ? e.message : String(e);
      }
    }

    // =========================================================================
    // TWO DISTINCT PROBES — never conflated:
    //   * GATEWAY_REACHABLE: ping to the plan / LIVE default-route gateway.
    //     Diagnostic only: a reachable gateway proves the FIRST HOP and NEVER
    //     raises `internetReachable`.
    //   * INTERNET_REACHABLE: ping to the EXPLICIT operator-supplied public
    //     IPv4 "internet test destination". A default (8.8.8.8 …) is never
    //     substituted, and a private/LAN address is rejected as proof. Without
    //     a valid external target the internet verdict stays UNKNOWN — neither
    //     a success nor a proven network failure.
    // =========================================================================
    const gatewayTarget =
      derivePingTarget(expectations) ?? liveDefaultRouteGateway(liveRows['/ip/route']);
    const pingHost = client.pingHost?.bind(client);

    const runPing = async (target: string): Promise<PingOutcome> => {
      try {
        const res = await pingHost!(target, 3);
        return res.packetsReceived > 0
          ? {
              state: 'VERIFIED',
              packetsReceived: res.packetsReceived,
              packetsSent: Math.max(res.packetsReceived, 3),
              target,
              detail: `استجاب ${res.packetsReceived} حزمة من الهدف ${target}`,
            }
          : {
              state: 'FAILED',
              packetsReceived: 0,
              packetsSent: 3,
              target,
              detail: `لم تصل أي استجابة من الهدف ${target}`,
            };
      } catch (e) {
        return {
          state: 'UNKNOWN',
          packetsReceived: 0,
          packetsSent: 0,
          target,
          detail: `تعذر تنفيذ فحص Ping إلى ${target}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        };
      }
    };

    let gatewayPing: PingOutcome;
    let ping: PingOutcome;
    if (typeof pingHost !== 'function') {
      gatewayPing = {
        state: 'UNKNOWN',
        packetsReceived: 0,
        packetsSent: 0,
        detail: 'العميل لا يوفر فحص Ping — GATEWAY_REACHABLE غير مثبت.',
      };
      ping = {
        state: 'UNKNOWN',
        packetsReceived: 0,
        packetsSent: 0,
        detail: 'العميل لا يوفر فحص Ping — إثبات الإنترنت الخارجي متعذّر (UNKNOWN).',
      };
    } else {
      gatewayPing = gatewayTarget
        ? await runPing(gatewayTarget)
        : {
            state: 'UNKNOWN',
            packetsReceived: 0,
            packetsSent: 0,
            detail:
              'لا يحتوي الخطة على هدف IPv4 للبوابة ولا يوجد مسار افتراضي نشط في القراءة الفعلية لجدول المسارات — GATEWAY_REACHABLE غير مثبت.',
          };

      const probe = resolveInternetProbeTarget(dto.internetProbeTarget);
      ping = probe.target
        ? await runPing(probe.target)
        : {
            state: 'UNKNOWN',
            packetsReceived: 0,
            packetsSent: 0,
            detail: probe.reason as string,
          };
    }

    const extraChecks: PlanCheck[] = [];
    if (
      dto.securityPolicies?.antiTethering !== false ||
      dto.securityPolicies?.protectManagementAccess !== false
    ) {
      extraChecks.push({
        key: 'SECURITY_POLICIES',
        label: 'سياسات الحماية (TTL Lock وعزل منافذ الإدارة)',
        state: securityPoliciesVerified ? 'VERIFIED' : 'FAILED',
        detail: securityPoliciesVerified
          ? 'تمت قراءة قواعد Mangle/Filter من الراوتر وتطابقت مع السياسات المطلوبة.'
          : 'لم تُثبت قواعد الحماية المطلوبة بالقراءة الفعلية (أو تعذر قراءتها).',
        required: true,
      });
    }
    if (dto.hotspot?.defaultRateLimit) {
      extraChecks.push({
        key: 'HOTSPOT_PROFILE_SPEED',
        label: 'سرعة بروفايل الهوتسبوت',
        state: profileSpeedVerified ? 'VERIFIED' : 'FAILED',
        detail: profileSpeedVerified
          ? `السرعة الفعلية للبروفايل مطابقة (${dto.hotspot.defaultRateLimit}).`
          : `السرعة الفعلية للبروفايل غير مطابقة أو البروفايل غير مقروء (المطلوبة: ${dto.hotspot.defaultRateLimit}).`,
        required: true,
      });
    }
    if (dto.hotspot) {
      extraChecks.push({
        key: 'PORTAL_FILES',
        label: 'ملفات البوابة (login.html / alogin.html)',
        state: portalFilesVerified ? 'VERIFIED' : 'FAILED',
        detail: portalFilesVerified
          ? 'ملفات البوابة موجودة فعلياً على الراوتر.'
          : 'تعذر إثبات وجود ملفات البوابة على الراوتر.',
        required: true,
      });
    }

    const planOutcome = evaluatePlanVerification({
      expectations,
      liveRows,
      readErrors,
      ping,
      gatewayPing,
    });

    const allChecks: PlanCheck[] =
      expectations.length === 0
        ? [
            {
              key: 'PLAN',
              label: 'أوامر الخطة',
              state: 'UNKNOWN',
              detail: 'لا توجد أوامر خطة يمكن قراءتها والتحقق منها على الراوتر.',
              required: true,
            },
            ...extraChecks,
          ]
        : [...planOutcome.checks, ...extraChecks];

    // `gatewayPing` MUST reach the final aggregation too: rebuilding the
    // outcome from `allChecks` without it would silently discard the executed
    // gateway probe and report GATEWAY_REACHABLE as "never executed".
    const outcome = buildOutcome(allChecks, ping, planOutcome.pingRequired, gatewayPing);

    const groupState = (arr: PlanCheck[]): 'VERIFIED' | 'FAILED' | 'UNKNOWN' =>
      arr.length === 0
        ? 'UNKNOWN'
        : arr.every((c) => c.state === 'VERIFIED')
          ? 'VERIFIED'
          : arr.some((c) => c.state === 'FAILED')
            ? 'FAILED'
            : 'UNKNOWN';

    const bridgeCheck = outcome.checks.find((c) => c.key.startsWith('BRIDGE:'));
    const bridgeName = bridgeCheck ? bridgeCheck.key.substring('BRIDGE:'.length) : undefined;
    const wanState = groupState(
      outcome.checks.filter(
        (c) =>
          c.key.startsWith('DHCP_CLIENT:') ||
          c.key.startsWith('PPPOE_CLIENT:') ||
          (c.key.startsWith('IP_ADDRESS:') &&
            c.key.substring('IP_ADDRESS:'.length) !== bridgeName),
      ),
    );
    const routeState = groupState(outcome.checks.filter((c) => c.key === 'DEFAULT_ROUTE'));
    const hsState = groupState(outcome.checks.filter((c) => c.key.startsWith('HOTSPOT_')));
    const securityState = groupState(
      outcome.checks.filter((c) => c.key === 'SECURITY_POLICIES'),
    );

    return {
      // INTERNET evidence only: true exclusively when the EXPLICIT external
      // probe succeeded. A reachable gateway never sets this flag.
      internetReachable: outcome.ping.state === 'VERIFIED',
      // GATEWAY evidence (first hop) — reported separately, never merged
      // into `internetReachable`.
      gatewayReachable: outcome.gatewayPing.state === 'VERIFIED',
      wanConfigured: wanState === 'VERIFIED',
      defaultRouteActive: routeState === 'VERIFIED',
      hotspotOperational: hsState === 'VERIFIED',
      securityPoliciesVerified: securityState === 'VERIFIED',
      profileSpeedVerified,
      portalFilesVerified,
      pingPacketsReceived: outcome.ping.packetsReceived,
      overallStatus: outcome.overallStatus,
      diagnosticsMessage: outcome.diagnosticsMessage,
      checks: outcome.checks,
      pingStatus: outcome.ping.state,
      pingDetail: outcome.ping.detail,
      gatewayPingStatus: outcome.gatewayPing.state,
      gatewayPingDetail: outcome.gatewayPing.detail,
      allRequiredVerified: outcome.canDeclareFullSuccess,
    };
  }

  /**
   * Recursively traces any interface (Bridge, VLAN, Bonding, Physical) down to its underlying physical Ethernet ports.
   * Rejects cycles, unknown interfaces, virtual interfaces without physical backing, and bridges with 0 ports.
   */
  private traceToPhysicalPorts(
    ifaceName: string,
    discovery: {
      interfaces?: any[];
      bridges?: any[];
      bridgePorts?: any[];
    },
    visited: Set<string> = new Set(),
    depth = 0,
  ): {
    success: boolean;
    physicalPorts: string[];
    chain: string[];
    failureReason?: string;
  } {
    const cleanName = (ifaceName || '').trim();
    if (!cleanName) {
      return { success: false, physicalPorts: [], chain: [], failureReason: 'اسم الواجهة فارغ أو غير محدد.' };
    }
    if (visited.has(cleanName)) {
      return {
        success: false,
        physicalPorts: [],
        chain: [cleanName],
        failureReason: `اكتشاف حلقة تكرار دائرية (Cyclic loop) في بنية الواجهات عند الواجهة (${cleanName}).`,
      };
    }
    if (depth > 8) {
      return {
        success: false,
        physicalPorts: [],
        chain: [cleanName],
        failureReason: `تجاوز الحد الأقصى لعمق الواجهات المتداخلة (Max depth exceeded) عند (${cleanName}).`,
      };
    }

    const nextVisited = new Set(visited);
    nextVisited.add(cleanName);

    const ifaceList = discovery.interfaces || [];
    const ifaceObj = ifaceList.find((i) => i?.name === cleanName);
    const ifaceType = ifaceObj?.type ? String(ifaceObj.type).toLowerCase() : undefined;

    // 1. Is it a Bridge?
    const isBridge = (discovery.bridges || []).some((b) => b?.name === cleanName) || ifaceType === 'bridge';
    if (isBridge) {
      const bridgePorts = (discovery.bridgePorts || [])
        .filter((bp) => bp?.bridge === cleanName)
        .map((bp) => (bp?.interface || '').trim())
        .filter(Boolean);

      if (bridgePorts.length === 0) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName],
          failureReason: `الجسر (${cleanName}) لا يحتوي على أي منافذ تابعة (Zero member ports)، مما يمنع إثبات الوصول الفيزيائي.`,
        };
      }

      const allPhysical: string[] = [];
      const subChains: string[] = [cleanName];

      for (const bp of bridgePorts) {
        const sub = this.traceToPhysicalPorts(bp, discovery, nextVisited, depth + 1);
        if (!sub.success || sub.physicalPorts.length === 0) {
          return {
            success: false,
            physicalPorts: [],
            chain: [cleanName, ...sub.chain],
            failureReason: `فشل تتبع المنفذ التابع (${bp}) للجسر (${cleanName}): ${sub.failureReason || 'منفذ مجهول أو غير فيزيائي'}`,
          };
        }
        allPhysical.push(...sub.physicalPorts);
        subChains.push(...sub.chain);
      }

      return {
        success: true,
        physicalPorts: Array.from(new Set(allPhysical)),
        chain: Array.from(new Set(subChains)),
      };
    }

    // 2. Is it a VLAN?
    const isVlan = ifaceType === 'vlan' || (ifaceObj && ('vlan-id' in ifaceObj || 'vlanId' in ifaceObj));
    if (isVlan) {
      const parentIface = (
        ifaceObj?.parentInterface ||
        (ifaceObj as any)?.interface ||
        (ifaceObj as any)?.['vlan-interface'] ||
        ''
      ).trim();

      if (!parentIface) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName],
          failureReason: `تعذر تحديد الواجهة الأم للـ VLAN (${cleanName}).`,
        };
      }

      const parentExists = ifaceList.some((i) => i?.name === parentIface) || (discovery.bridges || []).some((b) => b?.name === parentIface);
      if (!parentExists) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName, parentIface],
          failureReason: `الواجهة الأم (${parentIface}) للـ VLAN (${cleanName}) غير موجودة في واجهات الراوتر المستكشفة.`,
        };
      }

      const parentTrace = this.traceToPhysicalPorts(parentIface, discovery, nextVisited, depth + 1);
      if (!parentTrace.success) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName, ...parentTrace.chain],
          failureReason: `فشل تتبع الواجهة الأم (${parentIface}) للـ VLAN (${cleanName}): ${parentTrace.failureReason}`,
        };
      }

      return {
        success: true,
        physicalPorts: parentTrace.physicalPorts,
        chain: [cleanName, ...parentTrace.chain],
      };
    }

    // 3. Is it a Bonding interface?
    const isBonding = ifaceType === 'bonding';
    if (isBonding) {
      const rawSlaves = ifaceObj?.slaves ?? (ifaceObj as any)?.interfaces;
      let slaves: string[] = [];
      if (Array.isArray(rawSlaves)) {
        for (const item of rawSlaves) {
          if (typeof item !== 'string' || !item.trim()) {
            return {
              success: false,
              physicalPorts: [],
              chain: [cleanName],
              failureReason: `بيانات منافذ واجهة الربط Bonding (${cleanName}) غير صالحة: تحتوي على عناصر غير نصية أو فارغة.`,
            };
          }
          slaves.push(item.trim());
        }
      } else if (typeof rawSlaves === 'string') {
        slaves = rawSlaves.split(',').map((s) => s.trim()).filter(Boolean);
      } else {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName],
          failureReason: `بيانات منافذ واجهة الربط Bonding (${cleanName}) ذات صيغة غير مدعومة أو غير صالحة (يجب أن تكون نصوصاً أو مصفوفة نصوص).`,
        };
      }

      if (slaves.length === 0) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName],
          failureReason: `واجهة الربط Bonding (${cleanName}) لا تحتوي على أي منافذ تابعة (Slaves).`,
        };
      }

      const allPhysical: string[] = [];
      const subChains: string[] = [cleanName];

      for (const slave of slaves) {
        const slaveExists = ifaceList.some((i) => i?.name === slave);
        if (!slaveExists) {
          return {
            success: false,
            physicalPorts: [],
            chain: [cleanName, slave],
            failureReason: `المنفذ التابع (${slave}) لواجهة Bonding (${cleanName}) غير مسجل في واجهات الراوتر.`,
          };
        }
        const slaveTrace = this.traceToPhysicalPorts(slave, discovery, nextVisited, depth + 1);
        if (!slaveTrace.success) {
          return {
            success: false,
            physicalPorts: [],
            chain: [cleanName, ...slaveTrace.chain],
            failureReason: `فشل تتبع المنفذ التابع (${slave}) لـ Bonding (${cleanName}): ${slaveTrace.failureReason}`,
          };
        }
        allPhysical.push(...slaveTrace.physicalPorts);
        subChains.push(...slaveTrace.chain);
      }

      return {
        success: true,
        physicalPorts: Array.from(new Set(allPhysical)),
        chain: Array.from(new Set(subChains)),
      };
    }

    // 3.5. Is it a PPPoE interface?
    const isPppoe = ifaceType === 'pppoe-out' || ifaceType === 'pppoe' || cleanName.toLowerCase().startsWith('pppoe-');
    if (isPppoe) {
      const parentIface = (
        ifaceObj?.parentInterface ||
        (ifaceObj as any)?.interface ||
        ''
      ).trim();

      if (!parentIface) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName],
          failureReason: `تعذر تحديد الواجهة الحاملة لاتصال PPPoE (${cleanName}).`,
        };
      }

      const parentTrace = this.traceToPhysicalPorts(parentIface, discovery, nextVisited, depth + 1);
      if (!parentTrace.success) {
        return {
          success: false,
          physicalPorts: [],
          chain: [cleanName, ...parentTrace.chain],
          failureReason: `فشل تتبع الواجهة الحاملة (${parentIface}) لاتصال PPPoE (${cleanName}): ${parentTrace.failureReason}`,
        };
      }

      return {
        success: true,
        physicalPorts: parentTrace.physicalPorts,
        chain: [cleanName, ...parentTrace.chain],
      };
    }

    // 4. Pure Virtual / Tunnel Interfaces with no physical layer
    const VIRTUAL_TYPES = new Set(['loopback', 'gre', 'ipip', 'eoip', 'wireguard', 'ovpn', 'pptp', 'sstp', 'virtual']);
    if (ifaceType && VIRTUAL_TYPES.has(ifaceType)) {
      return {
        success: false,
        physicalPorts: [],
        chain: [cleanName],
        failureReason: `واجهة افتراضية (${cleanName}) من نوع [${ifaceType}] بدون مسار فيزيائي مثبت.`,
      };
    }

    if (!ifaceObj) {
      return {
        success: false,
        physicalPorts: [],
        chain: [cleanName],
        failureReason: `الواجهة (${cleanName}) غير مسجلة في قائمة واجهات الراوتر المستكشفة.`,
      };
    }

    if (!ifaceType) {
      return {
        success: false,
        physicalPorts: [],
        chain: [cleanName],
        failureReason: `الواجهة (${cleanName}) لا تملك نوعاً محدداً (Missing interface type). لا يمكن افتراض أنها منفذ فيزيائي.`,
      };
    }

    // 5. Physical Ethernet / SFP interface (Strict whitelist)
    const KNOWN_PHYSICAL_TYPES = new Set(['ether', 'sfp', 'sfp-plus', 'sfp28', 'qsfp+', 'qsfp28']);
    if (KNOWN_PHYSICAL_TYPES.has(ifaceType)) {
      return {
        success: true,
        physicalPorts: [cleanName],
        chain: [cleanName],
      };
    }

    return {
      success: false,
      physicalPorts: [],
      chain: [cleanName],
      failureReason: `نوع الواجهة (${cleanName}) [${ifaceType}] مجهول أو غير معتمد كمنفذ فيزيائي.`,
    };
  }

  /**
   * Resolves the authoritative management host/interface for preview & apply.
   * Reconciles stale DB device.host against verified connectedHost / explicit operator selection.
   */
  private resolveEffectiveManagementContext(
    deviceHost: string,
    discovery: { ipAddresses?: any[]; interfaces?: any[] },
    dto: Pick<
      ProvisionPreviewDto,
      'connectedHost' | 'confirmedManagementHost' | 'confirmedManagementInterface'
    >,
  ): {
    effectiveHost: string;
    hostChangedFromDb: boolean;
    overrideMgmtInterface?: string;
  } {
    const normalizeIp = (val?: string | null) => String(val || '').trim().split('/')[0];
    const hasIpInDiscovery = (targetHost: string) =>
      !!targetHost &&
      (discovery.ipAddresses || []).some(
        (ip) => ip?.address && normalizeIp(ip.address) === targetHost,
      );

    const dbHost = normalizeIp(deviceHost);
    if (hasIpInDiscovery(dbHost)) {
      return { effectiveHost: dbHost, hostChangedFromDb: false };
    }

    const confirmedHost = normalizeIp(dto?.confirmedManagementHost);
    if (confirmedHost && hasIpInDiscovery(confirmedHost)) {
      return { effectiveHost: confirmedHost, hostChangedFromDb: true };
    }

    const connectedHost = normalizeIp(dto?.connectedHost);
    if (connectedHost && hasIpInDiscovery(connectedHost)) {
      return { effectiveHost: connectedHost, hostChangedFromDb: true };
    }

    const confirmedIface = String(dto?.confirmedManagementInterface || '').trim();
    const ifaceExists =
      !!confirmedIface &&
      (discovery.interfaces || []).some((i) => i?.name === confirmedIface);

    return {
      effectiveHost: dbHost || connectedHost,
      hostChangedFromDb: false,
      ...(ifaceExists ? { overrideMgmtInterface: confirmedIface } : {}),
    };
  }

  /**
   * Topologically proves the management path from device.host -> interface -> physical ports.
   * Does NOT rely on superficial comments or interface naming patterns.
   * Recursively traces Bridges, VLANs, Bonds, and physical interfaces.
   */
  private resolveManagementTopology(
    discovery: {
      ipAddresses?: any[];
      bridges?: any[];
      bridgePorts?: any[];
      interfaces?: any[];
    },
    deviceHost: string,
    memberPorts: string[],
    wanIfaceName: string,
    protectWanAccess?: boolean,
    overrideMgmtInterface?: string,
  ): {
    isDetermined: boolean;
    isSevered: boolean;
    mgmtInterface?: string;
    interfaceType?: 'physical' | 'bridge' | 'vlan' | 'bonding' | 'virtual' | 'unknown';
    bridgePhysicalPorts?: string[];
    stolenBridgePorts?: string[];
    vlanParentInterface?: string;
    conflictType?:
      | 'MANAGEMENT_PATH_INDETERMINATE'
      | 'MANAGEMENT_PORT_BRIDGED'
      | 'WAN_MANAGEMENT_LOCKOUT'
      | 'MANAGEMENT_BRIDGE_DEPLETED';
    errorMessage?: string;
  } {
    const hostClean = (deviceHost || '').trim().split('/')[0];
    const ipList = discovery.ipAddresses || [];
    const hostIpEntry = hostClean
      ? ipList.find((ip) => {
          if (!ip?.address) return false;
          const clean = String(ip.address).trim().split('/')[0];
          return clean === hostClean;
        })
      : undefined;

    let mgmtInterface = hostIpEntry ? (hostIpEntry.interface || '').trim() : '';

    if (!hostIpEntry) {
      const candidateOverride = (overrideMgmtInterface || '').trim();
      const overrideExists =
        candidateOverride.length > 0 &&
        (discovery.interfaces || []).some((i) => i?.name === candidateOverride);

      if (overrideExists) {
        mgmtInterface = candidateOverride;
      } else if (!hostClean) {
        return {
          isDetermined: false,
          isSevered: true,
          conflictType: 'MANAGEMENT_PATH_INDETERMINATE',
          errorMessage: 'عنوان اتصال الراوتر غير محدد في النظام.',
        };
      } else {
        return {
          isDetermined: false,
          isSevered: true,
          conflictType: 'MANAGEMENT_PATH_INDETERMINATE',
          errorMessage: `عنوان اتصال الراوتر (${hostClean}) غير مسجل على أي واجهة في قائمة عناوين الراوتر المستكشفة.`,
        };
      }
    }

    if (!mgmtInterface) {
      return {
        isDetermined: false,
        isSevered: true,
        conflictType: 'MANAGEMENT_PATH_INDETERMINATE',
        errorMessage: `واجهة الإدارة للعنوان (${hostClean}) غير معينة.`,
      };
    }

    // Direct check: if management interface is explicitly in memberPorts (subscriber bridge)
    if (memberPorts.includes(mgmtInterface)) {
      return {
        isDetermined: true,
        isSevered: true,
        mgmtInterface,
        interfaceType: 'physical',
        conflictType: 'MANAGEMENT_PORT_BRIDGED',
        errorMessage: `واجهة الإدارة المباشرة (${mgmtInterface}) مجدولة لضمها إلى جسر المشتركين، مما يسبب عزلها وفقدان الاتصال بالراوتر فورياً.`,
      };
    }

    // Direct check: if management interface is on WAN with WAN protection active
    if (mgmtInterface === wanIfaceName && protectWanAccess) {
      return {
        isDetermined: true,
        isSevered: true,
        mgmtInterface,
        conflictType: 'WAN_MANAGEMENT_LOCKOUT',
        errorMessage: `عنوان الإدارة (${hostClean}) يقع على منفذ الإنترنت (${wanIfaceName}) مع تفعيل حظر منافذ الإدارة على WAN.`,
      };
    }

    // Recursive physical reachability trace
    const trace = this.traceToPhysicalPorts(mgmtInterface, discovery);
    if (!trace.success || trace.physicalPorts.length === 0) {
      return {
        isDetermined: false,
        isSevered: true,
        mgmtInterface,
        conflictType: 'MANAGEMENT_PATH_INDETERMINATE',
        errorMessage: trace.failureReason || 'تعذر إثبات مسار فيزيائي لواجهة الإدارة.',
      };
    }

    const ifaceObj = (discovery.interfaces || []).find((i) => i?.name === mgmtInterface);
    const ifaceType = ifaceObj?.type ? String(ifaceObj.type).toLowerCase() : undefined;
    const isBridge = (discovery.bridges || []).some((b) => b?.name === mgmtInterface) || ifaceType === 'bridge';
    const isVlan = ifaceType === 'vlan' || (ifaceObj && ('vlan-id' in ifaceObj || 'vlanId' in ifaceObj));
    const isBonding = ifaceType === 'bonding';

    let isParentBridge = false;
    if (isVlan) {
      const parentIface = (
        ifaceObj?.parentInterface ||
        (ifaceObj as any)?.interface ||
        (ifaceObj as any)?.['vlan-interface'] ||
        ''
      ).trim();
      isParentBridge = (discovery.bridges || []).some((b) => b?.name === parentIface);
    }

    // Trace WAN physical path as well to compare actual physical ports
    const wanTrace = this.traceToPhysicalPorts(wanIfaceName, discovery);
    const wanPhysicalSet = new Set(wanTrace.physicalPorts);
    const sharedWithWan = trace.physicalPorts.filter(
      (p) => wanPhysicalSet.has(p) || p === wanIfaceName,
    );
    const directWanInManagementBridge =
      (isBridge || isParentBridge) &&
      (trace.chain.includes(wanIfaceName) ||
        trace.physicalPorts.includes(wanIfaceName) ||
        (discovery.bridgePorts || []).some(
          (bp) => bp?.bridge === mgmtInterface && bp?.interface === wanIfaceName,
        ));

    // 1. Recursive WAN Overlap Verification
    // Direct WAN inside management bridge, or management directly on WAN with protection,
    // or non-bridge topology sharing physical port with WAN:
    if (
      directWanInManagementBridge ||
      (mgmtInterface === wanIfaceName && protectWanAccess) ||
      (!isBridge && !isParentBridge && mgmtInterface !== wanIfaceName && (sharedWithWan.length > 0 || trace.chain.some((c) => wanTrace.chain.includes(c))))
    ) {
      return {
        isDetermined: true,
        isSevered: true,
        mgmtInterface,
        interfaceType: isBridge ? 'bridge' : isVlan ? 'vlan' : isBonding ? 'bonding' : 'physical',
        bridgePhysicalPorts: trace.physicalPorts,
        conflictType: 'WAN_MANAGEMENT_LOCKOUT',
        errorMessage: mgmtInterface === wanIfaceName
          ? `عنوان الإدارة (${hostClean}) يقع على منفذ الإنترنت (${wanIfaceName}) مع تفعيل حظر منافذ الإدارة على WAN.`
          : `مسار الإدارة (${mgmtInterface}) يشترك في المنفذ الفيزيائي أو الواجهة [${sharedWithWan.length > 0 ? sharedWithWan.join(', ') : wanIfaceName}] مع منفذ الإنترنت WAN (${wanIfaceName}). تداخل مسار الإدارة مع WAN يهدد بعزل الراوتر وانقطاع الاتصال.`,
      };
    }

    // 2. Multi-Port Bridge / VLAN over Bridge Handling
    // A bridge can host multiple physical ports. If some ports remain, management is not severed,
    // but if ALL physical ports reachable by the bridge are stolen, the bridge is depleted and severed.
    if (isBridge || isParentBridge) {
      const allBridgePhysical = trace.physicalPorts;
      const compromisedPorts = allBridgePhysical.filter(
        (p) => memberPorts.includes(p) || p === wanIfaceName || sharedWithWan.includes(p),
      );

      const remainingBridgePorts = allBridgePhysical.filter((p) => !compromisedPorts.includes(p));
      const operationalRemainingPorts = remainingBridgePorts.filter((p) => {
        const iface = (discovery.interfaces || []).find((i) => i?.name === p);
        if (!iface) return false;
        if (iface.disabled === true || iface.disabled === 'true') return false;
        if (iface.running === false || iface.running === 'false') return false;
        return true;
      });

      if (compromisedPorts.length >= allBridgePhysical.length && allBridgePhysical.length > 0) {
        return {
          isDetermined: true,
          isSevered: true,
          mgmtInterface,
          interfaceType: isBridge ? 'bridge' : 'vlan',
          bridgePhysicalPorts: allBridgePhysical,
          stolenBridgePorts: compromisedPorts,
          conflictType: sharedWithWan.length > 0 ? 'WAN_MANAGEMENT_LOCKOUT' : 'MANAGEMENT_BRIDGE_DEPLETED',
          errorMessage: `الجسر الحامل لمسار الإدارة (${mgmtInterface}) سيفقد كافة منافذه الفيزيائية [${compromisedPorts.join(', ')}] لصالح المشتركين أو WAN، مما يعزل الراوتر تماماً.`,
        };
      }

      if (remainingBridgePorts.length > 0 && operationalRemainingPorts.length === 0) {
        return {
          isDetermined: true,
          isSevered: true,
          mgmtInterface,
          interfaceType: isBridge ? 'bridge' : 'vlan',
          bridgePhysicalPorts: allBridgePhysical,
          stolenBridgePorts: compromisedPorts,
          conflictType: 'MANAGEMENT_BRIDGE_DEPLETED',
          errorMessage: `المنافذ الفيزيائية المتبقية [${remainingBridgePorts.join(', ')}] لجسر الإدارة (${mgmtInterface}) معطلة أو مفصولة (running: false / disabled: true). بقاء منفذ غير نشط لا يثبت استمرارية الإدارة.`,
        };
      }

      return {
        isDetermined: true,
        isSevered: false,
        mgmtInterface,
        interfaceType: isBridge ? 'bridge' : 'vlan',
        bridgePhysicalPorts: allBridgePhysical,
        stolenBridgePorts: compromisedPorts,
      };
    }

    // 3. Non-Bridge Topology (Dedicated Bonding, Dedicated VLAN, or Dedicated Physical Port)
    // In a non-bridge topology, any theft of an underlying physical port or intermediate component severs the path.
    const stolenNonBridgeComponent = [...trace.physicalPorts, ...trace.chain].find(
      (c) => memberPorts.includes(c),
    );
    if (stolenNonBridgeComponent) {
      return {
        isDetermined: true,
        isSevered: true,
        mgmtInterface,
        interfaceType: isVlan ? 'vlan' : isBonding ? 'bonding' : 'physical',
        bridgePhysicalPorts: trace.physicalPorts,
        conflictType: 'MANAGEMENT_PORT_BRIDGED',
        errorMessage: `المنفذ الفيزيائي أو الواجهة الوسيطة (${stolenNonBridgeComponent}) التابعة لمسار الإدارة (${mgmtInterface}) مجدولة للضم إلى جسر المشتركين.`,
      };
    }

    // 4. If mgmtInterface is a direct physical Ethernet port:
    if (!isBridge && !isVlan && !isBonding) {
      const existingBridgePort = (discovery.bridgePorts || []).find((bp) => bp?.interface === mgmtInterface);
      if (existingBridgePort) {
        return {
          isDetermined: true,
          isSevered: true,
          mgmtInterface,
          interfaceType: 'physical',
          conflictType: 'MANAGEMENT_PORT_BRIDGED',
          errorMessage: `منفذ الإدارة الفيزيائي (${mgmtInterface}) هو منفذ تابع (Slave) للجسر [${existingBridgePort.bridge}]. حمل عنوان IP على منفذ تابع يخالف معمارية RouterOS ويقطع الاتصال.`,
        };
      }
    }

    return {
      isDetermined: true,
      isSevered: false,
      mgmtInterface,
      interfaceType: isBridge ? 'bridge' : isVlan ? 'vlan' : isBonding ? 'bonding' : 'physical',
      bridgePhysicalPorts: trace.physicalPorts,
      stolenBridgePorts: [],
    };
  }

  /**
   * Topologically verifies the integrity and independence of WAN interface,
   * its recursive parent interfaces (if VLAN/Bond), secondary WAN IPs, and default route.
   */
  private verifyWanTopology(
    discovery: {
      interfaces?: any[];
      ipAddresses?: any[];
      bridgePorts?: any[];
      bridges?: any[];
      routes?: any[];
      dhcpClients?: any[];
    },
    wanIfaceName: string,
    memberPorts: string[],
    proposedSubnet?: string | null,
    wanMode?: string,
  ): {
    isValid: boolean;
    failureReason?: string;
  } {
    if (!wanIfaceName) {
      return { isValid: false, failureReason: 'اسم منفذ الإنترنت (WAN) غير محدد.' };
    }

    // 1. Presence in discovery.interfaces
    const ifaceList = discovery.interfaces || [];
    const wanIface = ifaceList.find((i) => i?.name === wanIfaceName);
    if (!wanIface) {
      return {
        isValid: false,
        failureReason: `منفذ الإنترنت WAN (${wanIfaceName}) غير موجود في قائمة واجهات الراوتر.`,
      };
    }

    if (wanIface.disabled === true || wanIface.disabled === 'true') {
      return {
        isValid: false,
        failureReason: `منفذ الإنترنت WAN (${wanIfaceName}) معطل (disabled) في الراوتر.`,
      };
    }

    // 2. Direct bridge membership check
    const bpList = discovery.bridgePorts || [];
    const wanInBridge = bpList.find((bp) => bp?.interface === wanIfaceName);
    if (wanInBridge) {
      return {
        isValid: false,
        failureReason: `منفذ الإنترنت WAN (${wanIfaceName}) مرتبط بالجسر [${wanInBridge.bridge}]. هذا يمنع عزل WAN واستقلاليته.`,
      };
    }

    // 3. Member ports overlap
    if (memberPorts.includes(wanIfaceName)) {
      return {
        isValid: false,
        failureReason: `منفذ الإنترنت WAN (${wanIfaceName}) تم اختياره أيضاً كمنفذ مشتركين (LAN).`,
      };
    }

    // 4. Recursive Physical Trace for WAN interface
    const wanTrace = this.traceToPhysicalPorts(wanIfaceName, discovery);
    if (!wanTrace.success || wanTrace.physicalPorts.length === 0) {
      return {
        isValid: false,
        failureReason: `تعذر إثبات مسار منفذ الإنترنت WAN (${wanIfaceName}) فيزيائياً: ${wanTrace.failureReason || 'مسار فيزيائي غير مكتمل'}`,
      };
    }

    // 5. Check if any interface in the WAN chain or physical ports is stolen by memberPorts
    const stolenWanComponent = [
      ...wanTrace.chain,
      ...wanTrace.physicalPorts,
    ].find((c) => memberPorts.includes(c));
    if (stolenWanComponent) {
      return {
        isValid: false,
        failureReason: `الواجهة أو المنفذ الفيزيائي (${stolenWanComponent}) التابع لمنفذ WAN (${wanIfaceName}) مجدول للضم إلى جسر المشتركين.`,
      };
    }

    // Check if any underlying interface (parent or slave) is in a local bridge
    const bridgedWanComponent = wanTrace.chain.find(
      (c) => c !== wanIfaceName && bpList.some((bp) => bp?.interface === c),
    );
    if (bridgedWanComponent) {
      const bp = bpList.find((b) => b?.interface === bridgedWanComponent);
      return {
        isValid: false,
        failureReason: `الواجهة التابعة (${bridgedWanComponent}) لمنفذ WAN (${wanIfaceName}) مرتبطة بالجسر [${bp?.bridge}].`,
      };
    }

    // 6. Secondary WAN & Subnet Overlap check across ALL interfaces in WAN chain
    const ipList = discovery.ipAddresses || [];
    const relevantWanInterfaces = new Set([wanIfaceName, ...wanTrace.chain]);
    const associatedWanIps = ipList.filter((ip) => relevantWanInterfaces.has(ip?.interface));

    if (proposedSubnet) {
      for (const wanIp of associatedWanIps) {
        if (!wanIp?.address) continue;
        const ipSubnet = this.extractSubnetBase(wanIp.address);
        if (ipSubnet && ipSubnet === proposedSubnet) {
          return {
            isValid: false,
            failureReason: `عنوان الإنترنت على WAN (${wanIp.address}) يتعارض مع نطاق شبكة المشتركين المقترحة (${proposedSubnet}).`,
          };
        }
      }
    }

    // 7. Authoritative Default route validation & clear operational policy
    const routes = discovery.routes || [];
    const defaultRoutes = routes.filter(
      (r) => r && (r.dstAddress === '0.0.0.0/0' || r['dst-address'] === '0.0.0.0/0'),
    );

    const authorizedWanTargets = new Set([wanIfaceName, ...wanTrace.chain, ...wanTrace.physicalPorts]);

    if (defaultRoutes.length === 0) {
      if (wanMode === 'DHCP') {
        const dhcpClients = discovery.dhcpClients || [];
        // Check if there is a conflicting foreign DHCP client on another interface adding default route
        const conflictingForeignDhcp = dhcpClients.find((dc: any) => {
          if (!dc) return false;
          const dcIface = (dc.interface || '').trim();
          if (authorizedWanTargets.has(dcIface)) return false;
          if (dc.disabled === true || dc.disabled === 'true') return false;
          const addGw = dc.addDefaultRoute ?? dc['add-default-route'];
          return addGw !== false && addGw !== 'no' && addGw !== 'false';
        });

        if (conflictingForeignDhcp) {
          return {
            isValid: false,
            failureReason: `تعارض في مسار الإنترنت التلقائي: يوجد عميل DHCP مفعل على واجهة غير تابعة للإنترنت (${conflictingForeignDhcp.interface}) يقوم بإضافة مسار افتراضي.`,
          };
        }

        // Operational policy proven: In DHCP mode, default route is dynamically obtained on WAN
        return { isValid: true };
      }

      return {
        isValid: false,
        failureReason:
          wanMode === 'STATIC'
            ? 'إعداد WAN بنمط عنوان ثابت (Static IP) يتطلب وجود المسار الافتراضي نشطاً (Default Route 0.0.0.0/0) للإنترنت.'
            : `لا يوجد المسار الافتراضي نشطاً (Default Route 0.0.0.0/0) ولا يوجد عميل DHCP مفعل مع إضافة مسار تلقائي على منفذ WAN (${wanIfaceName}).`,
      };
    }

    // Check active / disabled state of default routes
    const activeDefaultRoutes = defaultRoutes.filter((r) => {
      const isRouteDisabled = r.disabled === true || (r as any).disabled === 'true';
      const isRouteInactive =
        r.inactive === true ||
        (r as any).inactive === 'true' ||
        r.active === false ||
        (r as any).active === 'false';
      return !isRouteDisabled && !isRouteInactive;
    });

    if (activeDefaultRoutes.length === 0) {
      return {
        isValid: false,
        failureReason: 'المسار الافتراضي للإنترنت (Default Route 0.0.0.0/0) معطل (disabled) أو غير نشط (inactive) في الراوتر.',
      };
    }

    const seenEgressIfaces = new Set<string>();

    for (const defaultRoute of activeDefaultRoutes) {
      // Authoritative egress interface resolution
      let resolvedEgressIface: string | null = null;
      const gwStatus = String((defaultRoute as any)['gateway-status'] || '').trim();
      const rawGw = String(defaultRoute.gateway || '').trim();
      const immediateGw = String((defaultRoute as any)['immediate-gw'] || '').trim();

      // Step A: Parse immediate-gw if present
      let immediateIface: string | null = null;
      if (immediateGw) {
        if (immediateGw.includes('%')) {
          immediateIface = immediateGw.split('%')[1].trim();
        } else if ((discovery.interfaces || []).some((i) => i?.name === immediateGw)) {
          immediateIface = immediateGw;
        }
      }

      // Step B: Parse gateway-status if present
      let statusIface: string | null = null;
      if (gwStatus) {
        const viaMatch = gwStatus.match(/via\s+([^\s,]+)/i);
        if (viaMatch && viaMatch[1]) {
          statusIface = viaMatch[1].trim();
        } else {
          const firstWord = gwStatus.split(' ')[0].trim();
          if ((discovery.interfaces || []).some((i) => i?.name === firstWord)) {
            statusIface = firstWord;
          }
        }
      }

      // Step C: Parse gateway attribute
      let gwScopedIface: string | null = null;
      let gwDirectIface: string | null = null;
      let gwSubnetIface: string | null = null;

      if (rawGw) {
        if (rawGw.includes('%')) {
          gwScopedIface = rawGw.split('%')[1].trim();
        } else if ((discovery.interfaces || []).some((i) => i?.name === rawGw)) {
          gwDirectIface = rawGw;
        } else {
          // IP address: match against router IP subnets
          const gwCleanIp = rawGw.split(',')[0].trim();
          const gwSubnet = this.extractSubnetBase(gwCleanIp);
          if (gwSubnet) {
            const matchingIps = (discovery.ipAddresses || []).filter((ip) => {
              if (!ip?.address || !ip?.interface) return false;
              return this.extractSubnetBase(ip.address) === gwSubnet;
            });
            const candidateIfaces = Array.from(new Set(matchingIps.map((ip) => ip.interface.trim())));
            if (candidateIfaces.length > 1) {
              if (!statusIface && !immediateIface) {
                return {
                  isValid: false,
                  failureReason: `تعارض وتعدد في واجهات الراوتر التي تشارك نفس نطاق بوابة المسار الافتراضي (${gwCleanIp}): [${candidateIfaces.join(', ')}]. لا يمكن اعتماد واجهة خروج دون gateway-status محدد.`,
                };
              }
            } else if (candidateIfaces.length === 1) {
              gwSubnetIface = candidateIfaces[0];
            }
          }
        }
      }

      // Step D: Contradiction Check (immediate-gw vs gateway inference)
      const inferredGwIface = gwScopedIface || gwDirectIface || gwSubnetIface;
      if (immediateIface && inferredGwIface && immediateIface !== inferredGwIface) {
        return {
          isValid: false,
          failureReason: `تناقض في واجهة خروج المسار الافتراضي: immediate-gw يشير إلى (${immediateIface}) بينما البوابة gateway تشير إلى (${inferredGwIface}).`,
        };
      }
      if (statusIface && inferredGwIface && statusIface !== inferredGwIface) {
        return {
          isValid: false,
          failureReason: `تناقض في واجهة خروج المسار الافتراضي: gateway-status يشير إلى (${statusIface}) بينما البوابة gateway تشير إلى (${inferredGwIface}).`,
        };
      }

      // Authoritative egress for this route
      resolvedEgressIface = statusIface || immediateIface || inferredGwIface;
      if (!resolvedEgressIface) {
        return {
          isValid: false,
          failureReason: `تعذر تحديد واجهة الخروج الفعلية لبوابة المسار الافتراضي (${rawGw || immediateGw || '0.0.0.0/0'}) بصورة موثوقة.`,
        };
      }

      seenEgressIfaces.add(resolvedEgressIface);

      // Step E: Trace egress interface down to physical ports
      const egressTrace = this.traceToPhysicalPorts(resolvedEgressIface, discovery);
      if (!egressTrace.success || egressTrace.physicalPorts.length === 0) {
        return {
          isValid: false,
          failureReason: `فشل تتبع واجهة خروج المسار الافتراضي (${resolvedEgressIface}) فيزيائياً: ${egressTrace.failureReason || 'مسار فيزيائي غير مكتمل'}`,
        };
      }

      // Step F: Egress or its physical ports must NOT overlap with memberPorts (LAN)
      const conflictingMember = [resolvedEgressIface, ...egressTrace.chain, ...egressTrace.physicalPorts].find(
        (p) => memberPorts.includes(p),
      );
      if (conflictingMember) {
        return {
          isValid: false,
          failureReason: `المسار الافتراضي للإنترنت (Default Route) يوجه الحزم عبر الواجهة أو المنفذ الفيزيائي (${conflictingMember}) المخصص لمنافذ المشتركين (LAN).`,
        };
      }

      // Step G: Egress interface MUST connect to authorized WAN targets
      const isAssociatedWithWan =
        authorizedWanTargets.has(resolvedEgressIface) ||
        egressTrace.physicalPorts.some((p) => wanTrace.physicalPorts.includes(p));

      if (!isAssociatedWithWan) {
        return {
          isValid: false,
          failureReason: `المسار الافتراضي للإنترنت (Default Route) يوجه الحزم عبر الواجهة (${resolvedEgressIface}) وهي لا تطابق ولا ترتبط بمنفذ الإنترنت المحدد WAN (${wanIfaceName}).`,
        };
      }
    }

    // Step H: Multipath / ECMP consistency check
    if (seenEgressIfaces.size > 1) {
      return {
        isValid: false,
        failureReason: `تعدد وتعارض في مسارات الإنترنت الافتراضية (ECMP Conflict): تم اكتشاف مسارات افتراضية متعددة تخرج عبر واجهات مختلفة [${Array.from(seenEgressIfaces).join(', ')}].`,
      };
    }

    return { isValid: true };
  }

  /**
   * Helper to determine whether an IP or interface carries primary or secondary management access
   */
  private isManagementIpOrInterface(
    ipEntry: any,
    discovery?: RouterDiscoverySnapshot,
    deviceHost?: string,
  ): boolean {
    if (!ipEntry) return false;
    const rawAddress = String(ipEntry.address || '').trim();
    const cleanIp = rawAddress.includes('/') ? rawAddress.split('/')[0] : rawAddress;
    const hostClean = (deviceHost || '').trim().split('/')[0];

    // 1. Matches device.host exactly
    if (hostClean && cleanIp === hostClean) return true;

    // 2. Marked with management/admin/oob comments
    const comment = String(ipEntry.comment || '').toLowerCase();
    if (
      comment.includes('mgmt') ||
      comment.includes('management') ||
      comment.includes('admin') ||
      comment.includes('oob')
    ) {
      return true;
    }

    // 3. Interface name indicates management
    const ifaceName = String(ipEntry.interface || '').toLowerCase();
    if (
      ifaceName.includes('mgmt') ||
      ifaceName.includes('management') ||
      ifaceName.includes('admin') ||
      ifaceName.includes('oob')
    ) {
      return true;
    }

    // 4. IP is on the same bridge or interface that hosts device.host
    if (hostClean && discovery?.ipAddresses) {
      const hostIpEntry = discovery.ipAddresses.find((ip) => {
        const clean = String(ip?.address || '').trim().split('/')[0];
        return clean === hostClean;
      });
      if (hostIpEntry && hostIpEntry.interface && hostIpEntry.interface === ipEntry.interface) {
        return true;
      }
    }

    return false;
  }

  /**
   * Unified 5-state inspection & classification helper for Stage 6 provisioning resources:
   * MISSING -> CREATE | MATCHED -> USE_EXISTING | DIFFERENT -> UPDATE (if safe) or CONFLICT (if unsafe)
   */
  private reconcileResource<T>(params: {
    stage: string;
    resourceType: string;
    identifier: string;
    existingItem: T | undefined;
    isMatch: (item: T) => boolean;
    previousSummary?: (item: T) => string;
    desiredSummary: string;
    addCommand: GeneratedCommandItem;
    setCommand?: (item: T) => GeneratedCommandItem | undefined;
    dependencies?: string[];
    hasActiveSubscribers?: boolean;
    allowSafeUpdate?: boolean;
    resourceAudits?: PlannedResourceAudit[];
    reconcileConflicts?: ProvisioningConflict[];
    /**
     * Read state of the collection this resource was looked up in. When it is
     * anything other than 'OK' the MISSING->CREATE decision is not provable
     * (the list may simply have failed to read) and creation is withheld as a
     * hard, non-overridable conflict instead of guessing.
     */
    collectionReadState?: CollectionReadState;
  }): GeneratedCommandItem | undefined {
    const {
      stage,
      resourceType,
      identifier,
      existingItem,
      isMatch,
      previousSummary,
      desiredSummary,
      addCommand,
      setCommand,
      dependencies = [],
      hasActiveSubscribers = false,
      allowSafeUpdate = false,
      resourceAudits,
      reconcileConflicts,
      collectionReadState,
    } = params;

    if (!existingItem) {
      if (collectionReadState !== undefined && collectionReadState !== 'OK') {
        // Fail closed: an unreadable list can never prove the resource is
        // missing. Planning a blind /add here is exactly what produced
        // `failure: pool with such name exists`.
        resourceAudits?.push({
          stage,
          resourceType,
          identifier,
          state: 'CONFLICT',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قائمة ${resourceType} من الراوتر (الحالة: ${collectionReadState}) — لا يمكن إثبات غياب (${identifier})؛ تم إيقاف الإنشاء.`,
          desiredValue: desiredSummary,
        });
        reconcileConflicts?.push({
          resource: `${resourceType}:${identifier}`,
          existingValue: 'غير معروف (تعذّرت قراءة القائمة)',
          proposedValue: desiredSummary,
          details: `تعذر إثبات غياب ${resourceType} (${identifier}) بسبب تعذر قراءة القائمة (${collectionReadState}). لن يتم إنشاء العنصر حتى تتوفر قراءة موثوقة — أعد فحص الراوتر ثم أعد المعاينة.`,
          isOverridable: false,
        });
        return undefined;
      }
      resourceAudits?.push({
        stage,
        resourceType,
        identifier,
        state: 'MISSING',
        action: 'CREATE',
        reason: `العنصر (${identifier}) غير موجود على الراوتر وسيتم إنشاؤه.`,
        desiredValue: desiredSummary,
      });
      return addCommand;
    }

    if (isMatch(existingItem)) {
      resourceAudits?.push({
        stage,
        resourceType,
        identifier,
        state: 'MATCHED',
        action: 'USE_EXISTING',
        reason: `العنصر (${identifier}) موجود ومطابق للإعدادات المطلوبة؛ سيتم استخدامه دون تعديل.`,
        previousValue: previousSummary ? previousSummary(existingItem) : desiredSummary,
        desiredValue: desiredSummary,
      });
      return undefined;
    }

    const prevVal = previousSummary ? previousSummary(existingItem) : 'قيمة مختلفة';
    const isBlockedByActiveUsage = hasActiveSubscribers || (dependencies.length > 0 && !allowSafeUpdate);
    const updateCmd = setCommand ? setCommand(existingItem) : undefined;

    if (isBlockedByActiveUsage || !updateCmd) {
      const depText = dependencies.length > 0 ? ` الارتباطات: [${dependencies.join('، ')}].` : '';
      const activeText = hasActiveSubscribers ? ' يوجد مشتركين أو جلسات نشطة حالياً.' : '';
      resourceAudits?.push({
        stage,
        resourceType,
        identifier,
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason: `العنصر (${identifier}) موجود بقيمة مختلفة (${prevVal} ≠ ${desiredSummary}) وتعديله غير آمن تلقائياً.${activeText}${depText}`,
        previousValue: prevVal,
        desiredValue: desiredSummary,
        dependencies,
      });
      reconcileConflicts?.push({
        resource: `${resourceType}:${identifier}`,
        existingValue: prevVal,
        proposedValue: desiredSummary,
        details: `العنصر (${identifier}) موجود مسبقاً بإعدادات مختلفة.${activeText}${depText} لن يتم حذفه أو تعديله عشوائياً.`,
        isOverridable: !hasActiveSubscribers,
      });
      return undefined;
    }

    resourceAudits?.push({
      stage,
      resourceType,
      identifier,
      state: 'DIFFERENT',
      action: 'UPDATE',
      reason: `العنصر (${identifier}) موجود بقيمة مختلفة (${prevVal}) وسيتم تحديثه بأمان إلى (${desiredSummary}).`,
      previousValue: prevVal,
      desiredValue: desiredSummary,
      dependencies,
    });
    return updateCmd;
  }

  /**
   * Generates RouterOS command list formatted for v6 and v7
   * Uses unified Inspect-Compare-Classify reconciliation across all Stage 6 resources.
   */
  private generateRouterCommands(
    dto: ProvisionPreviewDto,
    _isV7: boolean,
    discovery?: RouterDiscoverySnapshot,
    device?: { host?: string },
    resolvedConflictKeys?: Set<string>,
    resourceAudits?: PlannedResourceAudit[],
    reconcileConflicts?: ProvisioningConflict[],
  ): GeneratedCommandItem[] {
    const commands: GeneratedCommandItem[] = [];
    const bridgeName = dto.lan?.bridgeName || 'bridge-hotspot';
    const poolName = ADVANCED_RESOURCE_DEFAULTS.POOL_NAME;
    const dhcpServerName = ADVANCED_RESOURCE_DEFAULTS.DHCP_SERVER_NAME;
    const hsProfileName = dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
    const hsServerName = dto.hotspot?.serverName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_SERVER_NAME;
    const dnsName = dto.hotspot?.dnsName || 'login.sudafi.net';
    const gatewayIp = (dto.lan?.gatewayIp || '10.5.50.1/24').trim();
    const cleanIp = gatewayIp.includes('/') ? gatewayIp.split('/')[0] : gatewayIp;
    const networkBase = this.extractNetworkBase(gatewayIp);
    const security = dto.securityPolicies || {};

    const isClean = dto.template === 'CLEAN_SETUP';
    const allowOverwrite = Boolean((dto as any).allowOverwrite);
    const hasActiveSubscribers =
      (discovery?.activeHotspotSessionsCount ?? 0) > 0 ||
      (discovery?.activeDhcpLeasesCount ?? 0) > 0;

    // Authoritative read state per discovery collection (explicit metadata
    // first, field presence for legacy snapshots). Anything but 'OK' makes the
    // MISSING->CREATE decision unprovable and blocks that resource.
    const readOf = (collection: string): CollectionReadState =>
      resolveSnapshotCollectionRead(discovery, collection);

    // 0. Pre-Cleanup for CLEAN_SETUP: safely remove conflicting IPs on member ports and overlapping subnets
    if (isClean && discovery) {
      const currentHost = (device?.host || '').trim();
      const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
      const memberPorts = rawMemberPorts.map((m: any) => (m ? String(m).trim() : '')).filter(Boolean);

      // 0a. Remove direct IP on member ports (excluding router management IP, dynamic IPs, and secondary mgmt)
      for (const port of memberPorts) {
        const portDirectIps = (discovery.ipAddresses || []).filter((ip) => ip?.interface === port);
        if (portDirectIps.length === 0) continue;

        // Strict Check: If the port contains ANY dynamic IP or ANY management IP (primary or secondary)
        // RouterOS forbids removing dynamic addresses, and management addresses cause immediate lockout.
        const hasDynamicIp = portDirectIps.some((ip) => ip.dynamic === true || ip.dynamic === 'true');
        const hasManagementIp = portDirectIps.some((ip) => {
          const raw = String(ip.address || '').trim();
          const clean = raw.includes('/') ? raw.split('/')[0] : raw;
          return clean === currentHost || this.isManagementIpOrInterface(ip, discovery, currentHost);
        });

        if (hasDynamicIp || hasManagementIp) {
          // Unsafe port! Do NOT claim resolution for DIRECT_IP_PORT_BRIDGED for this port!
          // We also do not delete other static IPs on this port to avoid leaving the port half-cleared.
          continue;
        }

        let allValid = true;
        for (const portDirectIp of portDirectIps) {
          if (!portDirectIp || !portDirectIp.address) continue;
          // Must have a valid hexadecimal RouterOS ID. Missing or non-hex ID strictly invalidates cleanup!
          if (!portDirectIp.id || !isValidRouterOsId(portDirectIp.id)) {
            allValid = false;
            break;
          }
        }
        if (!allValid) {
          // If any IP on this port lacks a valid ID, do not touch this port and do not claim resolution!
          continue;
        }

        for (const portDirectIp of portDirectIps) {
          if (!portDirectIp || !portDirectIp.address || !portDirectIp.id) continue;
          const rawAddress = String(portDirectIp.address).trim();
          commands.push({
            stage: 'PRE_CLEANUP',
            command: `/ip/address/remove =.id=${portDirectIp.id}`,
            description: `إزالة عنوان IP السابق (${rawAddress}) عن المنفذ (${port}) تمهيداً لضمه لجسر المشتركين`,
          });
          resolvedConflictKeys?.add(`IP_SUBNET_OVERLAP:${port}:${rawAddress}`);
        }

        // Only mark port conflict as resolved if all IPs on it were static, had valid IDs, and were scheduled for removal!
        resolvedConflictKeys?.add(`DIRECT_IP_PORT_BRIDGED:${port}`);
      }

      // 0b. Remove member port from existing other bridge
      for (const port of memberPorts) {
        const existingBridgePort = (discovery.bridgePorts || []).find((p) => p?.interface === port);
        if (existingBridgePort && existingBridgePort.bridge !== bridgeName) {
          // Reject removal if ID is missing or not a valid RouterOS ID (no fallback)
          if (!existingBridgePort.id || !isValidRouterOsId(existingBridgePort.id)) {
            continue;
          }
          commands.push({
            stage: 'PRE_CLEANUP',
            command: `/interface/bridge/port/remove =.id=${existingBridgePort.id}`,
            description: `إزالة المنفذ (${port}) من الجسر السابق [${existingBridgePort.bridge}] لنقله إلى جسر المشتركين`,
          });
        }
      }

      // 0c. Protection of non-member interfaces:
      // Non-member interfaces (WAN, secondary management, unknown roles) are strictly protected
      // and NEVER deleted via PRE_CLEANUP. Any subnet overlap on them remains an unresolvable hard conflict.
    }

    // 1. LAN Bridge Creation (Inspect & Reconcile — never blindly add if bridge already exists)
    const existingBridge = discovery?.bridges?.find((b) => b?.name === bridgeName);
    const bridgeCmd = this.reconcileResource({
      stage: 'BRIDGE_SETUP',
      resourceType: 'Bridge',
      identifier: bridgeName,
      collectionReadState: readOf('bridges'),
      existingItem: existingBridge,
      isMatch: () => true,
      desiredSummary: `name=${bridgeName}`,
      addCommand: {
        stage: 'BRIDGE_SETUP',
        command: `/interface/bridge/add =name=${bridgeName} =comment=SudaFi Hotspot Bridge`,
        description: `إنشاء جسر موحد لمنافذ المشتركين (${bridgeName})`,
      },
      resourceAudits,
      reconcileConflicts,
    });
    if (bridgeCmd) commands.push(bridgeCmd);

    // 2. Gateway IP on LAN Bridge (Inspect & Reconcile)
    const existingBridgeIp = discovery?.ipAddresses?.find(
      (ip) => ip?.interface === bridgeName && ip?.address === gatewayIp,
    );
    const lanIpCmd = this.reconcileResource({
      stage: 'LAN_IP',
      resourceType: 'IP Address',
      identifier: `${bridgeName}:${gatewayIp}`,
      collectionReadState: readOf('ipAddresses'),
      existingItem: existingBridgeIp,
      isMatch: (ip) => ip.address === gatewayIp && !ip.disabled,
      previousSummary: (ip) => `${ip.address} (disabled=${Boolean(ip.disabled)})`,
      desiredSummary: gatewayIp,
      addCommand: {
        stage: 'LAN_IP',
        command: `/ip/address/add =address=${gatewayIp} =interface=${bridgeName} =comment=SudaFi Hotspot Gateway`,
        description: `تعيين عنوان بوابة الهوتسبوت (${gatewayIp}) على الجسر`,
      },
      setCommand: (ip) =>
        ip.id
          ? {
              stage: 'LAN_IP',
              command: `/ip/address/set =.id=${ip.id} =disabled=no =comment=SudaFi Hotspot Gateway`,
              description: `تفعيل عنوان بوابة الهوتسبوت (${gatewayIp}) على الجسر`,
            }
          : undefined,
      allowSafeUpdate: allowOverwrite,
      resourceAudits,
      reconcileConflicts,
    });
    if (lanIpCmd) commands.push(lanIpCmd);

    // 3. Member Ports Assignment (only if port is not already member of this bridge)
    const rawMemberPorts = Array.isArray(dto.lan?.memberInterfaces) ? dto.lan.memberInterfaces : [];
    const bridgePortsRead = readOf('bridgePorts');
    if (rawMemberPorts.filter(Boolean).length > 0 && bridgePortsRead !== 'OK') {
      // Cannot prove a port is absent from the bridge: no blind /port/add.
      resourceAudits?.push({
        stage: 'BRIDGE_PORT',
        resourceType: 'Bridge Port',
        identifier: rawMemberPorts.filter(Boolean).join(', '),
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason: `تعذر قراءة منافذ الجسر (الحالة: ${bridgePortsRead}) — لا يمكن إثبات غياب المنافذ في الجسر؛ تم إيقاف إضافة المنافذ.`,
      });
      reconcileConflicts?.push({
        resource: `Bridge Port:${bridgeName}`,
        existingValue: 'غير معروف (تعذّرت قراءة منافذ الجسر)',
        proposedValue: `إضافة المنافذ (${rawMemberPorts.filter(Boolean).join(', ')}) إلى الجسر (${bridgeName})`,
        details: `تعذر إثبات غياب المنافذ في الجسر (${bridgePortsRead}) — لن تُضاف المنافذ حتى تتوفر قراءة موثوقة لأمن الفصل بين منافذ الإدارة ومنافذ المشتركين.`,
        isOverridable: false,
      });
    } else {
    for (const port of rawMemberPorts) {
      if (!port) continue;
      const portName = String(port).trim();
      const existingBridgePort = discovery?.bridgePorts?.find(
        (p) => p?.bridge === bridgeName && p?.interface === portName,
      );

      if (!existingBridgePort) {
        const horizonArg = security.clientIsolation !== false ? ' =horizon=1' : '';
        commands.push({
          stage: 'BRIDGE_PORT',
          command: `/interface/bridge/port/add =bridge=${bridgeName} =interface=${portName}${horizonArg} =comment=SudaFi LAN Member`,
          description: `إضافة المنفذ ${portName} إلى جسر الهوتسبوت${security.clientIsolation !== false ? ' مع تفعيل عزل المشتركين (Horizon=1)' : ''}`,
        });
      } else if (security.clientIsolation !== false && Number(existingBridgePort.horizon) !== 1) {
        const portTarget = existingBridgePort.id ? `=.id=${existingBridgePort.id}` : `=.id=${portName}`;
        commands.push({
          stage: 'BRIDGE_PORT',
          command: `/interface/bridge/port/set ${portTarget} =horizon=1`,
          description: `تفعيل عزل المشتركين (Horizon=1) على المنفذ القائم (${portName})`,
        });
      }
    }
    }

    // 4. WAN Configuration (Inspect & Reconcile)
    const wanIface = (dto.wan?.interface || 'ether1').trim();
    if (dto.wan?.mode === 'DHCP') {
      const existingDhcpClient = discovery?.dhcpClients?.find((c) => c?.interface === wanIface);
      const wanDhcpCmd = this.reconcileResource({
        stage: 'WAN_CONFIG',
        resourceType: 'DHCP Client',
        identifier: wanIface,
        collectionReadState: readOf('dhcpClients'),
        existingItem: existingDhcpClient,
        isMatch: (c) => !c.disabled,
        previousSummary: (c) => `iface=${c.interface}, disabled=${Boolean(c.disabled)}`,
        desiredSummary: `iface=${wanIface}, disabled=no`,
        addCommand: {
          stage: 'WAN_CONFIG',
          command: `/ip/dhcp-client/add =interface=${wanIface} =add-default-route=yes =use-peer-dns=yes =use-peer-ntp=yes =disabled=no =comment=SudaFi WAN DHCP`,
          description: `تفعيل DHCP Client على منفذ الإنترنت (${wanIface})`,
        },
        setCommand: (c) =>
          c.id
            ? {
                stage: 'WAN_CONFIG',
                command: `/ip/dhcp-client/set =.id=${c.id} =disabled=no =add-default-route=yes`,
                description: `تفعيل DHCP Client القائم على (${wanIface})`,
              }
            : undefined,
        allowSafeUpdate: allowOverwrite,
        resourceAudits,
        reconcileConflicts,
      });
      if (wanDhcpCmd) commands.push(wanDhcpCmd);
    } else if (dto.wan?.mode === 'PPPOE') {
      // PPPoE client has a unique name: plan the /add only when discovery
      // proves `pppoe-out1` is absent (never blindly — a duplicate
      // pppoe-client name is rejected by RouterOS).
      const pppoeRead = readOf('interfaces');
      const pppoeExists = (discovery?.interfaces || []).some((i: any) => i?.name === 'pppoe-out1');
      if (pppoeRead !== 'OK') {
        resourceAudits?.push({
          stage: 'WAN_CONFIG',
          resourceType: 'PPPoE Client',
          identifier: 'pppoe-out1',
          state: 'CONFLICT',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قائمة الواجهات (الحالة: ${pppoeRead}) — لا يمكن إثبات غياب اتصال PPPoE (pppoe-out1)؛ تم إيقاف الإنشاء.`,
        });
        reconcileConflicts?.push({
          resource: 'PPPoE Client:pppoe-out1',
          existingValue: 'غير معروف (تعذّرت قراءة الواجهات)',
          proposedValue: `إنشاء اتصال PPPoE (pppoe-out1) على (${wanIface})`,
          details: `تعذر إثبات غياب اتصال PPPoE القائم بسبب تعذر قراءة الواجهات (${pppoeRead}) — لن يتم إنشاؤه حتى تتوفر قراءة موثوقة.`,
          isOverridable: false,
        });
      } else if (!pppoeExists) {
        commands.push({
          stage: 'WAN_CONFIG',
          command: `/interface/pppoe-client/add =name=pppoe-out1 =interface=${wanIface} =user=${dto.wan?.pppoeUser || ''} =password=${dto.wan?.pppoePassword || ''} =add-default-route=yes =use-peer-dns=yes =disabled=no =comment=SudaFi WAN PPPoE`,
          description: `إنشاء اتصال PPPoE Client على المنفذ (${wanIface})`,
        });
      } else {
        resourceAudits?.push({
          stage: 'WAN_CONFIG',
          resourceType: 'PPPoE Client',
          identifier: 'pppoe-out1',
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: 'اتصال PPPoE (pppoe-out1) موجود بالفعل على الراوتر — سيُعاد استخدامه دون إنشاء مكرر.',
        });
      }
    } else if (dto.wan?.mode === 'STATIC') {
      if (dto.wan?.staticIp) {
        const existingStaticIp = discovery?.ipAddresses?.find(
          (ip) => ip?.interface === wanIface && ip?.address === dto.wan?.staticIp,
        );
        const wanStaticCmd = this.reconcileResource({
          stage: 'WAN_CONFIG',
          resourceType: 'WAN Static IP',
          identifier: `${wanIface}:${dto.wan.staticIp}`,
          collectionReadState: readOf('ipAddresses'),
          existingItem: existingStaticIp,
          isMatch: (ip) => !ip.disabled,
          previousSummary: (ip) => `${ip.address} (disabled=${Boolean(ip.disabled)})`,
          desiredSummary: dto.wan.staticIp,
          addCommand: {
            stage: 'WAN_CONFIG',
            command: `/ip/address/add =address=${dto.wan.staticIp} =interface=${wanIface} =comment=SudaFi WAN Static`,
            description: `تعيين عنوان IP ثابت لمنفذ الإنترنت (${dto.wan.staticIp})`,
          },
          resourceAudits,
          reconcileConflicts,
        });
        if (wanStaticCmd) commands.push(wanStaticCmd);
      }
      if (dto.wan?.staticGateway) {
        const existingRoute = discovery?.routes?.find(
          (r) =>
            (r?.dstAddress === '0.0.0.0/0' || r?.dstAddress === '0.0.0.0') &&
            r?.gateway === dto.wan?.staticGateway,
        );
        const routeCmd = this.reconcileResource({
          stage: 'WAN_CONFIG',
          resourceType: 'Default Route',
          identifier: `0.0.0.0/0->${dto.wan.staticGateway}`,
          collectionReadState: readOf('routes'),
          existingItem: existingRoute,
          isMatch: (r) => !r.disabled,
          previousSummary: (r) => `gw=${r.gateway ?? '-'}, disabled=${Boolean(r.disabled)}`,
          desiredSummary: `0.0.0.0/0->${dto.wan.staticGateway}`,
          addCommand: {
            stage: 'WAN_CONFIG',
            command: `/ip/route/add =dst-address=0.0.0.0/0 =gateway=${dto.wan.staticGateway} =comment=SudaFi Default Route`,
            description: `إضافة المسار الافتراضي للتوجيه عبر البوابة (${dto.wan.staticGateway})`,
          },
          resourceAudits,
          reconcileConflicts,
        });
        if (routeCmd) commands.push(routeCmd);
      }
      if (dto.wan?.staticDns && dto.wan.staticDns.length > 0) {
        commands.push({
          stage: 'WAN_CONFIG',
          command: `/ip/dns/set =servers=${dto.wan.staticDns.join(',')} =allow-remote-requests=yes`,
          description: `ضبط خوادم DNS (${dto.wan.staticDns.join(',')})`,
        });
      }
    }

    // 5. NAT Masquerade (Inspect & Reconcile)
    if (dto.wan?.enableNat !== false) {
      const outIface = dto.wan?.mode === 'PPPOE' ? 'pppoe-out1' : wanIface;
      const existingNat = discovery?.natRules?.find(
        (r) => r?.action === 'masquerade' && r?.outInterface === outIface,
      );
      const natCmd = this.reconcileResource({
        stage: 'FIREWALL_NAT',
        resourceType: 'NAT Masquerade',
        identifier: `srcnat:${outIface}`,
        collectionReadState: readOf('natRules'),
        existingItem: existingNat,
        isMatch: (r) => !r.disabled,
        previousSummary: (r) => `out=${r.outInterface}, disabled=${Boolean(r.disabled)}`,
        desiredSummary: `chain=srcnat, out=${outIface}, action=masquerade`,
        addCommand: {
          stage: 'FIREWALL_NAT',
          command: `/ip/firewall/nat/add =chain=srcnat =out-interface=${outIface} =action=masquerade =comment=SudaFi NAT Masquerade`,
          description: `تفعيل قاعدة تحويل العناوين (Masquerade) لمنفذ الإنترنت (${outIface})`,
        },
        resourceAudits,
        reconcileConflicts,
      });
      if (natCmd) commands.push(natCmd);
    }

    // 6. IP Pool for DHCP (Inspect & Reconcile — prevents "pool with such name exists")
    const poolRange = dto.lan?.poolRange || this.generateDefaultPoolRange(gatewayIp);
    const existingPool = discovery?.pools?.find((p) => p?.name === poolName);
    // §9 — dependency discovery is gated on read state: a FAILED/NOT_READ
    // dhcpServers or hotspotServers collection can never prove "no dependent
    // references this pool". Dependencies are collected ONLY from proven-OK
    // reads, and the pool UPDATE below is withheld behind a NON-overridable
    // conflict while either dependent collection is unknown (absence of
    // dependencies is never inferred from failed discovery; allowOverwrite
    // bypasses neither this gate nor the active-subscriber protection).
    const dhcpServersDepsRead = readOf('dhcpServers');
    const hotspotServersDepsRead = readOf('hotspotServers');
    const poolDepsReadsKnown =
      dhcpServersDepsRead === 'OK' && hotspotServersDepsRead === 'OK';
    const poolDeps: string[] = [];
    if (dhcpServersDepsRead === 'OK') {
      for (const ds of discovery?.dhcpServers || []) {
        if ((ds as any)?.addressPool === poolName || (ds as any)?.['address-pool'] === poolName) {
          poolDeps.push(`DHCP:${ds.name}`);
        }
      }
    }
    if (hotspotServersDepsRead === 'OK') {
      for (const hs of discovery?.hotspotServers || []) {
        if ((hs as any)?.addressPool === poolName || (hs as any)?.['address-pool'] === poolName) {
          poolDeps.push(`Hotspot:${hs.name}`);
        }
      }
    }

    // C2 — overlap gate for a NEW pool, mirroring the smart path
    // (base-routeros.adapter): a pool proven absent may still never overlap
    // another discovered pool. The check only runs on a proven 'OK' pools
    // read (a failed/missing read is NOT evidence of "no overlap" — the
    // fail-closed read gate in reconcileResource below already withholds the
    // add for that state). Range parsing/overlap reuse ip-range.util so both
    // paths classify identically: an unparseable desired range and an
    // overlap with any other pool — including an unparseable existing range
    // — are CONFLICT + SKIP_CONFLICT with a NON-overridable conflict, and no
    // /ip/pool/add and no /ip/pool/set is planned (the other pool is never
    // deleted or modified).
    const poolsReadState = readOf('pools');
    let poolOverlapBlocked = false;
    if (!existingPool && poolsReadState === 'OK') {
      const target = parseRouterOsRangeList(poolRange);
      const overlap =
        target.invalid.length > 0
          ? null
          : findOverlappingPool(discovery?.pools || [], target.intervals, poolName);
      const overlapReason =
        target.invalid.length > 0
          ? `نطاق الـPool المطلوب (${poolRange}) غير صالح كنطاق IPv4 — تم إيقاف إنشاء النطاق (${poolName}).`
          : overlap
            ? `لا يمكن إنشاء النطاق (${poolName}: ${poolRange})${overlap.unparseable ? ' (تعذّر تحليل نطاق قائم)' : ''} لأنه يتداخل مع الـPool القائم (${overlap.name}: ${overlap.token}).`
            : undefined;
      if (overlapReason) {
        poolOverlapBlocked = true;
        resourceAudits?.push({
          stage: 'DHCP_POOL',
          resourceType: 'IP Pool',
          identifier: poolName,
          state: 'CONFLICT',
          action: 'SKIP_CONFLICT',
          reason: overlapReason,
          desiredValue: poolRange,
        });
        reconcileConflicts?.push({
          resource: `IP Pool:${poolName}`,
          existingValue: overlap
            ? `${overlap.name}: ${overlap.token}`
            : 'غير صالح (نطاق غير قابل للتحليل)',
          proposedValue: poolRange,
          details: `${overlapReason} لن يتم حذف أو تعديل أي Pool آخر تلقائياً — عالج التداخل يدوياً ثم أعد المعاينة.`,
          isOverridable: false,
        });
      }
    }
    // §9 — UPDATE gate: a mismatched existing pool may only be re-ranged when
    // BOTH dependent collections were read. Unknown dependency state + a
    // mismatched pool = non-overridable conflict: no /ip/pool/set is planned
    // (the ranges of a referenced pool are never changed on a guess). A
    // MATCHED pool needs no command and stays reusable; a proven-ABSENT pool
    // may still be ADDED (an add cannot detach or disturb any dependent — the
    // dependency protection exists for updates). `poolRangesMatch` mirrors
    // reconcileResource's isMatch below exactly.
    const poolRangesMatch = existingPool
      ? routerOsRangesEqual(String(existingPool.ranges || ''), poolRange)
      : false;
    const poolUpdateBlockedByUnknownDeps =
      existingPool !== undefined && !poolRangesMatch && !poolDepsReadsKnown;
    if (poolUpdateBlockedByUnknownDeps) {
      const currentRanges = String(existingPool?.ranges || 'غير محدد');
      const reason = `النطاق (${poolName}) موجود بنطاق مختلف (${currentRanges} ≠ ${poolRange}) ولم يمكن قراءة قوائم الخوادم المعتمدة عليه (DHCP: ${dhcpServersDepsRead}, Hotspot: ${hotspotServersDepsRead}) — لا يمكن إثبات غياب ارتباطات أو سلامة التعديل؛ تم إيقاف /ip/pool/set.`;
      resourceAudits?.push({
        stage: 'DHCP_POOL',
        resourceType: 'IP Pool',
        identifier: poolName,
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason,
        previousValue: currentRanges,
        desiredValue: poolRange,
      });
      reconcileConflicts?.push({
        resource: `IP Pool:${poolName}`,
        existingValue: currentRanges,
        proposedValue: poolRange,
        details: `${reason} لن يتم تعديل نطاق أي Pool معتمد عليه دون قراءة موثوقة للمعتمددين — أعد فحص الراوتر ثم أعد المعاينة.`,
        isOverridable: false,
      });
    } else {
      const poolCmd = poolOverlapBlocked
        ? undefined
        : this.reconcileResource({
            stage: 'DHCP_POOL',
            resourceType: 'IP Pool',
            identifier: poolName,
            collectionReadState: poolsReadState,
            existingItem: existingPool,
            // C3 — semantic equality: equivalent notations (interval vs CIDR,
            // reordered tokens) describe the same address set, so the pool is
            // reused with neither /ip/pool/add nor /ip/pool/set.
            isMatch: (p) => routerOsRangesEqual(String(p.ranges || ''), poolRange),
            previousSummary: (p) => String(p.ranges || 'غير محدد'),
            desiredSummary: poolRange,
            addCommand: {
              stage: 'DHCP_POOL',
              command: `/ip/pool/add =name=${poolName} =ranges=${poolRange} =comment=SudaFi Hotspot Pool`,
              description: `إنشاء نطاق توزيع العناوين (${poolRange})`,
            },
            setCommand: (p) => {
              const target = p.id ? `=.id=${p.id}` : `=.id=${poolName}`;
              return {
                stage: 'DHCP_POOL',
                command: `/ip/pool/set ${target} =ranges=${poolRange} =comment=SudaFi Hotspot Pool`,
                description: `تحديث نطاق توزيع العناوين (${poolName}) إلى (${poolRange})`,
              };
            },
            dependencies: poolDeps,
            hasActiveSubscribers,
            allowSafeUpdate: allowOverwrite,
            resourceAudits,
            reconcileConflicts,
          });
      if (poolCmd) commands.push(poolCmd);
    }

    // 7. DHCP Server and Network (Inspect & Reconcile)
    const leaseTime = dto.lan?.dhcpLeaseTime || '1h';
    const dnsList =
      dto.lan?.dnsServers && dto.lan.dnsServers.length > 0
        ? dto.lan.dnsServers.join(',')
        : `${cleanIp},8.8.8.8`;

    // IDENTITY IS THE NAME ONLY (mirrors the Hotspot Server gate below): the
    // old OR-match (`name === dhcpServerName || interface === bridgeName`)
    // also claimed a DIFFERENT server that merely sat on the same bridge, so
    // reconcile could silently re-bind that foreign server to our pool and
    // lease time (rule B: never change an unrelated server without proof).
    // Now:
    //   * a server carrying our name → normal reconcile (add / match / update)
    //   * a foreign server already on our bridge → explicit CONFLICT
    //     (no command is emitted and nothing is rebound).
    const sameNameDhcpServer = discovery?.dhcpServers?.find((s) => s?.name === dhcpServerName);
    const foreignDhcpServerOnIface = discovery?.dhcpServers?.find(
      (s) => s?.interface === bridgeName && s?.name !== dhcpServerName,
    );
    if (foreignDhcpServerOnIface) {
      const foreignDesc = `iface=${foreignDhcpServerOnIface.interface ?? '-'}, name=${foreignDhcpServerOnIface.name ?? '-'}, pool=${(foreignDhcpServerOnIface as any).addressPool ?? (foreignDhcpServerOnIface as any)['address-pool'] ?? '-'}, disabled=${Boolean(foreignDhcpServerOnIface.disabled)}`;
      const desiredDesc = `iface=${bridgeName}, pool=${poolName}, name=${dhcpServerName}`;
      resourceAudits?.push({
        stage: 'DHCP_SERVER',
        resourceType: 'DHCP Server',
        identifier: dhcpServerName,
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason: `توجد خادم DHCP آخر (${foreignDhcpServerOnIface.name ?? 'بدون اسم'}) على الجسر (${bridgeName}) — لن يُعاد ربطه ولا يُستبدل عشوائياً.`,
        previousValue: foreignDesc,
        desiredValue: desiredDesc,
      });
      reconcileConflicts?.push({
        resource: `DHCP Server:${dhcpServerName}`,
        existingValue: foreignDesc,
        proposedValue: desiredDesc,
        details: `الجسر (${bridgeName}) تشغله بالفعل خادم DHCP آخر (${foreignDhcpServerOnIface.name ?? 'بدون اسم'}). لن يتم تعديل خادم موجود ليخدم هذا الإعداد — اختر واجهة أخرى أو عالج الخادم الموجود يدوياً ثم أعد التزويد.`,
        // §4/§10 — a foreign DHCP server on the intended bridge is an EXPLICIT,
        // NON-OVERRIDABLE conflict: allowOverwrite may clear the block, but the
        // else-branch never runs, so no add/set/rebind is emitted and the plan
        // would report success without ever creating the requested server.
        // Non-overridable keeps that failure visible and mirrors the smart
        // path (hard resolution-issue block) and the hotspot server gate (§7).
        isOverridable: false,
      });
    } else {
      const dhcpServerCmd = this.reconcileResource({
        stage: 'DHCP_SERVER',
        resourceType: 'DHCP Server',
        identifier: dhcpServerName,
        collectionReadState: readOf('dhcpServers'),
        existingItem: sameNameDhcpServer,
        isMatch: (s) =>
          s.name === dhcpServerName &&
          s.interface === bridgeName &&
          !s.disabled &&
          (!s.addressPool || s.addressPool === poolName),
        previousSummary: (s) => `iface=${s.interface}, pool=${s.addressPool ?? '-'}, disabled=${Boolean(s.disabled)}`,
        desiredSummary: `iface=${bridgeName}, pool=${poolName}`,
        addCommand: {
          stage: 'DHCP_SERVER',
          command: `/ip/dhcp-server/add =name=${dhcpServerName} =interface=${bridgeName} =address-pool=${poolName} =lease-time=${leaseTime} =disabled=no =comment=SudaFi DHCP Server`,
          description: `إنشاء خادم توزيع العناوين DHCP على الجسر`,
        },
        setCommand: (s) => {
          const target = s.id ? `=.id=${s.id}` : `=.id=${s.name}`;
          return {
            stage: 'DHCP_SERVER',
            command: `/ip/dhcp-server/set ${target} =interface=${bridgeName} =address-pool=${poolName} =lease-time=${leaseTime} =disabled=no`,
            description: `تحديث خادم DHCP (${s.name}) ليرتبط بالجسر (${bridgeName}) والنطاق (${poolName})`,
          };
        },
        hasActiveSubscribers,
        allowSafeUpdate: allowOverwrite,
        resourceAudits,
        reconcileConflicts,
      });
      if (dhcpServerCmd) commands.push(dhcpServerCmd);
    }

    const existingDhcpNetwork = discovery?.dhcpNetworks?.find((n) => n?.address === networkBase);
    const dhcpNetCmd = this.reconcileResource({
      stage: 'DHCP_NETWORK',
      resourceType: 'DHCP Network',
      identifier: networkBase,
      collectionReadState: readOf('dhcpNetworks'),
      existingItem: existingDhcpNetwork,
      isMatch: (n) =>
        String(n.gateway || '').trim() === cleanIp &&
        (!n.dnsServer || String(n.dnsServer).trim() === dnsList),
      previousSummary: (n) => `gw=${n.gateway ?? '-'}, dns=${n.dnsServer ?? '-'}`,
      desiredSummary: `gw=${cleanIp}, dns=${dnsList}`,
      addCommand: {
        stage: 'DHCP_NETWORK',
        command: `/ip/dhcp-server/network/add =address=${networkBase} =gateway=${cleanIp} =dns-server=${dnsList} =comment=SudaFi DHCP Network`,
        description: `ضبط شبكة DHCP للبوابة (${cleanIp}) و DNS (${dnsList})`,
      },
      setCommand: (n) =>
        n.id
          ? {
              stage: 'DHCP_NETWORK',
              command: `/ip/dhcp-server/network/set =.id=${n.id} =gateway=${cleanIp} =dns-server=${dnsList}`,
              description: `تحديث شبكة DHCP (${networkBase}) للبوابة (${cleanIp}) و DNS (${dnsList})`,
            }
          : undefined,
      hasActiveSubscribers,
      allowSafeUpdate: allowOverwrite,
      resourceAudits,
      reconcileConflicts,
    });
    if (dhcpNetCmd) commands.push(dhcpNetCmd);

    // 8. DNS Allow Remote Requests — CONDITIONAL (rule B): the DNS service is
    //    only touched when discovery PROVES the desired state is missing.
    //    Already-correct ⇒ no command; unreadable current state ⇒ no command
    //    either (a change without a proven need is forbidden) — in both cases
    //    an explicit audit entry records why nothing was emitted.
    const desiredDnsServers = ['8.8.8.8', '1.1.1.1'];
    const dnsState = discovery?.dns;
    const dnsRead = Boolean(dnsState && typeof dnsState === 'object');
    const dnsAlreadyDesired =
      dnsRead &&
      dnsState!.allowRemoteRequests === true &&
      Array.isArray(dnsState!.servers) &&
      desiredDnsServers.every((want) =>
        dnsState!.servers!.some((cur) => String(cur ?? '').trim() === want),
      );
    const dnsDesiredSummary = `allow-remote-requests=yes + servers=${desiredDnsServers.join(',')}`;
    if (dnsAlreadyDesired) {
      resourceAudits?.push({
        stage: 'DNS_SERVICE',
        resourceType: 'DNS Service',
        identifier: 'ip-dns',
        state: 'MATCHED',
        action: 'USE_EXISTING',
        reason: 'إعدادات DNS على الراوتر مطابقة مسبقاً (allow-remote-requests=yes والخوادم 8.8.8.8 و1.1.1.1)؛ لم يُصدر أي أمر تغيير.',
        previousValue: `allow-remote-requests=yes + servers=${(dnsState!.servers ?? []).join(',')}`,
        desiredValue: dnsDesiredSummary,
      });
    } else if (!dnsRead) {
      resourceAudits?.push({
        stage: 'DNS_SERVICE',
        resourceType: 'DNS Service',
        identifier: 'ip-dns',
        state: 'VERIFICATION_FAILED',
        action: 'SKIP_CONFLICT',
        reason: 'تعذرت قراءة إعدادات DNS الحالية من الراوتر — لم يُصدر أمر تغيير DNS دون حاجة مثبتة (لا تعديل عشوائي).',
        desiredValue: dnsDesiredSummary,
      });
    } else {
      commands.push({
        stage: 'DNS_SERVICE',
        command: `/ip/dns/set =allow-remote-requests=yes =servers=${desiredDnsServers.join(',')}`,
        description: `السماح للراوتر بالاستجابة لطلبات DNS لخدمة صفحة الدخول (القراءة الحالية تُظهر أن الإعداد المطلوب غير مفعّل)`,
      });
    }

    // 9. Hotspot Server Profile (Inspect & Reconcile)
    const loginBy = dto.hotspot?.loginBy || 'http-chap,http-pap,mac-cookie';
    const htmlDir = dto.hotspot?.htmlDirectory || 'hotspot';
    const existingHsServerProf = discovery?.hotspotServerProfiles?.find((p) => p?.name === hsProfileName);
    const hsServerProfCmd = this.reconcileResource({
      stage: 'HOTSPOT_PROFILE',
      resourceType: 'Hotspot Server Profile',
      identifier: hsProfileName,
      collectionReadState: readOf('hotspotServerProfiles'),
      existingItem: existingHsServerProf,
      isMatch: (p) =>
        String(p.hotspotAddress || '').trim() === cleanIp &&
        String(p.dnsName || '').trim() === dnsName &&
        (!p.htmlDirectory || String(p.htmlDirectory).trim() === htmlDir),
      previousSummary: (p) => `addr=${p.hotspotAddress ?? '-'}, dns=${p.dnsName ?? '-'}`,
      desiredSummary: `addr=${cleanIp}, dns=${dnsName}`,
      addCommand: {
        stage: 'HOTSPOT_PROFILE',
        // NO `=comment=` here on purpose. The customer's RouterOS rejected
        // `unknown parameter comment` on this exact path (incident
        // 2026-12-21); commit 4f81a6b had already removed it as unsupported
        // and 72053b1 re-introduced it. Ownership for this resource is
        // proven by persisted provisioning records instead — see
        // `routeros-resource-contract.ts` (evidence: FIELD_REJECTED).
        command: `/ip/hotspot/profile/add =name=${hsProfileName} =hotspot-address=${cleanIp} =dns-name=${dnsName} =html-directory=${htmlDir} =login-by=${loginBy} =use-radius=no`,
        description: `إنشاء ملف تعريف خادم الهوتسبوت بالدومين (${dnsName})`,
      },
      setCommand: (p) => {
        const target = p.id ? `=.id=${p.id}` : `=.id=${hsProfileName}`;
        return {
          stage: 'HOTSPOT_PROFILE',
          command: `/ip/hotspot/profile/set ${target} =hotspot-address=${cleanIp} =dns-name=${dnsName} =html-directory=${htmlDir} =login-by=${loginBy}`,
          description: `تحديث ملف تعريف خادم الهوتسبوت (${hsProfileName})`,
        };
      },
      hasActiveSubscribers,
      allowSafeUpdate: allowOverwrite,
      resourceAudits,
      reconcileConflicts,
    });
    if (hsServerProfCmd) commands.push(hsServerProfCmd);

    // Hotspot User Profile (Enforce Single Device per Card & Keepalive on Default Profile)
    // CONDITIONAL (rule B): the `default` user profile is only touched when
    // discovery read it AND a readable field actually differs. The old code
    // always pushed a `set` against a guessed `.id=*0` even when nothing was
    // read — a change without a proven need (and against a possibly wrong id).
    const sharedUsersCount = security.enforceSingleDevice !== false ? 1 : 1;
    const desiredKeepalive = '2m';
    const defaultUserProfile = discovery?.hotspotUserProfiles?.find((p) => p?.name === 'default');
    const userProfilesRead = Boolean(discovery?.hotspotUserProfiles);
    if (!userProfilesRead || !defaultUserProfile) {
      resourceAudits?.push({
        stage: 'HOTSPOT_PROFILE',
        resourceType: 'Hotspot User Profile',
        identifier: 'default',
        state: userProfilesRead ? 'MISSING' : 'VERIFICATION_FAILED',
        action: 'SKIP_CONFLICT',
        reason: userProfilesRead
          ? 'لم يُقرأ بروفايل المستخدمين (default) من الراوتر — لم يُصدر أمر تعديل ضد معرّف مجهول (*0).'
          : 'تعذرت قراءة قائمة بروفايلات المستخدمين — لم يُصدر أي تغيير دون حاجة مثبتة.',
        desiredValue: `shared-users=${sharedUsersCount}, keepalive-timeout=${desiredKeepalive}`,
      });
    } else {
      const currentShared =
        defaultUserProfile.sharedUsers !== undefined ? Number(defaultUserProfile.sharedUsers) : undefined;
      const currentKeepalive =
        defaultUserProfile.keepaliveTimeout !== undefined
          ? String(defaultUserProfile.keepaliveTimeout).trim()
          : undefined;
      const sharedDiffers = currentShared !== undefined && currentShared !== sharedUsersCount;
      const keepaliveDiffers = currentKeepalive !== undefined && currentKeepalive !== desiredKeepalive;
      if (sharedDiffers || keepaliveDiffers) {
        commands.push({
          stage: 'HOTSPOT_PROFILE',
          command: `/ip/hotspot/user/profile/set =.id=${defaultUserProfile.id ?? 'default'} =shared-users=${sharedUsersCount} =keepalive-timeout=${desiredKeepalive} =status-autorefresh=1m =transparent-proxy=no =mac-cookie-timeout=1d`,
          description: 'ضبط إعدادات بروفايل المستخدمين الافتراضي لمنع تعدد الأجهزة وتثبيت الجلسة (قراءة أظهرت فرقاً فعلياً)',
        });
      } else {
        resourceAudits?.push({
          stage: 'HOTSPOT_PROFILE',
          resourceType: 'Hotspot User Profile',
          identifier: 'default',
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: 'بروفايل المستخدمين (default) مطابق للإعدادات المطلوبة (shared-users وkeepalive-timeout)؛ لم يُصدر أي تغيير.',
          previousValue: `shared-users=${currentShared ?? '-'}, keepalive-timeout=${currentKeepalive ?? '-'}`,
          desiredValue: `shared-users=${sharedUsersCount}, keepalive-timeout=${desiredKeepalive}`,
        });
      }
    }

    // Create or update the specific Hotspot User Profile (matching cards.service.ts profile name)
    // Existence check is INDEPENDENT of the template (a profile that already
    // exists is reused/updated — never re-added), and an unreadable list can
    // never prove the profile is absent.
    const userProfileRead = readOf('hotspotUserProfiles');
    const existingProfile =
      userProfileRead === 'OK'
        ? discovery?.hotspotUserProfiles?.find((p) => p?.name === hsProfileName)
        : undefined;
    const desiredRateLimit = dto.hotspot?.defaultRateLimit || '2M/5M';

    if (userProfileRead !== 'OK') {
      resourceAudits?.push({
        stage: 'HOTSPOT_PROFILE',
        resourceType: 'Hotspot User Profile',
        identifier: hsProfileName,
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason: `تعذر قراءة بروفايلات المشتركين (الحالة: ${userProfileRead}) — لا يمكن إثبات غياب البروفايل (${hsProfileName})؛ تم إيقاف الإنشاء.`,
        desiredValue: `name=${hsProfileName}, rate-limit=${desiredRateLimit}`,
      });
      reconcileConflicts?.push({
        resource: `Hotspot User Profile:${hsProfileName}`,
        existingValue: 'غير معروف (تعذّرت قراءة القائمة)',
        proposedValue: `إنشاء/تحديث بروفايل المشتركين (${hsProfileName}) بسرعة (${desiredRateLimit})`,
        details: `تعذر إثبات غياب بروفايل المشتركين (${hsProfileName}) بسبب تعذر قراءة القائمة (${userProfileRead}) — لن يتم إنشاؤه حتى تتوفر قراءة موثوقة (منع التكرار).`,
        isOverridable: false,
      });
    } else if (!existingProfile) {
      commands.push({
        stage: 'HOTSPOT_PROFILE',
        command: `/ip/hotspot/user/profile/add =name=${hsProfileName} =rate-limit=${desiredRateLimit} =shared-users=${sharedUsersCount} =keepalive-timeout=2m =status-autorefresh=1m =transparent-proxy=no =mac-cookie-timeout=1d`,
        description: `إنشاء بروفايل مستخدمي الكروت الفعلي (${hsProfileName}) وتطبيق قيود السرعة ومشاركة الأجهزة`,
      });
    } else {
      const rateLimitMatches = existingProfile.rateLimit
        ? String(existingProfile.rateLimit).trim() === desiredRateLimit.trim()
        : false;
      const sharedUsersMatches =
        existingProfile.sharedUsers !== undefined
          ? Number(existingProfile.sharedUsers) === sharedUsersCount
          : true;

      if (!rateLimitMatches || !sharedUsersMatches) {
        const profTarget = existingProfile.id ? `=.id=${existingProfile.id}` : `=.id=${hsProfileName}`;
        commands.push({
          stage: 'HOTSPOT_PROFILE',
          command: `/ip/hotspot/user/profile/set ${profTarget} =name=${hsProfileName} =rate-limit=${desiredRateLimit} =shared-users=${sharedUsersCount} =keepalive-timeout=2m =status-autorefresh=1m =transparent-proxy=no =mac-cookie-timeout=1d`,
          description: `تحديث بروفايل مستخدمي الكروت الموجود (${hsProfileName}) لتطبيق السرعة المطلوبة (${desiredRateLimit}) ومشاركة الأجهزة`,
        });
      }
    }

    // 10. Hotspot Server (Inspect & Reconcile)
    // IDENTITY IS THE NAME ONLY. The old OR-match (`name === hsServerName ||
    // interface === bridgeName`) also claimed a DIFFERENT server that merely
    // sat on the same interface, so reconcile could silently re-bind that
    // foreign server to this pool/profile (rule B forbids changing an
    // unrelated server without proof). Now:
    //   * a server carrying our name → normal reconcile (add / match / update)
    //   * a foreign server already on our interface → explicit CONFLICT
    //     (no command is emitted and nothing is rebound).
    const sameNameHsServer = discovery?.hotspotServers?.find((s) => s?.name === hsServerName);
    const foreignHsServerOnIface = discovery?.hotspotServers?.find(
      (s) => s?.interface === bridgeName && s?.name !== hsServerName,
    );
    if (foreignHsServerOnIface) {
      const foreignDesc = `iface=${foreignHsServerOnIface.interface ?? '-'}, name=${foreignHsServerOnIface.name ?? '-'}, prof=${foreignHsServerOnIface.profile ?? '-'}, disabled=${Boolean(foreignHsServerOnIface.disabled)}`;
      const desiredDesc = `iface=${bridgeName}, pool=${poolName}, prof=${hsProfileName}, name=${hsServerName}`;
      resourceAudits?.push({
        stage: 'HOTSPOT_SERVER',
        resourceType: 'Hotspot Server',
        identifier: hsServerName,
        state: 'CONFLICT',
        action: 'SKIP_CONFLICT',
        reason: `توجد خدمة هوتسبوت أخرى (${foreignHsServerOnIface.name ?? 'بدون اسم'}) على الواجهة (${bridgeName}) — لن يُعاد ربطها ولا يُستبدل عشوائياً.`,
        previousValue: foreignDesc,
        desiredValue: desiredDesc,
      });
      reconcileConflicts?.push({
        resource: `Hotspot Server:${hsServerName}`,
        existingValue: foreignDesc,
        proposedValue: desiredDesc,
        details: `الواجهة (${bridgeName}) تشغلها بالفعل خدمة هوتسبوت أخرى (${foreignHsServerOnIface.name ?? 'بدون اسم'}). لن يتم تعديل خادم موجود ليخدم هذا الإعداد — اختر واجهة أخرى أو عالج الخادم الموجود يدوياً ثم أعد التزويد.`,
        // §7 — a foreign server on the intended interface is an EXPLICIT,
        // NON-OVERRIDABLE conflict (never a repurposable one): allowOverwrite
        // must not turn "a different server runs here" into a silent pass
        // that skips creating the requested server while the plan reports
        // success. Mirrors the smart path, where the same situation is a hard
        // resolution-issue block with no override surface (§10 consistency).
        isOverridable: false,
      });
    } else {
      const hsServerCmd = this.reconcileResource({
        stage: 'HOTSPOT_SERVER',
        resourceType: 'Hotspot Server',
        identifier: hsServerName,
        collectionReadState: readOf('hotspotServers'),
        existingItem: sameNameHsServer,
        isMatch: (s) =>
          s.name === hsServerName &&
          s.interface === bridgeName &&
          !s.disabled &&
          (!s.profile || s.profile === hsProfileName),
        previousSummary: (s) => `iface=${s.interface}, prof=${s.profile ?? '-'}, disabled=${Boolean(s.disabled)}`,
        desiredSummary: `iface=${bridgeName}, pool=${poolName}, prof=${hsProfileName}`,
        addCommand: {
          stage: 'HOTSPOT_SERVER',
          // NO `=comment=`: /ip/hotspot/add is registered UNSUPPORTED for
          // ownership comments in `routeros-resource-contract.ts`
          // (evidence: commit-4f81a6b removed it as "unsupported hotspot
          // comments"). Decided for THIS resource on its own evidence, not
          // by copying the Hotspot Profile fix — see the contract entry.
          command: `/ip/hotspot/add =name=${hsServerName} =interface=${bridgeName} =address-pool=${poolName} =profile=${hsProfileName} =disabled=no`,
          description: `إنشاء خادم الهوتسبوت الرئيسي وتفعيله على (${bridgeName})`,
        },
        setCommand: (s) => {
          const target = s.id ? `=.id=${s.id}` : `=.id=${s.name}`;
          return {
            stage: 'HOTSPOT_SERVER',
            command: `/ip/hotspot/set ${target} =interface=${bridgeName} =address-pool=${poolName} =profile=${hsProfileName} =disabled=no`,
            description: `تحديث خادم الهوتسبوت (${s.name}) ليرتبط بالجسر (${bridgeName})`,
          };
        },
        hasActiveSubscribers,
        allowSafeUpdate: allowOverwrite,
        resourceAudits,
        reconcileConflicts,
      });
      if (hsServerCmd) commands.push(hsServerCmd);
    }

    // 11. Walled Garden Rules for SudaFi Platform and Gateway — CONDITIONAL
    //     (rule B): a rule is added ONLY when discovery proves it is missing.
    //     The old code pushed both `add` commands unconditionally, re-creating
    //     entries that already existed on every provisioning run. If the lists
    //     could not be read, nothing is emitted (no change without a proven
    //     need) and an audit entry records why.
    const wgIpEntries = discovery?.walledGarden?.ip;
    const wgHostEntries = discovery?.walledGarden?.host;
    if (!wgIpEntries || !wgHostEntries) {
      resourceAudits?.push({
        stage: 'WALLED_GARDEN',
        resourceType: 'Walled Garden',
        identifier: 'hotspot-access-rules',
        state: 'VERIFICATION_FAILED',
        action: 'SKIP_CONFLICT',
        reason: 'تعذرت قراءة قواعد Walled Garden من الراوتر — لم يُصدر أي أمر إضافة دون إثبات أن القاعدة مفقودة (منع التكرار).',
        desiredValue: `dst-address=${cleanIp} + dst-host=*sudafi*`,
      });
    } else {
      const gatewayRuleExists = wgIpEntries.some(
        (e) =>
          String(e?.dstAddress ?? '').trim() === cleanIp &&
          String(e?.action ?? 'accept').trim() !== 'block',
      );
      if (gatewayRuleExists) {
        resourceAudits?.push({
          stage: 'WALLED_GARDEN',
          resourceType: 'Walled Garden IP',
          identifier: cleanIp,
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: `قاعدة السماح لبوابة الهوتسبوت (${cleanIp}) موجودة مسبقاً؛ لن تُعاد إضافتها.`,
          desiredValue: `dst-address=${cleanIp} =action=accept`,
        });
      } else {
        commands.push({
          stage: 'WALLED_GARDEN',
          command: `/ip/hotspot/walled-garden/ip/add =dst-address=${cleanIp} =action=accept =comment=Allow Hotspot Gateway`,
          description: `السماح بالوصول لبوابة الهوتسبوت بدون مصادقة مسبقة (القراءة أثبتت غياب القاعدة)`,
        });
      }

      const sudafiRuleExists = wgHostEntries.some((e) =>
        String(e?.dstHost ?? '').toLowerCase().includes('sudafi'),
      );
      if (sudafiRuleExists) {
        resourceAudits?.push({
          stage: 'WALLED_GARDEN',
          resourceType: 'Walled Garden Host',
          identifier: '*sudafi*',
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: 'قاعدة السماح بمنصة SudaFi موجودة مسبقاً؛ لن تُعاد إضافتها.',
          desiredValue: 'dst-host=*sudafi* =action=allow',
        });
      } else {
        commands.push({
          stage: 'WALLED_GARDEN',
          command: `/ip/hotspot/walled-garden/add =dst-host=*sudafi* =action=allow =comment=Allow SudaFi Platform`,
          description: `السماح بالوصول لسحابة SudaFi بدون حجب (القراءة أثبتت غياب القاعدة)`,
        });
      }
    }

    // 12. Security Policies (Anti-Tethering TTL Lock, Management Protection, DNS Redirection, WAN Security)
    // Existence checks are INDEPENDENT of the template: an existing rule is
    // always reused (never re-added — no rule accumulation), a rule that
    // discovery proves missing is added, and an unreadable list changes
    // nothing (rule B: no change without a proven need; recorded as audit).
    if (security.antiTethering !== false) {
      const mangleRead = readOf('mangleRules');
      const mangleExists = discovery?.mangleRules?.some(
        // Identity is the COMMENT ONLY — identical to the smart path
        // (base-routeros.adapter). The old `|| chain+action` fallback counted
        // ANY unrelated change-ttl rule as ours, so our rule was never added
        // while the audit falsely reported MATCHED (§6: stable identity, no
        // silent adoption of unrelated rules).
        (r) => r?.comment === 'SudaFi_Anti_Tethering_TTL',
      );
      if (mangleRead !== 'OK') {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'Mangle Rule',
          identifier: 'SudaFi_Anti_Tethering_TTL',
          state: 'VERIFICATION_FAILED',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قواعد Mangle (الحالة: ${mangleRead}) — لم يُخطط إضافة قاعدة منع التثبيت TTL دون إثبات غيابها (منع التكرار).`,
        });
      } else if (!mangleExists) {
        commands.push({
          stage: 'SECURITY_POLICIES',
          command: `/ip/firewall/mangle/add =chain=postrouting =out-interface=${bridgeName} =action=change-ttl =new-ttl=set:1 =comment=SudaFi_Anti_Tethering_TTL`,
          description: 'تثبيت قيمة TTL=1 على الحزم المتجهة للمشتركين لمنع بث الهوتسبوت ومشاركة USB/Bluetooth',
        });
      } else {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'Mangle Rule',
          identifier: 'SudaFi_Anti_Tethering_TTL',
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: 'قاعدة منع التثبيت (TTL) موجودة مسبقاً على الراوتر — لن تُعاد إضافتها.',
        });
      }
    }

    if (security.protectManagementAccess !== false) {
      const filterRead = readOf('filterRules');
      const filterExists = discovery?.filterRules?.some(
        // Comment-only identity (mirrors the smart path): an unrelated
        // input/drop rule is NOT our admin-port protection (§6).
        (r) => r?.comment === 'SudaFi_Drop_Subscriber_Admin_Ports',
      );
      if (filterRead !== 'OK') {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'Filter Rule',
          identifier: 'SudaFi_Drop_Subscriber_Admin_Ports',
          state: 'VERIFICATION_FAILED',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قواعد Firewall Filter (الحالة: ${filterRead}) — لم يُخطط إضافة قاعدة حجب منافذ الإدارة دون إثبات غيابها (منع التكرار).`,
        });
      } else if (!filterExists) {
        commands.push({
          stage: 'SECURITY_POLICIES',
          command: `/ip/firewall/filter/add =chain=input =in-interface=${bridgeName} =protocol=tcp =dst-port=22,23,8291,8728,8729 =action=drop =comment=SudaFi_Drop_Subscriber_Admin_Ports`,
          description: 'حجب منافذ إدارة الراوتر (WinBox, SSH, Telnet, API) عن شبكة المشتركين',
        });
      } else {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'Filter Rule',
          identifier: 'SudaFi_Drop_Subscriber_Admin_Ports',
          state: 'MATCHED',
          action: 'USE_EXISTING',
          reason: 'قاعدة حجب منافذ الإدارة للمشتركين موجودة مسبقاً — لن تُعاد إضافتها.',
        });
      }
    }

    // Optional WAN Admin Protection: accepts established/related before applying drop
    if ((security as any).protectWanAccess) {
      const wanFilterRead = readOf('filterRules');
      if (wanFilterRead !== 'OK') {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'Filter Rule',
          identifier: 'SudaFi_Accept_Established_Related / SudaFi_Drop_WAN_Admin_Ports',
          state: 'VERIFICATION_FAILED',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قواعد Firewall Filter (الحالة: ${wanFilterRead}) — لم تُخطط قواعد حماية WAN دون إثبات غيابها (منع التكرار).`,
        });
      } else {
        const acceptEstExists = discovery?.filterRules?.some(
          // Comment-only identity (mirrors the smart path) — an unrelated
          // input/accept rule is not our established/related allowance (§6).
          (r) => r?.comment === 'SudaFi_Accept_Established_Related',
        );
        if (!acceptEstExists) {
          const placeBeforeArg =
            discovery?.filterRules && discovery.filterRules.length > 0 && discovery.filterRules[0]?.id
              ? ` =place-before=${discovery.filterRules[0].id}`
              : '';
          commands.push({
            stage: 'SECURITY_POLICIES',
            command: `/ip/firewall/filter/add =chain=input =connection-state=established,related =action=accept${placeBeforeArg} =comment=SudaFi_Accept_Established_Related`,
            description: 'السماح للاتصالات القائمة والمترابطة في أعلى قائمة القواعد قبل حظر منافذ الإدارة عن بطاقة الإنترنت (WAN)',
          });
        }

        const wanDropExists = discovery?.filterRules?.some(
          // Comment-only identity (mirrors the smart path): even an
          // input/drop on the WAN interface without our comment is an
          // unrelated rule, not our admin-port block (§6).
          (r) => r?.comment === 'SudaFi_Drop_WAN_Admin_Ports',
        );
        if (!wanDropExists) {
          commands.push({
            stage: 'SECURITY_POLICIES',
            command: `/ip/firewall/filter/add =chain=input =in-interface=${dto.wan?.interface} =protocol=tcp =dst-port=22,23,8291,8728,8729 =action=drop =comment=SudaFi_Drop_WAN_Admin_Ports`,
            description: `حجب منافذ إدارة الراوتر عن بطاقة الإنترنت (${dto.wan?.interface})`,
          });
        }
      }
    }

    if (security.forceRouterDns !== false) {
      const dnsNatRead = readOf('natRules');
      if (dnsNatRead !== 'OK') {
        resourceAudits?.push({
          stage: 'SECURITY_POLICIES',
          resourceType: 'NAT Rule',
          identifier: 'SudaFi_Force_DNS_UDP/TCP',
          state: 'VERIFICATION_FAILED',
          action: 'SKIP_CONFLICT',
          reason: `تعذر قراءة قواعد NAT (الحالة: ${dnsNatRead}) — لم تُخطط قواعد إعادة توجيه DNS دون إثبات غيابها (منع التكرار).`,
        });
      } else {
        const dnsUdpExists = discovery?.natRules?.some((r) => r?.comment === 'SudaFi_Force_DNS_UDP');
        if (!dnsUdpExists) {
          commands.push({
            stage: 'SECURITY_POLICIES',
            command: `/ip/firewall/nat/add =chain=dstnat =in-interface=${bridgeName} =protocol=udp =dst-port=53 =action=redirect =comment=SudaFi_Force_DNS_UDP`,
            description: 'إعادة توجيه استعلامات DNS (UDP 53) إلى الراوتر لضمان عمل صفحة الدخول',
          });
        }
        const dnsTcpExists = discovery?.natRules?.some((r) => r?.comment === 'SudaFi_Force_DNS_TCP');
        if (!dnsTcpExists) {
          commands.push({
            stage: 'SECURITY_POLICIES',
            command: `/ip/firewall/nat/add =chain=dstnat =in-interface=${bridgeName} =protocol=tcp =dst-port=53 =action=redirect =comment=SudaFi_Force_DNS_TCP`,
            description: 'إعادة توجيه استعلامات DNS (TCP 53) إلى الراوتر لمنع الالتفاف',
          });
        }
      }
    }

    // Absolute safeguard: a provisioning preview on any router must never
    // return 0 commands — but the placeholder must NOT be a blind mutation
    // either (rule B: no DNS / user-profile / firewall change without a
    // proven need). Every safeguard entry is therefore emitted only when its
    // current state was READ and differs; when everything is proven to match
    // (or nothing could be read), a READ-ONLY verification command is returned
    // instead, so the preview stays non-empty and honest.
    if (commands.length === 0) {
      const discoveryRead = Boolean(discovery);
      const hsProfileItem = discovery?.hotspotServerProfiles?.find((p) => p?.name === hsProfileName);
      const hsProfileNeedsSync =
        discoveryRead &&
        (!hsProfileItem ||
          String(hsProfileItem.hotspotAddress ?? '').trim() !== cleanIp ||
          String(hsProfileItem.dnsName ?? '').trim() !== dnsName);
      const dnsNeedsSync = discoveryRead && dnsRead && !dnsAlreadyDesired;
      const mangleRead = readOf('mangleRules');
      const mangleAlreadyThere =
        mangleRead === 'OK' &&
        Array.isArray(discovery?.mangleRules) &&
        discovery!.mangleRules!.some(
          // Same comment-only identity as the main mangle gate above (§6).
          (r) => r?.comment === 'SudaFi_Anti_Tethering_TTL',
        );
      const mangleNeedsAdd =
        discoveryRead && security.antiTethering !== false && mangleRead === 'OK' && !mangleAlreadyThere;

      if (hsProfileNeedsSync) {
        commands.push({
          stage: 'HOTSPOT_PROFILE',
          command: `/ip/hotspot/profile/set =name=${hsProfileName} =hotspot-address=${cleanIp} =dns-name=${dnsName}`,
          description: `مزامنة وتأكيد ملف تعريف خادم الهوتسبوت (${hsProfileName})`,
        });
      }
      if (dnsNeedsSync) {
        commands.push({
          stage: 'DNS_SERVICE',
          command: `/ip/dns/set =allow-remote-requests=yes =servers=${desiredDnsServers.join(',')}`,
          description: 'مزامنة وتأكيد خدمة DNS للراوتر وصفحة الدخول',
        });
      }
      if (mangleNeedsAdd) {
        commands.push({
          stage: 'SECURITY_POLICIES',
          command: `/ip/firewall/mangle/add =chain=postrouting =out-interface=${bridgeName} =action=change-ttl =new-ttl=set:1 =comment=SudaFi_Anti_Tethering_TTL`,
          description: 'تأكيد تفعيل سياسة منع مشاركة الإنترنت (Anti-Tethering)',
        });
      }
      if (commands.length === 0) {
        commands.push({
          stage: 'HOTSPOT_PROFILE',
          command: `/ip/hotspot/profile/print`,
          description: discoveryRead
            ? 'معاينة فقط: كل الإعدادات المطلوبة موجودة مسبقاً على الراوتر — لا تغييرات مطلوبة (لم يُصدر أي أمر تعديل).'
            : 'معاينة فقط: لا توجد قراءة لحالة الراوتر — لم يُصدر أي أمر تعديل دون حاجة مثبتة.',
        });
      }
    }

    return this.enforceRouterosParamContract(commands, resourceAudits);
  }

  /**
   * SINGLE ENFORCEMENT POINT for RouterOS parameter compatibility.
   *
   * Every command this planner produces passes the shared resource contract
   * (`packages/shared-types/src/routeros-resource-contract.ts`) before it can
   * reach a transport. Application ownership metadata that a resource is
   * proven to reject is removed here AND reported as a structured audit entry
   * — never silently, never silently converted into "supported".
   *
   * Business configuration is NEVER touched by this pass: only `comment`
   * (application metadata) can be removed. A missing required business
   * parameter is surfaced as a structured audit + warning so the contract
   * tests can fail on it instead of the router discovering it.
   */
  private enforceRouterosParamContract(
    commands: GeneratedCommandItem[],
    resourceAudits?: PlannedResourceAudit[],
  ): GeneratedCommandItem[] {
    return commands.map((cmd) => {
      const lint = lintRouterosCliCommand(cmd.command);
      if (!lint.changed && lint.missingRequiredParams.length === 0) return cmd;

      for (const violation of lint.removedOwnershipMarkers) {
        resourceAudits?.push({
          stage: cmd.stage,
          resourceType: contractFor(violation.path).resource,
          identifier: violation.path,
          state: 'CONFLICT',
          action: 'SKIP_CONFLICT',
          reason: violation.reason,
          previousValue: `=${violation.param}=${violation.value}`,
          desiredValue: 'لم يُرسل — إثبات الملكية يُؤخذ من سجلات التزويد المحفوظة لهذا الجهاز والمستأجر.',
        });
      }

      if (lint.missingRequiredParams.length > 0) {
        const reason =
          `أمر مولَّد لـ ${cmd.stage} على ${lint.path} يفتقد معاملات إلزامية للإنشاء: ` +
          `${lint.missingRequiredParams.join(', ')} — أُبقي الأمر كما هو (لا يُحذف أي معامل إلزامي صامتاً) ` +
          'وأُبلِغ عنه هنا حتى يُصحَّح التخطيط قبل اعتباره مكتملاً.';
        this.logger.warn(`[RouterOS Param Contract] ${reason}`);
        resourceAudits?.push({
          stage: cmd.stage,
          resourceType: contractFor(lint.path).resource,
          identifier: lint.path,
          state: 'VERIFICATION_FAILED',
          action: 'SKIP_CONFLICT',
          reason,
          desiredValue: lint.missingRequiredParams.join(', '),
        });
      }

      if (!lint.changed) return cmd;
      return { ...cmd, command: lint.cli };
    });
  }

  /**
   * Persists ALTERNATIVE ownership provenance for the Hotspot resources this
   * run created — the replacement for the RouterOS `comment` marker that
   * `/ip/hotspot/profile/add` and `/ip/hotspot/add` provably reject
   * (incident 2026-12-21 / commit 4f81a6b).
   *
   * A resource name is recorded ONLY when ALL of the following hold for THAT
   * resource:
   *   1. THIS run actually SENT an `/add` for its exact resource path AND that
   *      command declares the exact `=name=` being recorded — proven by a
   *      stage at status COMMAND_ACCEPTED, the only status either executor
   *      emits immediately after RouterOS accepted the send (API advanced
   *      path: post-`runRawCommand`; LOCAL path: post-sendCommand / HTTP 2xx).
   *      Adoption and update stages keep the PLANNED `/add` under
   *      SKIPPED_VERIFIED / VERIFIED (or action MATCHED_EXISTING / UPDATED)
   *      and NEVER qualify; a planned-but-unsent `/add` (COMMAND_SENT) does
   *      not qualify either, and
   *   2. the post-execution read-back check for it is `VERIFIED`.
   *
   * Anything less writes nothing for that resource, so a partial execution, a
   * failed send, an adopted pre-existing row or a missing check can never
   * manufacture ownership evidence (no retro-marking — D1 review 2026-12-22).
   * The record lands in `provisioning_configurations.hotspotConfig` under the
   * explicit keys `serverName` / `serverProfileName` / `userProfileName` with
   * `configName = OWNERSHIP_PROVENANCE_CONFIG_NAME` — exactly the keys and
   * marker `HotspotOwnershipService` admits for the SAME tenant + device
   * (class APP_CONFIGURED / HIGH).
   */
  private async persistOwnershipProvenance(params: {
    tenantId: string;
    deviceId: string;
    userId?: string;
    dto: ProvisionApplyDto;
    executedStages: ExecutedStageLog[];
    verification: ProvisioningVerificationResult;
  }): Promise<void> {
    try {
      const { tenantId, deviceId, userId, dto, executedStages, verification } = params;

      const checkState = new Map<string, string>();
      for (const check of verification?.checks ?? []) {
        if (check?.key) checkState.set(check.key, check.state);
      }

      // Stages that ADOPTED or UPDATED a pre-existing row keep the PLANNED
      // `/add` as their `command`; this action shape is one of the signals
      // that separates them from a real creation (D1 review 2026-12-22).
      const NON_CREATION_ACTIONS: ReadonlySet<string> = new Set([
        'MATCHED_EXISTING',
        'UPDATED',
        'CONFLICT_BLOCKED',
        'SKIPPED',
        'FAILED',
      ]);

      /** The exact `=name=` value an `/add` command declares ('' when absent). */
      const declaredName = (cmd: string): string => {
        const m = /(?:^|\s)=name=(.*?)(?=\s=|$)/.exec(cmd);
        return m ? m[1].trim() : '';
      };

      const createdAndVerified = (
        addPath: string,
        resourceName: string,
        checkKey: string,
      ): boolean => {
        const createdByThisRun = executedStages.some((stage) => {
          const cmd = (stage.command ?? '').trim();
          if (!cmd.startsWith(addPath)) return false;
          // RESOURCE + NAME binding: the accepted `/add` must declare exactly
          // the name being recorded — creating another name proves nothing
          // about this one.
          if (declaredName(cmd) !== resourceName) return false;
          if (stage.action && NON_CREATION_ACTIONS.has(stage.action)) return false;
          // COMMAND_ACCEPTED is the ONLY status either executor emits for a
          // command it actually sent and RouterOS accepted:
          //   API advanced path — pushed immediately after `runRawCommand`
          //   resolves (the single producer of this status in this service);
          //   LOCAL path (Flutter) — pushed after sendCommand / HTTP 2xx.
          // Planned-only (COMMAND_SENT), adoption (SKIPPED_VERIFIED), update
          // (VERIFIED), failure (FAILED/UNKNOWN) and legacy (SUCCESS) never
          // qualify: an `/add` merely present in the plan is not execution
          // proof, and a generic VERIFIED is not creation proof.
          return stage.status === PROVISION_STATUS.commandAccepted;
        });
        if (!createdByThisRun) return false;
        return checkState.get(checkKey) === 'VERIFIED';
      };

      const serverProfileName =
        dto.hotspot?.profileName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_PROFILE_NAME;
      const serverName = dto.hotspot?.serverName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_SERVER_NAME;

      // Start from the requested hotspot configuration, then re-introduce the
      // three provenance keys ONLY where creation was proven above — the
      // requested `serverName` on its own is an intention, never evidence.
      const hotspotConfig: Record<string, unknown> = { ...(dto.hotspot ?? {}) };
      delete hotspotConfig.serverName;
      delete hotspotConfig.serverProfileName;
      delete hotspotConfig.userProfileName;

      if (
        createdAndVerified(
          '/ip/hotspot/profile/add',
          serverProfileName,
          `HOTSPOT_SERVER_PROFILE:${serverProfileName}`,
        )
      ) {
        hotspotConfig.serverProfileName = serverProfileName;
      }
      if (
        createdAndVerified(
          '/ip/hotspot/user/profile/add',
          serverProfileName,
          `HOTSPOT_USER_PROFILE:${serverProfileName}`,
        )
      ) {
        hotspotConfig.userProfileName = serverProfileName;
      }
      if (createdAndVerified('/ip/hotspot/add', serverName, `HOTSPOT_SERVER:${serverName}`)) {
        hotspotConfig.serverName = serverName;
      }

      const provenKeys = ['serverName', 'serverProfileName', 'userProfileName'].filter((k) =>
        Object.prototype.hasOwnProperty.call(hotspotConfig, k),
      );
      if (provenKeys.length === 0) {
        this.logger.debug(
          `[Ownership Provenance] no Hotspot resource was created AND verified in this run — no ownership record written for device ${deviceId}.`,
        );
        return;
      }

      await this.prisma.provisioningConfiguration.create({
        data: {
          tenantId,
          deviceId,
          createdById: userId ?? null,
          configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
          wanConfig: (dto.wan ?? {}) as object,
          lanConfig: (dto.lan ?? {}) as object,
          hotspotConfig: hotspotConfig as object,
          systemConfig: {},
          securityConfig: {},
          schedulerConfig: {},
        },
      });

      this.logger.log(
        `[Ownership Provenance] recorded alternative provenance for device ${deviceId}: ${provenKeys.join(', ')}`,
      );
    } catch (err) {
      // Best-effort: failing to RECORD evidence must never fail the provisioning
      // run itself. The consequence is conservative — the resource stays
      // UNKNOWN and the portal demands a manual selection instead of guessing.
      this.logger.warn(
        `[Ownership Provenance] failed to persist for device ${params.deviceId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private sanitizeCommandForDisplay(cmd: string): string {
    return cmd
      .replace(/=password=[^ ]+/gi, '=password=********')
      .replace(/=secret=[^ ]+/gi, '=secret=********');
  }

  private buildPlannedSteps(dto: ProvisionPreviewDto): PlannedProvisioningStep[] {
    const steps: PlannedProvisioningStep[] = [];
    const bridgeName = dto.lan?.bridgeName || 'bridge-hotspot';
    const memberPortsStr = Array.isArray(dto.lan?.memberInterfaces)
      ? dto.lan.memberInterfaces.join(', ')
      : 'ether2-ether5';

    steps.push({
      id: 'step-1',
      stage: 'BRIDGE',
      title: 'إنشاء جسر شبكة المشتركين',
      description: `إنشاء الجسر (${bridgeName}) وتعيين البوابة وضم المنافذ [${memberPortsStr}] إليه.`,
    });

    steps.push({
      id: 'step-2',
      stage: 'WAN',
      title: `إعداد بطاقة الإنترنت (${dto.wan?.mode || 'DHCP'})`,
      description: `ربط المنفذ ${dto.wan?.interface || 'ether1'} بالإنترنت وتفعيل محول العناوين (Masquerade).`,
    });

    steps.push({
      id: 'step-3',
      stage: 'LAN_DHCP',
      title: 'إعداد توزيع العناوين التلقائي (DHCP)',
      description: `تعيين البوابة ${dto.lan?.gatewayIp || '10.5.50.1/24'} وإنشاء نطاق العناوين وخادم الـ DHCP.`,
    });

    steps.push({
      id: 'step-4',
      stage: 'HOTSPOT',
      title: 'برمجة وتشغيل خادم الهوتسبوت',
      description: `إنشاء خادم الهوتسبوت (${dto.hotspot?.serverName || ADVANCED_RESOURCE_DEFAULTS.HOTSPOT_SERVER_NAME}) مع دومين الدخول (${dto.hotspot?.dnsName || 'login.sudafi.net'}).`,
    });

    steps.push({
      id: 'step-5',
      stage: 'SECURITY',
      title: 'سياسات الحماية والحد من مشاركة الإنترنت',
      description: 'تطبيق تثبيت TTL=1 لمنع بث الهوتسبوت، وعزل المنافذ (Horizon)، وحماية منافذ الإدارة، وتوجيه DNS.',
    });

    steps.push({
      id: 'step-6',
      stage: 'VERIFICATION',
      title: 'فحص الاتصال والتشخيص النهائي',
      description: 'فحص استجابة الراوتر، وحالة بوابة الإنترنت، والتحقق من جاهزية الهوتسبوت وسياسات الأمان.',
    });

    return steps;
  }

  private buildSecurityPoliciesReport(
    dto: ProvisionPreviewDto,
    _isV7: boolean,
    discovery: RouterDiscoverySnapshot,
  ): SecurityPolicyReportItem[] {
    const policies = dto.securityPolicies || {};
    const reports: SecurityPolicyReportItem[] = [];

    // 1. Anti-Tethering (TTL Lock)
    const hasTetheringRule = discovery?.mangleRules?.some(
      (r) => r?.comment === 'SudaFi_Anti_Tethering_TTL' || (r?.chain === 'postrouting' && r?.action === 'change-ttl'),
    );
    const antiTetheringEnabled = policies.antiTethering !== false;
    reports.push({
      id: 'ANTI_TETHERING',
      name: 'الحد من مشاركة الاتصال وتمريره (Anti-Tethering / TTL Lock)',
      category: 'SHARING_PREVENTION',
      status: hasTetheringRule
        ? 'ACTIVE_ON_ROUTER'
        : antiTetheringEnabled
          ? 'PROPOSED'
          : 'DISABLED',
      isSupported: true,
      description:
        'تثبيت قيمة TTL=1 على الحزم المتجهة للمشتركين لمنع بث الهوتسبوت أو مشاركة الاتصال عبر USB أو Bluetooth.',
      realisticEffect:
        'يمنع بث الإنترنت عبر نقطة اتصال الهواتف (Mobile Hotspot) ومشاركة USB/Bluetooth لمعظم الهواتف العادية (غير المروتة)، حيث يسقط الهاتف الحزم عند محاولة إعادة توجيهها للأجهزة المتصلة به.',
      knownLimitations:
        'لا يمنع الأجهزة المروتة (Rooted Android) أو الحواسيب التي تتلاعب بقيم TTL محلياً، ولا يمنع تطبيقات البروكسي المحلية (Local Proxy Apps) إلا بدمجها مع عزل المنافذ (Client Isolation).',
    });

    // 2. Client Isolation (Bridge Horizon)
    const bridgeName = dto.lan?.bridgeName || 'bridge-hotspot';
    const hasClientIsolation = discovery?.bridgePorts?.some(
      (p) => p?.bridge === bridgeName && Number(p?.horizon) === 1,
    );
    const clientIsolationEnabled = policies.clientIsolation !== false;
    reports.push({
      id: 'CLIENT_ISOLATION',
      name: 'عزل أجهزة المشتركين ومنع المشاركة المباشرة (Client Port Isolation)',
      category: 'SHARING_PREVENTION',
      status: hasClientIsolation
        ? 'ACTIVE_ON_ROUTER'
        : clientIsolationEnabled
          ? 'PROPOSED'
          : 'DISABLED',
      isSupported: true,
      description:
        'تفعيل عزل الطبقة الثانية (Horizon=1) على منافذ جسر المشتركين لمنع الاتصال المباشر بين الأجهزة.',
      realisticEffect:
        'يمنع تبادل البيانات المباشر وتطبيقات البروكسي المحلية (مثل CCProxy / Every Proxy) وهجمات انتحال العناوين (ARP Spoofing) بين المشتركين على نفس الجسر.',
      knownLimitations:
        'يطبق على المنافذ الفيزيائية للجسر في الراوتر؛ وفي حال وجود أكسس بوينت خارجي (Access Point) يجب تفعيل ميزة Client Isolation أو منع Forwarding داخله أيضاً.',
    });

    // 3. Management Protection
    const hasMgmtDropRule = discovery?.filterRules?.some(
      (r) => r?.comment === 'SudaFi_Drop_Subscriber_Admin_Ports' || (r?.chain === 'input' && r?.action === 'drop'),
    );
    const protectMgmtEnabled = policies.protectManagementAccess !== false;
    reports.push({
      id: 'PROTECT_MANAGEMENT',
      name: 'حماية منافذ الإدارة وخدمات الراوتر (Management Protection)',
      category: 'ACCESS_CONTROL',
      status: hasMgmtDropRule
        ? 'ACTIVE_ON_ROUTER'
        : protectMgmtEnabled
          ? 'PROPOSED'
          : 'DISABLED',
      isSupported: true,
      description:
        'حظر وصول المشتركين إلى منافذ لوحة تحكم الراوتر (SSH 22, Telnet 23, WinBox 8291, API 8728/8729).',
      realisticEffect:
        'يمنع أي محاولة وصول غير مصرح بها لخدمات إدارة الراوتر من هواتف المشتركين، مع الإبقاء على منفذي صفحة الدخول (80/443).',
      knownLimitations:
        'يحمي الراوتر من منافذ الهوتسبوت فقط، ولا يحل محل تعيين كلمات مرور قوية لجميع المستخدمين.',
    });

    // 4. Force Router DNS
    const hasDnsRedirect = discovery?.natRules?.some(
      (r) => r?.comment === 'SudaFi_Force_DNS_UDP' || r?.comment === 'SudaFi_Force_DNS_TCP',
    );
    const forceDnsEnabled = policies.forceRouterDns !== false;
    reports.push({
      id: 'FORCE_ROUTER_DNS',
      name: 'منع التلاعب بـ DNS وإلزام كاش الراوتر (DNS Hijacking Prevention)',
      category: 'ACCESS_CONTROL',
      status: hasDnsRedirect
        ? 'ACTIVE_ON_ROUTER'
        : forceDnsEnabled
          ? 'PROPOSED'
          : 'DISABLED',
      isSupported: true,
      description:
        'إعادة توجيه كافة استعلامات DNS (منفذ 53) لكاش الراوتر لضمان عمل صفحة تسجيل الدخول ومنع الالتفاف.',
      realisticEffect:
        'يجبر الأجهزة التي تستخدم خوادم DNS مخصصة (مثل 8.8.8.8) على الرجوع لصفحة الهوتسبوت للتحقق من المصادقة.',
      knownLimitations:
        'لا يمنع بروتوكولات DNS المشفرة مسبقاً (DoH / DoT على منافذ 443 و 853) إذا كان للمستخدم وصول إنترنت نشط.',
    });

    // 5. Enforce Single Device
    const singleDeviceEnabled = policies.enforceSingleDevice !== false;
    reports.push({
      id: 'SINGLE_DEVICE_PER_CARD',
      name: 'قصر الكرت على جهاز واحد ومصادقة MAC (Single Device Enforcement)',
      category: 'ACCOUNTING_PROTECTION',
      status: singleDeviceEnabled ? 'PROPOSED' : 'DISABLED',
      isSupported: true,
      description:
        'منع استخدام الكرت الواحد على أكثر من جهاز في نفس اللحظة (shared-users=1) وحفظ الارتباط برمز MAC Cookie.',
      realisticEffect:
        'يضمن تطبيق قيود السرعة والحجم والمدة الزمنية على جهاز المشترك الفعلي ويمنع التشارك المتزامن بالكرت.',
      knownLimitations:
        'إذا سجل المشترك خروجه، يمكن استخدام الكرت على جهاز آخر طالما أن الحصة والصلاحية لم تنتهِ بعد.',
    });

    // 6. Block Unauthenticated Bypass
    const blockBypassEnabled = policies.blockUnauthenticatedBypass !== false;
    reports.push({
      id: 'BLOCK_BYPASS',
      name: 'حظر التجاوز غير المصرح به وتدقيق استثناءات Walled Garden',
      category: 'ACCOUNTING_PROTECTION',
      status: blockBypassEnabled ? 'PROPOSED' : 'DISABLED',
      isSupported: true,
      description:
        'التحقق من عدم وجود مسارات IP Binding عامة تتيح المرور للإنترنت بدون مصادقة محاسبية.',
      realisticEffect:
        'يضمن أن جميع حزم البيانات الصادرة تُحسب ضمن الرصيد المحدد للكروت والبروفايلات.',
      knownLimitations:
        'لا يمنع مشاركة الاتصال خارج الراوتر (مثل مشاركة كرت الشاشة أو راوتر ثانوي مسجل الدخول بالفعل).',
    });

    return reports;
  }

  private extractSubnetBase(ipWithCidr?: string | null): string | null {
    if (!ipWithCidr || typeof ipWithCidr !== 'string') return null;
    if (!isValidIpv4Cidr(ipWithCidr)) return null;
    const parts = ipWithCidr.split('/')[0].split('.');
    if (parts.length < 4) return null;
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
  }

  private extractNetworkBase(ipWithCidr?: string | null): string {
    if (!ipWithCidr || typeof ipWithCidr !== 'string') return '10.5.50.0/24';
    const base = this.extractSubnetBase(ipWithCidr);
    const cidr = ipWithCidr.includes('/') ? ipWithCidr.split('/')[1] : '24';
    return base ? `${base}.0/${cidr}` : '10.5.50.0/24';
  }

  private generateDefaultPoolRange(ipWithCidr?: string | null): string {
    const base = this.extractSubnetBase(ipWithCidr) || '10.5.50';
    return `${base}.10-${base}.254`;
  }

  private commandStringToWords(cmd: string): string[] {
    if (!cmd || typeof cmd !== 'string') return [];
    const trimmed = cmd.trim();
    if (!trimmed) return [];

    const words: string[] = [];
    let current = '';
    let inQuotes = false;
    let quoteChar = '';

    for (let i = 0; i < trimmed.length; i++) {
      const char = trimmed[i];

      if ((char === '"' || char === "'") && (i === 0 || trimmed[i - 1] !== '\\')) {
        if (!inQuotes) {
          inQuotes = true;
          quoteChar = char;
        } else if (char === quoteChar) {
          inQuotes = false;
          quoteChar = '';
        } else {
          current += char;
        }
      } else if (/\s/.test(char) && !inQuotes) {
        if (current.length > 0) {
          words.push(current);
          current = '';
        }
      } else {
        current += char;
      }
    }
    if (current.length > 0) {
      words.push(current);
    }

    // Secondary pass: ensure all parameter words start with '=' or '/' or '?'
    // If a bare word appears after an attribute word (e.g. ['=comment=SudaFi', 'Hotspot', 'Bridge']),
    // stitch them back into the preceding attribute word so RouterOS API protocol is not violated.
    const sanitizedWords: string[] = [];
    for (const w of words) {
      if (w.startsWith('/') || w.startsWith('=') || w.startsWith('?') || sanitizedWords.length === 0) {
        sanitizedWords.push(w);
      } else {
        const lastIdx = sanitizedWords.length - 1;
        sanitizedWords[lastIdx] = `${sanitizedWords[lastIdx]} ${w}`;
      }
    }

    return sanitizedWords;
  }
}

