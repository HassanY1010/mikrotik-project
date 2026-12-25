import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  BadGatewayException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { RICHMAN_ON_LOGIN_SCRIPT } from './constants/richman-script';
import { DeviceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import { MikrotikClientFactory, DeviceConnectionConfig } from '../../core/mikrotik/mikrotik-client.factory';
import { MikrotikOperationExecutorService } from '../../core/mikrotik/services/mikrotik-operation-executor.service';
import {
  OperationExecutionStatus,
  OperationFailurePhase,
} from '../../core/mikrotik/interfaces/mikrotik-operation.interface';
import { DevicesService } from '../devices/devices.service';
import { CreateProfileDto } from './dto/create-profile.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import {
  HotspotActiveSessionItem,
  HotspotUserItem,
} from '../../core/mikrotik/interfaces/mikrotik-client.interface';
import {
  normalizeValidityDuration,
} from '../../common/utils/validity-duration.util';
import { RoleName } from '@mikrotik-saas/shared-types';
import type { RequestUser } from '../../core/decorators/current-user.decorator';
import {
  parseRateLimit,
  calculateConsumptionAndQuota,
  calculateValidityAndTime,
} from './utils/hotspot-parser.util';
import {
  EnrichedHotspotSessionDto,
  HotspotActiveSessionsResponseDto,
  RouterConnectionStatusDto,
} from './dto/enriched-hotspot-session.dto';

@Injectable()
export class HotspotService {
  private readonly logger = new Logger(HotspotService.name);

