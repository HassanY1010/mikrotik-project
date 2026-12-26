import {
  Injectable,
  NotFoundException,
  BadRequestException,
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../core/database/prisma.service';
import { EncryptionService } from '../../../core/security/encryption.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import { MikrotikOperationExecutorService } from '../../../core/mikrotik/services/mikrotik-operation-executor.service';
import {
  DeviceConnectionConfig,
  OperationExecutionStatus,
} from '../../../core/mikrotik/interfaces/mikrotik-operation.interface';
import { CardCodeGeneratorService } from './card-code-generator.service';
import { DevicesService } from '../../devices/devices.service';
import { CreateBatchDto } from '../dto/create-batch.dto';
import { UpdateCardStatusDto } from '../dto/update-card-status.dto';
import { BulkDeleteCardsDto } from '../dto/bulk-delete-cards.dto';
import { BulkActivateCardsDto } from '../dto/bulk-activate-cards.dto';
import { BulkDisableCardsDto } from '../dto/bulk-disable-cards.dto';
import { CardStatus, CardBatchStatus, SyncStatus, PrintJobStatus, Prisma } from '@prisma/client';
import { QuotasService } from './quotas.service';
import { normalizeValidityDuration } from '../../../common/utils/validity-duration.util';
import { RoleName } from '@mikrotik-saas/shared-types';
import {
  parseRateLimit,
  calculateConsumptionAndQuota,
  calculateValidityAndTime,
} from '../../hotspot/utils/hotspot-parser.util';

export interface BulkActivateResult {
  success: boolean;
  totalRequested: number;
  activatedCount: number;
  failedCount: number;
  alreadyActiveCount: number;
  details: {
    activated: Array<{ id: string; username: string; status: string }>;
    failed: Array<{ id: string; username: string; reason: string }>;
    alreadyActive: Array<{ id: string; username: string; status: string }>;
  };
  message: string;
}

export interface BulkDisableResult {
  success: boolean;
  totalRequested: number;
  disabledCount: number;
  failedCount: number;
  alreadyDisabledCount: number;
  skippedCount: number;
  details: {
    disabled: Array<{ id: string; username: string; status: string }>;
    failed: Array<{ id: string; username: string; reason: string }>;
    alreadyDisabled: Array<{ id: string; username: string; status: string }>;
    skipped: Array<{ id: string; username: string; reason: string }>;
  };
  message: string;
}

export interface CardDetailResponse {
  id: string;
  batchId: string | null;
  batchNumber: string | null;
  serialNumber: string;
  username: string;
  pinCode: string | null;
  clearPassword: string | null;
  price: number;
  status: CardStatus;
  lifecycleStatus: 'NEW' | 'USED' | 'EXPIRED' | 'DISABLED' | 'SOLD';
  syncStatus: SyncStatus;

  profileId: string | null;
  profileName: string;
  profileSessionTimeout: string | null;
  profileDataLimitBytes: number | null;
  isCustomQuota: boolean;

  rateLimit: string | null;
  downloadSpeedLimit: string | null;
  uploadSpeedLimit: string | null;
  isUnlimitedSpeed: boolean;

  validityDays: number | null;
  timeLimit: string | null;
  effectiveTimeLimit: string | null;
  dataLimitBytes: number | null;
  effectiveDataLimitBytes: number | null;
  isUnlimitedQuota: boolean;

  createdAt: Date;
  soldAt: Date | null;
  activatedAt: Date | null;
  expiresAt: Date | null;

  deviceId: string;
  deviceName: string | null;
  routerOnline: boolean;
  isOnline: boolean | null;

  hasLiveAccounting: boolean;
  consumedBytes: number | null;
  remainingBytes: number | null;
  consumptionPercentage: number | null;
  sessionUptime: string | null;
  sessionTimeLeft: string | null;
}

export interface BulkDeleteResult {
  success: boolean;
  deletedCount: number;
  pendingCount: number;
  skippedCount: number;
  failedCount: number;
  mikrotikRemovedCount: number;
  mikrotikPendingCount: number;
  details: {
    deletedIds: string[];
    pendingIds: string[];
    skipped: Array<{ id: string; username: string; reason: string }>;
    failed: Array<{ id: string; reason: string }>;
  };
  message: string;
}

export interface CardBatchSummary {
  id: string;
  tenantId: string;
  deviceId: string;
  deviceName: string;
  profileId: string | null;
  profileName: string;
  batchNumber: string;
  totalCards: number;
  availableCards: number;
  soldCards: number;
  activeCards: number;
  disabledCards: number;
  expiredCards: number;
  price: number;
  status: CardBatchStatus;
  createdAt: Date;
}

export interface CardItemResponse {
  id: string;
  batchId: string | null;
  serialNumber: string;
  username: string;
  pinCode: string | null;
  price: number;
  status: CardStatus;
  validityDays: number | null;
  timeLimit: string | null;
  dataLimitBytes: number | null;
  syncStatus: SyncStatus;
  soldAt: Date | null;
  activatedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}

@Injectable()
export class CardsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CardsService.name);
  private pendingRetryInterval?: NodeJS.Timeout;

  // Legal status transitions mapping
  private readonly LEGAL_TRANSITIONS: Record<CardStatus, CardStatus[]> = {
    [CardStatus.GENERATED]: [CardStatus.AVAILABLE, CardStatus.DISABLED],
    [CardStatus.AVAILABLE]: [CardStatus.SOLD, CardStatus.DISABLED],
    [CardStatus.SOLD]: [CardStatus.ACTIVE, CardStatus.DISABLED],
    [CardStatus.ACTIVE]: [CardStatus.EXPIRED, CardStatus.DISABLED],
    [CardStatus.EXPIRED]: [],
    [CardStatus.DISABLED]: [CardStatus.AVAILABLE, CardStatus.ACTIVE],
  };

  // Concurrency guard sets
  private readonly activeCardLocks = new Set<string>();
  private readonly activeRetryTenantLocks = new Set<string>();

  onModuleInit() {
    // Automated background worker: retries pending router deletions and expires cards every 5 minutes
    if (process.env.NODE_ENV !== 'test') {
      this.pendingRetryInterval = setInterval(() => {
        this.processAllPendingDeletions().catch((err) => {
          this.logger.error(`Periodic pending deletions cleanup failed: ${err}`);
        });
        this.processAllExpiredCards().catch((err) => {
          this.logger.error(`Periodic expired cards reconciliation failed: ${err}`);
        });
      }, 5 * 60 * 1000);
      this.pendingRetryInterval.unref();
    }
  }

  onModuleDestroy() {
    if (this.pendingRetryInterval) {
      clearInterval(this.pendingRetryInterval);
    }
  }

  /**
   * Scans all tenants for cards with PENDING_ROUTER_DELETION and executes cleanup.
   */
  async processAllPendingDeletions(): Promise<void> {
    const pendingCards = await this.prisma.card.findMany({
      where: {
        status: CardStatus.DISABLED,
        syncError: { contains: 'PENDING_ROUTER_DELETION' },
      },
      select: { tenantId: true },
      distinct: ['tenantId'],
    });

    for (const { tenantId } of pendingCards) {
      try {
        await this.retryPendingDeletions(tenantId);
      } catch (_) {}
    }
  }

  /**
   * Scans all tenants for cards whose validity has expired or are pending router expiration.
   */
  async processAllExpiredCards(): Promise<void> {
    const now = new Date();
    const expiredCards = await this.prisma.card.findMany({
      where: {
        expiresAt: { lte: now },
        OR: [
          { status: { not: CardStatus.EXPIRED } },
          { syncError: { contains: 'PENDING_ROUTER_EXPIRATION' } },
        ],
      },
      select: { tenantId: true },
      distinct: ['tenantId'],
    });

    for (const { tenantId } of expiredCards) {
      try {
        await this.checkAndExpireCards(tenantId);
      } catch (_) {}
    }
  }

  /**
   * Strictly differentiates true RouterOS 404 / 'no such item' from network,
   * authentication, permission, and timeout errors.
   */
  isHotspotUserNotFoundError(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error);
    const lower = msg.toLowerCase();

    // 1. Exclude all connectivity, network, and transport errors
    if (
      lower.includes('enotfound') ||
      lower.includes('ehostunreach') ||
      lower.includes('etimedout') ||
      lower.includes('econnrefused') ||
      lower.includes('econnreset') ||
      lower.includes('timeout') ||
      lower.includes('aborted') ||
      lower.includes('network') ||
      lower.includes('socket closed') ||
      lower.includes('connection failed')
    ) {
      return false;
    }

    // 2. Exclude authentication and authorization / permission errors
    if (
      lower.includes('401') ||
      lower.includes('403') ||
      lower.includes('unauthorized') ||
      lower.includes('forbidden') ||
      lower.includes('bad login') ||
      lower.includes('authentication failed') ||
      lower.includes('not enough permissions') ||
      lower.includes('permission denied')
    ) {
      return false;
    }

    // 3. Exclude proxy, web server, and generic routing errors
    if (
      lower.includes('<!doctype') ||
      lower.includes('<html') ||
      lower.includes('nginx') ||
      lower.includes('apache') ||
      lower.includes('caddy') ||
      lower.includes('cannot get') ||
      lower.includes('cannot post') ||
      lower.includes('cannot delete') ||
      lower.includes('route not found') ||
      lower.includes('not implemented')
    ) {
      return false;
    }

    // 4. True HotSpot user absence indicators:
    // - In RouterOS API: trap with 'no such item' or 'does not exist'
    // - In RouterOS REST: 404 specifically targeting '/ip/hotspot/user' with RouterOS JSON payload or 'no such item'
    const isNoSuchItem = lower.includes('no such item') || lower.includes('does not exist');
    const isSpecificHotspotRest404 =
      lower.includes('404') &&
      (lower.includes('/ip/hotspot/user') || lower.includes('no such item') || lower.includes('detail'));

    return isNoSuchItem || isSpecificHotspotRest404;
  }

  private readonly mikrotikExecutor: MikrotikOperationExecutorService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryptionService: EncryptionService,
    private readonly mikrotikClientFactory: MikrotikClientFactory,
    private readonly codeGenerator: CardCodeGeneratorService,
    private readonly quotasService: QuotasService,
    @Optional() mikrotikExecutor?: MikrotikOperationExecutorService,
  ) {
    this.mikrotikExecutor = mikrotikExecutor || new MikrotikOperationExecutorService(mikrotikClientFactory);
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

  async createBatch(tenantId?: string | null, userId?: string | null, dto?: CreateBatchDto) {
    if (!dto) {
      throw new BadRequestException('Batch creation payload is required');
    }

    // 1. Resolve tenantId strictly without cross-tenant leak
    let resolvedTenantId = tenantId;
    if (!resolvedTenantId && dto.profileId) {
      const p = await this.prisma.hotspotProfile.findFirst({
        where: { id: dto.profileId },
        select: { tenantId: true },
      });
      if (p) {
        resolvedTenantId = p.tenantId;
      }
    }

    if (!resolvedTenantId) {
      throw new NotFoundException({
        code: 'TENANT_NOT_FOUND',
        message: 'تعذر تحديد هوية المنظمة/الشبكة لتوليد الدفعة',
      });
    }

    // Resolve userId if not provided
    let effectiveUserId = userId;
    if (!effectiveUserId) {
      const u = await this.prisma.user.findFirst({
        where: { tenantId: resolvedTenantId, deletedAt: null },
      });
      effectiveUserId = u?.id ?? 'system';
    }

    // 2. Resolve deviceId: if not provided, look up from profile or tenant's active device
    let effectiveDeviceId = dto.deviceId;
    if (!effectiveDeviceId) {
      const p = await this.prisma.hotspotProfile.findFirst({
        where: { id: dto.profileId, tenantId: resolvedTenantId },
      });
      if (p) {
        effectiveDeviceId = p.deviceId;
      }
    }

    if (!effectiveDeviceId) {
      const firstDevice = await this.prisma.mikroTikDevice.findFirst({
        where: { tenantId: resolvedTenantId, deletedAt: null },
      });
      if (!firstDevice) {
        throw new NotFoundException({
          code: 'DEVICE_NOT_FOUND',
          message: 'يجب إضافة راوتر ميكروتيك أولاً قبل توليد الكروت',
        });
      }
      effectiveDeviceId = firstDevice.id;
    }

    // 3. Verify device and profile in parallel
    const [device, profile] = await Promise.all([
      this.prisma.mikroTikDevice.findFirst({
        where: { id: effectiveDeviceId, tenantId: resolvedTenantId, deletedAt: null },
      }),
      this.prisma.hotspotProfile.findFirst({
        where: {
          id: dto.profileId,
          tenantId: resolvedTenantId,
          deviceId: effectiveDeviceId,
        },
      }),
    ]);

    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `Device with ID ${effectiveDeviceId} was not found for this tenant`,
      });
    }

    if (userId && userId !== 'system') {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: { role: true },
      });
      if (
        user &&
        user.role.name !== RoleName.SUPER_ADMIN &&
        user.role.name !== RoleName.TENANT_ADMIN &&
        (user.role.name as any) !== 'OWNER' &&
        (user.role.name as any) !== 'ADMIN'
      ) {
        const access = await this.prisma.userDeviceAccess.findUnique({
          where: {
            userId_deviceId: {
              userId,
              deviceId: effectiveDeviceId,
            },
          },
        });
        if (!access) {
          throw new ForbiddenException({
            code: 'DEVICE_ACCESS_DENIED',
            message: 'ليس لديك صلاحية لتوليد كروت على هذا الراوتر',
          });
        }
      }
    }

    if (!profile) {
      throw new NotFoundException({
        code: 'PROFILE_NOT_FOUND',
        message: `Hotspot profile with ID ${dto.profileId} was not found`,
      });
    }

    const effectiveTotalCards = dto.totalCards || dto.quantity || 100;
    const effectiveLength = dto.length || dto.codeLength || 8;
    const effectivePrice = dto.price !== undefined && dto.price !== null ? dto.price : 0;

    // Resolve template if passed
    const effectiveTemplateId = (dto.templateId || dto.cardTemplateId || '').trim();
    let matchedTemplate: { id: string; name: string; themePreset: string | null; widthMm: number } | null = null;
    if (effectiveTemplateId) {
      // Check if this is a client-side/offline imported template (e.g. imported-*, media-*, local-*)
      const isClientSideTemplate = /^(imported|media|local)-/i.test(effectiveTemplateId);
      if (!isClientSideTemplate) {
        matchedTemplate = await this.prisma.cardTemplate.findFirst({
          where: { id: effectiveTemplateId, tenantId: resolvedTenantId },
          select: { id: true, name: true, themePreset: true, widthMm: true },
        });
        if (!matchedTemplate) {
          throw new NotFoundException({
            code: 'TEMPLATE_NOT_FOUND',
            message: `قالب تصميم الكروت المحدد (${effectiveTemplateId}) غير موجود أو تم حذفه`,
          });
        }
      }
    }

    const resolvedThemePreset = matchedTemplate?.themePreset || dto.themePreset || 'FOOTBALL';

    const batchNumber = this.codeGenerator.generateBatchNumber();

    let timeLimit: string | null = null;
    if (dto.durationMode === 'OPEN') {
      if (dto.durationValue !== undefined && dto.durationValue !== null) {
        throw new BadRequestException({
          code: 'INVALID_DURATION_CONFIGURATION',
          message: 'durationValue must not be provided when durationMode is OPEN',
        });
      }
      timeLimit = null;
    } else if (dto.durationMode === 'MINUTE' || dto.durationMode === 'HOUR' || dto.durationMode === 'DAY') {
      if (dto.durationValue === undefined || dto.durationValue === null || !Number.isInteger(dto.durationValue) || dto.durationValue < 1) {
        throw new BadRequestException({
          code: 'INVALID_DURATION_VALUE',
          message: 'durationValue must be a positive integer for MINUTE, HOUR, or DAY mode',
        });
      }
      const unitMap = { MINUTE: 'm', HOUR: 'h', DAY: 'd' } as const;
      timeLimit = `${dto.durationValue}${unitMap[dto.durationMode]}`;
    } else {
      timeLimit = dto.timeLimit ? normalizeValidityDuration(dto.timeLimit) : null;
    }

    let dataLimitBytes: bigint | null = null;
    if (dto.quotaMode === 'OPEN') {
      if (dto.quotaValue !== undefined && dto.quotaValue !== null) {
        throw new BadRequestException({
          code: 'INVALID_QUOTA_CONFIGURATION',
          message: 'quotaValue must not be provided when quotaMode is OPEN',
        });
      }
      dataLimitBytes = null;
    } else if (dto.quotaMode === 'MB') {
      if (dto.quotaValue === undefined || dto.quotaValue === null || !Number.isInteger(dto.quotaValue) || dto.quotaValue < 1) {
        throw new BadRequestException({
          code: 'INVALID_QUOTA_VALUE',
          message: 'quotaValue must be a positive integer for MB mode',
        });
      }
      dataLimitBytes = BigInt(dto.quotaValue) * BigInt(1048576);
    } else if (dto.quotaMode === 'GB') {
      if (dto.quotaValue === undefined || dto.quotaValue === null || !Number.isInteger(dto.quotaValue) || dto.quotaValue < 1) {
        throw new BadRequestException({
          code: 'INVALID_QUOTA_VALUE',
          message: 'quotaValue must be a positive integer for GB mode',
        });
      }
      dataLimitBytes = BigInt(dto.quotaValue) * BigInt(1073741824);
    } else {
      dataLimitBytes = dto.dataLimitMb ? BigInt(dto.dataLimitMb) * BigInt(1048576) : null;
    }

    // 4. Atomic transaction: Lock subscription quota, create batch and cards in DB
    const { quotaInfo, batch, cardDataToInsert, plainCredentials } = await this.prisma.$transaction(
      async (tx) => {
        // Enforce quota limits with concurrency-safe row lock
        const quota = await this.quotasService.checkAndLockQuota(tx, resolvedTenantId, effectiveTotalCards);

        // Create batch record in PROCESSING state
        const batchRecord = await tx.cardBatch.create({
          data: {
            tenantId: resolvedTenantId,
            deviceId: effectiveDeviceId,
            profileId: dto.profileId,
            batchNumber,
            totalCards: effectiveTotalCards,
            prefix: dto.prefix ?? null,
            length: effectiveLength,
            pattern: dto.pattern ?? 'NUMERIC',
            price: new Prisma.Decimal(effectivePrice),
            validityDays: dto.validityDays ?? null,
            timeLimit,
            dataLimitBytes,
            status: CardBatchStatus.PROCESSING,
            themePreset: resolvedThemePreset,
            createdById: effectiveUserId,
          },
        });

        if (matchedTemplate) {
          try {
            const printerType = (matchedTemplate.widthMm ?? 85) <= 80 ? 'THERMAL' : 'A4_SHEET';
            await tx.printJob.create({
              data: {
                tenantId: resolvedTenantId,
                templateId: matchedTemplate.id,
                cardBatchId: batchRecord.id,
                printerType,
                status: PrintJobStatus.PENDING,
                totalCards: effectiveTotalCards,
                createdById: effectiveUserId,
              },
            });
          } catch (pjErr) {
            this.logger.warn(`PrintJob link for template ${matchedTemplate.id} skipped: ${pjErr}`);
          }
        }

        // Generate unique card codes via CSPRNG
        let usernames = this.codeGenerator.generateBatchCodes(
          effectiveTotalCards,
          {
            length: effectiveLength,
            pattern: dto.pattern ?? 'NUMERIC',
            prefix: dto.prefix,
          },
        );

        const collisions = (await tx.card.findMany({
          where: {
            tenantId: resolvedTenantId,
            deviceId: effectiveDeviceId,
            username: { in: usernames },
          },
          select: { username: true },
        })) ?? [];

        if (collisions.length > 0) {
          const collisionSet = new Set(collisions.map((c) => c.username));
          const valid = usernames.filter((u) => !collisionSet.has(u));
          const replacements = this.codeGenerator.generateBatchCodes(
            collisions.length,
            {
              length: effectiveLength,
              pattern: dto.pattern ?? 'NUMERIC',
              prefix: dto.prefix,
            },
            new Set([...valid, ...collisionSet]),
          );
          usernames = [...valid, ...replacements];
        }

        const cardsToInsert: Prisma.CardCreateManyInput[] = [];
        const plainCreds: Array<{ username: string; password: string }> = [];
        const isSinglePin = dto.singleUserPin === true || dto.singleCredential === true;

        for (let i = 0; i < usernames.length; i++) {
          const username = usernames[i];
          let password = '';
          if (isSinglePin) {
            password = username;
          } else if (dto.passwordPattern === 'NONE') {
            password = '';
          } else if (dto.passwordPattern && dto.passwordPattern !== 'NUMERIC') {
            password = this.codeGenerator.generateCode({
              length: dto.passwordLength || 4,
              pattern: dto.passwordPattern as any,
            });
          } else {
            password = this.codeGenerator.generatePin(dto.passwordLength || 4);
          }
          const pinCode = password;

          const { ciphertext, iv, authTag } = this.encryptionService.encrypt(password);
          const serialNumber = this.codeGenerator.generateSerialNumber(batchNumber, i + 1);
          const cardId = randomUUID();

          cardsToInsert.push({
            id: cardId,
            tenantId: resolvedTenantId,
            batchId: batchRecord.id,
            deviceId: effectiveDeviceId,
            profileId: dto.profileId,
            username,
            passwordEncrypted: ciphertext,
            iv,
            authTag,
            pinCode,
            serialNumber,
            price: new Prisma.Decimal(effectivePrice),
            validityDays: dto.validityDays ?? null,
            timeLimit,
            dataLimitBytes,
            status: CardStatus.AVAILABLE,
            syncStatus: SyncStatus.PENDING,
          });

          plainCreds.push({ username, password });
        }

        // Bulk insert cards in PostgreSQL
        await tx.card.createMany({
          data: cardsToInsert,
        });

        return {
          quotaInfo: quota,
          batch: batchRecord,
          cardDataToInsert: cardsToInsert,
          plainCredentials: plainCreds,
        };
      },
      { timeout: 15000 },
    );

    // 5. Synchronize with RouterOS if requested, device is online, and not local-only Private LAN
    let syncedCount = 0;
    let syncError: string | null = null;
    const syncedUsernames: string[] = [];
    const failedUsernames: string[] = [];
    let routerSyncStatus: 'SYNCED' | 'PARTIAL' | 'FAILED' | 'PENDING_OFFLINE' = 'PENDING_OFFLINE';
    const isLocalPrivateLan = Boolean(DevicesService?.isLocalOnlyPrivateLan?.(device.id));

    if (dto.syncToRouter !== false && device.isOnline && !isLocalPrivateLan) {
      try {
        const deviceConfig = this.toDeviceConfig(device);

        for (const cred of plainCredentials) {
          const opResult = await this.mikrotikExecutor.executeHotspotUserCreate(
            deviceConfig,
            {
              name: cred.username,
              password: cred.password,
              profile: profile.name,
              limitUptime: timeLimit ?? profile.sessionTimeout ?? undefined,
              limitBytesTotal:
                dataLimitBytes != null
                  ? Number(dataLimitBytes)
                  : profile.dataLimitBytes != null
                    ? Number(profile.dataLimitBytes)
                    : undefined,
              comment: batchNumber,
            },
          );

          if (opResult.status === OperationExecutionStatus.SUCCESS) {
            syncedCount++;
            syncedUsernames.push(cred.username);
          } else {
            const errStr = opResult.errorArabic || opResult.error || 'Failed to sync';
            this.logger.warn(`Failed to sync card ${cred.username} to router: ${errStr}`);
            failedUsernames.push(cred.username);
          }
        }

        // Mark successfully synced cards
        if (syncedUsernames.length > 0) {
          await this.prisma.card.updateMany({
            where: { batchId: batch.id, username: { in: syncedUsernames } },
            data: { syncStatus: SyncStatus.SYNCED, syncError: null },
          });
        }

        // Mark failed cards
        if (failedUsernames.length > 0) {
          await this.prisma.card.updateMany({
            where: { batchId: batch.id, username: { in: failedUsernames } },
            data: {
              syncStatus: SyncStatus.FAILED,
              syncError: 'Failed to provision on MikroTik HotSpot user list',
            },
          });
        }

        // Accurately determine batch status and routerSyncStatus
        let finalBatchStatus: CardBatchStatus;
        if (syncedCount === effectiveTotalCards) {
          finalBatchStatus = CardBatchStatus.COMPLETED;
          routerSyncStatus = 'SYNCED';
        } else if (syncedCount > 0) {
          finalBatchStatus = CardBatchStatus.COMPLETED;
          routerSyncStatus = 'PARTIAL';
        } else {
          finalBatchStatus = CardBatchStatus.FAILED;
          routerSyncStatus = 'FAILED';
        }

        await this.prisma.cardBatch.update({
          where: { id: batch.id },
          data: { status: finalBatchStatus },
        });
      } catch (routerErr: any) {
        await this.mikrotikClientFactory?.invalidateClient?.(device.id);
        syncError = routerErr instanceof Error ? routerErr.message : String(routerErr);
        this.logger.error(`Batch ${batchNumber} router synchronization failed: ${syncError}`);

        await this.prisma.card.updateMany({
          where: { batchId: batch.id },
          data: {
            syncStatus: SyncStatus.FAILED,
            syncError,
          },
        });

        await this.prisma.cardBatch.update({
          where: { id: batch.id },
          data: { status: CardBatchStatus.FAILED },
        });

        routerSyncStatus = 'FAILED';
      }
    } else {
      // Offline mode or sync disabled: cards stored in DB in PENDING status
      routerSyncStatus = 'PENDING_OFFLINE';
      await this.prisma.cardBatch.update({
        where: { id: batch.id },
        data: { status: CardBatchStatus.COMPLETED },
      });
    }

    const updatedBatch = await this.prisma.cardBatch.findUnique({
      where: { id: batch.id },
      include: {
        device: { select: { name: true } },
        profile: { select: { name: true } },
      },
    });

    const failedCount = routerSyncStatus === 'PENDING_OFFLINE' ? 0 : Math.max(0, effectiveTotalCards - syncedCount);
    const finalUsedCards = quotaInfo.usedCards + (routerSyncStatus === 'FAILED' ? 0 : effectiveTotalCards);
    const finalRemainingCards = quotaInfo.isUnlimited
      ? null
      : Math.max(0, (quotaInfo.cardLimit ?? 0) - finalUsedCards);
    const isFullySynced = syncedCount === effectiveTotalCards && routerSyncStatus === 'SYNCED';

    return {
      batch: {
        id: updatedBatch?.id ?? batch.id,
        batchNumber: updatedBatch?.batchNumber ?? batch.batchNumber,
        totalCards: updatedBatch?.totalCards ?? effectiveTotalCards,
        deviceName: updatedBatch?.device?.name ?? device.name,
        profileName: updatedBatch?.profile?.name ?? profile.name,
        price: Number(updatedBatch?.price ?? dto.price ?? 0),
        status: updatedBatch?.status ?? CardBatchStatus.COMPLETED,
        syncedToRouter: isFullySynced,
        routerSyncStatus,
        syncedCount,
        failedCount,
        syncError,
        themePreset: updatedBatch?.themePreset ?? resolvedThemePreset,
        templateId: matchedTemplate?.id ?? (effectiveTemplateId.length > 0 ? effectiveTemplateId : null),
        templateName: matchedTemplate?.name ?? null,
        createdAt: updatedBatch?.createdAt ?? new Date(),
      },
      quota: {
        limit: quotaInfo.cardLimit,
        used: finalUsedCards,
        remaining: finalRemainingCards,
        isUnlimited: quotaInfo.isUnlimited,
        resetsAt: quotaInfo.cycleEnd?.toISOString?.() ?? new Date().toISOString(),
      },
      syncedToRouter: isFullySynced,
      routerSyncStatus,
      syncedCount,
      failedCount,
      syncError,
      cards: cardDataToInsert.map((c, i) => {
        const isSynced = syncedUsernames.includes(c.username);
        const isFailed = failedUsernames.includes(c.username) || routerSyncStatus === 'FAILED';
        return {
          id: c.id,
          serialNumber: c.serialNumber,
          username: c.username,
          clearPassword: plainCredentials[i]?.password,
          profileId: c.profileId,
          profileName: updatedBatch!.profile.name,
          deviceId: c.deviceId,
          price: Number(c.price),
          currency: 'SDG',
          status: c.status,
          syncStatus: isSynced
            ? SyncStatus.SYNCED
            : (isFailed ? SyncStatus.FAILED : SyncStatus.PENDING),
          syncError: isSynced ? null : (syncError ?? (isFailed ? 'Failed router provisioning' : 'Pending router sync')),
        };
      }),
    };
  }

  async listBatches(tenantId: string, deviceId?: string) {
    const where: Prisma.CardBatchWhereInput = { tenantId };
    if (deviceId) where.deviceId = deviceId;

    const batches = await this.prisma.cardBatch.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        device: { select: { name: true } },
        profile: { select: { name: true } },
      },
    });

    if (batches.length === 0) return [];

    const batchIds = batches.map((b) => b.id);
    const statusCounts = await this.prisma.card.groupBy({
      by: ['batchId', 'status'],
      where: { tenantId, batchId: { in: batchIds } },
      _count: { id: true },
    });

    const countsMap = new Map<string, Record<string, number>>();
    for (const sc of statusCounts) {
      if (!sc.batchId) continue;
      if (!countsMap.has(sc.batchId)) {
        countsMap.set(sc.batchId, {});
      }
      countsMap.get(sc.batchId)![sc.status] = sc._count.id;
    }

    return batches.map((b) => {
      const counts = countsMap.get(b.id) || {};
      const availableCards = counts[CardStatus.AVAILABLE] || 0;
      const soldCards = counts[CardStatus.SOLD] || 0;
      const activeCards = counts[CardStatus.ACTIVE] || 0;
      const disabledCards = counts[CardStatus.DISABLED] || 0;
      const expiredCards = counts[CardStatus.EXPIRED] || 0;

      return {
        id: b.id,
        tenantId: b.tenantId,
        deviceId: b.deviceId,
        deviceName: b.device.name,
        profileId: b.profileId,
        profileName: b.profile.name,
        batchNumber: b.batchNumber,
        totalCards: b.totalCards,
        availableCards,
        soldCards,
        activeCards,
        disabledCards,
        expiredCards,
        price: Number(b.price),
        status: b.status,
        createdAt: b.createdAt,
      };
    });
  }

  async getBatchById(tenantId: string, batchId: string): Promise<CardBatchSummary> {
    const [batch, statusCounts] = await Promise.all([
      this.prisma.cardBatch.findFirst({
        where: { id: batchId, tenantId },
        include: {
          device: { select: { name: true } },
          profile: { select: { name: true } },
        },
      }),
      this.prisma.card.groupBy({
        by: ['status'],
        where: { tenantId, batchId },
        _count: { id: true },
      }),
    ]);

    if (!batch) {
      throw new NotFoundException({
        code: 'BATCH_NOT_FOUND',
        message: `Card batch with ID ${batchId} was not found`,
      });
    }

    const counts: Record<string, number> = {};
    for (const sc of statusCounts) {
      counts[sc.status] = sc._count.id;
    }

    return {
      id: batch.id,
      tenantId: batch.tenantId,
      deviceId: batch.deviceId,
      deviceName: batch.device.name,
      profileId: batch.profileId,
      profileName: batch.profile.name,
      batchNumber: batch.batchNumber,
      totalCards: batch.totalCards,
      availableCards: counts[CardStatus.AVAILABLE] || 0,
      soldCards: counts[CardStatus.SOLD] || 0,
      activeCards: counts[CardStatus.ACTIVE] || 0,
      disabledCards: counts[CardStatus.DISABLED] || 0,
      expiredCards: counts[CardStatus.EXPIRED] || 0,
      price: Number(batch.price),
      status: batch.status,
      createdAt: batch.createdAt,
    };
  }

  async listCardsInBatch(
    tenantId: string,
    batchId: string,
    page = 1,
    limit = 50,
  ): Promise<{ data: CardItemResponse[]; total: number; page: number; limit: number }> {
    const skip = (page - 1) * limit;

    const [cards, total] = await Promise.all([
      this.prisma.card.findMany({
        where: { tenantId, batchId },
        orderBy: { serialNumber: 'asc' },
        skip,
        take: limit,
      }),
      this.prisma.card.count({
        where: { tenantId, batchId },
      }),
    ]);

    const data: CardItemResponse[] = cards.map((c) => ({
      id: c.id,
      batchId: c.batchId,
      serialNumber: c.serialNumber,
      username: c.username,
      pinCode: c.pinCode,
      price: Number(c.price),
      status: c.status,
      validityDays: c.validityDays,
      timeLimit: c.timeLimit,
      dataLimitBytes: c.dataLimitBytes ? Number(c.dataLimitBytes) : null,
      syncStatus: c.syncStatus,
      soldAt: c.soldAt,
      activatedAt: c.activatedAt,
      expiresAt: c.expiresAt,
      createdAt: c.createdAt,
    }));

    return { data, total, page, limit };
  }

  async updateCardStatus(
    tenantId: string,
    cardId: string,
    dto: UpdateCardStatusDto,
  ): Promise<CardItemResponse> {
    const card = await this.prisma.card.findFirst({
      where: { id: cardId, tenantId },
      include: { device: true },
    });

    if (!card) {
      throw new NotFoundException({
        code: 'CARD_NOT_FOUND',
        message: `Card with ID ${cardId} was not found`,
      });
    }

    // Validate legal state transition
    const allowedTargets = this.LEGAL_TRANSITIONS[card.status];
    if (!allowedTargets.includes(dto.status)) {
      throw new BadRequestException({
        code: 'INVALID_STATE_TRANSITION',
        message: `Cannot transition card from status "${card.status}" to "${dto.status}". Allowed targets: [${allowedTargets.join(', ')}]`,
      });
    }

    // If disabling or re-enabling, sync to MikroTik router first and fail if router is unreachable/errors
    const requiresRouterSync =
      card.device != null &&
      (card.syncStatus === SyncStatus.SYNCED ||
        dto.status === CardStatus.DISABLED ||
        card.status === CardStatus.DISABLED);

    if (requiresRouterSync) {
      if (!card.device?.isOnline) {
        throw new BadGatewayException({
          code: 'ROUTER_OFFLINE',
          message: `تعذر تحديث حالة الكرت: جهاز الراوتر "${card.device?.name ?? card.deviceId}" غير متصل حالياً`,
        });
      }

      const client = await this.mikrotikClientFactory.getClient({
        id: card.device.id,
        name: card.device.name,
        host: card.device.host,
        apiPort: card.device.apiPort,
        restPort: card.device.restPort,
        useSsl: card.device.useSsl,
        username: card.device.username,
        passwordEncrypted: card.device.passwordEncrypted,
        iv: card.device.iv,
        authTag: card.device.authTag,
        rosVersion: card.device.rosVersion,
      });

      if (dto.status === CardStatus.DISABLED) {
        try {
          if (typeof client.listActiveSessions === 'function' && typeof client.removeActiveSession === 'function') {
            try {
              const sessions = await client.listActiveSessions();
              const active = sessions.find((s: any) => s.user === card.username);
              if (active && (active.id || active.sessionId)) {
                await client.removeActiveSession((active.id || active.sessionId) as string);
              }
            } catch (_) {}
          }
          await client.disableHotspotUser(card.username);
        } catch (err: any) {
          this.logger.warn(`Could not disable hotspot user on router: ${err}`);
          throw new BadGatewayException({
            code: 'ROUTER_DISABLE_FAILED',
            message: `فشل تعطيل الكرت على راوتر MikroTik: ${err?.message || err}`,
          });
        }
      } else if (card.status === CardStatus.DISABLED) {
        try {
          await client.enableHotspotUser(card.username);
        } catch (err: any) {
          this.logger.warn(`Could not enable hotspot user on router: ${err}`);
          throw new BadGatewayException({
            code: 'ROUTER_ENABLE_FAILED',
            message: `فشل تفعيل الكرت على راوتر MikroTik: ${err?.message || err}`,
          });
        }
      }
    }

    const updated = await this.prisma.card.update({
      where: { id: cardId },
      data: {
        status: dto.status,
        ...(requiresRouterSync ? { syncStatus: SyncStatus.SYNCED, syncError: null } : {}),
      },
    });

    return {
      id: updated.id,
      batchId: updated.batchId,
      serialNumber: updated.serialNumber,
      username: updated.username,
      pinCode: updated.pinCode,
      price: Number(updated.price),
      status: updated.status,
      validityDays: updated.validityDays,
      timeLimit: updated.timeLimit,
      dataLimitBytes: updated.dataLimitBytes ? Number(updated.dataLimitBytes) : null,
      syncStatus: updated.syncStatus,
      soldAt: updated.soldAt,
      activatedAt: updated.activatedAt,
      expiresAt: updated.expiresAt,
      createdAt: updated.createdAt,
    };
  }

  async syncBatchToRouter(tenantId: string, batchId: string) {
    const batch = await this.prisma.cardBatch.findFirst({
      where: { id: batchId, tenantId },
      include: {
        device: true,
        profile: true,
        cards: {
          where: { syncStatus: { not: SyncStatus.SYNCED } },
        },
      },
    });

    if (!batch) {
      throw new NotFoundException({
        code: 'BATCH_NOT_FOUND',
        message: `Card batch with ID ${batchId} was not found`,
      });
    }

    if (batch.cards.length === 0) {
      return {
        success: true,
        message: 'جميع كروت هذه الدفعة متزامنة ومفعلة بالفعل على الراوتر',
        totalUnsynced: 0,
        syncedCount: 0,
        failedCount: 0,
        remainingUnsynced: 0,
        batchStatus: batch.status,
      };
    }

    if (DevicesService?.isLocalOnlyPrivateLan?.(batch.device.id)) {
      return {
        success: false,
        message: 'الراوتر متصل محلياً بعنوان LAN خاص؛ يرجى مزامنة الكروت مباشرة من الهاتف عبر الشبكة المحلية.',
        totalUnsynced: batch.cards.length,
        syncedCount: 0,
        failedCount: batch.cards.length,
        remainingUnsynced: batch.cards.length,
        batchStatus: batch.status,
      };
    }

    if (!batch.device.isOnline) {
      return {
        success: false,
        message: 'جهاز الراوتر غير متصل حالياً (OFFLINE). تعذر تنفيذ المزامنة المباشرة',
        totalUnsynced: batch.cards.length,
        syncedCount: 0,
        failedCount: batch.cards.length,
        remainingUnsynced: batch.cards.length,
        batchStatus: batch.status,
      };
    }

    const client = await this.mikrotikClientFactory.getClient({
      id: batch.device.id,
      name: batch.device.name,
      host: batch.device.host,
      apiPort: batch.device.apiPort,
      restPort: batch.device.restPort,
      useSsl: batch.device.useSsl,
      username: batch.device.username,
      passwordEncrypted: batch.device.passwordEncrypted,
      iv: batch.device.iv,
      authTag: batch.device.authTag,
      rosVersion: batch.device.rosVersion,
    });

    let syncedCount = 0;
    let failedCount = 0;
    const syncedCardIds: string[] = [];
    const failedCardIds: string[] = [];

    for (const card of batch.cards) {
      try {
        const password = this.encryptionService.decrypt(
          card.passwordEncrypted,
          card.iv,
          card.authTag,
        );

        const isAlreadyDisabledOrExpired =
          card.status === CardStatus.EXPIRED || card.status === CardStatus.DISABLED;

        try {
          await client.createHotspotUser({
            name: card.username,
            password,
            profile: batch.profile.name,
            server: card.server ?? undefined,
            limitUptime: card.timeLimit ?? batch.profile?.sessionTimeout ?? undefined,
            limitBytesTotal:
              card.dataLimitBytes != null
                ? Number(card.dataLimitBytes)
                : batch.profile?.dataLimitBytes != null
                  ? Number(batch.profile.dataLimitBytes)
                  : undefined,
            comment: batch.batchNumber,
            disabled: isAlreadyDisabledOrExpired,
          });
        } catch (createErr: any) {
          const msg = createErr instanceof Error ? createErr.message : String(createErr);
          if (msg.includes('already have') || msg.includes('already exists')) {
            await client.updateHotspotUser(card.username, {
              profile: batch.profile.name,
              server: card.server ?? undefined,
              limitBytesTotal:
                card.dataLimitBytes != null
                  ? Number(card.dataLimitBytes)
                  : batch.profile?.dataLimitBytes != null
                    ? Number(batch.profile.dataLimitBytes)
                    : undefined,
              limitUptime: card.timeLimit ?? batch.profile?.sessionTimeout ?? undefined,
            });
          } else {
            throw createErr;
          }
        }

        // Read-back verification: confirm the user exists on RouterOS with expected attributes
        if (typeof client.getHotspotUser === 'function') {
          const verified = await client.getHotspotUser(card.username);
          if (!verified) {
            throw new Error(`Read-back verification failed: user ${card.username} not found on RouterOS`);
          }
          if (verified.profile && verified.profile !== batch.profile.name) {
            throw new Error(
              `Read-back verification mismatch: expected profile "${batch.profile.name}", got "${verified.profile}"`,
            );
          }
          if (card.server && verified.server !== card.server) {
            throw new Error(
              `Read-back verification mismatch: expected server "${card.server}", got "${verified.server ?? 'none'}"`,
            );
          }
          if (card.timeLimit && verified.limitUptime !== card.timeLimit) {
            throw new Error(
              `Read-back verification mismatch: expected limit-uptime "${card.timeLimit}", got "${verified.limitUptime ?? 'none'}"`,
            );
          }
          if (
            card.dataLimitBytes !== null &&
            card.dataLimitBytes !== undefined &&
            verified.limitBytesTotal !== Number(card.dataLimitBytes)
          ) {
            throw new Error(
              `Read-back verification mismatch: expected limit-bytes-total "${Number(card.dataLimitBytes)}", got "${verified.limitBytesTotal ?? 'none'}"`,
            );
          }

          let passwordVerified = false;
          if (verified.password !== undefined) {
            if (verified.password !== password) {
              throw new Error('Read-back verification mismatch: password does not match RouterOS');
            }
            passwordVerified = true;
          }

          await this.prisma.card.update({
            where: { id: card.id },
            data: {
              rosId: verified.id ?? undefined,
              routerProfileName: verified.profile ?? batch.profile.name,
              server: verified.server ?? undefined,
              verificationStatus: passwordVerified ? 'VERIFIED' : 'UNVERIFIED',
              lastSyncedAt: new Date(),
              syncStatus: SyncStatus.SYNCED,
              syncError: passwordVerified
                ? null
                : 'Password could not be verified on read-back (unreadable from RouterOS)',
            },
          });
          syncedCount++;
          syncedCardIds.push(card.id);
        } else {
          syncedCount++;
          syncedCardIds.push(card.id);
        }
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Could not sync card ${card.username}: ${msg}`);
        failedCount++;
        failedCardIds.push(card.id);
        try {
          await this.prisma.card.update({
            where: { id: card.id },
            data: {
              verificationStatus: 'SYNC_FAILED',
              syncStatus: SyncStatus.FAILED,
              syncError: msg.slice(0, 500),
            },
          });
        } catch (dbErr) {
          const dbMsg = dbErr instanceof Error ? dbErr.message : String(dbErr);
          this.logger.warn(`Failed to persist SYNC_FAILED status for card ${card.id}: ${dbMsg}`);
        }
      }
    }

    if (syncedCardIds.length > 0 && typeof client.getHotspotUser !== 'function') {
      await this.prisma.card.updateMany({
        where: { id: { in: syncedCardIds } },
        data: { syncStatus: SyncStatus.SYNCED, syncError: null },
      });
    }

    // Check if any cards in this batch remain unsynced
    const remainingUnsynced = await this.prisma.card.count({
      where: {
        batchId,
        syncStatus: { not: SyncStatus.SYNCED },
      },
    });

    let batchStatus = batch.status;
    if (remainingUnsynced === 0) {
      batchStatus = CardBatchStatus.COMPLETED;
      await this.prisma.cardBatch.update({
        where: { id: batchId },
        data: { status: CardBatchStatus.COMPLETED },
      });
    } else if (syncedCount > 0 && batch.status === CardBatchStatus.FAILED) {
      batchStatus = CardBatchStatus.COMPLETED;
      await this.prisma.cardBatch.update({
        where: { id: batchId },
        data: { status: CardBatchStatus.COMPLETED },
      });
    }

    const finalRouterSyncStatus: 'SYNCED' | 'PARTIAL' | 'FAILED' =
      remainingUnsynced === 0
        ? 'SYNCED'
        : syncedCount > 0
          ? 'PARTIAL'
          : 'FAILED';

    return {
      success: syncedCount > 0 || remainingUnsynced === 0,
      totalUnsynced: batch.cards.length,
      syncedCount,
      failedCount,
      remainingUnsynced,
      batchStatus,
      routerSyncStatus: finalRouterSyncStatus,
      syncedToRouter: remainingUnsynced === 0,
    };
  }

  async markBatchLocalSynced(
    tenantId: string,
    batchId: string,
    payload: {
      syncedUsernames?: string[];
      failedUsernames?: string[];
      syncError?: string;
    },
  ) {
    const batch = await this.prisma.cardBatch.findFirst({
      where: { id: batchId, tenantId },
    });

    if (!batch) {
      throw new NotFoundException({
        code: 'BATCH_NOT_FOUND',
        message: `Card batch with ID ${batchId} was not found`,
      });
    }

    const synced = Array.from(new Set(payload.syncedUsernames ?? [])).filter(Boolean);
    const failed = Array.from(new Set(payload.failedUsernames ?? [])).filter(Boolean);

    if (synced.length > 0) {
      await this.prisma.card.updateMany({
        where: { batchId: batch.id, tenantId, username: { in: synced } },
        data: { syncStatus: SyncStatus.SYNCED, syncError: null },
      });
    }

    if (failed.length > 0) {
      await this.prisma.card.updateMany({
        where: { batchId: batch.id, tenantId, username: { in: failed } },
        data: {
          syncStatus: SyncStatus.FAILED,
          syncError: payload.syncError ?? 'Failed to provision locally on MikroTik',
        },
      });
    }

    const syncedCount = await this.prisma.card.count({
      where: { batchId: batch.id, syncStatus: SyncStatus.SYNCED },
    });
    const remainingUnsynced = Math.max(0, batch.totalCards - syncedCount);

    const newStatus: CardBatchStatus =
      syncedCount === 0 && failed.length >= batch.totalCards
        ? CardBatchStatus.FAILED
        : CardBatchStatus.COMPLETED;

    await this.prisma.cardBatch.update({
      where: { id: batch.id },
      data: { status: newStatus },
    });

    const routerSyncStatus: 'SYNCED' | 'PARTIAL' | 'FAILED' =
      syncedCount >= batch.totalCards
        ? 'SYNCED'
        : syncedCount > 0
          ? 'PARTIAL'
          : 'FAILED';

    return {
      success: syncedCount > 0,
      batchId: batch.id,
      totalCards: batch.totalCards,
      syncedCount,
      remainingUnsynced,
      batchStatus: newStatus,
      routerSyncStatus,
      syncedToRouter: syncedCount >= batch.totalCards,
    };
  }

  /**
   * Retrieves active card quota details for a tenant.
   */
  async getTenantQuota(tenantId: string, role?: string) {
    return this.quotasService.getTenantQuota(tenantId, new Date(), role);
  }

  /**
   * Router-First read path: MikroTik RouterOS is the authoritative source of truth
   * for live hotspot users and operational state. PostgreSQL provides commercial
   * enrichment (sales, invoices, serial numbers, pricing) only.
   */
  private async findAllCardsRouterFirst(
    tenantId: string,
    query: {
      status?: string;
      search?: string;
      profileId?: string;
      deviceId?: string;
      batchId?: string;
      limit?: number;
      page?: number;
    },
  ) {
    if (!query.deviceId) {
      throw new BadRequestException({
        code: 'DEVICE_ID_REQUIRED',
        message: 'deviceId is required for Router-First card queries',
      });
    }

    const device = await this.prisma.mikroTikDevice.findFirst({
      where: { id: query.deviceId, tenantId, deletedAt: null },
    });
    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `Device with ID ${query.deviceId} was not found for this tenant`,
      });
    }

    let routerUsers: any[] = [];
    let activeSessions: any[] = [];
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
      routerUsers = await client.listHotspotUsers();
      try {
        activeSessions = await client.listActiveSessions();
      } catch {
        activeSessions = [];
      }
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `Failed to fetch live hotspot users from router ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }

    const activeUsernames = new Set(
      activeSessions
        .map((s) => (s.user || s.name || '').toString())
        .filter((u) => u.length > 0),
    );

    const dbCards = await this.prisma.card.findMany({
      where: { tenantId, deviceId: device.id },
      include: {
        profile: {
          select: { id: true, name: true, rateLimit: true, sessionTimeout: true, dataLimitBytes: true },
        },
        batch: { select: { batchNumber: true } },
        sales: {
          select: { invoiceNumber: true, amount: true, paymentMethod: true, createdAt: true },
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    const dbByUsername = new Map<string, (typeof dbCards)[number]>();
    for (const c of dbCards) {
      if (c.username) dbByUsername.set(c.username, c);
    }

    let availableCount = 0;
    let soldCount = 0;
    let activeCount = 0;
    let disabledCount = 0;

    const enriched = routerUsers.map((u) => {
      const username = (u.name || '').toString();
      const dbCard = dbByUsername.get(username);
      const isDisabled = u.disabled === true || u.disabled === 'true';
      const bytesIn = Number(u.bytesIn ?? u['bytes-in'] ?? 0) || 0;
      const bytesOut = Number(u.bytesOut ?? u['bytes-out'] ?? 0) || 0;
      const uptime = (u.uptime || '').toString();
      const isUsed =
        activeUsernames.has(username) ||
        bytesIn > 0 ||
        bytesOut > 0 ||
        (uptime.length > 0 && uptime !== '0s' && uptime !== '00:00:00');

      const hasSale = Boolean(dbCard?.sales?.length) || dbCard?.status === CardStatus.SOLD;

      let status: CardStatus = CardStatus.AVAILABLE;
      let lifecycleStatus: 'NEW' | 'USED' | 'EXPIRED' | 'DISABLED' | 'SOLD' = 'NEW';
      if (isDisabled) {
        status = CardStatus.DISABLED;
        lifecycleStatus = 'DISABLED';
        disabledCount++;
      } else if (isUsed) {
        status = CardStatus.ACTIVE;
        lifecycleStatus = 'USED';
        activeCount++;
      } else if (hasSale) {
        status = CardStatus.SOLD;
        lifecycleStatus = 'SOLD';
        soldCount++;
      } else {
        status = CardStatus.AVAILABLE;
        lifecycleStatus = 'NEW';
        availableCount++;
      }

      return {
        id: dbCard?.id ?? `router:${u.id ?? username}`,
        serialNumber: dbCard?.serialNumber ?? username,
        username,
        pinCode: dbCard?.pinCode ?? null,
        clearPassword: u.password ?? dbCard?.pinCode ?? username,
        price: dbCard ? Number(dbCard.price) : 0,
        status,
        lifecycleStatus,
        operationalStatus: isDisabled ? 'DISABLED' : isUsed ? 'USED' : 'IDLE',
        commercialStatus: hasSale ? 'SOLD' : dbCard ? 'REGISTERED' : 'UNREGISTERED',
        isOnline: activeUsernames.has(username),
        source: dbCard ? 'ROUTER_AND_DB' : 'ROUTER_ONLY',
        syncStatus: dbCard ? 'SYNCED' : 'ROUTER_ONLY',
        validityDays: dbCard?.validityDays ?? null,
        timeLimit: u.limitUptime ?? u['limit-uptime'] ?? dbCard?.timeLimit ?? null,
        dataLimitBytes: u.limitBytesTotal
          ? Number(u.limitBytesTotal)
          : dbCard?.dataLimitBytes
            ? Number(dbCard.dataLimitBytes)
            : null,
        soldAt: dbCard?.soldAt?.toISOString() ?? null,
        activatedAt: dbCard?.activatedAt?.toISOString() ?? null,
        expiresAt: dbCard?.expiresAt?.toISOString() ?? null,
        createdAt: dbCard?.createdAt?.toISOString() ?? new Date().toISOString(),
        batchNumber: dbCard?.batch?.batchNumber ?? null,
        invoiceNumber: dbCard?.sales?.[0]?.invoiceNumber ?? null,
        profile: dbCard?.profile
          ? { id: dbCard.profile.id, name: u.profile || dbCard.profile.name }
          : u.profile
            ? { id: '', name: u.profile }
            : null,
        device: { id: device.id, name: device.name },
      };
    });

    let filtered = enriched;
    if (query.status && query.status !== 'ALL') {
      const s = query.status.toUpperCase();
      if (s === 'AVAILABLE') {
        filtered = filtered.filter((c) => c.status === CardStatus.AVAILABLE);
      } else if (s === 'SOLD') {
        filtered = filtered.filter((c) => c.status === CardStatus.SOLD);
      } else if (s === 'ACTIVE' || s === 'USED') {
        filtered = filtered.filter((c) => c.status === CardStatus.ACTIVE);
      } else if (s === 'DISABLED' || s === 'CANCELLED' || s === 'EXPIRED') {
        filtered = filtered.filter((c) => c.status === CardStatus.DISABLED);
      }
    }
    if (query.profileId) {
      filtered = filtered.filter(
        (c) => c.profile?.id === query.profileId || c.profile?.name === query.profileId,
      );
    }
    if (query.search && query.search.trim().length > 0) {
      const q = query.search.trim().toLowerCase();
      filtered = filtered.filter(
        (c) =>
          c.username.toLowerCase().includes(q) ||
          c.serialNumber.toLowerCase().includes(q) ||
          (c.profile?.name ?? '').toLowerCase().includes(q),
      );
    }

    const limit = query.limit ? Math.max(1, Math.min(200, Number(query.limit))) : 50;
    const page = query.page ? Math.max(1, Number(query.page)) : 1;
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = filtered.slice((page - 1) * limit, page * limit);

    return {
      data: paged,
      total,
      page,
      limit,
      totalPages,
      source: 'router',
      counts: {
        totalInventory: routerUsers.length,
        available: availableCount,
        sold: soldCount,
        active: activeCount,
        disabled: disabledCount,
      },
    };
  }

  async findAllCards(
    tenantId: string,
    query: {
      status?: string;
      search?: string;
      profileId?: string;
      deviceId?: string;
      batchId?: string;
      source?: string;
      limit?: number;
      page?: number;
    },
  ) {
    // 1. Resolve tenantId if omitted or empty
    let resolvedTenantId = tenantId;
    if (!resolvedTenantId) {
      const firstTenant = await this.prisma.tenant.findFirst({
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      if (firstTenant) resolvedTenantId = firstTenant.id;
    }

    if (query.source === 'router') {
      return this.findAllCardsRouterFirst(resolvedTenantId, query);
    }

    const where: Prisma.CardWhereInput = {
      tenantId: resolvedTenantId,
    };

    // 2. Status filtering with business logic mapping
    if (query.status && query.status !== 'ALL') {
      const s = query.status.toUpperCase();
      if (s === 'AVAILABLE') {
        where.status = { in: [CardStatus.AVAILABLE, CardStatus.GENERATED] };
      } else if (s === 'SOLD') {
        where.status = CardStatus.SOLD;
      } else if (s === 'ACTIVE' || s === 'USED') {
        where.status = CardStatus.ACTIVE;
      } else if (s === 'DISABLED' || s === 'CANCELLED' || s === 'EXPIRED') {
        where.status = { in: [CardStatus.DISABLED, CardStatus.EXPIRED] };
      } else if (Object.values(CardStatus).includes(s as CardStatus)) {
        where.status = s as CardStatus;
      }
    }

    if (query.profileId) {
      where.profileId = query.profileId;
    }

    if (query.deviceId) {
      where.deviceId = query.deviceId;
    }

    if (query.batchId) {
      where.batchId = query.batchId;
    }

    // 3. Multi-field search across code, serial, pin, profile name, and batch number
    if (query.search && query.search.trim().length > 0) {
      const q = query.search.trim();
      where.OR = [
        { serialNumber: { contains: q, mode: 'insensitive' } },
        { username: { contains: q, mode: 'insensitive' } },
        { pinCode: { contains: q, mode: 'insensitive' } },
        { profile: { name: { contains: q, mode: 'insensitive' } } },
        { batch: { batchNumber: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const limit = query.limit ? Math.max(1, Math.min(200, Number(query.limit))) : 50;
    const page = query.page ? Math.max(1, Number(query.page)) : 1;
    const skip = (page - 1) * limit;

    // 4. Parallel execution of paginated cards, total matching count, and inventory group breakdown
    const [
      cards,
      totalMatching,
      statusBreakdown,
    ] = await Promise.all([
      this.prisma.card.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
        include: {
          profile: {
            select: {
              id: true,
              name: true,
              rateLimit: true,
              sessionTimeout: true,
              dataLimitBytes: true,
            },
          },
          device: {
            select: { id: true, name: true },
          },
          batch: {
            select: { batchNumber: true },
          },
          sales: {
            select: { invoiceNumber: true, amount: true, paymentMethod: true, createdAt: true },
            take: 1,
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
      this.prisma.card.count({ where }),
      this.prisma.card.groupBy({
        by: ['status'],
        where: {
          tenantId: resolvedTenantId,
          ...(query.deviceId ? { deviceId: query.deviceId } : {}),
        },
        _count: { status: true },
      }),
    ]);

    const statusCountsMap: Partial<Record<CardStatus, number>> = {};
    let totalInventory = 0;
    for (const item of statusBreakdown) {
      statusCountsMap[item.status] = item._count.status;
      totalInventory += item._count.status;
    }

    const availableCount =
      (statusCountsMap[CardStatus.AVAILABLE] || 0) +
      (statusCountsMap[CardStatus.GENERATED] || 0);
    const soldCount = statusCountsMap[CardStatus.SOLD] || 0;
    const activeCount = statusCountsMap[CardStatus.ACTIVE] || 0;
    const disabledCount =
      (statusCountsMap[CardStatus.DISABLED] || 0) +
      (statusCountsMap[CardStatus.EXPIRED] || 0);

    const now = new Date();

    // 5. Decrypt password credentials and enrich each card with profile and speed limits
    const formattedCards = cards.map((c) => {
      let clearPassword = c.pinCode ?? c.username;
      const decrypted = this.encryptionService.tryDecrypt(
        c.passwordEncrypted,
        c.iv,
        c.authTag,
      );
      if (decrypted !== null) {
        clearPassword = decrypted;
      }

      const rawRateLimit = c.profile?.rateLimit ?? null;
      const parsedRates = parseRateLimit(rawRateLimit);
      const profileDataLimit = c.profile?.dataLimitBytes ? Number(c.profile.dataLimitBytes) : null;
      const cardDataLimit = c.dataLimitBytes ? Number(c.dataLimitBytes) : null;
      const effectiveDataLimitBytes = cardDataLimit;
      const effectiveTimeLimit = c.timeLimit ?? null;
      const isCustomQuota = Boolean(
        cardDataLimit != null && profileDataLimit != null && cardDataLimit !== profileDataLimit,
      );
      const isUnlimitedQuota = effectiveDataLimitBytes == null || effectiveDataLimitBytes === 0;

      let lifecycleStatus: 'NEW' | 'USED' | 'EXPIRED' | 'DISABLED' | 'SOLD' = 'NEW';
      if (c.status === CardStatus.EXPIRED || (c.expiresAt != null && c.expiresAt <= now)) {
        lifecycleStatus = 'EXPIRED';
      } else if (c.status === CardStatus.DISABLED) {
        lifecycleStatus = 'DISABLED';
      } else if (c.status === CardStatus.ACTIVE || c.activatedAt != null) {
        lifecycleStatus = 'USED';
      } else if (c.status === CardStatus.SOLD) {
        lifecycleStatus = 'SOLD';
      } else {
        lifecycleStatus = 'NEW';
      }

      return {
        id: c.id,
        serialNumber: c.serialNumber,
        username: c.username,
        pinCode: c.pinCode,
        clearPassword,
        price: Number(c.price),
        status: c.status,
        lifecycleStatus,
        validityDays: c.validityDays,
        timeLimit: c.timeLimit,
        effectiveTimeLimit,
        dataLimitBytes: cardDataLimit,
        effectiveDataLimitBytes,
        isCustomQuota,
        isUnlimitedQuota,
        syncStatus: c.syncStatus,
        soldAt: c.soldAt?.toISOString() ?? null,
        activatedAt: c.activatedAt?.toISOString() ?? null,
        expiresAt: c.expiresAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        batchNumber: c.batch?.batchNumber ?? null,
        invoiceNumber: c.sales[0]?.invoiceNumber ?? null,
        downloadSpeedLimit: parsedRates.downloadSpeedLimit,
        uploadSpeedLimit: parsedRates.uploadSpeedLimit,
        isUnlimitedSpeed: parsedRates.isUnlimitedSpeed,
        profile: c.profile
          ? {
              id: c.profile.id,
              name: c.profile.name,
              displayName: c.profile.name,
              rateLimit: c.profile.rateLimit,
              sessionTimeout: c.profile.sessionTimeout,
              dataLimitBytes: profileDataLimit,
            }
          : undefined,
        device: c.device
          ? {
              id: c.device.id,
              name: c.device.name,
            }
          : undefined,
      };
    });

    return {
      data: formattedCards,
      total: totalMatching,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(totalMatching / limit)),
      counts: {
        total: totalInventory,
        totalInventory,
        available: availableCount,
        sold: soldCount,
        active: activeCount,
        disabled: disabledCount,
      },
    };
  }

  /**
   * Retrieves card IDs matching query filter for fast client-side bulk operations
   */
  async findMatchingCardIds(
    tenantId: string,
    query: {
      status?: string;
      search?: string;
      profileId?: string;
      deviceId?: string;
      batchId?: string;
    },
  ): Promise<{ cardIds: string[] }> {
    let resolvedTenantId = tenantId;
    if (!resolvedTenantId) {
      const firstTenant = await this.prisma.tenant.findFirst({
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      if (firstTenant) resolvedTenantId = firstTenant.id;
    }

    const where: Prisma.CardWhereInput = {
      tenantId: resolvedTenantId,
    };

    if (query.status && query.status !== 'ALL') {
      const s = query.status.toUpperCase();
      if (s === 'AVAILABLE') {
        where.status = { in: [CardStatus.AVAILABLE, CardStatus.GENERATED] };
      } else if (s === 'SOLD') {
        where.status = CardStatus.SOLD;
      } else if (s === 'ACTIVE' || s === 'USED') {
        where.status = CardStatus.ACTIVE;
      } else if (s === 'DISABLED' || s === 'CANCELLED' || s === 'EXPIRED') {
        where.status = { in: [CardStatus.DISABLED, CardStatus.EXPIRED] };
      } else if (Object.values(CardStatus).includes(s as CardStatus)) {
        where.status = s as CardStatus;
      }
    }

    if (query.profileId) {
      where.profileId = query.profileId;
    }

    if (query.deviceId) {
      where.deviceId = query.deviceId;
    }

    if (query.batchId) {
      where.batchId = query.batchId;
    }

    if (query.search && query.search.trim().length > 0) {
      const q = query.search.trim();
      where.OR = [
        { serialNumber: { contains: q, mode: 'insensitive' } },
        { username: { contains: q, mode: 'insensitive' } },
        { pinCode: { contains: q, mode: 'insensitive' } },
        { profile: { name: { contains: q, mode: 'insensitive' } } },
        { batch: { batchNumber: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const cards = await this.prisma.card.findMany({
      where,
      select: { id: true },
      take: 5000,
      orderBy: { createdAt: 'desc' },
    });

    return { cardIds: cards.map((c) => c.id) };
  }

  /**
   * Bulk deletes cards belonging to a tenant, with MikroTik RouterOS removal,
   * audit protection for sold cards, and partial failure reporting.
   */
  async bulkDeleteCards(
    tenantId: string,
    dto: BulkDeleteCardsDto,
  ): Promise<BulkDeleteResult> {
    if (!tenantId) {
      throw new BadRequestException('معرف المستأجر مطلوب لتنفيذ عملية الحذف');
    }

    const uniqueIds = Array.from(new Set((dto.cardIds || []).filter(Boolean)));
    if (uniqueIds.length === 0) {
      throw new BadRequestException('يجب تحديد كرت واحد على الأقل للحذف');
    }

    // Concurrency guard: reject or isolate concurrent deletion calls on the same card IDs
    for (const id of uniqueIds) {
      if (this.activeCardLocks.has(id)) {
        throw new ConflictException(`الكرت ${id} قيد عملية حذف أخرى متزامنة حالياً، يرجى الانتظار`);
      }
    }
    const lockedCardIds: string[] = [];
    for (const id of uniqueIds) {
      this.activeCardLocks.add(id);
      lockedCardIds.push(id);
    }

    try {
      // 1. Fetch requested cards with tenant verification
      const cards = await this.prisma.card.findMany({
        where: {
          tenantId,
          id: { in: uniqueIds },
        },
        include: {
          device: true,
          sales: { select: { id: true, invoiceNumber: true } },
        },
      });

      const foundIds = new Set(cards.map((c) => c.id));
      const failed: Array<{ id: string; reason: string }> = [];
      const skipped: Array<{ id: string; username: string; reason: string }> = [];

      // Track requested IDs that do not exist or belong to another tenant
      for (const reqId of uniqueIds) {
        if (!foundIds.has(reqId)) {
          failed.push({
            id: reqId,
            reason: 'الكرت غير موجود أو تم حذفه مسبقاً أو غير تابع لحساب هذه الشبكة',
          });
        }
      }

      // 2. Classify cards: protect sold or actively accounted cards
      const eligibleCards: typeof cards = [];
      for (const card of cards) {
        if (card.status === CardStatus.SOLD || card.soldAt != null || card.sales.length > 0) {
          skipped.push({
            id: card.id,
            username: card.username,
            reason: 'لا يمكن حذف الكرت نظراً لوجود مبيعات أو قيود مالية مسجلة له',
          });
        } else {
          eligibleCards.push(card);
        }
      }

      let mikrotikRemovedCount = 0;
      let mikrotikPendingCount = 0;

      // 3. Remove users from MikroTik routers if devices are available
      const fullyRemovedCards: typeof eligibleCards = [];
      const pendingRouterCards: typeof eligibleCards = [];

      if (eligibleCards.length > 0) {
        const cardsByDevice = new Map<string, { device: (typeof cards)[0]['device']; cards: typeof eligibleCards }>();
        for (const card of eligibleCards) {
          if (card.device) {
            if (!cardsByDevice.has(card.deviceId)) {
              cardsByDevice.set(card.deviceId, { device: card.device, cards: [] });
            }
            cardsByDevice.get(card.deviceId)!.cards.push(card);
          } else {
            // Cards with no physical device associated can be safely deleted directly
            fullyRemovedCards.push(card);
          }
        }

        for (const { device, cards: devCards } of cardsByDevice.values()) {
          const deviceConfig = this.toDeviceConfig(device);

          for (const card of devCards) {
            const opResult = await this.mikrotikExecutor.executeHotspotUserDelete(
              deviceConfig,
              card.username,
            );

            if (opResult.status === OperationExecutionStatus.SUCCESS) {
              mikrotikRemovedCount++;
              fullyRemovedCards.push(card);
            } else {
              this.logger.warn(
                `Could not remove user ${card.username} from router ${device.name}: ${opResult.errorArabic || opResult.error}`,
              );
              mikrotikPendingCount++;
              pendingRouterCards.push(card);
            }
          }
        }

        // 4. Atomically process database operations:
        // - Fully removed cards (confirmed gone from MikroTik) are hard-deleted from PostgreSQL.
        // - Offline/failed cards are NOT deleted: their identity is preserved in DB with status=DISABLED
        //   and syncError='PENDING_ROUTER_DELETION' so they can be audited, tracked, and retried upon reconnection.
        const fullyRemovedIds = fullyRemovedCards.map((c) => c.id);
        const pendingRouterIds = pendingRouterCards.map((c) => c.id);

        await this.prisma.$transaction(async (tx) => {
          if (fullyRemovedIds.length > 0) {
            await tx.hotspotActiveSession.deleteMany({
              where: { cardId: { in: fullyRemovedIds } },
            });

            await tx.card.deleteMany({
              where: {
                tenantId,
                id: { in: fullyRemovedIds },
              },
            });
          }

          if (pendingRouterIds.length > 0) {
            await tx.hotspotActiveSession.deleteMany({
              where: { cardId: { in: pendingRouterIds } },
            });

            await tx.card.updateMany({
              where: {
                tenantId,
                id: { in: pendingRouterIds },
              },
              data: {
                status: CardStatus.DISABLED,
                syncStatus: SyncStatus.FAILED,
                syncError: 'PENDING_ROUTER_DELETION: تعذر الاتصال بالراوتر، الكرت محفوظ للمزامنة اللاحقة',
              },
            });
          }
        });
      }

      const fullyRemovedIds = fullyRemovedCards.map((c) => c.id);
      const pendingRouterIds = pendingRouterCards.map((c) => c.id);

      // Operation is ONLY considered 100% successful if there are NO pending router failures
      // and no missing cards. If any card failed router removal, success is false.
      const isFullSuccess =
        mikrotikPendingCount === 0 &&
        failed.length === 0 &&
        (fullyRemovedIds.length > 0 || eligibleCards.length === 0);

      let message = '';
      if (fullyRemovedIds.length === 0 && pendingRouterIds.length === 0) {
        message = 'لم يتم حذف أي كروت. الكروت المحددة إما غير موجودة أو مباعة ومرتبطة بسجلات مالية.';
      } else {
        const parts: string[] = [];
        if (fullyRemovedIds.length > 0) {
          parts.push(`تم حذف ${fullyRemovedIds.length} كرت بنجاح من قاعدة البيانات والراوتر`);
        }
        if (pendingRouterIds.length > 0) {
          parts.push(
            `تعذر الاتصال بالراوتر لحذف ${pendingRouterIds.length} كرت، تم تعطيلها وحفظ هويتها في النظام بانتظار عودة الاتصال`,
          );
        }
        if (skipped.length > 0) {
          parts.push(`وتم استثناء ${skipped.length} كرت مباع لحماية القيود المالية`);
        }
        message = parts.join(' | ');
      }

      return {
        success: isFullSuccess,
        deletedCount: fullyRemovedIds.length,
        pendingCount: pendingRouterIds.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        mikrotikRemovedCount,
        mikrotikPendingCount,
        details: {
          deletedIds: fullyRemovedIds,
          pendingIds: pendingRouterIds,
          skipped,
          failed,
        },
        message,
      };
    } finally {
      // Release concurrency locks on cards
      for (const id of lockedCardIds) {
        this.activeCardLocks.delete(id);
      }
    }
  }

  /**
   * Deletes a single card by ID with router removal and security checks.
   */
  async deleteSingleCard(
    tenantId: string,
    cardId: string,
  ): Promise<{ success: boolean; message: string; mikrotikRemoved: boolean; pendingRouterDeletion?: boolean }> {
    const result = await this.bulkDeleteCards(tenantId, { cardIds: [cardId] });
    if (result.deletedCount === 0 && result.pendingCount === 0) {
      const skipReason = result.details.skipped[0]?.reason;
      const failReason = result.details.failed[0]?.reason;
      throw new BadRequestException(skipReason || failReason || 'فشل حذف الكرت');
    }
    return {
      success: result.success,
      message: result.message,
      mikrotikRemoved: result.mikrotikRemovedCount > 0,
      pendingRouterDeletion: result.pendingCount > 0,
    };
  }

  /**
   * Retries deleting pending cards from MikroTik routers once they are back online.
   * Guarded with tenant-level lock to prevent concurrent overlapping jobs.
   */
  async retryPendingDeletions(tenantId: string, deviceId?: string): Promise<{
    processedCount: number;
    cleanedCount: number;
    stillPendingCount: number;
  }> {
    if (this.activeRetryTenantLocks.has(tenantId)) {
      throw new ConflictException('عملية إعادة محاولة مزامنة الحذف جارية بالفعل لهذه الشبكة، يرجى الانتظار');
    }
    this.activeRetryTenantLocks.add(tenantId);

    try {
      const where: Prisma.CardWhereInput = {
        tenantId,
        status: CardStatus.DISABLED,
        syncError: { contains: 'PENDING_ROUTER_DELETION' },
      };
      if (deviceId) {
        where.deviceId = deviceId;
      }

      const cards = await this.prisma.card.findMany({
        where,
        include: { device: true, sales: { select: { id: true } } },
      });

      if (cards.length === 0) {
        return { processedCount: 0, cleanedCount: 0, stillPendingCount: 0 };
      }

      // Filter out any cards that have been sold or have sales records to protect financial history
      const eligibleCards = cards.filter(
        (c) => c.status !== CardStatus.SOLD && c.soldAt == null && (!c.sales || c.sales.length === 0),
      );

      if (eligibleCards.length === 0) {
        return { processedCount: cards.length, cleanedCount: 0, stillPendingCount: 0 };
      }

      let cleanedCount = 0;
      let stillPendingCount = 0;

      const cardsByDevice = new Map<string, { device: (typeof cards)[0]['device']; cards: typeof cards }>();
      for (const card of eligibleCards) {
        if (card.device) {
          if (!cardsByDevice.has(card.deviceId)) {
            cardsByDevice.set(card.deviceId, { device: card.device, cards: [] });
          }
          cardsByDevice.get(card.deviceId)!.cards.push(card);
        }
      }

      for (const { device, cards: devCards } of cardsByDevice.values()) {
        const deviceConfig = this.toDeviceConfig(device);
        const deletedIds: string[] = [];

        for (const c of devCards) {
          // Guard against concurrent deletion on the same card ID
          if (this.activeCardLocks.has(c.id)) {
            stillPendingCount++;
            continue;
          }
          this.activeCardLocks.add(c.id);

          try {
            const opResult = await this.mikrotikExecutor.executeHotspotUserDelete(
              deviceConfig,
              c.username,
            );

            if (opResult.status === OperationExecutionStatus.SUCCESS) {
              deletedIds.push(c.id);
              cleanedCount++;
            } else {
              stillPendingCount++;
            }
          } catch {
            stillPendingCount++;
          } finally {
            this.activeCardLocks.delete(c.id);
          }
        }

        if (deletedIds.length > 0) {
          await this.prisma.$transaction(async (tx) => {
            await tx.hotspotActiveSession.deleteMany({ where: { cardId: { in: deletedIds } } });
            await tx.card.deleteMany({ where: { tenantId, id: { in: deletedIds } } });
          });
        }
      }

      return {
        processedCount: cards.length,
        cleanedCount,
        stillPendingCount,
      };
    } finally {
      this.activeRetryTenantLocks.delete(tenantId);
    }
  }

  /**
   * Retrieves full details of a specific card, including live session,
   * cumulative router consumption, remaining quota, speeds, and lifecycle status.
   */
  async getCardById(tenantId: string, cardId: string): Promise<CardDetailResponse> {
    const card = await this.prisma.card.findFirst({
      where: { id: cardId, tenantId },
      include: {
        profile: true,
        device: true,
        batch: { select: { batchNumber: true } },
        sales: {
          select: { invoiceNumber: true, amount: true, createdAt: true },
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!card) {
      throw new NotFoundException({
        code: 'CARD_NOT_FOUND',
        message: `Card with ID ${cardId} was not found`,
      });
    }

    let clearPassword = card.pinCode ?? card.username;
    const decrypted = this.encryptionService.tryDecrypt(
      card.passwordEncrypted,
      card.iv,
      card.authTag,
    );
    if (decrypted !== null) {
      clearPassword = decrypted;
    }

    const rawRateLimit = card.profile?.rateLimit ?? null;
    const parsedRates = parseRateLimit(rawRateLimit);
    const profileDataLimit = card.profile?.dataLimitBytes ? Number(card.profile.dataLimitBytes) : null;
    const cardDataLimit = card.dataLimitBytes ? Number(card.dataLimitBytes) : null;
    const effectiveDataLimitBytes = cardDataLimit ?? null;
    const effectiveTimeLimit = card.timeLimit ?? null;
    const isCustomQuota = Boolean(
      cardDataLimit != null && profileDataLimit != null && cardDataLimit !== profileDataLimit,
    );
    const hasKnownPlan = Boolean(card.profile);
    const isExplicitlyLimited = effectiveDataLimitBytes != null && effectiveDataLimitBytes > 0;
    const isUnlimitedQuota = hasKnownPlan && !isExplicitlyLimited;

    const now = new Date();
    let lifecycleStatus: 'NEW' | 'USED' | 'EXPIRED' | 'DISABLED' | 'SOLD' = 'NEW';
    if (card.status === CardStatus.EXPIRED || (card.expiresAt != null && card.expiresAt <= now)) {
      lifecycleStatus = 'EXPIRED';
    } else if (card.status === CardStatus.DISABLED) {
      lifecycleStatus = 'DISABLED';
    } else if (card.status === CardStatus.ACTIVE || card.activatedAt != null) {
      lifecycleStatus = 'USED';
    } else if (card.status === CardStatus.SOLD) {
      lifecycleStatus = 'SOLD';
    } else {
      lifecycleStatus = 'NEW';
    }

    // Inspect live router status if device is online
    let routerOnline = Boolean(card.device?.isOnline);
    let isOnline: boolean | null = null;
    let hasLiveAccounting = false;
    let consumedBytes: number | null = null;
    let remainingBytes: number | null = null;
    let consumptionPercentage: number | null = null;
    let sessionUptime: string | null = null;
    let sessionTimeLeft: string | null = null;

    if (card.device && card.device.isOnline) {
      try {
        const client = await this.mikrotikClientFactory.getClient({
          id: card.device.id,
          name: card.device.name,
          host: card.device.host,
          apiPort: card.device.apiPort,
          restPort: card.device.restPort,
          useSsl: card.device.useSsl,
          username: card.device.username,
          passwordEncrypted: card.device.passwordEncrypted,
          iv: card.device.iv,
          authTag: card.device.authTag,
          rosVersion: card.device.rosVersion,
        });

        // 1. Check if user is currently active in an online TCP session
        const activeSessions = await client.listActiveSessions();
        const active = activeSessions.find((s) => s.user === card.username);
        isOnline = Boolean(active);

        // 2. Query historical closed session bytes from DB to protect against router counter resets / reboots
        // Strictly scoped to this card's deviceId to prevent cross-router leakage.
        let priorClosedBytesTotal = 0;
        try {
          const dbSessions = await this.prisma.hotspotActiveSession.findMany({
            where: { tenantId, deviceId: card.deviceId, username: card.username },
            select: { bytesIn: true, bytesOut: true },
          });
          for (const s of dbSessions) {
            priorClosedBytesTotal += Number(s.bytesIn || 0) + Number(s.bytesOut || 0);
          }
        } catch (_) {}

        // 3. Query user cumulative counters from router
        let userBytesIn = 0;
        let userBytesOut = 0;
        let limitBytesTotal: number | null = null;
        if (typeof client.listHotspotUsers === 'function') {
          try {
            const users = await client.listHotspotUsers();
            const u = users.find((item) => item.name === card.username);
            if (u) {
              userBytesIn = u.bytesIn ?? 0;
              userBytesOut = u.bytesOut ?? 0;
              limitBytesTotal = u.limitBytesTotal ?? null;
            }
          } catch (_) {}
        }

        const sessionBytesIn = active?.bytesIn ?? 0;
        const sessionBytesOut = active?.bytesOut ?? 0;

        const consumption = calculateConsumptionAndQuota({
          sessionBytesIn,
          sessionBytesOut,
          cumulativeUserBytesIn: userBytesIn,
          cumulativeUserBytesOut: userBytesOut,
          priorClosedBytesTotal,
          cardDataLimitBytes: card.dataLimitBytes,
          profileDataLimitBytes: card.profile?.dataLimitBytes,
          routerLimitBytesTotal: limitBytesTotal,
          hasKnownPlanOrProfile: Boolean(card.profile),
        });

        consumedBytes = consumption.consumedBytes;
        remainingBytes = consumption.remainingBytes;
        consumptionPercentage = consumption.consumptionPercentage;
        hasLiveAccounting = true;

        if (active) {
          const validity = calculateValidityAndTime({
            uptimeStr: active.uptime,
            sessionTimeLeftStr: active.sessionTimeLeft,
            cardActivatedAt: card.activatedAt,
            cardExpiresAt: card.expiresAt,
            cardTimeLimit: card.timeLimit,
            profileSessionTimeout: card.profile?.sessionTimeout,
            validityDays: card.validityDays,
          });
          sessionUptime = validity.sessionUptime;
          sessionTimeLeft = validity.sessionTimeLeft;
        }

        // Live Lifecycle & Expiration Enforcement on MikroTik
        if (!card.activatedAt && (active || userBytesIn > 0 || userBytesOut > 0)) {
          const actDate = new Date();
          const expDate = card.validityDays
            ? new Date(actDate.getTime() + card.validityDays * 86400 * 1000)
            : null;
          try {
            await this.prisma.card.update({
              where: { id: card.id },
              data: {
                activatedAt: actDate,
                expiresAt: expDate,
                status: CardStatus.ACTIVE,
              },
            });
            card.activatedAt = actDate;
            card.expiresAt = expDate;
            card.status = CardStatus.ACTIVE;
            lifecycleStatus = 'USED';
          } catch (_) {}
        }

        if (card.expiresAt != null && card.expiresAt <= now) {
          if (card.status !== CardStatus.EXPIRED) {
            try {
              await this.prisma.card.update({
                where: { id: card.id },
                data: { status: CardStatus.EXPIRED },
              });
              card.status = CardStatus.EXPIRED;
              lifecycleStatus = 'EXPIRED';
            } catch (_) {}
          }
          if (active && (active.id || active.sessionId)) {
            try {
              await client.removeActiveSession((active.id || active.sessionId) as string);
              isOnline = false;
            } catch (_) {}
          }
          try {
            await client.disableHotspotUser(card.username);
          } catch (_) {}
        }
      } catch (err) {
        await this.mikrotikClientFactory?.invalidateClient?.(card.device.id);
        this.logger.debug(`Could not inspect live router data for card ${card.username}: ${err}`);
        routerOnline = false;
        hasLiveAccounting = false;
      }
    }

    return {
      id: card.id,
      batchId: card.batchId,
      batchNumber: card.batch?.batchNumber ?? null,
      serialNumber: card.serialNumber,
      username: card.username,
      pinCode: card.pinCode,
      clearPassword,
      price: Number(card.price),
      status: card.status,
      lifecycleStatus,
      syncStatus: card.syncStatus,

      profileId: card.profileId,
      profileName: card.profile?.name ?? 'باقة هوتسبوت',
      profileSessionTimeout: card.profile?.sessionTimeout ?? null,
      profileDataLimitBytes: profileDataLimit,
      isCustomQuota,

      rateLimit: rawRateLimit,
      downloadSpeedLimit: parsedRates.downloadSpeedLimit,
      uploadSpeedLimit: parsedRates.uploadSpeedLimit,
      isUnlimitedSpeed: parsedRates.isUnlimitedSpeed,

      validityDays: card.validityDays,
      timeLimit: card.timeLimit,
      effectiveTimeLimit,
      dataLimitBytes: cardDataLimit,
      effectiveDataLimitBytes,
      isUnlimitedQuota,

      createdAt: card.createdAt,
      soldAt: card.soldAt,
      activatedAt: card.activatedAt,
      expiresAt: card.expiresAt,

      deviceId: card.deviceId,
      deviceName: card.device?.name ?? null,
      routerOnline,
      isOnline,

      hasLiveAccounting,
      consumedBytes,
      remainingBytes,
      consumptionPercentage,
      sessionUptime,
      sessionTimeLeft,
    };
  }

  /**
   * Bulk activates selected cards: enables disabled cards on router,
   * synchronizes pending cards, and reports detailed outcomes per card.
   */
  async bulkActivateCards(
    tenantId: string,
    dto: BulkActivateCardsDto,
  ): Promise<BulkActivateResult> {
    const cardIds = Array.from(new Set(dto.cardIds || []));
    if (cardIds.length === 0) {
      throw new BadRequestException('يجب تحديد كرت واحد على الأقل');
    }

    // Concurrency lock using activeCardLocks to prevent race conditions & duplicate taps
    const lockedIds: string[] = [];
    for (const id of cardIds) {
      if (this.activeCardLocks.has(id)) {
        throw new ConflictException({
          code: 'CARDS_LOCKED',
          message: 'يتم حالياً تنفيذ عملية على بعض الكروت المحددة، يرجى الانتظار والمحاولة لاحقاً',
        });
      }
    }
    for (const id of cardIds) {
      this.activeCardLocks.add(id);
      lockedIds.push(id);
    }

    try {
      const cards = await this.prisma.card.findMany({
        where: { id: { in: cardIds }, tenantId },
        include: {
          device: true,
          profile: true,
          batch: true,
        },
      });

      const foundIds = new Set(cards.map((c) => c.id));
      const missingIds = cardIds.filter((id) => !foundIds.has(id));

      const activatedList: Array<{ id: string; username: string; status: string }> = [];
      const failedList: Array<{ id: string; username: string; reason: string }> = [];
      const alreadyActiveList: Array<{ id: string; username: string; status: string }> = [];

      for (const missingId of missingIds) {
        failedList.push({
          id: missingId,
          username: 'UNKNOWN',
          reason: 'الكرت غير موجود أو لا ينتمي إلى هذا المشترك',
        });
      }

      // Group cards by device
      const cardsByDevice = new Map<string, typeof cards>();
      for (const c of cards) {
        const dId = c.deviceId;
        if (!cardsByDevice.has(dId)) {
          cardsByDevice.set(dId, []);
        }
        cardsByDevice.get(dId)!.push(c);
      }

      for (const [deviceId, devCards] of cardsByDevice.entries()) {
        const device = devCards[0]?.device;

        // Try getting router client if device is marked online
        let client: any = null;
        if (device?.isOnline) {
          try {
            client = await this.mikrotikClientFactory.getClient({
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
          } catch (connErr: any) {
            this.logger.warn(`Could not connect to router ${device.name}: ${connErr}`);
            client = null;
          }
        }

        for (const card of devCards) {
          // Rule 1: Cannot activate expired card
          const now = new Date();
          if (card.status === CardStatus.EXPIRED || (card.expiresAt != null && card.expiresAt <= now)) {
            failedList.push({
              id: card.id,
              username: card.username,
              reason: 'لا يمكن تفعيل كرت منتهي الصلاحية',
            });
            continue;
          }

          // Rule 2: If router is offline and card requires router provisioning/enabling
          if (!client && (card.status === CardStatus.DISABLED || card.syncStatus !== SyncStatus.SYNCED)) {
            failedList.push({
              id: card.id,
              username: card.username,
              reason: `جهاز الراوتر "${device?.name ?? deviceId}" غير متصل حالياً (OFFLINE)`,
            });
            continue;
          }

          // Case A: Card is DISABLED -> re-enable on router and transition to AVAILABLE, SOLD or ACTIVE
          if (card.status === CardStatus.DISABLED) {
            let routerEnabled = false;
            try {
              if (client) {
                await client.enableHotspotUser(card.username);
                routerEnabled = true;
              }
              // Preserve correct lifecycle: unactivated sold cards must return to SOLD, not ACTIVE
              const targetStatus = card.activatedAt != null
                ? CardStatus.ACTIVE
                : (card.soldAt != null ? CardStatus.SOLD : CardStatus.AVAILABLE);

              // Atomic distributed concurrency guard across multi-replica backend processes
              const updateResult = await this.prisma.card.updateMany({
                where: { id: card.id, tenantId, status: CardStatus.DISABLED },
                data: { status: targetStatus, syncStatus: SyncStatus.SYNCED, syncError: null },
              });

              if (updateResult.count === 0) {
                alreadyActiveList.push({
                  id: card.id,
                  username: card.username,
                  status: targetStatus,
                });
                continue;
              }

              activatedList.push({
                id: card.id,
                username: card.username,
                status: targetStatus,
              });
            } catch (err: any) {
              // Rollback router state if router succeeded but DB update failed
              if (routerEnabled && client) {
                try {
                  await client.disableHotspotUser(card.username);
                } catch (_) {}
              }
              failedList.push({
                id: card.id,
                username: card.username,
                reason: `فشل تفعيل الكرت: ${err?.message || err}`,
              });
            }
            continue;
          }

          // Case B: Card is AVAILABLE/GENERATED but not yet synced to router -> create on router
          if (card.syncStatus !== SyncStatus.SYNCED) {
            let userCreatedOnRouter = false;
            try {
              if (client) {
                const password = this.encryptionService.decrypt(
                  card.passwordEncrypted,
                  card.iv,
                  card.authTag,
                );
                await client.createHotspotUser({
                  name: card.username,
                  password,
                  profile: card.profile?.name ?? card.routerProfileName ?? undefined,
                  limitUptime: card.timeLimit ?? card.profile?.sessionTimeout ?? undefined,
                  limitBytesTotal:
                    card.dataLimitBytes != null
                      ? Number(card.dataLimitBytes)
                      : card.profile?.dataLimitBytes != null
                        ? Number(card.profile.dataLimitBytes)
                        : undefined,
                  comment: card.batch?.batchNumber ?? undefined,
                });
                userCreatedOnRouter = true;
              }
              await this.prisma.card.update({
                where: { id: card.id },
                data: {
                  syncStatus: SyncStatus.SYNCED,
                  syncError: null,
                  status: card.status === CardStatus.GENERATED ? CardStatus.AVAILABLE : card.status,
                },
              });
              activatedList.push({
                id: card.id,
                username: card.username,
                status: card.status === CardStatus.GENERATED ? CardStatus.AVAILABLE : card.status,
              });
            } catch (err: any) {
              const msg = err?.message || String(err);
              if (msg.includes('already have') || msg.includes('already exists')) {
                // If user already exists on router, ensure user is enabled
                try {
                  if (client) await client.enableHotspotUser(card.username);
                } catch (_) {}
                await this.prisma.card.update({
                  where: { id: card.id },
                  data: { syncStatus: SyncStatus.SYNCED, syncError: null },
                });
                activatedList.push({
                  id: card.id,
                  username: card.username,
                  status: card.status,
                });
              } else {
                // Rollback router user creation if DB update failed
                if (userCreatedOnRouter && client) {
                  try {
                    await client.deleteHotspotUser(card.username);
                  } catch (_) {}
                }
                failedList.push({
                  id: card.id,
                  username: card.username,
                  reason: `فشلت مزامنة وإنشاء الكرت على الراوتر: ${msg}`,
                });
              }
            }
            continue;
          }

          // Case C: Card is already AVAILABLE or ACTIVE and SYNCED
          if (client) {
            try {
              await client.enableHotspotUser(card.username);
            } catch (_) {}
          }
          alreadyActiveList.push({
            id: card.id,
            username: card.username,
            status: card.status,
          });
        }
      }

      const totalRequested = cardIds.length;
      const activatedCount = activatedList.length;
      const failedCount = failedList.length;
      const alreadyActiveCount = alreadyActiveList.length;

      let message = `تم تفعيل ${activatedCount} كرت بنجاح`;
      if (alreadyActiveCount > 0) {
        message += `، و${alreadyActiveCount} كرت مفعل مسبقاً`;
      }
      if (failedCount > 0) {
        message += `، وفشل ${failedCount} كرت`;
      }

      return {
        success: activatedCount > 0 || (alreadyActiveCount > 0 && failedCount === 0),
        totalRequested,
        activatedCount,
        failedCount,
        alreadyActiveCount,
        details: {
          activated: activatedList,
          failed: failedList,
          alreadyActive: alreadyActiveList,
        },
        message,
      };
    } finally {
      for (const id of lockedIds) {
        this.activeCardLocks.delete(id);
      }
    }
  }

  /**
   * Bulk disables cards on MikroTik router first, then updates PostgreSQL only for confirmed cards.
   */
  async bulkDisableCards(
    tenantId: string,
    dto: BulkDisableCardsDto,
  ): Promise<BulkDisableResult> {
    const cardIds = Array.from(new Set((dto.cardIds || []).filter(Boolean)));
    if (cardIds.length === 0) {
      throw new BadRequestException('يجب تحديد كرت واحد على الأقل للتعطيل');
    }

    const lockedIds: string[] = [];
    for (const id of cardIds) {
      if (this.activeCardLocks.has(id)) {
        throw new ConflictException({
          code: 'CARDS_LOCKED',
          message: 'يتم حالياً تنفيذ عملية على بعض الكروت المحددة، يرجى الانتظار والمحاولة لاحقاً',
        });
      }
    }
    for (const id of cardIds) {
      this.activeCardLocks.add(id);
      lockedIds.push(id);
    }

    try {
      const cards = await this.prisma.card.findMany({
        where: { id: { in: cardIds }, tenantId },
        include: {
          device: true,
        },
      });

      const foundIds = new Set(cards.map((c) => c.id));
      const missingIds = cardIds.filter((id) => !foundIds.has(id));

      const disabledList: Array<{ id: string; username: string; status: string }> = [];
      const failedList: Array<{ id: string; username: string; reason: string }> = [];
      const alreadyDisabledList: Array<{ id: string; username: string; status: string }> = [];
      const skippedList: Array<{ id: string; username: string; reason: string }> = [];

      for (const missingId of missingIds) {
        failedList.push({
          id: missingId,
          username: 'UNKNOWN',
          reason: 'الكرت غير موجود أو لا ينتمي إلى هذا المشترك',
        });
      }

      const cardsByDevice = new Map<string, typeof cards>();
      for (const c of cards) {
        const dId = c.deviceId || 'NO_DEVICE';
        if (!cardsByDevice.has(dId)) {
          cardsByDevice.set(dId, []);
        }
        cardsByDevice.get(dId)!.push(c);
      }

      const now = new Date();

      for (const [deviceId, devCards] of cardsByDevice.entries()) {
        const device = devCards[0]?.device;

        let client: any = null;
        if (device?.isOnline) {
          try {
            client = await this.mikrotikClientFactory.getClient({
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
          } catch (connErr: any) {
            this.logger.warn(`Could not connect to router ${device.name}: ${connErr}`);
            client = null;
          }
        }

        let activeSessions: any[] = [];
        if (client && typeof client.listActiveSessions === 'function') {
          try {
            activeSessions = await client.listActiveSessions();
          } catch (_) {}
        }

        for (const card of devCards) {
          if (card.status === CardStatus.EXPIRED || (card.expiresAt != null && card.expiresAt <= now)) {
            skippedList.push({
              id: card.id,
              username: card.username,
              reason: 'لا يمكن تعطيل كرت منتهي الصلاحية',
            });
            continue;
          }

          if (card.status === CardStatus.DISABLED) {
            alreadyDisabledList.push({
              id: card.id,
              username: card.username,
              status: card.status,
            });
            continue;
          }

          const needsRouterDisable = device != null && card.syncStatus === SyncStatus.SYNCED;
          if (needsRouterDisable && !client) {
            failedList.push({
              id: card.id,
              username: card.username,
              reason: `جهاز الراوتر "${device?.name ?? deviceId}" غير متصل حالياً (OFFLINE)`,
            });
            continue;
          }

          let routerDisabled = false;
          try {
            if (needsRouterDisable && client) {
              const active = activeSessions.find((s: any) => s.user === card.username);
              if (active && (active.id || active.sessionId) && typeof client.removeActiveSession === 'function') {
                try {
                  await client.removeActiveSession((active.id || active.sessionId) as string);
                } catch (_) {}
              }
              await client.disableHotspotUser(card.username);
              routerDisabled = true;
            }

            const updateRes = await this.prisma.card.updateMany({
              where: {
                id: card.id,
                tenantId,
                status: { notIn: [CardStatus.DISABLED, CardStatus.EXPIRED] },
              },
              data: {
                status: CardStatus.DISABLED,
                ...(needsRouterDisable ? { syncStatus: SyncStatus.SYNCED, syncError: null } : {}),
              },
            });

            if (updateRes.count === 0) {
              alreadyDisabledList.push({
                id: card.id,
                username: card.username,
                status: CardStatus.DISABLED,
              });
              continue;
            }

            disabledList.push({
              id: card.id,
              username: card.username,
              status: CardStatus.DISABLED,
            });
          } catch (err: any) {
            if (routerDisabled && client) {
              try {
                await client.enableHotspotUser(card.username);
              } catch (_) {}
            }
            failedList.push({
              id: card.id,
              username: card.username,
              reason: `فشل تعطيل الكرت على الراوتر: ${err?.message || err}`,
            });
          }
        }
      }

      const totalRequested = cardIds.length;
      const disabledCount = disabledList.length;
      const failedCount = failedList.length;
      const alreadyDisabledCount = alreadyDisabledList.length;
      const skippedCount = skippedList.length;

      const parts: string[] = [];
      if (disabledCount > 0) parts.push(`تم تعطيل ${disabledCount} كرت بنجاح`);
      if (alreadyDisabledCount > 0) parts.push(`${alreadyDisabledCount} كرت معطل مسبقاً`);
      if (skippedCount > 0) parts.push(`تم تجاوز ${skippedCount} كرت منتهي الصلاحية`);
      if (failedCount > 0) parts.push(`فشل ${failedCount} كرت`);
      const message = parts.length > 0 ? parts.join('، ') : 'لم يتم تعطيل أي كرت';

      return {
        success: failedCount === 0 && (disabledCount > 0 || alreadyDisabledCount > 0),
        totalRequested,
        disabledCount,
        failedCount,
        alreadyDisabledCount,
        skippedCount,
        details: {
          disabled: disabledList,
          failed: failedList,
          alreadyDisabled: alreadyDisabledList,
          skipped: skippedList,
        },
        message,
      };
    } finally {
      for (const id of lockedIds) {
        this.activeCardLocks.delete(id);
      }
    }
  }

  /**
   * Reconciles expired cards: finds all cards for this tenant where expiresAt <= now
   * and status is not EXPIRED. For each, it connects to the router (if online),
   * terminates any active session, disables the HotSpot user on MikroTik, and marks
   * the card as EXPIRED in the database.
   */
  async checkAndExpireCards(tenantId: string, deviceId?: string) {
    const now = new Date();
    const whereClause: Prisma.CardWhereInput = {
      tenantId,
      expiresAt: { lte: now },
      OR: [
        { status: { not: CardStatus.EXPIRED } },
        { syncError: { contains: 'PENDING_ROUTER_EXPIRATION' } },
      ],
    };
    if (deviceId) {
      whereClause.deviceId = deviceId;
    }

    const expiredCards = await this.prisma.card.findMany({
      where: whereClause,
      include: {
        device: true,
      },
    });

    let disabledOnRouterCount = 0;
    let markedExpiredInDbCount = 0;
    const errors: { cardId: string; username: string; error: string }[] = [];

    // Group cards by device to minimize client connections
    const cardsByDevice = new Map<string, typeof expiredCards>();
    for (const card of expiredCards) {
      const devId = card.deviceId || 'unknown';
      if (!cardsByDevice.has(devId)) {
        cardsByDevice.set(devId, []);
      }
      cardsByDevice.get(devId)!.push(card);
    }

    for (const [devId, cards] of cardsByDevice.entries()) {
      const sampleCard = cards[0];
      const device = sampleCard.device;
      let client: any = null;

      if (device && device.isOnline) {
        try {
          client = await this.mikrotikClientFactory.getClient({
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
        } catch (clientErr: any) {
          this.logger.warn(`Could not connect to router ${devId} during expiration check: ${clientErr.message}`);
        }
      }

      let activeSessions: any[] = [];
      if (client && typeof client.listActiveSessions === 'function') {
        try {
          activeSessions = await client.listActiveSessions();
        } catch (_) {}
      }

      for (const card of cards) {
        let routerDisabledSuccessfully = false;
        try {
          if (client) {
            const active = activeSessions.find((s) => s.user === card.username);
            if (active && (active.id || active.sessionId) && typeof client.removeActiveSession === 'function') {
              try {
                await client.removeActiveSession((active.id || active.sessionId) as string);
              } catch (_) {}
            }
            if (typeof client.disableHotspotUser === 'function') {
              try {
                await client.disableHotspotUser(card.username);
                disabledOnRouterCount++;
                routerDisabledSuccessfully = true;
              } catch (disErr: any) {
                this.logger.warn(`Could not disable expired card user ${card.username} on router: ${disErr.message}`);
                errors.push({ cardId: card.id, username: card.username, error: disErr.message });
              }
            }
          }

          if (routerDisabledSuccessfully) {
            await this.prisma.card.update({
              where: { id: card.id },
              data: {
                status: CardStatus.EXPIRED,
                syncError: null,
              },
            });
            markedExpiredInDbCount++;
          } else {
            // Router was unreachable or disable command failed. Keep tracking as PENDING_ROUTER_EXPIRATION
            await this.prisma.card.update({
              where: { id: card.id },
              data: {
                status: CardStatus.EXPIRED,
                syncError: 'PENDING_ROUTER_EXPIRATION: router offline or unreachable',
              },
            });
            markedExpiredInDbCount++;
          }
        } catch (err: any) {
          errors.push({ cardId: card.id, username: card.username, error: err.message });
        }
      }
    }

    return {
      success: true,
      expiredFound: expiredCards.length,
      disabledOnRouterCount,
      markedExpiredInDbCount,
      errors,
    };
  }

  /**
   * Full snapshot synchronization of `/ip/hotspot/user` from MikroTik into `cards`.
   * - Preserves router-owned attributes (`rosId`, `server`, `macAddress`, `routerProfileName`, `rawAttributes`).
   * - Never fabricates missing `profile`, `server`, or `password`.
   * - Reconciles absent `IMPORTED` cards only after a complete, successful direct read.
   */
  async syncCardsFromRouter(tenantId: string, deviceId: string) {
    const device = await this.prisma.mikroTikDevice.findFirst({
      where: { id: deviceId, tenantId, deletedAt: null },
    });
    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `Device with ID ${deviceId} was not found for this tenant`,
      });
    }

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

    // Capture timestamp before network read so stale snapshots cannot overwrite newer ones
    const syncStartedAt = new Date();

    // A thrown read propagates immediately; no DB writes or reconciliation occur.
    const routerUsers = await client.listHotspotUsers();
    const snapshotId = `cards_sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const syncedAt = new Date();

    return this.prisma.$transaction(async (tx) => {
      // Transaction-scoped PostgreSQL advisory lock (auto-released on commit/rollback)
      if (typeof (tx as any).$executeRaw === 'function') {
        await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cards_sync:${tenantId}:${deviceId}`}))`;
      }

      // Atomic stale-snapshot guard: skip if a newer sync has already committed
      if (typeof tx.mikroTikDevice?.updateMany === 'function') {
        const guard = await tx.mikroTikDevice.updateMany({
          where: {
            id: deviceId,
            tenantId,
            OR: [{ lastSyncAt: null }, { lastSyncAt: { lt: syncStartedAt } }],
          },
          data: { lastSyncAt: syncStartedAt },
        });
        if (guard.count === 0) {
          return {
            success: false,
            skippedStale: true,
            snapshotId,
            totalOnRouter: routerUsers.length,
            importedCount: 0,
            updatedCount: 0,
            reconciledAbsentCount: 0,
          };
        }
      }
      const profiles = await tx.hotspotProfile.findMany({
        where: { tenantId, deviceId },
        select: { id: true, name: true },
      });
      const profileByName = new Map(profiles.map((p) => [p.name, p.id]));

      let importedCount = 0;
      let updatedCount = 0;
      const activeUsernames: string[] = [];

      for (const u of routerUsers) {
        if (!u.name) continue;
        activeUsernames.push(u.name);

        const matchedProfileId = u.profile ? (profileByName.get(u.profile) ?? null) : null;
        const encryptedPwd = this.encryptionService.encrypt(u.password ?? '');
        const routerStatus =
          u.disabled === true ? CardStatus.DISABLED : CardStatus.AVAILABLE;

        let existing: any = null;
        if (u.id) {
          existing = await tx.card.findFirst({
            where: { tenantId, deviceId, rosId: u.id },
          });
        }
        if (!existing) {
          existing = await tx.card.findFirst({
            where: { tenantId, deviceId, username: u.name },
          });
        }

        if (existing) {
          await tx.card.update({
            where: { id: existing.id },
            data: {
              username: u.name,
              ...(u.id ? { rosId: u.id } : {}),
              profileId: matchedProfileId ?? existing.profileId,
              routerProfileName: u.profile ?? null,
              server: u.server ?? null,
              macAddress: u.macAddress ?? null,
              timeLimit: u.limitUptime ?? null,
              dataLimitBytes:
                u.limitBytesTotal !== undefined ? BigInt(u.limitBytesTotal) : null,
              ...(u.password
                ? {
                    passwordEncrypted: encryptedPwd.ciphertext,
                    iv: encryptedPwd.iv,
                    authTag: encryptedPwd.authTag,
                  }
                : {}),
              ...(u.extra ? { rawAttributes: u.extra } : {}),
              verificationStatus: 'VERIFIED',
              syncStatus: SyncStatus.SYNCED,
              syncError: null,
              lastSyncedAt: syncedAt,
              snapshotId,
              syncVersion: { increment: 1 },
              ...(u.disabled !== undefined ? { status: routerStatus } : {}),
            },
          });
          updatedCount++;
        } else {
          const serialNumber = `IMP-${device.id.slice(0, 6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
          await tx.card.create({
            data: {
              tenantId,
              deviceId,
              batchId: null,
              profileId: matchedProfileId,
              routerProfileName: u.profile ?? null,
              rosId: u.id ?? null,
              origin: 'IMPORTED',
              verificationStatus: 'VERIFIED',
              lastSyncedAt: syncedAt,
              snapshotId,
              rawAttributes: u.extra ?? undefined,
              server: u.server ?? null,
              macAddress: u.macAddress ?? null,
              username: u.name,
              passwordEncrypted: encryptedPwd.ciphertext,
              iv: encryptedPwd.iv,
              authTag: encryptedPwd.authTag,
              serialNumber,
              price: 0,
              timeLimit: u.limitUptime ?? null,
              dataLimitBytes:
                u.limitBytesTotal !== undefined ? BigInt(u.limitBytesTotal) : null,
              status: routerStatus,
              syncStatus: SyncStatus.SYNCED,
            },
          });
          importedCount++;
        }
      }

      // Reconcile only previously IMPORTED cards for this device that are no longer on the router.
      const reconciled = await tx.card.updateMany({
        where: {
          tenantId,
          deviceId,
          origin: 'IMPORTED',
          username: { notIn: activeUsernames },
          verificationStatus: { not: 'ABSENT_ON_ROUTER' },
        },
        data: {
          status: CardStatus.DISABLED,
          verificationStatus: 'ABSENT_ON_ROUTER',
          syncError: 'Removed from RouterOS',
          lastSyncedAt: syncedAt,
          snapshotId,
        },
      });

      return {
        success: true,
        snapshotId,
        totalOnRouter: routerUsers.length,
        importedCount,
        updatedCount,
        reconciledAbsentCount: reconciled.count,
      };
    });
  }
}

