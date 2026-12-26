import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { RequestUser } from '../../core/decorators/current-user.decorator';
import { PrismaService } from '../../core/database/prisma.service';
import { PlanSigningService } from '../../core/security/signing.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { DevicesService } from '../devices/devices.service';
import type {
  AutoProvisionConfigDto,
  CreateProvisionBackupDto,
  RestoreProvisionBackupDto,
  StartAutoProvisioningDto,
} from './dto/auto-provisioning.dto';
import { CommandExecutorService } from './services/command-executor.service';
import { ConfigurationPlannerService } from './services/configuration-planner.service';
import { ProvisioningBackupService } from './services/provisioning-backup.service';
import { ProvisioningDistributedLockService } from './services/provisioning-distributed-lock.service';
import { ProvisioningLoggerService } from './services/provisioning-logger.service';
import { ProvisioningQueueService } from './services/provisioning-queue.service';
import { ProvisioningRecoveryService } from './services/provisioning-recovery.service';
import { RouterCompatibilityService } from './services/router-compatibility.service';
import { RouterDiscoveryEngineService } from './services/router-discovery-engine.service';

@Injectable()
export class MikrotikProvisioningService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MikrotikProvisioningService.name);
  private readonly consumedPlanNonces = new Map<string, number>();
  private static readonly LEASE_DURATION_MS = 120_000;
  private static readonly HEARTBEAT_INTERVAL_MS = 30_000;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileStartupTimer: NodeJS.Timeout | null = null;
  private isReconcilingOutbox = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly devicesService: DevicesService,
    private readonly discoveryService: RouterDiscoveryEngineService,
    private readonly compatibilityService: RouterCompatibilityService,
    private readonly plannerService: ConfigurationPlannerService,
    private readonly backupService: ProvisioningBackupService,
    private readonly recoveryService: ProvisioningRecoveryService,
    private readonly loggerService: ProvisioningLoggerService,
    private readonly commandExecutor: CommandExecutorService,
    private readonly planSigningService: PlanSigningService,
    private readonly auditLogsService: AuditLogsService,
    @Optional() private readonly distributedLockService?: ProvisioningDistributedLockService,
    @Optional() private readonly provisioningQueueService?: ProvisioningQueueService,
  ) {}

  onModuleInit(): void {
    if (this.provisioningQueueService) {
      this.provisioningQueueService.registerProcessor(async (payload, meta) => {
        await this.triggerBackgroundProvisioning(
          payload.tenantId,
          payload.deviceId,
          payload.reason,
          meta,
        );
      });
    }

    if (typeof (this.devicesService as any)?.setAutoProvisioningHandler === 'function') {
      this.devicesService.setAutoProvisioningHandler(async (tenantId, deviceId, reason) => {
        await this.enqueueWithOutbox(tenantId, deviceId, reason);
      });
    }

    if (this.provisioningQueueService) {
      const intervalMs = Math.max(
        5_000,
        Number(process.env.OUTBOX_RECONCILE_INTERVAL_MS || 60_000),
      );
      this.reconcileStartupTimer = setTimeout(() => {
        this.reconcilePendingOutboxOperations().catch(() => {});
      }, 2_000);
      this.reconcileStartupTimer.unref?.();

      this.reconcileTimer = setInterval(() => {
        this.reconcilePendingOutboxOperations().catch(() => {});
      }, intervalMs);
      this.reconcileTimer.unref?.();
    }
  }

  onModuleDestroy(): void {
    if (this.reconcileStartupTimer) {
      clearTimeout(this.reconcileStartupTimer);
      this.reconcileStartupTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  async enqueueWithOutbox(
    tenantId: string,
    deviceId: string,
    reason: 'device_created' | 'connection_updated',
  ): Promise<{ enqueued: boolean; outboxOperationId?: string }> {
    let outboxOpId: string | undefined;
    try {
      const existing = await this.withTenantDb(tenantId, (db) =>
        db.provisioningOperation.findFirst({
          where: {
            tenantId,
            deviceId,
            status: { in: ['PENDING', 'RUNNING'] },
          },
          select: { id: true },
        }),
      );
      if (existing) {
        outboxOpId = existing.id;
      } else if (typeof (this.prisma as any).provisioningOperation?.create === 'function') {
        const created = await this.withTenantDb(tenantId, (db) =>
          db.provisioningOperation.create({
            data: {
              tenantId,
              deviceId,
              status: 'PENDING',
              template: 'SAFE_AUTO_OUTBOX',
              executionMode: 'CLOUD',
            },
            select: { id: true },
          }),
        );
        outboxOpId = created?.id;
      }
    } catch (err: any) {
      this.logger.warn(`Failed to record outbox operation for ${deviceId}: ${err?.message || err}`);
    }

    if (this.provisioningQueueService) {
      try {
        await this.provisioningQueueService.enqueue({ tenantId, deviceId, reason });
        return { enqueued: true, outboxOperationId: outboxOpId };
      } catch (err: any) {
        this.logger.warn(
          `Queue enqueue failed for ${deviceId} (preserved in outbox ${outboxOpId ?? 'n/a'}): ${err?.message || err}`,
        );
        return { enqueued: false, outboxOperationId: outboxOpId };
      }
    }

    await this.triggerBackgroundProvisioning(tenantId, deviceId, reason);
    return { enqueued: true, outboxOperationId: outboxOpId };
  }

  async reconcilePendingOutboxOperations(limit = 20): Promise<number> {
    if (!this.provisioningQueueService || this.isReconcilingOutbox) return 0;
    this.isReconcilingOutbox = true;
    try {
      const now = new Date();
      const candidates = await (this.prisma as any).provisioningOperation?.findMany?.({
        where: {
          template: 'SAFE_AUTO_OUTBOX',
          OR: [
            { status: 'PENDING', leaseExpiresAt: null },
            { status: 'RUNNING', leaseExpiresAt: { lt: now } },
          ],
        },
        take: limit,
        select: { id: true, tenantId: true, deviceId: true, status: true },
      });
      if (!Array.isArray(candidates) || candidates.length === 0) return 0;

      let reconciled = 0;
      for (const op of candidates) {
        try {
          const jobState = await this.provisioningQueueService.getJobState(
            op.tenantId,
            op.deviceId,
          );
          if (jobState === 'waiting' || jobState === 'active' || jobState === 'delayed') {
            continue;
          }

          if (op.status === 'RUNNING') {
            const claimed = await (this.prisma as any).provisioningOperation?.updateMany?.({
              where: { id: op.id, status: 'RUNNING', leaseExpiresAt: { lt: now } },
              data: { status: 'PENDING', leaseExpiresAt: null, leaseOwner: null },
            });
            if (!claimed || claimed.count === 0) {
              continue;
            }
          }

          await this.provisioningQueueService.enqueue({
            tenantId: op.tenantId,
            deviceId: op.deviceId,
            reason: 'device_created',
          });
          reconciled++;
        } catch (err: any) {
          this.logger.warn(`Outbox reconciliation enqueue failed for ${op.deviceId}: ${err?.message || err}`);
        }
      }
      return reconciled;
    } finally {
      this.isReconcilingOutbox = false;
    }
  }

  private isRetryableProvisioningError(err: any): boolean {
    const code = err?.response?.code || err?.code || '';
    const msg = String(err?.message || err || '');
    if (
      code === 'PLAN_BLOCKED_BY_SAFETY_CHECKS' ||
      code === 'PLAN_DRIFT_DETECTED' ||
      code === 'PLAN_TOKEN_SIGNATURE_INVALID' ||
      code === 'DEVICE_NOT_FOUND' ||
      err instanceof BadRequestException ||
      err instanceof ConflictException ||
      err instanceof NotFoundException
    ) {
      return false;
    }
    return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|LEASE_OWNERSHIP_LOST|REDIS_UNAVAILABLE|timeout|temporar/i.test(
      `${code} ${msg}`,
    );
  }

  async triggerBackgroundProvisioning(
    tenantId: string,
    deviceId: string,
    reason: 'device_created' | 'connection_updated',
    jobMeta?: { attemptsMade: number; maxAttempts: number; jobId?: string },
  ): Promise<{ started: boolean; reason: string }> {
    const lockHandle = this.distributedLockService
      ? await this.distributedLockService.acquire(
          tenantId,
          deviceId,
          MikrotikProvisioningService.LEASE_DURATION_MS,
        )
      : { key: `${tenantId}:${deviceId}`, token: randomUUID(), ttlMs: MikrotikProvisioningService.LEASE_DURATION_MS };

    if (!lockHandle) {
      this.logger.debug(
        `Skipping background provisioning for device ${deviceId} (${reason}): distributed lock held by another worker.`,
      );
      return { started: false, reason: 'CONCURRENT_LOCK_ACTIVE' };
    }

    let heartbeatTimer: NodeJS.Timeout | null = null;
    let ownershipLost = false;
    let fencingReason = '';
    let activeOpId: string | null = null;

    const assertOwnership = async () => {
      if (ownershipLost) {
        throw new Error(fencingReason || 'LEASE_OWNERSHIP_LOST');
      }
    };

    try {
      const now = new Date();
      const activeOp = await this.withTenantDb(tenantId, (db) =>
        db.provisioningOperation.findFirst({
          where: {
            tenantId,
            deviceId,
            status: { in: ['PENDING', 'RUNNING'] },
          },
          select: { id: true, status: true, leaseExpiresAt: true, leaseOwner: true, template: true },
        }),
      );

      if (activeOp) {
        activeOpId = activeOp.id;
        const leaseExpired =
          activeOp.leaseExpiresAt !== null && activeOp.leaseExpiresAt < now;
        const isUnclaimedOutbox =
          activeOp.status === 'PENDING' && activeOp.leaseExpiresAt === null && activeOp.template === 'SAFE_AUTO_OUTBOX';
        if (leaseExpired) {
          await this.withTenantDb(tenantId, (db) =>
            db.provisioningOperation.update({
              where: { id: activeOp.id },
              data: {
                status: 'FAILED',
              },
            }),
          );
          activeOpId = null;
          this.logger.warn(
            `Recovered expired-lease ${activeOp.status} operation ${activeOp.id} for device ${deviceId}.`,
          );
        } else if (!isUnclaimedOutbox) {
          this.logger.debug(
            `Skipping background provisioning for device ${deviceId} (${reason}): active operation ${activeOp.id} already exists.`,
          );
          return { started: false, reason: 'ACTIVE_OPERATION_EXISTS' };
        } else {
          await this.withTenantDb(tenantId, (db) =>
            db.provisioningOperation.updateMany({
              where: { id: activeOp.id, status: 'PENDING', leaseExpiresAt: null },
              data: {
                status: 'RUNNING',
                leaseOwner: lockHandle.token,
                heartbeatAt: now,
                leaseExpiresAt: new Date(Date.now() + MikrotikProvisioningService.LEASE_DURATION_MS),
              },
            }),
          );
        }
      }

      if (this.distributedLockService) {
        heartbeatTimer = setInterval(() => {
          (async () => {
            try {
              const renewed = await this.distributedLockService!.renew(lockHandle);
              if (!renewed) {
                ownershipLost = true;
                fencingReason = 'LEASE_OWNERSHIP_LOST: Redis lock renewal returned false';
                return;
              }
              if (activeOpId) {
                const dbRes = await this.withTenantDb(tenantId, (db) =>
                  db.provisioningOperation.updateMany({
                    where: {
                      id: activeOpId!,
                      leaseOwner: lockHandle.token,
                      status: { in: ['PENDING', 'RUNNING'] },
                    },
                    data: {
                      heartbeatAt: new Date(),
                      leaseExpiresAt: new Date(Date.now() + MikrotikProvisioningService.LEASE_DURATION_MS),
                    },
                  }),
                );
                if (dbRes && typeof dbRes.count === 'number' && dbRes.count === 0) {
                  ownershipLost = true;
                  fencingReason = 'LEASE_OWNERSHIP_LOST: DB lease owner mismatch';
                }
              }
            } catch (err: any) {
              ownershipLost = true;
              fencingReason = `LEASE_OWNERSHIP_LOST: ${err?.message || err}`;
            }
          })();
        }, MikrotikProvisioningService.HEARTBEAT_INTERVAL_MS);
        heartbeatTimer.unref?.();
      }

      await assertOwnership();
      await this.discoverDevice(tenantId, deviceId, undefined, true);
      await assertOwnership();
      const plan = await this.buildPlan(tenantId, deviceId, {
        mode: 'safe_auto',
      } as any);

      if (!(plan as any)?.steps?.length && !(plan as any)?.commands?.length) {
        this.logger.log(
          `Background provisioning for device ${deviceId} (${reason}): router already compliant, no changes needed.`,
        );
        if (activeOpId) {
          await this.withTenantDb(tenantId, (db) =>
            db.provisioningOperation.updateMany({
              where: { id: activeOpId!, leaseOwner: lockHandle.token },
              data: {
                status: 'COMPLETED',
                completedAt: new Date(),
                leaseExpiresAt: null,
                leaseOwner: null,
              },
            }),
          );
        }
        return { started: true, reason: 'ALREADY_COMPLIANT' };
      }

      const appliedOp: any = await this.applyProvisioning(
        tenantId,
        deviceId,
        {
          mode: 'safe_auto',
          planToken: (plan as any).planToken,
          planNonce: (plan as any).planNonce,
        } as any,
        undefined,
        {
          fencingCheck: assertOwnership,
          sourceOutboxId: activeOpId ?? undefined,
        },
      );

      if (activeOpId) {
        await this.withTenantDb(tenantId, (db) =>
          db.provisioningOperation.updateMany({
            where: { id: activeOpId!, leaseOwner: lockHandle.token },
            data: {
              status: 'COMPLETED',
              completedAt: new Date(),
              leaseExpiresAt: null,
              leaseOwner: null,
              ...(appliedOp?.id ? { actualOperationId: appliedOp.id } : {}),
            },
          }),
        );
      }

      return { started: true, reason: 'PROVISIONING_APPLIED' };
    } catch (err: any) {
      const errMsg = err?.message || 'PROVISIONING_ERROR';
      const retryable = this.isRetryableProvisioningError(err);
      const hasRetriesRemaining =
        Boolean(jobMeta) && jobMeta!.attemptsMade + 1 < jobMeta!.maxAttempts;

      if (retryable && hasRetriesRemaining) {
        if (activeOpId) {
          await this.withTenantDb(tenantId, (db) =>
            db.provisioningOperation.updateMany({
              where: { id: activeOpId!, leaseOwner: lockHandle.token },
              data: {
                status: 'PENDING',
                failureReason: errMsg,
                leaseExpiresAt: null,
                leaseOwner: null,
              },
            }),
          ).catch(() => {});
        }
        this.logger.warn(
          `Retryable provisioning error for device ${deviceId} (attempt ${jobMeta!.attemptsMade + 1}/${jobMeta!.maxAttempts}): ${errMsg}`,
        );
        throw err;
      }

      if (activeOpId) {
        await this.withTenantDb(tenantId, (db) =>
          db.provisioningOperation.updateMany({
            where: { id: activeOpId!, leaseOwner: lockHandle.token },
            data: {
              status: 'FAILED',
              failureReason: errMsg,
              leaseExpiresAt: null,
              leaseOwner: null,
            },
          }),
        ).catch(() => {});
      }
      this.logger.warn(
        `Background provisioning for device ${deviceId} (${reason}) did not complete: ${errMsg}`,
      );
      return { started: false, reason: errMsg };
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (this.distributedLockService) {
        await this.distributedLockService.release(lockHandle).catch(() => {});
      }
    }
  }

  private async withTenantDb<T>(
    tenantId: string,
    fn: (db: PrismaService) => Promise<T>,
  ): Promise<T> {
    if (typeof (this.prisma as any).withTenantRls === 'function') {
      return (this.prisma as any).withTenantRls(tenantId, (tx: PrismaService) => fn(tx));
    }
    return fn(this.prisma);
  }

  private async assertDeviceAccess(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
  ): Promise<void> {
    if (currentUser) {
      await this.devicesService.assertUserDeviceAccess(tenantId, deviceId, currentUser);
      return;
    }

    const device = await this.withTenantDb(tenantId, (db) =>
      db.mikroTikDevice.findFirst({
        where: { id: deviceId, tenantId, deletedAt: null },
        select: { id: true },
      }),
    );

    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `لم يتم العثور على الراوتر (${deviceId}) ضمن حساب المستأجر الحالي.`,
      });
    }
  }

  async discoverDevice(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
    forceRefresh = false,
    clientSnapshot?: any,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    const report = await this.discoveryService.discover(tenantId, deviceId, {
      forceRefresh,
      clientSnapshot,
    });

    try {
      await this.auditLogsService.log({
        tenantId,
        userId: currentUser?.id ?? null,
        action: 'AUTO_PROVISIONING_DISCOVERED',
        entity: 'mikrotik_device',
        entityId: deviceId,
        newValues: {
          boardName: report.device.boardName,
          model: report.device.model,
          rosVersion: report.device.version,
          osFamily: report.capabilities.osFamily,
          wirelessStack: report.capabilities.wirelessStack,
          suggestedWanInterface: report.suggestedWanInterface,
          wanRoleAmbiguous: report.wanRoleAmbiguous,
        },
      });
    } catch {
      // Audit logging should not abort discovery
    }

    return report;
  }

  async getDeviceCapabilities(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
    forceRefresh = false,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    const report = await this.discoveryService.discover(tenantId, deviceId, { forceRefresh });
    const adapter = this.compatibilityService.resolveAdapter(report.capabilities);

    return {
      device: report.device,
      capabilities: report.capabilities,
      compatibility: {
        adapterFamily: adapter.family,
        osFamily: report.capabilities.osFamily,
        majorVersion: report.capabilities.majorVersion,
        wirelessStack: report.capabilities.wirelessStack,
        ntpStack: report.capabilities.ntpStack,
        supportsSafeModeInCurrentSession: report.capabilities.supportsSafeModeInCurrentSession,
        safeModeNotice: report.capabilities.safeModeReason,
        warnings: report.capabilities.warnings,
      },
      interfacesAssessment: report.interfacesAssessment,
      suggestedWanInterface: report.suggestedWanInterface,
      suggestedLanInterfaces: report.suggestedLanInterfaces,
      wanRoleAmbiguous: report.wanRoleAmbiguous,
      discoveredAt: report.discoveredAt,
    };
  }

  async buildPlan(
    tenantId: string,
    deviceId: string,
    dto: AutoProvisionConfigDto,
    currentUser?: RequestUser,
    forceRefresh = false,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    const clientSnapshot = (dto as any)?.snapshot ?? (dto as any)?.clientSnapshot;
    const discovery = await this.discoveryService.discover(tenantId, deviceId, {
      forceRefresh,
      clientSnapshot,
    });
    return this.plannerService.buildPlan(dto, discovery, tenantId);
  }

  async buildPreview(
    tenantId: string,
    deviceId: string,
    dto: AutoProvisionConfigDto,
    currentUser?: RequestUser,
  ) {
    // Always inspect live router state when generating a signed preview
    const plan = await this.buildPlan(tenantId, deviceId, dto, currentUser, true);
    return {
      ...plan,
      previewSummary: {
        totalStages: plan.stages.length,
        plannedStages: plan.stages.filter((s) => s.status === 'PLANNED').length,
        skippedStages: plan.stages.filter(
          (s) => s.status === 'SKIPPED_UNSUPPORTED' || s.status === 'SKIPPED_EXISTING',
        ).length,
        totalPlannedCommands: plan.totalPlannedCommands,
        canProceed: plan.canProceed,
        blockedReasons: plan.blockedReasons,
        warnings: plan.warnings,
        wanConfirmationRequired: plan.wanConfirmationRequired,
        wanConfirmationReasons: plan.wanConfirmationReasons,
        requiresBackupBeforeApply: plan.requiresBackup,
      },
    };
  }

  private async assertAndConsumePlanToken(
    dto: StartAutoProvisioningDto,
    tenantId: string,
    deviceId: string,
    liveSnapshotHash: string,
    rebuiltPlan: ReturnType<ConfigurationPlannerService['buildPlan']>,
    liveHost: string,
  ): Promise<string> {
    if (!dto.planToken || typeof dto.planToken !== 'object' || Array.isArray(dto.planToken)) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_REQUIRED',
        message: 'توقيع معاينة الخطة (planToken) إلزامي قبل التنفيذ؛ يرجى توليد المعاينة أولاً.',
      });
    }

    const token = dto.planToken as Record<string, unknown>;
    const tokenTenantId = typeof token.tenantId === 'string' ? token.tenantId.trim() : '';
    const tokenDeviceId = typeof token.deviceId === 'string' ? token.deviceId.trim() : '';
    const sessionId = typeof token.sessionId === 'string' ? token.sessionId.trim() : '';
    const nonce = typeof token.nonce === 'string' ? token.nonce.trim() : '';
    const tokenSnapshotHash = typeof token.snapshotHash === 'string' ? token.snapshotHash.trim() : '';
    const canonicalPayload =
      typeof token.canonicalPayload === 'string' ? token.canonicalPayload.trim() : '';
    const signature = typeof token.signature === 'string' ? token.signature.trim() : '';
    const publicKey = typeof token.publicKey === 'string' ? token.publicKey.trim() : '';
    const expiresAt = typeof token.expiresAt === 'string' ? token.expiresAt.trim() : '';

    if (
      !tokenTenantId ||
      !tokenDeviceId ||
      !sessionId ||
      !nonce ||
      !tokenSnapshotHash ||
      !canonicalPayload ||
      !signature ||
      !publicKey ||
      !expiresAt
    ) {
      throw new BadRequestException({
        code: 'INVALID_PLAN_TOKEN',
        message: 'رمز توقيع الخطة غير مكتمل أو يفتقر لحقل أمني إلزامي؛ يرجى إعادة المعاينة أولاً.',
      });
    }

    if (tokenTenantId !== tenantId || tokenDeviceId !== deviceId) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_SCOPE_MISMATCH',
        message: 'رمز الخطة الموقع لا يخص هذا المستأجر أو هذا الراوتر.',
      });
    }

    // Identity binding: the signed plan must target the very router address we
    // are about to execute against. A plan signed for another host (or a host
    // changed after signing) must never be replayed here.
    const tokenHost = typeof token.host === 'string' ? token.host.trim() : '';
    const normalizedLiveHost = (liveHost || '').trim();
    if (tokenHost && normalizedLiveHost && tokenHost !== normalizedLiveHost) {
      throw new BadRequestException({
        code: 'PLAN_HOST_MISMATCH',
        message: `الخطة الموقعة موجّهة للعنوان (${tokenHost}) بينما الجهاز المستهدف هو (${normalizedLiveHost})؛ يرجى إعادة توليد المعاينة لهذا الجهاز.`,
      });
    }

    if (typeof token.planHash === 'string' && token.planHash.trim() !== rebuiltPlan.planHash) {
      throw new BadRequestException({
        code: 'PLAN_DRIFT_DETECTED',
        message: 'تجزئة خطة البرمجة (planHash) لا تطابق المعاينة الموقعة.',
      });
    }

    if (!canonicalPayload.startsWith(`SUDAFI-PLAN-V1:${tenantId}:${deviceId}:`)) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_SCOPE_MISMATCH',
        message: 'حمولة الخطة الموقعة لا تطابق هوية المستأجر أو الراوتر.',
      });
    }

    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs) || Date.now() > expiresMs) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_EXPIRED',
        message: 'انتهت صلاحية معاينة الخطة؛ يرجى إعادة توليد المعاينة لضمان سلامة التنفيذ.',
      });
    }

    if (tokenSnapshotHash !== liveSnapshotHash) {
      throw new BadRequestException({
        code: 'ROUTER_STATE_DRIFT_DETECTED',
        message:
          'تغيرت إعدادات أو طوبولوجيا الراوتر بعد توليد المعاينة؛ يرجى إعادة الفحص والمعاينة قبل التنفيذ.',
      });
    }

    const rebuiltCommands = rebuiltPlan.stages.flatMap((s) =>
      s.commands.map((c) => ({ stage: s.stage, command: c.commandMasked.trim() })),
    );
    const { canonicalPayload: expectedCanonical } = this.planSigningService.buildCanonicalPayload({
      tenantId,
      deviceId,
      host: normalizedLiveHost,
      sessionId,
      nonce,
      fencingToken: '0',
      snapshotHash: tokenSnapshotHash,
      expiresAt,
      commands: rebuiltCommands,
    });

    if (canonicalPayload !== expectedCanonical) {
      throw new BadRequestException({
        code: 'PLAN_DRIFT_DETECTED',
        message:
          'تغيرت الأوامر المخططة عن المعاينة المعتمدة (بسبب تعديل الإعدادات أو تغير حالة الراوتر). يرجى إعادة المعاينة قبل التطبيق.',
      });
    }

    const signatureOk = this.planSigningService.verifyPlan(
      canonicalPayload,
      signature,
      publicKey,
    );
    if (!signatureOk) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_SIGNATURE_INVALID',
        message: 'فشل التحقق التشفيري من توقيع خطة البرمجة.',
      });
    }

    // Purge expired in-memory nonces
    const now = Date.now();
    for (const [k, exp] of this.consumedPlanNonces.entries()) {
      if (exp <= now) this.consumedPlanNonces.delete(k);
    }

    const replayKey = `${tenantId}:${deviceId}:${nonce}`;
    if (this.consumedPlanNonces.has(replayKey)) {
      throw new BadRequestException({
        code: 'PLAN_TOKEN_REPLAY_DETECTED',
        message: 'تم استخدام هذه الخطة الموقعة مسبقاً (محاولة إعادة تشغيل مرفوضة). يرجى إنشاء معاينة جديدة.',
      });
    }

    if (typeof this.prisma.provisioningOperation?.findMany === 'function') {
      const priorOps = await this.withTenantDb(tenantId, (db) =>
        db.provisioningOperation.findMany({
          where: { tenantId, deviceId },
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: { id: true, configSnapshot: true },
        }),
      );
      const alreadyUsed = priorOps.some(
        (op) => (op.configSnapshot as Record<string, unknown> | null)?._planNonceId === nonce,
      );
      if (alreadyUsed) {
        this.consumedPlanNonces.set(replayKey, expiresMs);
        throw new BadRequestException({
          code: 'PLAN_TOKEN_REPLAY_DETECTED',
          message: 'تم استخدام هذه الخطة الموقعة مسبقاً في عملية سابقة. يرجى إنشاء معاينة جديدة.',
        });
      }
    }

    this.consumedPlanNonces.set(replayKey, expiresMs);
    return nonce;
  }

  async applyProvisioning(
    tenantId: string,
    deviceId: string,
    dto: StartAutoProvisioningDto,
    currentUser?: RequestUser,
    optionsOrFencing?:
      | {
          asyncExecution?: boolean;
          fencingCheck?: () => Promise<void> | void;
          sourceOutboxId?: string;
        }
      | (() => Promise<void> | void),
  ) {
    const options = typeof optionsOrFencing === 'function' ? undefined : optionsOrFencing;
    const fencingCheck =
      typeof optionsOrFencing === 'function' ? optionsOrFencing : options?.fencingCheck;
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);

    // Always inspect live router state before building executable plan
    const clientSnapshot = (dto as any)?.snapshot ?? (dto as any)?.clientSnapshot;
    const liveDiscovery = await this.discoveryService.discover(tenantId, deviceId, {
      forceRefresh: true,
      clientSnapshot,
    });
    const plan = this.plannerService.buildPlan(dto, liveDiscovery, tenantId);

    const consumedNonce = await this.assertAndConsumePlanToken(
      dto,
      tenantId,
      deviceId,
      liveDiscovery.snapshotHash,
      plan,
      liveDiscovery.device.host,
    );
    (dto as unknown as Record<string, unknown>)._planNonceId = consumedNonce;

    return this.commandExecutor.startPlanExecution({
      tenantId,
      deviceId,
      userId: currentUser?.id,
      dto,
      plan,
      asyncExecution: options?.asyncExecution ?? true,
      fencingCheck,
      sourceOutboxId: options?.sourceOutboxId,
    });
  }

  async createBackup(
    tenantId: string,
    deviceId: string,
    dto: CreateProvisionBackupDto,
    currentUser?: RequestUser,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);

    if (DevicesService.activeDeviceOperations.has(deviceId)) {
      throw new ConflictException({
        code: 'DEVICE_OPERATION_IN_PROGRESS',
        message: 'توجد عملية برمجة أو نسخ احتياطي جارية حالياً على هذا الراوتر.',
      });
    }

    DevicesService.activeDeviceOperations.add(deviceId);
    try {
      return await this.backupService.createBackupBundle({
        tenantId,
        deviceId,
        userId: currentUser?.id,
        backupName: dto.backupName,
        password: dto.password,
        includeRscExport: dto.includeRscExport,
      });
    } finally {
      DevicesService.activeDeviceOperations.delete(deviceId);
    }
  }

  async listBackups(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    return this.backupService.listDeviceBackups(tenantId, deviceId);
  }

  async downloadBackup(
    tenantId: string,
    backupId: string,
    currentUser?: RequestUser,
  ) {
    const backup = await this.withTenantDb(tenantId, (db) =>
      db.routerBackup.findFirst({
        where: { id: backupId, tenantId },
        select: { id: true, deviceId: true },
      }),
    );

    if (!backup) {
      throw new NotFoundException({
        code: 'BACKUP_NOT_FOUND',
        message: 'لم يتم العثور على النسخة الاحتياطية المطلوبة ضمن حسابك.',
      });
    }

    if (backup.deviceId) {
      await this.assertDeviceAccess(tenantId, backup.deviceId, currentUser);
    }

    return this.backupService.downloadBackupById(tenantId, backupId, currentUser?.id);
  }

  async restoreBackup(
    tenantId: string,
    deviceId: string,
    dto: RestoreProvisionBackupDto,
    currentUser?: RequestUser,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    return this.recoveryService.restoreBackup(tenantId, deviceId, dto, currentUser?.id);
  }

  async listOperations(
    tenantId: string,
    deviceId: string,
    currentUser?: RequestUser,
  ) {
    await this.assertDeviceAccess(tenantId, deviceId, currentUser);
    return this.loggerService.listDeviceOperations(tenantId, deviceId);
  }

  async getOperationDetails(
    tenantId: string,
    operationId: string,
    currentUser?: RequestUser,
  ) {
    const op = await this.loggerService.getOperationDetails(tenantId, operationId);
    await this.assertDeviceAccess(tenantId, op.deviceId, currentUser);
    return op;
  }

  async cancelOperation(
    tenantId: string,
    operationId: string,
    currentUser?: RequestUser,
  ) {
    const op = await this.loggerService.getOperationDetails(tenantId, operationId);
    await this.assertDeviceAccess(tenantId, op.deviceId, currentUser);

    const res = await this.commandExecutor.requestCancellation(tenantId, operationId);
    try {
      await this.auditLogsService.log({
        tenantId,
        userId: currentUser?.id ?? null,
        action: 'AUTO_PROVISIONING_CANCEL_REQUESTED',
        entity: 'provisioning_operation',
        entityId: operationId,
        newValues: { deviceId: op.deviceId, cancelled: res.cancelled },
      });
    } catch {
      // Non-fatal
    }
    return res;
  }

  async getOperationCommands(
    tenantId: string,
    operationId: string,
    currentUser?: RequestUser,
  ) {
    const op = await this.getOperationDetails(tenantId, operationId, currentUser);
    return {
      operationId: op.id,
      deviceId: op.deviceId,
      status: op.status,
      totalCommands: op.totalCommands,
      succeededCommands: op.succeededCommands,
      failedCommands: op.failedCommands,
      skippedCommands: op.skippedCommands,
      commands: op.commandLogs,
    };
  }

  async getOperationLogs(
    tenantId: string,
    operationId: string,
    currentUser?: RequestUser,
  ) {
    const op = await this.getOperationDetails(tenantId, operationId, currentUser);
    const currentStep = op.steps.find((s) => s.status === 'RUNNING');
    return {
      operationId: op.id,
      deviceId: op.deviceId,
      status: op.status,
      template: op.template,
      progressPercent: op.progressPercent,
      currentStepOrder: op.currentStepOrder,
      currentStage: currentStep?.stage ?? null,
      failureReason: op.failureReason,
      verificationResult: op.verificationResult,
      preBackupId: op.preBackupId,
      rscBackupId: op.rscBackupId,
      startedAt: op.startedAt,
      completedAt: op.completedAt,
      durationMs: op.durationMs,
      steps: op.steps,
      commandLogs: op.commandLogs,
      backups: op.backups,
    };
  }
}
