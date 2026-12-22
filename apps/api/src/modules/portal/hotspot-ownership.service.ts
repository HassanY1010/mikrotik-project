import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import {
  SUDAFI_OWNERSHIP_MARKERS,
  classifyRouterRows,
  type HotspotOwnershipEvidence,
  type HotspotOwnershipMaps,
  type HotspotOwnershipResource,
  type RouterAttributes,
} from '@mikrotik-saas/shared-types';

/** How many persisted rows of each evidence source we are willing to read. */
const MAX_CONFIGURATION_ROWS = 50;
const MAX_OPERATION_ROWS = 50;
const MAX_COMMAND_LOG_ROWS = 300;
const MAX_JSON_DEPTH = 6;

/**
 * `provisioning_configurations.configName` that marks a row written as EXPLICIT
 * ownership provenance by one of the two GATED writers:
 *   - `RouterProvisioningService.persistOwnershipProvenance` (advanced/LOCAL
 *     runs — only after an accepted `/add` + VERIFIED read-back), and
 *   - `CommandExecutorService.persistSuccessState` (smart runs — only after a
 *     SUCCESS `/add` command log of the SAME operation + name).
 *
 * D2 SAFETY: configuration rows written BEFORE those gates existed (and any
 * future non-provenance configuration row) carry plain config names such as
 * `default` and hold INTENTION keys only. Admitting them would turn "we meant
 * to create X" into APP_CONFIGURED ownership. The read below therefore admits
 * ONLY rows carrying this marker — no migration, no assumption about old rows:
 * they simply stop being evidence (UNKNOWN, nothing auto-modified).
 */
export const OWNERSHIP_PROVENANCE_CONFIG_NAME = 'advanced-ownership-provenance';

/**
 * Keys inside provisioning config/snapshot JSON that name a Hotspot resource.
 * Deliberately explicit: we never infer a name from a free-text field, and we
 * never treat a name SIMILAR to our defaults as evidence (that is the whole
 * point of this layer).
 */
const RESOURCE_NAME_KEYS: Record<string, HotspotOwnershipResource> = {
  serverName: 'HOTSPOT_SERVER',
  serverProfileName: 'HOTSPOT_SERVER_PROFILE',
  userProfileName: 'HOTSPOT_USER_PROFILE',
};

/** RouterOS creation commands whose `=name=` we accept as creation evidence. */
const CREATION_PREFIXES: Array<{ prefix: string; resource: HotspotOwnershipResource }> = [
  { prefix: '/ip/hotspot/user/profile/add', resource: 'HOTSPOT_USER_PROFILE' },
  { prefix: '/ip/hotspot/profile/add', resource: 'HOTSPOT_SERVER_PROFILE' },
  { prefix: '/ip/hotspot/add', resource: 'HOTSPOT_SERVER' },
];

export interface CollectHotspotOwnershipParams {
  tenantId: string;
  deviceId: string;
  /**
   * True only when the RouterOS reads used for this publish were performed
   * over the connection opened for THIS device in THIS request.
   */
  routerIdentityOk: boolean;
  /** Raw `!re` rows from `/ip/hotspot/print`. */
  servers: RouterAttributes[];
  /** Raw `!re` rows from `/ip/hotspot/profile/print`. */
  profiles: RouterAttributes[];
}

/**
 * Provenance (ownership) layer for Hotspot resources.
 *
 * Answers: "did WE create this server / server-profile, and on what proof?"
 * for every resource visible on the router right now.
 *
 * Evidence admitted (in strength order):
 *   1. a RouterOS `comment` marker we write at creation time
 *      (`SudaFi-Managed` / `SudaFi-Profile` / `SudaFi-UserProfile`)
 *   2. provisioning_configurations.hotspotConfig for the SAME tenant+device
 *   3. provisioning_operations.configSnapshot  for the SAME tenant+device
 *   4. provisioning_command_logs.commandMasked for the SAME tenant+device
 *
 * Names are only ever used as LOOKUP KEYS — never as proof. If the identity
 * binding fails, or a DB read fails, the result degrades to UNKNOWN (fail
 * closed): nothing is ever modified on the strength of a missing read.
 */
@Injectable()
export class HotspotOwnershipService {
  private readonly logger = new Logger(HotspotOwnershipService.name);