  private readonly executor: MikrotikOperationExecutorService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mikrotikClientFactory: MikrotikClientFactory,
    @Optional() executor?: MikrotikOperationExecutorService,
  ) {
    this.executor = executor || new MikrotikOperationExecutorService(mikrotikClientFactory);
  }

  private toDeviceConfig(device: any): DeviceConnectionConfig {
    return {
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
    };
  }

  private handleExecutorFailure(result: any, fallbackMessage: string): never {
    const errorArabic = result.errorArabic || result.error || fallbackMessage;
    const code =
      result.phase === OperationFailurePhase.CONNECTION
        ? 'ROUTER_CONNECTION_FAILED'
        : result.phase === OperationFailurePhase.PRE_VERIFICATION
          ? 'PROFILE_ALREADY_EXISTS_ON_ROUTER'
          : result.phase === OperationFailurePhase.COMMAND_EXECUTION
            ? 'ROUTER_PROVISIONING_FAILED'
            : result.phase === OperationFailurePhase.POST_VERIFICATION
              ? 'ROUTER_VERIFICATION_FAILED'
              : result.phase === OperationFailurePhase.PERSISTENCE
                ? 'PERSISTENCE_FAILED'
                : 'ROUTER_OPERATION_FAILED';

    if (result.phase === OperationFailurePhase.PRE_VERIFICATION && /already exists/i.test(result.error || '')) {
      throw new ConflictException({
        code: 'PROFILE_EXISTS',
        message: errorArabic,
        details: result.details,
      });
    }

    if (result.status === OperationExecutionStatus.UNKNOWN) {
      throw new BadGatewayException({
        code: 'ROUTER_STATE_UNKNOWN',
        message: errorArabic,
        details: {
          routerId: result.routerId,
          routerHost: result.routerHost,
          phase: result.phase,
          error: result.error,
        },
      });
    }

    if (result.phase === OperationFailurePhase.PERSISTENCE) {
      throw new BadGatewayException({
        code: 'PERSISTENCE_FAILED',
        message: errorArabic,
        details: {
          routerId: result.routerId,
          routerHost: result.routerHost,
          phase: result.phase,
          error: result.error,
        },
      });
    }

    throw new BadGatewayException({
      code,
      message: errorArabic,
      details: {
        routerId: result.routerId,
        routerHost: result.routerHost,
        phase: result.phase,
        error: result.error,
      },
    });
  }

  private async getValidDevice(
    tenantId: string | undefined,
    deviceId: string,
    currentUser?: RequestUser,
  ) {
    const where: any = { id: deviceId, deletedAt: null };
    if (tenantId) where.tenantId = tenantId;
    const device = await this.prisma.mikroTikDevice.findFirst({ where });

    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `Device with ID ${deviceId} was not found for this tenant`,
      });
    }

    if (
      currentUser &&
      currentUser.role !== RoleName.SUPER_ADMIN &&
      currentUser.role !== RoleName.TENANT_ADMIN &&
      (currentUser.role as any) !== 'OWNER' &&
      (currentUser.role as any) !== 'ADMIN'
    ) {
      const access = await this.prisma.userDeviceAccess.findUnique({
        where: {
          userId_deviceId: {
            userId: currentUser.id,
            deviceId,
          },
        },
      });

      if (!access) {
        throw new ForbiddenException({
          code: 'DEVICE_ACCESS_DENIED',
          message: 'ليس لديك صلاحية للوصول إلى هذا الراوتر',
        });
      }
    }

    return device;
  }

  async listProfiles(tenantId: string, deviceId: string, currentUser?: RequestUser) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);

    let routerProfiles: any[] = [];
    try {
      const client = await this.mikrotikClientFactory.getClient({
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
      routerProfiles = await client.listHotspotProfiles();
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `Failed to fetch live hotspot profiles from router ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }

    const dbProfiles = await this.prisma.hotspotProfile.findMany({
      where: { tenantId, deviceId },
    });
    const dbByName = new Map(dbProfiles.map((p) => [p.name, p]));

    return routerProfiles
      .map((rp) => {
        const name = (rp.name || '').toString();
        const dbp = dbByName.get(name);
        const dataLimitBytes = dbp?.dataLimitBytes ? Number(dbp.dataLimitBytes) : null;
        return {
          id: dbp?.id ?? `router:${rp.id ?? name}`,
          routerId: rp.id ?? null,
          tenantId,
          deviceId,
          name,
          displayName: dbp?.displayName || name,
          rateLimit: rp.rateLimit ?? rp['rate-limit'] ?? dbp?.rateLimit ?? null,
          sessionTimeout: rp.sessionTimeout ?? rp['session-timeout'] ?? dbp?.sessionTimeout ?? null,
          sharedUsers: rp.sharedUsers ?? rp['shared-users'] ?? dbp?.sharedUsers ?? 1,
          price: dbp?.price ? Number(dbp.price) : 0,
          dataLimitBytes,
          dataLimitGb: dataLimitBytes
            ? Number((dataLimitBytes / (1024 * 1024 * 1024)).toFixed(2))
            : null,
          source: dbp ? 'ROUTER_AND_DB' : 'ROUTER_ONLY',
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listAllProfiles(tenantId?: string | null, currentUser?: RequestUser) {
    let resolvedTenantId = tenantId;
    if (!resolvedTenantId) {
      // RC-17 / S-01: a missing tenant identity is a validation error, never a
      // silent "serve the first tenant in the database" fallback. Without this
      // guard an unscoped caller received another tenant's whole profile list.
      throw new BadRequestException({
        code: 'TENANT_REQUIRED',
        message: 'tenantId is required to list hotspot profiles',
      });
    }

    const deviceWhere: Prisma.MikroTikDeviceWhereInput = {
      tenantId: resolvedTenantId,
      deletedAt: null,
    };

    if (
      currentUser &&
      currentUser.role !== RoleName.SUPER_ADMIN &&
      currentUser.role !== RoleName.TENANT_ADMIN &&
      (currentUser.role as any) !== 'OWNER' &&
      (currentUser.role as any) !== 'ADMIN'
    ) {
      const assigned = await this.prisma.userDeviceAccess.findMany({
        where: { userId: currentUser.id },
        select: { deviceId: true },
      });
      const assignedIds = assigned.map((a) => a.deviceId);
      if (assignedIds.length === 0) {
        return [];
      }
      deviceWhere.id = { in: assignedIds };
    }

    const devices = await this.prisma.mikroTikDevice.findMany({
      where: deviceWhere,
      orderBy: { createdAt: 'asc' },
    });

    if (devices.length === 0) {
      return [];
    }

    const allResults: any[] = [];
    let reachableCount = 0;

    for (const device of devices) {
      let routerProfiles: any[] = [];
      try {
        const client = await this.mikrotikClientFactory.getClient({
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
        routerProfiles = await client.listHotspotProfiles();
        reachableCount++;
      } catch {
        continue;
      }

      const dbProfiles = await this.prisma.hotspotProfile.findMany({
        where: { tenantId: resolvedTenantId, deviceId: device.id },
        include: {
          cardBatches: {
            select: { price: true, validityDays: true },
            take: 1,
            orderBy: { createdAt: 'desc' },
          },
          _count: {
            select: {
              cards: { where: { status: 'AVAILABLE' } },
            },
          },
        },
      });
      const dbByName = new Map(dbProfiles.map((p) => [p.name, p]));

      for (const rp of routerProfiles) {
        const name = (rp.name || '').toString();
        const dbp = dbByName.get(name);
        const batchPrice = dbp?.cardBatches[0]?.price;
        const price = dbp?.price ? Number(dbp.price) : batchPrice ? Number(batchPrice) : null;
        const rawVal =
          rp.sessionTimeout ??
          rp['session-timeout'] ??
          dbp?.sessionTimeout ??
          (dbp?.cardBatches[0]?.validityDays ? `${dbp.cardBatches[0].validityDays}d` : null);
        const validity = rawVal ? normalizeValidityDuration(rawVal) : null;
        const dataLimitBytes = dbp?.dataLimitBytes ? Number(dbp.dataLimitBytes) : null;

        allResults.push({
          id: dbp?.id ?? `router:${device.id}:${rp.id ?? name}`,
          routerId: rp.id ?? null,
          tenantId: resolvedTenantId,
          deviceId: device.id,
          device: { id: device.id, name: device.name },
          name,
          displayName: dbp?.displayName || name,
          rateLimit: rp.rateLimit ?? rp['rate-limit'] ?? dbp?.rateLimit ?? null,
          sessionTimeout: rp.sessionTimeout ?? rp['session-timeout'] ?? dbp?.sessionTimeout ?? null,
          validity,
          sharedUsers: rp.sharedUsers ?? rp['shared-users'] ?? dbp?.sharedUsers ?? 1,
          price,
          dataLimitBytes,
          dataLimitGb: dataLimitBytes
            ? Number((dataLimitBytes / (1024 * 1024 * 1024)).toFixed(2))
            : null,
          availableCardsCount: dbp?._count?.cards ?? 0,
          source: dbp ? 'ROUTER_AND_DB' : 'ROUTER_ONLY',
        });
      }
    }

    if (reachableCount === 0) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: 'Failed to fetch live hotspot profiles from any assigned router',
      });
    }

    return allResults;
  }

  async syncProfiles(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
    clientProfiles?: any[],
    options: { complete?: boolean } = {},
  ) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);
    const syncStartedAt = new Date();

    type RouterProfile = {
      id?: string | null;
      name: string;
      rateLimit?: string | null;
      sessionTimeout?: string | null;
      idleTimeout?: string | null;
      keepaliveTimeout?: string | null;
      sharedUsers?: number | null;
      addressPool?: string | null;
      extra?: Record<string, string> | null;
    };

    let routerProfiles: RouterProfile[] = [];
    /**
     * RC-04: deletion requires proof that the read was COMPLETE for THIS
     * device and THIS profile type. A client-supplied list whose completeness
     * is unknown must never authorise a deleteMany — a 1-row partial LAN
     * response previously passed `activeNames.length > 0` and wiped every
     * other profile for the router.
     */
    let readComplete = false;
    let readSource: 'CLIENT_LAN' | 'API_DIRECT' = 'API_DIRECT';

    if (Array.isArray(clientProfiles)) {
      readSource = 'CLIENT_LAN';
      // Explicit completeness flag from the caller. Absent/false means unknown.
      readComplete = options.complete === true;
      routerProfiles = clientProfiles
        .map((p) => ({
          name: (p.name || p['name'] || '').toString().trim(),
          rateLimit: p['rate-limit'] ?? p.rateLimit ?? null,
          sessionTimeout: p['session-timeout'] ?? p.sessionTimeout ?? null,
          idleTimeout: p['idle-timeout'] ?? p.idleTimeout ?? null,
          keepaliveTimeout: p['keepalive-timeout'] ?? p.keepaliveTimeout ?? null,
          // Absent `shared-users` stays null — never fabricated as 1.
          sharedUsers:
            p['shared-users'] !== undefined && p['shared-users'] !== null && p['shared-users'] !== ''
              ? Number(p['shared-users'])
              : p.sharedUsers !== undefined && p.sharedUsers !== null && p.sharedUsers !== ''
                ? Number(p.sharedUsers)
                : null,
          addressPool: p['address-pool'] ?? p.addressPool ?? null,
        }))
        .filter((p) => p.name.length > 0);
    } else {
      const client = await this.mikrotikClientFactory.getClient({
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

      // A thrown read is a FAILED read: it propagates and nothing is written,
      // so a transport failure can never be mistaken for "router is empty".
      const fetched = await client.listHotspotProfiles();
      routerProfiles = fetched.map((rp) => ({
        id: rp.id ?? null,
        name: rp.name,
        rateLimit: rp.rateLimit ?? null,
        sessionTimeout: rp.sessionTimeout ?? null,
        idleTimeout: rp.idleTimeout ?? null,
        keepaliveTimeout: rp.keepaliveTimeout ?? null,
        sharedUsers: rp.sharedUsers ?? null,
        addressPool: rp.addressPool ?? null,
        extra: rp.extra ?? null,
      }));
      // The read reached the router directly and returned without throwing,
      // so it is authoritative for this device.
      readComplete = true;
    }

    this.logger.log(
      `Syncing ${routerProfiles.length} profiles for router ${device.host} ` +
        `(source=${readSource}, complete=${readComplete})`,
    );

    const activeNames: string[] = [];
    for (const rp of routerProfiles) {
      if (rp.name) activeNames.push(rp.name);
    }

    /**
     * RC-05 / 6.4: absent fields must NOT be written as `null` over a
     * previously stored value. RouterOS omits attributes that hold their
     * default, and a partial client read omits fields it never fetched —
     * treating either as "the router cleared this" destroyed valid data.
     *
     * Policy: a field is updated only when the read actually reported it.
     * `null` in the incoming payload therefore means "not reported" (skip),
     * while an explicitly supplied value means "router says this".
     */
    const snapshotId = `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const syncedAt = new Date();

    const buildUpdateFields = (rp: RouterProfile) => {
      if (readComplete) {
        // Authoritative complete snapshot: absent RouterOS fields were cleared
        // on the router and must be cleared in DB as well.
        return {
          ...(rp.id ? { rosId: rp.id } : {}),
          rateLimit: rp.rateLimit ?? null,
          sessionTimeout: rp.sessionTimeout ?? null,
          idleTimeout: rp.idleTimeout ?? null,
          keepaliveTimeout: rp.keepaliveTimeout ?? null,
          sharedUsers: rp.sharedUsers ?? null,
          addressPool: rp.addressPool ?? null,
          ...(rp.extra ? { rawAttributes: rp.extra } : {}),
          verificationStatus: 'VERIFIED',
          lastSyncedAt: syncedAt,
          snapshotId,
          syncVersion: { increment: 1 },
        };
      }
      // Partial read: only update fields that were actually reported.
      const update: Record<string, unknown> = {
        lastSyncedAt: syncedAt,
        snapshotId,
      };
      if (rp.id) update.rosId = rp.id;
      if (rp.rateLimit !== null && rp.rateLimit !== undefined) update.rateLimit = rp.rateLimit;
      if (rp.sessionTimeout !== null && rp.sessionTimeout !== undefined)
        update.sessionTimeout = rp.sessionTimeout;
      if (rp.idleTimeout !== null && rp.idleTimeout !== undefined) update.idleTimeout = rp.idleTimeout;
      if (rp.keepaliveTimeout !== null && rp.keepaliveTimeout !== undefined)
        update.keepaliveTimeout = rp.keepaliveTimeout;
      if (rp.sharedUsers !== null && rp.sharedUsers !== undefined)
        update.sharedUsers = rp.sharedUsers;
      if (rp.addressPool !== null && rp.addressPool !== undefined) update.addressPool = rp.addressPool;
      if (rp.extra) update.rawAttributes = rp.extra;
      return update;
    };

    // RC-06 / 6.3: upserts and the conditional prune run in ONE transaction so
    // a mid-loop failure cannot leave the table half-written.
    const synced = await this.prisma.$transaction(async (tx) => {
      // DB-backed atomic concurrency guard (works across multiple API instances):
      // only proceed if no newer sync has already committed a later lastSyncAt.
      const guard = await tx.mikroTikDevice.updateMany({
        where: {
          id: deviceId,
          tenantId,
          OR: [{ lastSyncAt: null }, { lastSyncAt: { lt: syncStartedAt } }],
        },
        data: { lastSyncAt: syncStartedAt },
      });
      if (guard.count === 0) {
        this.logger.warn(`Skipping stale Hotspot sync for device ${deviceId} (superseded by newer DB snapshot)`);
        return [];
      }
      const results: any[] = [];

      for (const rp of routerProfiles) {
        if (!rp.name) continue;
        const fields = buildUpdateFields(rp);

        // If the profile was renamed in WinBox, match by (tenantId, deviceId, rosId)
        // first so we update the existing record rather than creating a duplicate.
        let profile: any = null;
        if (rp.id) {
          const existingByRosId = await tx.hotspotProfile.findFirst({
            where: { tenantId, deviceId, rosId: rp.id },
          });
          if (existingByRosId && existingByRosId.name !== rp.name) {
            profile = await tx.hotspotProfile.update({
              where: { id: existingByRosId.id },
              data: { name: rp.name, ...fields },
            });
          }
        }

        if (!profile) {
          profile = await tx.hotspotProfile.upsert({
            where: {
              tenantId_deviceId_name: {
                tenantId,
                deviceId,
                name: rp.name,
              },
            },
            create: {
              tenantId,
              deviceId,
              name: rp.name,
              rosId: rp.id ?? null,
              origin: 'IMPORTED',
              verificationStatus: 'VERIFIED',
              lastSyncedAt: syncedAt,
              snapshotId,
              rateLimit: rp.rateLimit ?? null,
              sessionTimeout: rp.sessionTimeout ?? null,
              idleTimeout: rp.idleTimeout ?? null,
              keepaliveTimeout: rp.keepaliveTimeout ?? null,
              sharedUsers: rp.sharedUsers ?? null,
              addressPool: rp.addressPool ?? null,
              ...(rp.extra ? { rawAttributes: rp.extra } : {}),
            },
            update: fields,
          });
        }

        results.push({
          ...profile,
          dataLimitBytes: profile.dataLimitBytes ? Number(profile.dataLimitBytes) : null,
          dataLimitGb: profile.dataLimitBytes
            ? Number((Number(profile.dataLimitBytes) / (1024 * 1024 * 1024)).toFixed(2))
            : null,
        });
      }

      // RC-04 / 6.2: prune ONLY on an authoritative server-side complete read
      // (`API_DIRECT`). Never trust client-provided `complete: true` alone for
      // destructive deletion.
      if (readComplete && readSource === 'API_DIRECT') {
        const deleted = await tx.hotspotProfile.deleteMany({
          where: {
            tenantId,
            deviceId,
            name: { notIn: activeNames },
          },
        });
        if (deleted.count > 0) {
          this.logger.log(
            `Pruned ${deleted.count} profile(s) for device ${deviceId} after an authoritative read`,
          );
        }
      } else if (routerProfiles.length > 0 || Array.isArray(clientProfiles)) {
        this.logger.warn(
          `Sync for device ${deviceId} provided no completeness proof — ` +
            `skipping prune (0 rows deleted). Partial or unverified reads must never delete.`,
        );
      }

      return results;
    });

    return synced;
  }

  async createProfile(
    tenantId: string,
    deviceId: string,
    dto: CreateProfileDto,
    currentUser?: RequestUser,
  ) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);
    const effectiveTenantId = tenantId || device.tenantId;

    const existing = await this.prisma.hotspotProfile.findFirst({
      where: { tenantId: effectiveTenantId, deviceId, name: dto.name },
    });

    if (existing) {
      throw new ConflictException({
        code: 'PROFILE_EXISTS',
        message: `A hotspot profile with name "${dto.name}" already exists on this router`,
      });
    }

    const effectiveValidity = dto.validity || dto.sessionTimeout;
    const normalizedValidity = effectiveValidity ? normalizeValidityDuration(effectiveValidity) : null;

    // Calculate quota limit in bytes if provided
    let calculatedDataLimitBytes: bigint | null = null;
    if (dto.dataLimitMb !== undefined && dto.dataLimitMb !== null) {
      const val = Number(dto.dataLimitMb);
      if (Number.isNaN(val) || val <= 0) {
        throw new BadRequestException('حجم البيانات بالميجابايت يجب أن يكون رقماً موجباً أكبر من الصفر');
      }
      // 1 MB = 1024 * 1024 bytes = 1,048,576 bytes
      calculatedDataLimitBytes = BigInt(Math.round(val * 1024 * 1024));
    } else if (dto.dataLimitGb !== undefined && dto.dataLimitGb !== null) {
      const val = Number(dto.dataLimitGb);
      if (Number.isNaN(val) || val <= 0) {
        throw new BadRequestException('حجم البيانات بالجيجابايت يجب أن يكون رقماً موجباً أكبر من الصفر');
      }
      // 1 GB = 1024 * 1024 * 1024 bytes = 1,073,741,824 bytes
      calculatedDataLimitBytes = BigInt(Math.round(val * 1024 * 1024 * 1024));
    } else if (dto.dataLimitBytes !== undefined && dto.dataLimitBytes !== null) {
      const bVal = Number(dto.dataLimitBytes);
      if (Number.isNaN(bVal) || bVal < 0) {
        throw new BadRequestException('حجم البيانات بالبايت يجب أن يكون صفراً أو رقماً موجباً');
      }
      calculatedDataLimitBytes = bVal > 0 ? BigInt(dto.dataLimitBytes) : null;
    }

    // Enforce genuine router connectivity or explicit Private LAN handling
    const isLocalPrivateLan = Boolean(DevicesService?.isLocalOnlyPrivateLan?.(device.id));
    if (isLocalPrivateLan) {
      const created = await this.prisma.hotspotProfile.create({
        data: {
          tenantId: effectiveTenantId,
          deviceId,
          name: dto.name,
          displayName: dto.displayName?.trim() || null,
          price: dto.price !== undefined && dto.price !== null ? dto.price : null,
          sessionTimeout: normalizedValidity,
          rateLimit: dto.rateLimit ?? null,
          idleTimeout: dto.idleTimeout ?? null,
          keepaliveTimeout: dto.keepaliveTimeout ?? null,
          sharedUsers: dto.sharedUsers ?? null,
          addressPool: dto.addressPool ?? null,
          dataLimitBytes: calculatedDataLimitBytes,
          origin: 'LOCAL_CREATED',
          verificationStatus: 'UNVERIFIED',
        },
      });
      return {
        ...created,
        price: created.price ? Number(created.price) : (dto.price ?? 0),
        displayName: created.displayName || dto.displayName || created.name,
        dataLimitBytes: created.dataLimitBytes ? Number(created.dataLimitBytes) : null,
        dataLimitGb: created.dataLimitBytes ? Number(created.dataLimitBytes) / (1024 * 1024 * 1024) : null,
        syncedToRouter: false,
        routerSyncStatus: 'SKIPPED_PRIVATE_LAN',
      };
    }

    if (!device.isOnline && device.status !== DeviceStatus.ONLINE) {
      throw new BadGatewayException({
        code: 'ROUTER_OFFLINE',
        message: 'تعذر إنشاء البروفايل: الراوتر غير متصل حالياً (Offline). يجب أن يكون الراوتر متصلاً لضمان إنشاء البروفايل عليه أولاً.',
      });
    }

    const deviceConfig = this.toDeviceConfig(device);
    let createdProfileRecord: any = null;

    const resolvedOnLogin = this.resolveOnLoginScript(dto.onLoginMode, dto.onLogin);
    const result = await this.executor.executeHotspotProfileCreate(
      deviceConfig,
      {
        name: dto.name,
        rateLimit: dto.rateLimit,
        sessionTimeout: normalizedValidity ?? undefined,
        idleTimeout: dto.idleTimeout,
        keepaliveTimeout: dto.keepaliveTimeout,
        sharedUsers: dto.sharedUsers ?? 1,
        addressPool: dto.addressPool,
        addMacCookie: dto.addMacCookie,
        macCookieTimeout: dto.macCookieTimeout,
        onLogin: resolvedOnLogin,
      },
      async () => {
        createdProfileRecord = await this.prisma.hotspotProfile.create({
          data: {
            tenantId: effectiveTenantId,
            deviceId,
            name: dto.name,
            displayName: dto.displayName?.trim() || null,
            price: dto.price !== undefined && dto.price !== null ? dto.price : null,
            sessionTimeout: normalizedValidity,
            rateLimit: dto.rateLimit ?? null,
            idleTimeout: dto.idleTimeout ?? null,
            keepaliveTimeout: dto.keepaliveTimeout ?? null,
            sharedUsers: dto.sharedUsers ?? 1,
            addressPool: dto.addressPool ?? null,
            addMacCookie: dto.addMacCookie ?? null,
            macCookieTimeout: dto.macCookieTimeout ?? null,
            onLogin: resolvedOnLogin ?? null,
            onLoginMode: dto.onLoginMode ?? null,
            dataLimitBytes: calculatedDataLimitBytes,
          },
        });
      },
    );

    if (result.status !== OperationExecutionStatus.SUCCESS) {
      this.handleExecutorFailure(result, 'فشل إنشاء البروفايل على الراوتر');
    }

    this.logger.log(`Created and verified hotspot profile "${dto.name}" on device ${device.id}`);
    return {
      ...createdProfileRecord,
      price: createdProfileRecord.price ? Number(createdProfileRecord.price) : (dto.price ?? 0),
      displayName: createdProfileRecord.displayName || dto.displayName || createdProfileRecord.name,
      dataLimitBytes: createdProfileRecord.dataLimitBytes ? Number(createdProfileRecord.dataLimitBytes) : null,
      dataLimitGb: createdProfileRecord.dataLimitBytes ? Number(createdProfileRecord.dataLimitBytes) / (1024 * 1024 * 1024) : null,
      syncedToRouter: true,
      routerSyncStatus: 'PROVISIONED',
    };
  }

  async createTenantProfile(
    tenantId: string | undefined,
    dto: CreateProfileDto,
    currentUser?: RequestUser,
  ) {
    const deviceId = dto.deviceId;
    if (!deviceId) {
      // RC-17 / F-05: no silent first-device fallback. Creating a profile
      // requires an explicit target router; guessing `findFirst` attached
      // packages to an arbitrary router.
      throw new BadRequestException({
        code: 'DEVICE_ID_REQUIRED',
        message: 'يجب تحديد الراوتر المخصص للباقة قبل إنشائها',
      });
    }
    return this.createProfile(tenantId || '', deviceId, dto, currentUser);
  }

  async deleteProfile(
    tenantId: string,
    deviceId: string,
    profileId: string,
    currentUser?: RequestUser,
    syncToRouter: boolean = true,
  ) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);

    const profile = await this.prisma.hotspotProfile.findFirst({
      where: { id: profileId, tenantId, deviceId },
    });

    if (!profile) {
      throw new NotFoundException({
        code: 'PROFILE_NOT_FOUND',
        message: `Hotspot profile with ID ${profileId} was not found`,
      });
    }

    // If syncToRouter is enabled, enforce that the profile is actually deleted on MikroTik first!
    if (syncToRouter) {
      if (DevicesService?.isLocalOnlyPrivateLan?.(device.id)) {
        throw new BadGatewayException({
          code: 'ROUTER_LOCAL_LAN_REQUIRED',
          message: 'الراوتر متصل عبر شبكة محلية خاصة (Private LAN). يجب إتمام عملية الحذف من تطبيق الهاتف عبر الشبكة المحلية لضمان حذفه من الراوتر أولاً.',
        });
      }

      if (!device.isOnline && device.status !== DeviceStatus.ONLINE) {
        throw new BadGatewayException({
          code: 'ROUTER_OFFLINE',
          message: 'تعذر حذف البروفايل: الراوتر غير متصل حالياً. يجب أن يكون الراوتر متصلاً لحذف البروفايل منه أولاً، ولن يتم حذفه من التطبيق لضمان التطابق.',
        });
      }

      const deviceConfig = this.toDeviceConfig(device);
      const result = await this.executor.executeHotspotProfileDelete(
        deviceConfig,
        profile.name,
        async () => {
          await this.prisma.hotspotProfile.delete({
            where: { id: profileId },
          });
        },
      );

      if (result.status !== OperationExecutionStatus.SUCCESS) {
        this.handleExecutorFailure(result, `فشل حذف البروفايل "${profile.name}" من راوتر MikroTik`);
      }
    } else {
      // Only delete from DB if syncToRouter was explicitly false
      await this.prisma.hotspotProfile.delete({
        where: { id: profileId },
      });
    }

    return {
      success: true,
      message: `تم حذف البروفايل "${profile.name}" بنجاح من الراوتر وقاعدة البيانات`,
    };
  }

  async deleteTenantProfile(
    tenantId: string,
    profileId: string,
    syncToRouter: boolean = true,
    deviceId?: string,
  ) {
    const where: Prisma.HotspotProfileWhereInput = { id: profileId, tenantId };
    // RC-18: when the caller states which router the operation targets, the
    // profile must belong to it. An id-only lookup let a profile picked from
    // a merged multi-router list be deleted while the UI showed another router.
    if (deviceId) where.deviceId = deviceId;

    const profile = await this.prisma.hotspotProfile.findFirst({ where });
    if (!profile) {
      throw new NotFoundException({
        code: 'PROFILE_NOT_FOUND',
        message: 'الباقة غير موجودة',
      });
    }
    if (deviceId && profile.deviceId !== deviceId) {
      throw new NotFoundException({
        code: 'PROFILE_NOT_FOUND',
        message: 'الباقة غير موجودة على هذا الراوتر',
      });
    }
    return this.deleteProfile(tenantId, profile.deviceId, profileId, undefined, syncToRouter);
  }

  async updateTenantProfile(
    tenantId: string,
    profileId: string,
    dto: UpdateProfileDto,
    deviceId?: string,
  ) {
    const where: Prisma.HotspotProfileWhereInput = { id: profileId, tenantId };
    if (deviceId) where.deviceId = deviceId;

    const profile = await this.prisma.hotspotProfile.findFirst({
      where,
      include: { device: true },
    });

    if (!profile || (deviceId && profile.deviceId !== deviceId)) {
      throw new NotFoundException({
        code: 'PROFILE_NOT_FOUND',
        message: 'الباقة غير موجودة',
      });
    }

    if (!profile.device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: 'الراوتر المرتبط بهذه الباقة غير موجود',
      });
    }

    if (DevicesService?.isLocalOnlyPrivateLan?.(profile.device.id)) {
      throw new BadGatewayException({
        code: 'ROUTER_LOCAL_LAN_REQUIRED',
        message: 'الراوتر متصل عبر شبكة محلية خاصة (Private LAN) دون نفق سحابي؛ يرجى تعديل الباقة عبر تطبيق الهاتف المتصل بالشبكة المحلية لضمان تعديلها على الراوتر أولاً.',
      });
    }

    if (!profile.device.isOnline && profile.device.status !== DeviceStatus.ONLINE) {
      throw new BadGatewayException({
        code: 'ROUTER_OFFLINE',
        message: 'تعذر تعديل الباقة: الراوتر غير متصل حالياً (Offline). يجب أن يكون الراوتر متصلاً لتعديل الباقة عليه أولاً.',
      });
    }

    const effectiveValidity = dto.validity || dto.sessionTimeout;
    const normalizedValidity = effectiveValidity !== undefined ? normalizeValidityDuration(effectiveValidity) : undefined;

    let newDataLimitBytes: bigint | null | undefined = undefined;
    if (dto.dataLimitMb !== undefined) {
      if (dto.dataLimitMb === null) {
        newDataLimitBytes = null;
      } else {
        const val = Number(dto.dataLimitMb);
        if (Number.isNaN(val) || val <= 0) {
          throw new BadRequestException('حجم البيانات بالميجابايت يجب أن يكون رقماً موجباً أكبر من الصفر');
        }
        newDataLimitBytes = BigInt(Math.round(val * 1024 * 1024));
      }
    } else if (dto.dataLimitGb !== undefined) {
      if (dto.dataLimitGb === null) {
        newDataLimitBytes = null;
      } else {
        const val = Number(dto.dataLimitGb);
        if (Number.isNaN(val) || val <= 0) {
          throw new BadRequestException('حجم البيانات بالجيجابايت يجب أن يكون رقماً موجباً أكبر من الصفر');
        }
        newDataLimitBytes = BigInt(Math.round(val * 1024 * 1024 * 1024));
      }
    } else if (dto.dataLimitBytes !== undefined) {
      if (dto.dataLimitBytes === null) {
        newDataLimitBytes = null;
      } else {
        const bVal = Number(dto.dataLimitBytes);
        if (Number.isNaN(bVal) || bVal < 0) {
          throw new BadRequestException('حجم البيانات بالبايت يجب أن يكون صفراً أو رقماً موجباً');
        }
        newDataLimitBytes = bVal > 0 ? BigInt(dto.dataLimitBytes) : null;
      }
    }

    const deviceConfig = this.toDeviceConfig(profile.device);
    let updated: any = null;

    const resolvedOnLogin = this.resolveOnLoginScript(dto.onLoginMode, dto.onLogin);
    const result = await this.executor.executeHotspotProfileUpdate(
      deviceConfig,
      profile.name,
      {
        rateLimit: dto.rateLimit,
        sessionTimeout: normalizedValidity,
        idleTimeout: dto.idleTimeout,
        keepaliveTimeout: dto.keepaliveTimeout,
        sharedUsers: dto.sharedUsers,
        addressPool: dto.addressPool,
        addMacCookie: dto.addMacCookie,
        macCookieTimeout: dto.macCookieTimeout,
        onLogin: resolvedOnLogin,
      },
      async () => {
        updated = await this.prisma.hotspotProfile.update({
          where: { id: profileId },
          data: {
            ...(dto.name ? { name: dto.name } : {}),
            ...(dto.displayName !== undefined ? { displayName: dto.displayName?.trim() || null } : {}),
            ...(dto.price !== undefined ? { price: dto.price !== null ? dto.price : null } : {}),
            ...(dto.rateLimit !== undefined ? { rateLimit: dto.rateLimit } : {}),
            ...(normalizedValidity !== undefined ? { sessionTimeout: normalizedValidity } : {}),
            ...(dto.idleTimeout !== undefined ? { idleTimeout: dto.idleTimeout } : {}),
            ...(dto.keepaliveTimeout !== undefined ? { keepaliveTimeout: dto.keepaliveTimeout } : {}),
            ...(dto.sharedUsers !== undefined ? { sharedUsers: dto.sharedUsers } : {}),
            ...(dto.addressPool !== undefined ? { addressPool: dto.addressPool } : {}),
            ...(dto.addMacCookie !== undefined ? { addMacCookie: dto.addMacCookie } : {}),
            ...(dto.macCookieTimeout !== undefined ? { macCookieTimeout: dto.macCookieTimeout } : {}),
            ...(resolvedOnLogin !== undefined ? { onLogin: resolvedOnLogin } : {}),
            ...(dto.onLoginMode !== undefined ? { onLoginMode: dto.onLoginMode } : {}),
            ...(newDataLimitBytes !== undefined ? { dataLimitBytes: newDataLimitBytes } : {}),
          },
        });

        if (newDataLimitBytes !== undefined) {
          await this.prisma.card.updateMany({
            where: { profileId, status: 'AVAILABLE' },
            data: { dataLimitBytes: newDataLimitBytes },
          });
          await this.prisma.cardBatch.updateMany({
            where: { profileId },
            data: { dataLimitBytes: newDataLimitBytes },
          });
        }
      },
    );

    if (result.status !== OperationExecutionStatus.SUCCESS) {
      this.handleExecutorFailure(result, 'فشل تعديل البروفايل على الراوتر');
    }

    if (newDataLimitBytes !== undefined) {
      try {
        const client = await this.mikrotikClientFactory.getClient(deviceConfig);
        const availableCards = await this.prisma.card.findMany({
          where: { profileId, status: 'AVAILABLE' },
          select: { username: true },
          take: 200,
        });

        for (const card of availableCards) {
          try {
            await client.updateHotspotUser(card.username, {
              limitBytesTotal: newDataLimitBytes ? Number(newDataLimitBytes) : 0,
            });
          } catch {
            // Ignore if card not present on router
          }
        }
      } catch (syncErr) {
        this.logger.warn(`Could not sync updated card limits to router: ${syncErr}`);
      }
    }

    return {
      ...updated,
      price: updated.price ? Number(updated.price) : 0,
      displayName: updated.displayName || updated.name,
      dataLimitBytes: updated.dataLimitBytes ? Number(updated.dataLimitBytes) : null,
      dataLimitGb: updated.dataLimitBytes ? Number(updated.dataLimitBytes) / (1024 * 1024 * 1024) : null,
    };
  }

  async listActiveSessions(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
  ): Promise<HotspotActiveSessionItem[]> {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);

    const client = await this.mikrotikClientFactory.getClient({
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

    return client.listActiveSessions();
  }

  async kickSession(
    tenantId: string,
    deviceId: string,
    sessionId: string,
    username?: string,
    ipAddress?: string,
    userId?: string,
    currentUser?: RequestUser,
  ) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);
    const deviceConfig = this.toDeviceConfig(device);

    const result = await this.executor.executeActiveSessionRemove(
      deviceConfig,
      { id: sessionId, user: username },
      async () => {
        // Record administrative action in AuditLog
        try {
          await this.prisma.auditLog.create({
            data: {
              tenantId,
              userId: userId ?? null,
              action: 'KICK_HOTSPOT_SESSION',
              entity: 'HotspotActiveSession',
              entityId: sessionId,
              newValues: {
                deviceId: device.id,
                deviceName: device.name,
                username: username ?? sessionId,
                ipAddress: ipAddress ?? null,
                timestamp: new Date().toISOString(),
              },
            },
          });
        } catch (_) {}

        // Remove active session cache record if present
        try {
          await (this.prisma as any).hotspotActiveSession?.deleteMany?.({
            where: { deviceId: device.id, sessionId },
          });
        } catch (_) {}
      },
    );

    if (result.status !== OperationExecutionStatus.SUCCESS) {
      this.handleExecutorFailure(result, 'فشل فصل الجلسة على راوتر MikroTik');
    }

    return {
      success: true,
      message: `تم فصل المستخدم "${username || sessionId}" بنجاح من راوتر ${device.name}`,
    };
  }

  async listAllActiveSessions(
    tenantId?: string | null,
    deviceId?: string,
    search?: string,
    currentUser?: RequestUser,
  ): Promise<HotspotActiveSessionsResponseDto> {
    let resolvedTenantId = tenantId;
    if (!resolvedTenantId) {
      const first = await this.prisma.tenant.findFirst({
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      if (first) resolvedTenantId = first.id;
    }

    if (!resolvedTenantId) {
      return {
        data: [],
        total: 0,
        meta: {
          lastUpdated: new Date().toISOString(),
          routers: [],
        },
      };
    }

    const deviceWhere: Prisma.MikroTikDeviceWhereInput = {
      tenantId: resolvedTenantId,
      deletedAt: null,
    };
    if (deviceId) {
      // Assert user access for specific device
      await this.getValidDevice(resolvedTenantId, deviceId, currentUser);
      deviceWhere.id = deviceId;
    } else if (
      currentUser &&
      currentUser.role !== RoleName.SUPER_ADMIN &&
      currentUser.role !== RoleName.TENANT_ADMIN &&
      (currentUser.role as any) !== 'OWNER' &&
      (currentUser.role as any) !== 'ADMIN'
    ) {
      const assigned = await this.prisma.userDeviceAccess.findMany({
        where: { userId: currentUser.id },
        select: { deviceId: true },
      });
      const assignedIds = assigned.map((a) => a.deviceId);
      if (assignedIds.length === 0) {
        return {
          data: [],
          total: 0,
          meta: {
            lastUpdated: new Date().toISOString(),
            routers: [],
          },
        };
      }
      deviceWhere.id = { in: assignedIds };
    }

    const devices = await this.prisma.mikroTikDevice.findMany({
      where: deviceWhere,
    });

    const routerStatuses: Record<string, RouterConnectionStatusDto> = {};
    const rawDeviceSessions: {
      device: (typeof devices)[0];
      client?: any;
      session: HotspotActiveSessionItem;
      routerUser?: HotspotUserItem;
    }[] = [];
    const allUsernames = new Set<string>();

    for (const device of devices) {
      const isPrivateLan =
        device.host === 'localhost' ||
        /^(127\.|192\.168\.|10\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|::1|fc|fd)/.test(
          device.host.trim().toLowerCase(),
        );
      try {
        const client = await this.mikrotikClientFactory.getClient({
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

        const sessions = await client.listActiveSessions();
        const now = new Date();
        routerStatuses[device.id] = {
          id: device.id,
          name: device.name,
          status: 'online',
        };
        DevicesService.updateChannelState(device.id, {
          cloudStatus: 'ONLINE',
          cloudCheckedAt: now,
          lastVerifiedSource:
            device.rosVersion === 'V7' && (device.restPort === 80 || device.restPort === 443)
              ? 'CLOUD_REST'
              : 'CLOUD_API',
          lastVerifiedAt: now,
          activeHotspotSessions: sessions.length,
        });
        if (typeof this.prisma.mikroTikDevice?.update === 'function') {
          await this.prisma.mikroTikDevice
            .update({
              where: { id: device.id },
              data: {
                isOnline: true,
                status: DeviceStatus.ONLINE,
                lastSyncAt: now,
                lastError: null,
              },
            })
            .catch(() => {});
        }

        // Query router users to access cumulative closed-session counters (bytes-in/out)
        let routerUsers: HotspotUserItem[] = [];
        if (sessions.length > 0 && typeof client.listHotspotUsers === 'function') {
          try {
            routerUsers = await client.listHotspotUsers();
          } catch (uErr: any) {
            this.logger.debug(
              `Could not fetch hotspot users from router ${device.id}: ${uErr instanceof Error ? uErr.message : String(uErr)}`,
            );
          }
        }
        const userMap = new Map<string, HotspotUserItem>();
        for (const u of routerUsers) {
          if (u.name) userMap.set(u.name, u);
        }

        for (const s of sessions) {
          const routerUser = userMap.get(s.user);
          rawDeviceSessions.push({ device, client, session: s, routerUser });
          if (s.user) {
            allUsernames.add(s.user);
          }
        }
      } catch (err: any) {
        await this.mikrotikClientFactory?.invalidateClient?.(device.id);
        const errMessage = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Could not poll live sessions from device ${device.id} (${device.name}): ${errMessage}`);
        const now = new Date();
        if (isPrivateLan) {
          DevicesService.updateChannelState(device.id, {
            cloudStatus: 'UNREACHABLE_PRIVATE_LAN',
            cloudCheckedAt: now,
          });
        } else {
          DevicesService.updateChannelState(device.id, {
            cloudStatus: 'ERROR',
            cloudCheckedAt: now,
          });
          if (typeof this.prisma.mikroTikDevice?.update === 'function') {
            await this.prisma.mikroTikDevice
              .update({
                where: { id: device.id },
                data: {
                  isOnline: false,
                  status: DeviceStatus.ERROR,
                  lastError: errMessage,
                },
              })
              .catch(() => {});
          }
        }
        routerStatuses[device.id] = {
          id: device.id,
          name: device.name,
          status: 'unreachable',
          error: errMessage,
        };
      }
    }

    // Batch query linked cards and profiles in DB for this tenant.
    // RC-07: BOTH maps are keyed by (deviceId, key). The tenant-wide
    // `@@unique([tenantId, deviceId, username])` allows the SAME username (and
    // the SAME profile name) to exist on two routers with different values, so
    // keying by name/username alone let Router B's session resolve Router A's
    // rate limit, data cap and validity.
    const usernamesList = Array.from(allUsernames);
    const polledDeviceIds = rawDeviceSessions.map((r) => r.device.id);
    const [cards, tenantProfiles] = await Promise.all([
      usernamesList.length > 0
        ? this.prisma.card.findMany({
            where: {
              tenantId: resolvedTenantId,
              username: { in: usernamesList },
              ...(polledDeviceIds.length > 0 ? { deviceId: { in: polledDeviceIds } } : {}),
            },
            include: {
              profile: true,
              batch: true,
            },
          })
        : [],
      this.prisma.hotspotProfile.findMany({
        where: {
          tenantId: resolvedTenantId,
          ...(polledDeviceIds.length > 0 ? { deviceId: { in: polledDeviceIds } } : {}),
        },
      }),
    ]);

    const scopedKey = (deviceId: string, key: string) => deviceId + '::' + key;

    const cardMap = new Map<string, (typeof cards)[0]>();
    for (const card of cards) {
      cardMap.set(scopedKey(card.deviceId, card.username), card);
    }

    const profileMapByName = new Map<string, (typeof tenantProfiles)[0]>();
    for (const p of tenantProfiles) {
      profileMapByName.set(scopedKey(p.deviceId, p.name), p);
    }

    const results: EnrichedHotspotSessionDto[] = [];
    const nowIso = new Date().toISOString();

    for (const { device, client, session: s, routerUser } of rawDeviceSessions) {
      // Every lookup is scoped to the router this session actually came from.
      const card = cardMap.get(scopedKey(device.id, s.user));
      const cardProfileName = card?.profile?.name;
      const matchedProfile =
        card?.profile ||
        (cardProfileName
          ? profileMapByName.get(scopedKey(device.id, cardProfileName))
          : undefined) ||
        profileMapByName.get(scopedKey(device.id, 'default'));

      const profileName = card?.profile?.name || matchedProfile?.name || 'default';
      const rawRateLimit = card?.profile?.rateLimit || matchedProfile?.rateLimit || null;
      const parsedRates = parseRateLimit(rawRateLimit);

      const consumption = calculateConsumptionAndQuota({
        sessionBytesIn: s.bytesIn,
        sessionBytesOut: s.bytesOut,
        cumulativeUserBytesIn: routerUser?.bytesIn ?? null,
        cumulativeUserBytesOut: routerUser?.bytesOut ?? null,
        cardDataLimitBytes: card?.dataLimitBytes ?? null,
        profileDataLimitBytes: matchedProfile?.dataLimitBytes ?? null,
        routerLimitBytesTotal: s.limitBytesTotal ?? routerUser?.limitBytesTotal ?? null,
        hasKnownPlanOrProfile: Boolean(card || matchedProfile),
      });

      const validity = calculateValidityAndTime({
        uptimeStr: s.uptime,
        sessionTimeLeftStr: s.sessionTimeLeft,
        cardActivatedAt: card?.activatedAt,
        cardExpiresAt: card?.expiresAt,
        cardTimeLimit: card?.timeLimit,
        profileSessionTimeout: matchedProfile?.sessionTimeout,
        validityDays: card?.validityDays,
      });

      // 1. If card was not activated yet and is now running an active session, record first login & expiration
      if (card && !card.activatedAt) {
        const activatedAt = new Date();
        const updateData: any = {
          activatedAt,
          status: 'ACTIVE',
        };
        if (card.validityDays && !card.expiresAt) {
          updateData.expiresAt = new Date(activatedAt.getTime() + card.validityDays * 86400 * 1000);
          card.expiresAt = updateData.expiresAt;
        }
        card.activatedAt = activatedAt;
        card.status = 'ACTIVE' as any;
        if (typeof (this.prisma.card as any)?.update === 'function') {
          this.prisma.card
            .update({
              where: { id: card.id },
              data: updateData,
            })
            .catch((err) => this.logger.debug(`Could not update card activation: ${err.message}`));
        }
      }

      // 2. If card is expired or validity.isExpired, kick session and disable user on router
      if (card && ((card.expiresAt && card.expiresAt.getTime() <= Date.now()) || validity.isExpired)) {
        if (client) {
          if (typeof client.removeActiveSession === 'function') {
            client.removeActiveSession(s.id || s.sessionId).catch(() => {});
          }
          if (typeof client.disableHotspotUser === 'function') {
            client.disableHotspotUser(card.username).catch(() => {});
          }
        }
        if (card.status !== ('EXPIRED' as any)) {
          if (typeof (this.prisma.card as any)?.update === 'function') {
            this.prisma.card
              .update({
                where: { id: card.id },
                data: { status: 'EXPIRED' },
              })
              .catch(() => {});
          }
        }
      }

      results.push({
        id: s.id || s.sessionId || `${device.id}_${s.user}`,
        user: s.user || 'مستخدم',
        address: s.address || '',
        macAddress: s.macAddress || '',
        uptime: validity.sessionUptime,
        uptimeSeconds: validity.sessionUptimeSeconds,
        bytesIn: s.bytesIn || 0,
        bytesOut: s.bytesOut || 0,
        sessionId: s.sessionId,
        server: s.server,
        loginBy: s.loginBy,

        deviceId: device.id,
        deviceName: device.name,
        routerStatus: 'online',

        profileName,
        rateLimit: rawRateLimit,
        downloadSpeedLimit: parsedRates.downloadSpeedLimit,
        uploadSpeedLimit: parsedRates.uploadSpeedLimit,
        downloadSpeedLimitBps: parsedRates.downloadSpeedLimitBps,
        uploadSpeedLimitBps: parsedRates.uploadSpeedLimitBps,
        isUnlimitedSpeed: parsedRates.isUnlimitedSpeed,

        totalQuotaBytes: consumption.totalQuotaBytes,
        consumedBytes: consumption.consumedBytes,
        remainingBytes: consumption.remainingBytes,
        consumptionPercentage: consumption.consumptionPercentage,
        isUnlimitedQuota: consumption.isUnlimitedQuota,
        isQuotaExhausted: consumption.isQuotaExhausted,
        isUnknownQuota: consumption.isUnknownQuota,

        timeLimit: validity.timeLimit,
        sessionTimeLeft: validity.sessionTimeLeft,
        remainingTimeSeconds: validity.remainingTimeSeconds,
        expiresAt: validity.expiresAt,
        isUnlimitedTime: validity.isUnlimitedTime,
        isExpired: validity.isExpired,

        connectionStatus: 'connected',
        lastSeen: nowIso,
      });
    }

    // Apply filtering if search parameter provided
    let filtered = results;
    if (search && search.trim().length > 0) {
      const query = search.trim().toLowerCase();
      const cleanMacQuery = query.replace(/[:-]/g, '');
      filtered = results.filter((s) => {
        const userMatch = s.user.toLowerCase().includes(query);
        const ipMatch = s.address.toLowerCase().includes(query);
        const profileMatch = s.profileName.toLowerCase().includes(query);
        const macRaw = s.macAddress.toLowerCase();
        const cleanMacRaw = macRaw.replace(/[:-]/g, '');
        const macMatch =
          macRaw.includes(query) || (cleanMacQuery.length > 2 && cleanMacRaw.includes(cleanMacQuery));
        return userMatch || ipMatch || macMatch || profileMatch;
      });
    }

    return {
      data: filtered,
      total: filtered.length,
      meta: {
        lastUpdated: nowIso,
        routers: Object.values(routerStatuses),
      },
    };
  }

  async kickTenantSession(
    tenantId?: string | null,
    sessionId?: string,
    deviceId?: string,
    username?: string,
    ipAddress?: string,
    userId?: string,
  ) {
    if (!sessionId) {
      throw new NotFoundException({
        code: 'SESSION_ID_REQUIRED',
        message: 'معرف الجلسة مطلوب لإجراء عملية الفصل',
      });
    }

    let resolvedTenantId = tenantId;
    if (!resolvedTenantId) {
      const first = await this.prisma.tenant.findFirst({
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      if (first) resolvedTenantId = first.id;
    }

    if (!resolvedTenantId) {
      throw new NotFoundException({
        code: 'TENANT_NOT_FOUND',
        message: 'المستأجر غير موجود',
      });
    }

    if (deviceId) {
      return this.kickSession(resolvedTenantId, deviceId, sessionId, username, ipAddress, userId);
    }

    const devices = await this.prisma.mikroTikDevice.findMany({
      where: { tenantId: resolvedTenantId, deletedAt: null },
    });

    for (const device of devices) {
      try {
        const res = await this.kickSession(resolvedTenantId, device.id, sessionId, username, ipAddress, userId);
        return res;
      } catch (_) {}
    }

    throw new NotFoundException({
      code: 'SESSION_NOT_FOUND',
      message: `لم يتم العثور على جلسة نشطة للمستخدم على أجهزة الراوتر المتاحة`,
    });
  }

  private resolveOnLoginScript(
    mode?: 'NONE' | 'RICHMAN' | 'CUSTOM',
    customScript?: string,
  ): string | undefined {
    if (mode === 'NONE') return '';
    if (mode === 'RICHMAN') return RICHMAN_ON_LOGIN_SCRIPT;
    if (mode === 'CUSTOM') return customScript ?? '';
    return customScript;
  }

  async listIpPools(tenantId: string, deviceId: string, currentUser?: RequestUser) {
    const device = await this.getValidDevice(tenantId, deviceId, currentUser);
    if (!device.isOnline && device.status !== DeviceStatus.ONLINE) {
      throw new BadGatewayException({
        code: 'ROUTER_OFFLINE',
        message: 'الراوتر غير متصل حالياً (Offline). تعذر جلب قوائم العناوين (IP Pools).',
      });
    }
    const deviceConfig = this.toDeviceConfig(device);
    const result = await this.executor.executeCustom<any[], unknown>({
      deviceConfig,
      operationType: 'UPDATE',
      resourceType: 'HOTSPOT_PROFILE',
      resourceIdentifier: deviceId,
      execute: async (client) => {
        if (typeof (client as any).listIpPools === 'function') {
          return (client as any).listIpPools();
        }
        return [];
      },
      verify: async () => ({ verified: true }),
    });
    return result.data ?? [];
  }
}