  constructor(private readonly prisma: PrismaService) {}

  async collect(params: CollectHotspotOwnershipParams): Promise<HotspotOwnershipMaps> {
    const { tenantId, deviceId, servers, profiles } = params;
    const evidence = await this.collectEvidence(tenantId, deviceId);
    return classifyRouterRows({ ...params, evidence, servers, profiles });
  }

  /**
   * Loads the persisted evidence for (tenantId, deviceId) ONLY.
   * Public so the publish path can combine it with the router `comment`
   * markers even when it classifies rows itself.
   */
  collectEvidence(
    tenantId: string,
    deviceId: string,
  ): Promise<Map<string, HotspotOwnershipEvidence[]>> {
    return this.loadEvidence(tenantId, deviceId);
  }

  /**
   * Loads persisted evidence scoped to (tenantId, deviceId) only.
   * Any failure yields EMPTY evidence — which classifies as UNKNOWN, i.e. the
   * conservative outcome. A failed read is never turned into "probably ours".
   */
  private async loadEvidence(
    tenantId: string,
    deviceId: string,
  ): Promise<Map<string, HotspotOwnershipEvidence[]>> {
    const byKey = new Map<string, HotspotOwnershipEvidence[]>();
    const push = (resource: HotspotOwnershipResource, name: string, ev: HotspotOwnershipEvidence) => {
      if (!name) return;
      const key = `${resource} ${name}`;
      const list = byKey.get(key);
      if (list) list.push(ev);
      else byKey.set(key, [ev]);
    };

    if (typeof (this.prisma as any).withTenantRls !== 'function') {
      return byKey;
    }

    try {
      await (this.prisma as any).withTenantRls(tenantId, async (tx: PrismaService) => {
        const configurations = await tx.provisioningConfiguration.findMany({
          // D2 SAFETY: only EXPLICIT provenance rows are admissible. Rows with
          // any other configName (historical `default` rows written before the
          // write-side gates existed) hold intention keys only and are never
          // turned into APP_CONFIGURED ownership.
          where: { tenantId, deviceId, configName: OWNERSHIP_PROVENANCE_CONFIG_NAME },
          select: { id: true, hotspotConfig: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: MAX_CONFIGURATION_ROWS,
        });
        for (const row of configurations) {
          for (const [resource, name] of extractResourceNames(row.hotspotConfig)) {
            push(resource, name, {
              source: 'PROVISIONING_CONFIGURATION',
              reference: row.id,
              detail: `إعداد تزويد محفوظ (${row.id}) يذكر هذا الاسم.`,
              observedAt: row.createdAt ? new Date(row.createdAt).toISOString() : undefined,
            });
          }
        }

        const operations = await tx.provisioningOperation.findMany({
          // SAFETY (ownership): an operation row is created BEFORE execution
          // with the full intended config. Admitting it while PENDING/RUNNING/
          // FAILED would turn "we meant to create X" into proof that we did —
          // which is exactly how a foreign resource gets retro-marked as ours.
          // Only a COMPLETED operation may serve as provenance evidence.
          where: { tenantId, deviceId, status: 'COMPLETED' },
          select: { id: true, configSnapshot: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: MAX_OPERATION_ROWS,
        });

        // SAFETY (ownership), second gate: even a COMPLETED operation's
        // configSnapshot records INTENTION (the configuration we asked for),
        // not creation. A run that adopted a pre-existing matching resource
        // completes without ever issuing an `/add`. A name from the snapshot
        // is therefore admitted ONLY when this same operation also holds a
        // SUCCESS `/add` command log for that exact resource + name.
        const operationIds = operations.map((op) => op.id);
        const createdNamesByOperation = new Map<string, Set<string>>();
        if (operationIds.length > 0) {
          const creationLogs = await tx.provisioningCommandLog.findMany({
            where: { tenantId, operationId: { in: operationIds }, status: 'SUCCESS' },
            select: { id: true, operationId: true, commandMasked: true },
            take: MAX_COMMAND_LOG_ROWS,
          });
          for (const log of creationLogs) {
            if (!log.operationId) continue;
            let set = createdNamesByOperation.get(log.operationId);
            if (!set) {
              set = new Set<string>();
              createdNamesByOperation.set(log.operationId, set);
            }
            for (const [resource, name] of extractCreatedNames(log.commandMasked)) {
              set.add(`${resource} ${name}`);
            }
          }
        }

        for (const row of operations) {
          const createdNames = createdNamesByOperation.get(row.id);
          for (const [resource, name] of extractResourceNames(row.configSnapshot)) {
            // Intention without creation → not evidence (fail closed).
            if (!createdNames?.has(`${resource} ${name}`)) continue;
            push(resource, name, {
              source: 'PROVISIONING_OPERATION',
              reference: row.id,
              detail: `عملية تزويد محفوظة (${row.id}) تذكر هذا الاسم.`,
              observedAt: row.createdAt ? new Date(row.createdAt).toISOString() : undefined,
            });
          }
        }

        const commandLogs = await tx.provisioningCommandLog.findMany({
          // SAFETY (ownership): command-log rows are created PENDING and only
          // later marked SUCCESS/FAILED. `extractCreatedNames` trusts an
          // `/add` command as creation evidence, so a FAILED creation would
          // otherwise manufacture ownership for a resource the router never
          // created. Only SUCCESS logs are admissible.
          where: { tenantId, operation: { deviceId }, status: 'SUCCESS' },
          select: { id: true, commandMasked: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: MAX_COMMAND_LOG_ROWS,
        });
        for (const row of commandLogs) {
          for (const [resource, name] of extractCreatedNames(row.commandMasked)) {
            push(resource, name, {
              source: 'PROVISIONING_COMMAND_LOG',
              reference: row.id,
              detail: `أمر إنشاء مسجل (${row.id}) لهذا الاسم.`,
              observedAt: row.createdAt ? new Date(row.createdAt).toISOString() : undefined,
            });
          }
        }
      });
    } catch (err) {
      // Fail closed: no evidence -> UNKNOWN -> nothing is auto-modified.
      this.logger.warn(
        `Provenance evidence read failed for device ${deviceId}; falling back to UNKNOWN ownership (${(err as Error)?.message ?? err})`,
      );
      byKey.clear();
    }

    return byKey;
  }
}

/**
 * Recursively collects the EXPLICIT resource-name keys from a provisioning
 * config/snapshot JSON. Unknown shapes are ignored rather than guessed.
 */
export function extractResourceNames(
  value: unknown,
  depth = 0,
  out: Array<[HotspotOwnershipResource, string]> = [],
): Array<[HotspotOwnershipResource, string]> {
  if (value === null || value === undefined || depth > MAX_JSON_DEPTH) return out;

  if (Array.isArray(value)) {
    for (const item of value) extractResourceNames(item, depth + 1, out);
    return out;
  }

  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const resource = RESOURCE_NAME_KEYS[key];
      if (resource && typeof child === 'string') {
        const name = child.trim();
        if (name) out.push([resource, name]);
      }
      extractResourceNames(child, depth + 1, out);
    }
    return out;
  }

  return out;
}

/**
 * Extracts `=name=` values from RouterOS CREATION commands only (`/add`).
 * A `set`/`remove` command is never treated as proof that we created anything.
 */
export function extractCreatedNames(
  commandMasked: string | null | undefined,
): Array<[HotspotOwnershipResource, string]> {
  const out: Array<[HotspotOwnershipResource, string]> = [];
  if (!commandMasked) return out;

  for (const segment of String(commandMasked).split(';')) {
    const trimmed = segment.trim();
    const hit = CREATION_PREFIXES.find((c) => trimmed.startsWith(c.prefix));
    if (!hit) continue;
    const match = /=name=(\S+)/.exec(trimmed);
    if (!match) continue;
    const name = match[1].trim();
    if (name) out.push([hit.resource, name]);
  }
  return out;
}

/**
 * True when a RouterOS comment on a resource is one of OUR creation markers.
 * Used by the publish paths to show a human-readable ownership badge.
 */
export function isSudaFiOwnershipComment(
  resource: HotspotOwnershipResource,
  comment: string | null | undefined,
): boolean {
  const raw = (comment ?? '').trim();
  if (!raw) return false;
  return raw === SUDAFI_OWNERSHIP_MARKERS[resource] || raw === 'SudaFi-Managed';
}
