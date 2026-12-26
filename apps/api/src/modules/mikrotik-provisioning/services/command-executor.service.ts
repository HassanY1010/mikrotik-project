import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { DeviceStatus } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import { MikrotikClientFactory } from '../../../core/mikrotik/mikrotik-client.factory';
import type { IMikrotikClient } from '../../../core/mikrotik/interfaces/mikrotik-client.interface';
import { isValidRouterOsId } from '../../../core/security/snapshot-integrity.util';
import { classifyRouterOsDuplicateError } from '../../../core/mikrotik/routeros-error.util';
import { routerOsRangesEqual } from '../../../core/mikrotik/ip-range.util';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';
import { DevicesService } from '../../devices/devices.service';
import {
  buildOutcome,
  extractPlanExpectations,
  plansConnectivity,
  resolveInternetProbeTarget,
  type PlanCheck,
  type PingOutcome,
} from '../../devices/services/provisioning-verification';
import type { StartAutoProvisioningDto } from '../dto/auto-provisioning.dto';
import type { AutoProvisioningPlan, PlannedCommandSpec } from '../interfaces/auto-provisioning.interface';
import { maskExecutionWords } from '../utils/secret-redactor.util';
import { resolveActiveDefaultRoutesEgress } from '../utils/topology-helpers.util';
import { SMART_RESOURCE_DEFAULTS } from '../constants/resource-identity';
import { ProvisioningBackupService } from './provisioning-backup.service';
import { ProvisioningLoggerService } from './provisioning-logger.service';
import { ProvisioningValidatorService } from './provisioning-validator.service';
import { RouterDiscoveryEngineService } from './router-discovery-engine.service';
import { extractCreatedNames, OWNERSHIP_PROVENANCE_CONFIG_NAME } from '../../portal/hotspot-ownership.service';

const STALE_OPERATION_TIMEOUT_MS = 10 * 60 * 1000;
const ACTIVE_OPERATION_STATUSES = ['PENDING', 'BACKING_UP', 'RUNNING', 'VERIFYING'] as const;
const READONLY_ROUTEROS_ATTRS = new Set([
  '.id',
  'dynamic',
  'invalid',
  'running',
  'actual-mtu',
  'actual-interface',
  'default',
  'bytes',
  'packets',
  'packets-per-second',
  'slave',
  'inactive',
]);

/** `overallStatus` values a LOCAL client verification report may declare. */
const LOCAL_VERIFICATION_STATUSES = new Set([
  'VERIFIED_READY',
  'PARTIALLY_VERIFIED',
  'VERIFICATION_FAILED',
]);

/** Check states allowed inside a LOCAL client verification report. */
const LOCAL_CHECK_STATES = new Set(['VERIFIED', 'FAILED', 'UNKNOWN']);

interface TrackedCreatedResource {
  order: number;
  stage: string;
  rollbackWords: string[];
  createdId?: string;
  basePath?: string;
}

export interface RollbackExecutionReport {
  attempted: number;
  succeeded: number;
  failed: number;
  verified: boolean;
  allSucceeded: boolean;
  items: Array<{
    order: number;
    stage: string;
    commandMasked: string;
    status: 'ROLLED_BACK' | 'ROLLBACK_FAILED';
    error?: string;
  }>;
}

@Injectable()
export class CommandExecutorService implements OnModuleInit {
  private readonly logger = new Logger(CommandExecutorService.name);
  private readonly activeCancellations = new Set<string>();
  private readonly defaultCommandTimeoutMs = 15000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly clientFactory: MikrotikClientFactory,
    private readonly discoveryService: RouterDiscoveryEngineService,
    private readonly validatorService: ProvisioningValidatorService,
    private readonly backupService: ProvisioningBackupService,
    private readonly loggerService: ProvisioningLoggerService,
    private readonly auditLogsService: AuditLogsService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.quarantineOrphanedOperations().catch((err) => {
      this.logger.warn(
        `Orphaned operation recovery scan skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  async quarantineOrphanedOperations(deviceId?: string): Promise<number> {
    if (typeof this.prisma.provisioningOperation?.findMany !== 'function') return 0;
    const cutoff = new Date(Date.now() - STALE_OPERATION_TIMEOUT_MS);
    const activeRows = await this.prisma.provisioningOperation.findMany({
      where: {
        ...(deviceId ? { deviceId } : {}),
        status: { in: [...ACTIVE_OPERATION_STATUSES] },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    let recovered = 0;
    for (const row of activeRows) {
      if (deviceId && row.deviceId !== deviceId) continue;
      if (!ACTIVE_OPERATION_STATUSES.includes(row.status as any)) continue;
      const lastTouch = row.updatedAt || row.startedAt || row.createdAt;
      if (!lastTouch || new Date(lastTouch) <= cutoff) {
        if (typeof this.prisma.provisioningOperation?.update === 'function') {
          await this.prisma.provisioningOperation.update({
            where: { id: row.id },
            data: {
              status: 'FAILED',
              failureReason:
                'تم حجر عملية برمجة متوقفة (يتيمة) بعد انقطاع أو إعادة تشغيل الخادم دون اكتمالها.',
              completedAt: new Date(),
            },
          });
          recovered++;
        }
      }
    }
    return recovered;
  }

  async requestCancellation(tenantId: string, operationId: string): Promise<{ cancelled: boolean; message: string }> {
    const op = await this.prisma.provisioningOperation.findFirst({
      where: { id: operationId, tenantId },
    });
    if (!op) {
      throw new NotFoundException({
        code: 'OPERATION_NOT_FOUND',
        message: 'لم يتم العثور على عملية البرمجة المطلوبة.',
      });
    }

    if (op.status === 'COMPLETED' || op.status === 'FAILED' || op.status === 'CANCELLED') {
      return {
        cancelled: op.status === 'CANCELLED',
        message: `العملية منتهية بالفعل بالحالة (${op.status}).`,
      };
    }

    this.activeCancellations.add(operationId);
    await this.prisma.provisioningOperation.update({
      where: { id: operationId },
      data: { cancelRequested: true },
    });

    return {
      cancelled: true,
      message: 'تم إرسال طلب إيقاف آمن؛ سيتوقف التنفيذ قبل الأمر التالي وتُطبق قواعد الأمان.',
    };
  }

  /**
   * Executes an approved Auto Provisioning Plan sequentially on the target device:
   * 1. Enforces explicit plan approval & concurrency lock.
   * 2. Re-verifies management path safety live (Stage 0).
   * 3. Creates & verifies pre-change Binary + RSC backups before modifying router state.
   * 4. Executes stages sequentially, validating dependencies, timeouts, cancellation & tracking rollbackStack.
   * 5. Runs independent multi-point post-provisioning verification.
   */
  async executePlan(params: {
    tenantId: string;
    deviceId: string;
    userId?: string;
    dto: StartAutoProvisioningDto;
    plan: AutoProvisioningPlan;
    fencingCheck?: () => Promise<void> | void;
  }) {
    return this.startPlanExecution({ ...params, asyncExecution: false });
  }

  /**
   * Starts an approved Auto Provisioning Plan sequentially on the target device:
   * 1. Enforces explicit plan approval & concurrency lock synchronously.
   * 2. Creates persistent operation/step/command rows synchronously so UI polling starts immediately.
   * 3. When `asyncExecution=true`, returns PENDING operation immediately while running Stage 0,
   *    Pre-Backup, sequential commands, rollbackStack, and post-verification in the background.
   */
  async startPlanExecution(params: {
    tenantId: string;
    deviceId: string;
    userId?: string;
    dto: StartAutoProvisioningDto;
    plan: AutoProvisioningPlan;
    asyncExecution?: boolean;
    fencingCheck?: () => Promise<void> | void;
    sourceOutboxId?: string;
  }) {
    const { tenantId, deviceId, userId, dto, plan, asyncExecution = true } = params;

    if (!dto.confirmPlan) {
      throw new BadRequestException({
        code: 'PLAN_CONFIRMATION_REQUIRED',
        message: 'يجب موافقة المستخدم الصريحة على خطة البرمجة بعد معاينتها قبل بدء التنفيذ.',
      });
    }

    if (!plan.canProceed) {
      throw new BadRequestException({
        code: 'PLAN_BLOCKED_BY_SAFETY_CHECKS',
        message: plan.blockedReasons[0] || 'الخطة محظورة بسبب فحوصات الأمان أو الاعتماديات.',
        blockedReasons: plan.blockedReasons,
      });
    }

    if (plan.wanConfirmationRequired && !dto.confirmWanChange) {
      throw new BadRequestException({
        code: 'WAN_CONFIRMATION_REQUIRED',
        message: plan.wanConfirmationReasons[0] || 'يلزم تأكيد واجهة الإنترنت WAN قبل التعديل.',
      });
    }

    if ((plan.template || dto.template || 'CLEAN_SETUP') === 'CLEAN_SETUP' && dto.createPreBackup === false) {
      throw new BadRequestException({
        code: 'PRE_BACKUP_REQUIRED_FOR_CLEAN_SETUP',
        message: 'وضع الإعداد النظيف (CLEAN_SETUP) يتطلب إنشاء نسخة احتياطية مشفرة والتحقق منها قبل أي تعديل.',
      });
    }

    if (DevicesService.activeDeviceOperations.has(deviceId)) {
      throw new ConflictException({
        code: 'DEVICE_OPERATION_IN_PROGRESS',
        message: 'توجد عملية برمجة أو نسخ احتياطي جارية حالياً على هذا الراوتر.',
      });
    }

    await this.quarantineOrphanedOperations(deviceId);
    if (typeof this.prisma.provisioningOperation?.findFirst === 'function') {
      const activeDbOp = await this.prisma.provisioningOperation.findFirst({
        where: {
          deviceId,
          status: { in: [...ACTIVE_OPERATION_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (
        activeDbOp &&
        activeDbOp.deviceId === deviceId &&
        ACTIVE_OPERATION_STATUSES.includes(activeDbOp.status as any)
      ) {
        throw new ConflictException({
          code: 'DEVICE_OPERATION_IN_PROGRESS',
          message: 'توجد عملية برمجة نشطة مسجلة على هذا الراوتر في قاعدة البيانات؛ يرجى الانتظار لحين اكتمالها.',
        });
      }
    }

    const device = await this.prisma.mikroTikDevice.findFirst({
      where: { id: deviceId, tenantId, deletedAt: null },
    });
    if (!device) {
      throw new NotFoundException({
        code: 'DEVICE_NOT_FOUND',
        message: `لم يتم العثور على الراوتر (${deviceId}).`,
      });
    }

    const operationId = uuidv4();
    const startMs = Date.now();
    DevicesService.activeDeviceOperations.add(deviceId);

    let stepIdByStage: Map<string, string>;
    let commandLogIdByOrder: Map<number, string>;
    try {
      const created = await this.loggerService.createOperationRecord({
        operationId,
        tenantId,
        deviceId,
        userId,
        executionMode: dto.executionMode || 'CLOUD',
        plan,
        configSnapshot: dto as unknown as Record<string, unknown>,
        sourceOutboxId: params.sourceOutboxId,
      });
      stepIdByStage = created.stepIdByStage;
      commandLogIdByOrder = created.commandLogIdByOrder;
    } catch (createErr) {
      DevicesService.activeDeviceOperations.delete(deviceId);
      throw createErr;
    }

    const runPromise = this.runPreparedExecution({
      operationId,
      startMs,
      tenantId,
      deviceId,
      device,
      userId,
      dto,
      plan,
      stepIdByStage,
      commandLogIdByOrder,
      fencingCheck: params.fencingCheck,
    });

    if (asyncExecution && dto.executionMode !== 'LOCAL') {
      runPromise.catch((err) => {
        this.logger.error(
          `Unhandled async execution failure (${operationId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return this.loggerService.getOperationDetails(tenantId, operationId);
    }

    return runPromise;
  }

  private async runPreparedExecution(params: {
    operationId: string;
    startMs: number;
    tenantId: string;
    deviceId: string;
    device: any;
    userId?: string;
    dto: StartAutoProvisioningDto;
    plan: AutoProvisioningPlan;
    stepIdByStage: Map<string, string>;
    commandLogIdByOrder: Map<number, string>;
    fencingCheck?: () => Promise<void> | void;
  }) {
    const {
      operationId,
      startMs,
      tenantId,
      deviceId,
      device,
      userId,
      dto,
      plan,
      stepIdByStage,
      commandLogIdByOrder,
    } = params;

    // LOCAL EXECUTION MODE: Router was configured directly by client over LAN
    // Prevents Cloud Backend from attempting direct connections to RFC1918 private IPs
    if (dto.executionMode === 'LOCAL') {
      return this.handleLocalExecutionResult(params);
    }

    const rollbackStack: TrackedCreatedResource[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let preBackupId: string | undefined;
    let rscBackupId: string | undefined;
    let activeClient: IMikrotikClient | undefined;

    try {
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
      activeClient = client;

      // STAGE 0: Live Management & State Verification immediately before mutating anything
      const liveReport = await this.discoveryService.discoverWithClient(client, {
        id: device.id,
        name: device.name,
        host: device.host,
        rosVersion: device.rosVersion,
        useRest: device.rosVersion === 'V7' && Boolean(device.restPort),
      });
      const liveMgmt = this.validatorService.verifyManagementSafety(liveReport, dto);
      if (!liveMgmt.isDetermined || liveMgmt.isSevered) {
        const reason =
          liveMgmt.blockedReasons[0] ||
          'فشل فحص حماية مسار الإدارة المباشر قبل التنفيذ؛ تم إيقاف العملية لحماية الاتصال بالراوتر.';
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: 'FAILED',
            failureReason: reason,
            completedAt: new Date(),
            durationMs: Date.now() - startMs,
          },
        });
        return this.loggerService.getOperationDetails(tenantId, operationId);
      }

      // STAGE 1: Mandatory Pre-Provisioning Backups (Binary + RSC)
      const isCleanSetup = (plan.template || dto.template || 'CLEAN_SETUP') === 'CLEAN_SETUP';
      if (isCleanSetup || dto.createPreBackup !== false) {
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: { status: 'BACKING_UP' },
        });
        const bundle = await this.backupService.createBackupBundle({
          tenantId,
          deviceId,
          userId,
          operationId,
          password: dto.backupPassword,
          includeRscExport: true,
          requireOffRouterBackup: isCleanSetup,
          existingClient: client,
        });
        preBackupId = bundle.binaryBackup?.id;
        rscBackupId = bundle.rscBackup?.id;
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: { preBackupId: preBackupId ?? null, rscBackupId: rscBackupId ?? null },
        });
      }

      // STAGE 2: Sequential Execution
      await this.prisma.provisioningOperation.update({
        where: { id: operationId },
        data: { status: 'RUNNING' },
      });

      const failedOrSkippedStages = new Set<string>();
      const totalCmds = Math.max(plan.totalPlannedCommands, 1);

      for (const stage of plan.stages) {
        const stepId = stepIdByStage.get(stage.stage);

        if (await this.isCancelled(operationId)) {
          await this.handleCancellationRollback({
            client,
            operationId,
            rollbackStack,
            startMs,
            succeededCount,
            failedCount,
            skippedCount,
          });
          return this.loggerService.getOperationDetails(tenantId, operationId);
        }

        if (stage.status !== 'PLANNED' || stage.commands.length === 0) {
          skippedCount += stage.commands.length;
          if (stage.status === 'SKIPPED_UNSUPPORTED') {
            failedOrSkippedStages.add(stage.stage);
          }
          continue;
        }

        // Dependency verification.
        // `failedOrSkippedStages` holds exactly the stages that could NOT run
        // (SKIPPED_UNSUPPORTED, cascaded skips, hard failures). The previous
        // `depStage.status === 'PLANNED'` guard excluded SKIPPED_UNSUPPORTED
        // stages — the only state ever recorded here before a return — which
        // made this cascade dead code and let a dependent stage execute
        // against a prerequisite that was never created. Membership in the set
        // alone is the authoritative "dependency not satisfied" signal;
        // SKIPPED_EXISTING dependencies are deliberately absent (already there).
        const unmetDep = stage.dependsOn.find((dep) => failedOrSkippedStages.has(dep));
        if (unmetDep) {
          if (stepId) {
            await this.prisma.provisioningStep.update({
              where: { id: stepId },
              data: {
                status: 'FAILED',
                errorMessage: `تم تخطي المرحلة لعدم اكتمال مرحلة (${unmetDep}) المعتمدة عليها.`,
                completedAt: new Date(),
              },
            });
          }
          failedOrSkippedStages.add(stage.stage);
          continue;
        }

        const stepStart = Date.now();
        if (stepId) {
          await this.prisma.provisioningStep.update({
            where: { id: stepId },
            data: { status: 'RUNNING', startedAt: new Date() },
          });
        }

        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: { currentStepOrder: stage.stepOrder },
        });

        let stageError: string | undefined;

        for (const cmd of stage.commands) {
          if (params.fencingCheck) {
            await params.fencingCheck();
          }
          if (await this.isCancelled(operationId)) {
            await this.handleCancellationRollback({
              client,
              operationId,
              rollbackStack,
              startMs,
              succeededCount,
              failedCount,
              skippedCount,
            });
            return this.loggerService.getOperationDetails(tenantId, operationId);
          }

          this.assertCommandSafeToExecute(cmd);
          const cmdLogId = commandLogIdByOrder.get(cmd.order);
          if (cmdLogId) await this.loggerService.markCommandStarted(cmdLogId);

          const cmdStart = Date.now();
          try {
            const dynamicPreRollback = await this.captureDynamicPreChangeRollback(client, cmd);
            const rawResp = await this.executeSingleCommandWithTimeoutAndSafeRetry(client, cmd);
            const dur = Date.now() - cmdStart;
            const returnedId = this.extractCreatedResourceId(rawResp);
            const cmdPath = cmd.executionWords[0] || '';
            if (returnedId && isValidRouterOsId(returnedId) && cmdPath.endsWith('/add')) {
              const basePath = cmdPath.replace(/\/add$/, '');
              rollbackStack.push({
                order: cmd.order,
                stage: stage.stage,
                createdId: returnedId,
                basePath,
                rollbackWords: [`${basePath}/remove`, `=.id=${returnedId}`],
              });
            } else if (dynamicPreRollback && dynamicPreRollback.length > 0) {
              rollbackStack.push({
                order: cmd.order,
                stage: stage.stage,
                rollbackWords: dynamicPreRollback,
              });
            } else if (cmd.rollbackWords && cmd.rollbackWords.length > 0) {
              rollbackStack.push({
                order: cmd.order,
                stage: stage.stage,
                rollbackWords: cmd.rollbackWords,
              });
            }

            if (rollbackStack.length > 0) {
              await this.persistRollbackJournal(operationId, rollbackStack);
            }

            succeededCount++;
            if (cmdLogId) {
              await this.loggerService.markCommandFinished(
                cmdLogId,
                'SUCCESS',
                dur,
                rawResp ? JSON.stringify(rawResp) : 'DONE',
              );
            }
          } catch (cmdErr) {
            const dur = Date.now() - cmdStart;
            const errMsg = cmdErr instanceof Error ? cmdErr.message : String(cmdErr);

            // Unified duplicate-resource handling: classify the raw RouterOS
            // wording with the shared taxonomy (`failure: pool with such name
            // exists`, `already have ... with this name`, `already exists`,
            // `failure: duplicate address`, ...) — the old inline regex missed
            // the production `with such name exists` wording entirely — and
            // accept the error as success ONLY after a fresh router read
            // proves the desired object already holds. A duplicate error by
            // itself is never evidence: it may name a different/stale object.
            const duplicate = classifyRouterOsDuplicateError(errMsg);
            if (duplicate.isDuplicate && cmd.idempotent) {
              const verdict = await this.verifyDuplicateResourceExists(client, cmd);
              if (verdict === 'VERIFIED') {
                skippedCount++;
                if (cmdLogId) {
                  await this.loggerService.markCommandFinished(
                    cmdLogId,
                    'SKIPPED',
                    dur,
                    'ALREADY_EXISTS_VERIFIED',
                    `${errMsg} — تم التحقق الفعلي من وجود العنصر المطابق على الراوتر بقراءة طازجة (variant=${duplicate.variant}).`,
                  );
                }
                continue;
              }
              failedCount++;
              stageError =
                verdict === 'NOT_FOUND'
                  ? `فشل تنفيذ [${cmd.commandMasked}]: تلقيت خطأ تكرار (${duplicate.variant}) لكن القراءة الطازجة من الراوتر لم تجد العنصر المطلوب — لم يُعتبر نجاحاً. الخطأ الأصلي: ${errMsg}`
                  : `فشل تنفيذ [${cmd.commandMasked}]: تلقيت خطأ تكرار (${duplicate.variant}) وتعذر التحقق من حالة الراوتر (فشلت القراءة أو لا يوجد معرّف فريد للأمر) — لم يُعتبر نجاحاً. الخطأ الأصلي: ${errMsg}`;
              if (cmdLogId) {
                await this.loggerService.markCommandFinished(
                  cmdLogId,
                  'FAILED',
                  dur,
                  undefined,
                  stageError,
                );
              }
              break;
            }

            failedCount++;
            stageError = errMsg;
            if (cmdLogId) {
              await this.loggerService.markCommandFinished(cmdLogId, 'FAILED', dur, undefined, errMsg);
            }
            break;
          }

          const pct = Math.min(90, Math.round(((succeededCount + skippedCount) / totalCmds) * 85) + 5);
          await this.prisma.provisioningOperation.update({
            where: { id: operationId },
            data: {
              progressPercent: pct,
              succeededCommands: succeededCount,
              failedCommands: failedCount,
              skippedCommands: skippedCount,
            },
          });
        }

        if (stageError) {
          failedOrSkippedStages.add(stage.stage);
          if (stepId) {
            await this.prisma.provisioningStep.update({
              where: { id: stepId },
              data: {
                status: 'FAILED',
                errorMessage: stageError,
                completedAt: new Date(),
                durationMs: Date.now() - stepStart,
              },
            });
          }

          // Rollback SudaFi-created and modified resources on failure and record real rollback status
          const rollbackReport = await this.runTrackedRollback(client, operationId, rollbackStack);
          const finalStatus =
            rollbackReport.attempted > 0 && rollbackReport.allSucceeded ? 'ROLLED_BACK' : 'FAILED';
          const rollbackSummaryNote =
            rollbackReport.attempted === 0
              ? ''
              : rollbackReport.allSucceeded
                ? ` — تم التراجع والتحقق عن (${rollbackReport.succeeded}) إجراء`
                : ` — فشل التراجع عن (${rollbackReport.failed}/${rollbackReport.attempted}) إجراء`;

          await this.prisma.provisioningOperation.update({
            where: { id: operationId },
            data: {
              status: finalStatus,
              failureReason: `فشل في مرحلة (${stage.title}): ${stageError}${rollbackSummaryNote}`,
              verificationResult: { rollbackReport } as any,
              succeededCommands: succeededCount,
              failedCommands: failedCount,
              skippedCommands: skippedCount,
              completedAt: new Date(),
              durationMs: Date.now() - startMs,
            },
          });
          return this.loggerService.getOperationDetails(tenantId, operationId);
        }

        if (stepId) {
          await this.prisma.provisioningStep.update({
            where: { id: stepId },
            data: {
              status: 'COMPLETED',
              completedAt: new Date(),
              durationMs: Date.now() - stepStart,
            },
          });
        }
      }

      // STAGE 3: Independent Post-Provisioning Verification
      await this.prisma.provisioningOperation.update({
        where: { id: operationId },
        data: { status: 'VERIFYING', progressPercent: 95 },
      });

      const verification = await this.verifyPostProvisioning(client, dto);
      if (verification.overallStatus === 'VERIFICATION_FAILED') {
        const rollbackReport = await this.runTrackedRollback(client, operationId, rollbackStack);
        const finalStatus =
          rollbackReport.attempted > 0 && rollbackReport.allSucceeded ? 'ROLLED_BACK' : 'FAILED';
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: finalStatus,
            failureReason: `${verification.diagnosticsMessage}${rollbackReport.attempted > 0 && !rollbackReport.allSucceeded ? ` (تعذر التراجع الكامل: ${rollbackReport.failed} فشل)` : ''}`,
            verificationResult: { ...verification, rollbackReport } as any,
            succeededCommands: succeededCount,
            failedCommands: failedCount,
            skippedCommands: skippedCount,
            completedAt: new Date(),
            durationMs: Date.now() - startMs,
          },
        });
        return this.loggerService.getOperationDetails(tenantId, operationId);
      }

      // STAGE 4: Persist Active Configuration & Sync HotspotProfile
      await this.persistSuccessState(
        tenantId,
        deviceId,
        operationId,
        userId,
        dto,
        verification.overallStatus === 'VERIFIED_READY',
      );
      this.discoveryService.clearCache(tenantId, deviceId);

      await this.prisma.provisioningOperation.update({
        where: { id: operationId },
        data: {
          status: 'COMPLETED',
          progressPercent: 100,
          verificationResult: verification as any,
          succeededCommands: succeededCount,
          failedCommands: failedCount,
          skippedCommands: skippedCount,
          completedAt: new Date(),
          durationMs: Date.now() - startMs,
        },
      });

      await this.auditLogsService.log({
        tenantId,
        userId: userId ?? null,
        action: 'AUTO_PROVISIONING_COMPLETED',
        entity: 'provisioning_operation',
        entityId: operationId,
        newValues: {
          deviceId,
          template: plan.template,
          overallVerificationStatus: verification.overallStatus,
          succeededCommands: succeededCount,
          skippedCommands: skippedCount,
          preBackupId,
        },
      });

      return this.loggerService.getOperationDetails(tenantId, operationId);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Auto provisioning failed for device ${deviceId}: ${errMsg}`);

      let rollbackReport: RollbackExecutionReport | undefined;
      if (activeClient && rollbackStack.length > 0) {
        rollbackReport = await this.runTrackedRollback(activeClient, operationId, rollbackStack);
      }

      const finalStatus =
        rollbackReport && rollbackReport.attempted > 0 && rollbackReport.allSucceeded
          ? 'ROLLED_BACK'
          : 'FAILED';
      await this.prisma.provisioningOperation.update({
        where: { id: operationId },
        data: {
          status: finalStatus,
          failureReason: `${errMsg}${rollbackReport && rollbackReport.attempted > 0 ? (rollbackReport.allSucceeded ? ' — تم التراجع عن التغييرات' : ` — فشل التراجع عن ${rollbackReport.failed} خطوة`) : ''}`,
          ...(rollbackReport ? { verificationResult: { rollbackReport } as any } : {}),
          succeededCommands: succeededCount,
          failedCommands: failedCount,
          skippedCommands: skippedCount,
          completedAt: new Date(),
          durationMs: Date.now() - startMs,
        },
      });
      return this.loggerService.getOperationDetails(tenantId, operationId);
    } finally {
      this.activeCancellations.delete(operationId);
      DevicesService.activeDeviceOperations.delete(deviceId);
    }
  }

  /**
   * Strictly parses the `checks` array of a LOCAL client verification report.
   * Returns `null` for anything missing, empty or structurally invalid — an
   * invalid report is never treated as success.
   */
  private parseLocalChecks(raw: unknown): PlanCheck[] | null {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const checks: PlanCheck[] = [];
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
      const c = item as Record<string, unknown>;
      const key = c.key;
      const state = c.state;
      if (typeof key !== 'string' || key.length === 0) return null;
      if (typeof state !== 'string' || !LOCAL_CHECK_STATES.has(state)) return null;
      if (c.label !== undefined && typeof c.label !== 'string') return null;
      if (c.detail !== undefined && typeof c.detail !== 'string') return null;
      if (c.required !== undefined && typeof c.required !== 'boolean') return null;
      checks.push({
        key,
        label: typeof c.label === 'string' && c.label.length > 0 ? c.label : key,
        state: state as PlanCheck['state'],
        detail: typeof c.detail === 'string' ? c.detail : '',
        // Fail-closed: an omitted `required` flag counts as required.
        required: c.required !== false,
      });
    }
    return checks;
  }

  /**
   * Fail-closed evaluation of the LOCAL client verification report.
   *
   * `clientRes.success === true` is NEVER sufficient on its own: the report
   * must be explicit (present and an object), structurally valid (known
   * `overallStatus`, non-empty `checks` with valid states, known `pingStatus`)
   * and complete, and the shared plan-verification gate — `buildOutcome` from
   * `devices/services/provisioning-verification.ts`, the exact same gate used
   * by the CLOUD execution path and by the Flutter client — must re-confirm
   * full success from the reported checks. Anything else is NOT a full
   * success, so `VERIFIED_READY` is never returned for it.
   */
  private evaluateLocalVerification(
    clientRes: Record<string, any>,
    plan: AutoProvisioningPlan,
  ): {
    fullSuccess: boolean;
    /**
     * The attached report is present and structurally valid (the fail-closed
     * gate accepted it). `false` means the report is missing/invalid — such a
     * report can never back an execution-completed claim either.
     */
    reportValid: boolean;
    reason: string;
    verification: Record<string, any>;
  } {
    const raw = clientRes.verification;
    const failureNote = clientRes.failureReason ? String(clientRes.failureReason) : undefined;

    const failClosed = (reason: string) => ({
      fullSuccess: false,
      reportValid: false,
      reason,
      verification: {
        internetReachable: false,
        wanConfigured: false,
        defaultRouteActive: false,
        hotspotOperational: false,
        securityPoliciesVerified: false,
        pingPacketsReceived: 0,
        overallStatus: 'VERIFICATION_FAILED',
        diagnosticsMessage: failureNote || reason,
        checks: [],
        pingStatus: 'UNKNOWN',
      } as Record<string, any>,
    });

    // 1) The report must be explicit: present and a plain object.
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
      return failClosed(
        'لم يتم استلام تقرير تحقق صريح من التنفيذ المحلي (الحقل verification غائب أو ليس كائناً)؛ لا يمكن إعلان نجاح كامل.',
      );
    }

    const declared = raw as Record<string, unknown>;
    const declaredStatus = typeof declared.overallStatus === 'string' ? declared.overallStatus : '';

    // 2) Structural validity: a known status, a non-empty `checks` list whose
    //    entries all carry valid states, and a known ping state.
    const checks = this.parseLocalChecks(declared.checks);
    const pingState =
      declared.pingStatus === undefined
        ? 'UNKNOWN'
        : typeof declared.pingStatus === 'string' && LOCAL_CHECK_STATES.has(declared.pingStatus)
          ? declared.pingStatus
          : null;

    if (!LOCAL_VERIFICATION_STATUSES.has(declaredStatus) || checks === null || pingState === null) {
      return failClosed(
        'تقرير التحقق الوارد من التنفيذ المحلي غير صالح البنية (overallStatus أو checks أو pingStatus ناقصة/غير صالحة)؛ لا يمكن إعلان نجاح كامل.',
      );
    }

    // 3) Re-confirm with the shared gate — the client's own declaration is
    //    never trusted by itself. `pingStatus` is the INTERNET probe (explicit
    //    external target only); `gatewayPingStatus` is the separate first-hop
    //    diagnostic and is passed through without ever promoting internet
    //    reachability.
    const ping: PingOutcome = {
      state: pingState as PingOutcome['state'],
      packetsReceived:
        typeof declared.pingPacketsReceived === 'number' ? declared.pingPacketsReceived : 0,
      packetsSent: typeof declared.pingPacketsSent === 'number' ? declared.pingPacketsSent : 0,
      detail: typeof declared.pingDetail === 'string' ? declared.pingDetail : '',
    };
    const gatewayPingState =
      typeof declared.gatewayPingStatus === 'string' &&
      LOCAL_CHECK_STATES.has(declared.gatewayPingStatus)
        ? (declared.gatewayPingStatus as PingOutcome['state'])
        : 'UNKNOWN';
    const gatewayPing: PingOutcome = {
      state: gatewayPingState,
      packetsReceived: 0,
      packetsSent: 0,
      detail:
        typeof declared.gatewayPingDetail === 'string' && declared.gatewayPingDetail.length > 0
          ? declared.gatewayPingDetail
          : 'فحص البوابة غير مبلغ عنه من التنفيذ المحلي — GATEWAY_REACHABLE غير مثبت.',
    };
    const planCommands = plan.stages.flatMap((stage) =>
      stage.commands.map((cmd) => ({ command: cmd.executionWords.join(' ') })),
    );
    const pingRequired = plansConnectivity(extractPlanExpectations(planCommands));
    const outcome = buildOutcome(checks, ping, pingRequired, gatewayPing);

    const fullSuccess =
      clientRes.success === true &&
      declaredStatus === 'VERIFIED_READY' &&
      outcome.canDeclareFullSuccess;

    // The server never reports VERIFIED_READY unless it declares full success.
    const overallStatus = fullSuccess
      ? 'VERIFIED_READY'
      : outcome.overallStatus === 'VERIFIED_READY'
        ? 'PARTIALLY_VERIFIED'
        : outcome.overallStatus;

    const reason = fullSuccess
      ? ''
      : declaredStatus !== 'VERIFIED_READY'
        ? `حالة التحقق المعلنة (${declaredStatus}) لا تسمح بإعلان نجاح كامل بعد التنفيذ المحلي.`
        : `تعذر إعلان نجاح كامل بعد التنفيذ المحلي: ${outcome.diagnosticsMessage}`;

    return {
      fullSuccess,
      reportValid: true,
      reason,
      verification: {
        ...declared,
        overallStatus,
        diagnosticsMessage:
          typeof declared.diagnosticsMessage === 'string' && declared.diagnosticsMessage.length > 0
            ? declared.diagnosticsMessage
            : outcome.diagnosticsMessage,
      },
    };
  }

  private async handleLocalExecutionResult(params: {
    operationId: string;
    startMs: number;
    tenantId: string;
    deviceId: string;
    device: any;
    userId?: string;
    dto: StartAutoProvisioningDto;
    plan: AutoProvisioningPlan;
    stepIdByStage: Map<string, string>;
    commandLogIdByOrder: Map<number, string>;
    fencingCheck?: () => Promise<void> | void;
  }) {
    const {
      operationId,
      startMs,
      tenantId,
      deviceId,
      userId,
      dto,
      plan,
      stepIdByStage,
      commandLogIdByOrder,
    } = params;

    const clientRes = (dto.clientExecutionResult || {}) as Record<string, any>;
    const isSuccess = clientRes.success === true;
    const failureReason = clientRes.failureReason ? String(clientRes.failureReason) : undefined;
    const executedStages = Array.isArray(clientRes.executedStages) ? clientRes.executedStages : [];

    // Fail-closed LOCAL gate: a `success: true` flag alone can NEVER produce
    // VERIFIED_READY, COMPLETED or ONLINE — the report must be explicit,
    // structurally valid and complete, and re-confirmed by the shared gate.
    const verdict = this.evaluateLocalVerification(clientRes, plan);
    const verification = verdict.verification;

    // --- EXECUTION state vs VERIFICATION state (kept strictly separate) ------
    // `executionCompleted` is the client's explicit claim that the CONFIG
    // COMMANDS ran to completion while the final readiness proof is missing
    // (e.g. no explicit internet test destination → ping UNKNOWN →
    // PARTIALLY_VERIFIED). A verification-only gap must never be stored as an
    // execution failure. The claim is accepted only when ALL of these hold:
    //   1. the client declared it (`executionCompleted: true`);
    //   2. the attached verification report is structurally valid;
    //   3. the client's own stage record contains NO FAILED stage — a real
    //      command failure always keeps the operation FAILED.
    const declaredExecutionCompleted = clientRes.executionCompleted === true;
    const hasFailedStage = executedStages.some(
      (s: any) => s && (s as Record<string, unknown>).status === 'FAILED',
    );
    const executionCompleted =
      declaredExecutionCompleted && verdict.reportValid && !hasFailedStage;

    try {
      // Record the client-reported execution only. Steps and command logs
      // mirror the CLOUD path: they describe execution, never readiness.
      // Both an accepted full report and an accepted execution-completed
      // claim (verification-only gap) carry a real execution record.
      if (isSuccess || executionCompleted) {
        for (const [stageName, stepId] of stepIdByStage.entries()) {
          const executed = executedStages.find((s: any) => s.stage === stageName);
          await this.prisma.provisioningStep
            .update({
              where: { id: stepId },
              data: {
                status: executed && executed.status === 'FAILED' ? 'FAILED' : 'COMPLETED',
                errorMessage: executed?.error || null,
                completedAt: new Date(),
              },
            })
            .catch(() => {});
        }

        // Mark all command logs as SUCCESS
        for (const [, logId] of commandLogIdByOrder.entries()) {
          await this.prisma.provisioningCommandLog
            .update({
              where: { id: logId },
              data: {
                status: 'SUCCESS',
                completedAt: new Date(),
              },
            })
            .catch(() => {});
        }
      }

      if (verdict.fullSuccess) {
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: 'COMPLETED',
            progressPercent: 100,
            verificationResult: verification as any,
            succeededCommands: plan.totalPlannedCommands,
            failedCommands: 0,
            skippedCommands: 0,
            failureReason: null,
            completedAt: new Date(),
            durationMs: Math.max(Date.now() - startMs, 1),
          },
        });

        await this.prisma.mikroTikDevice
          .update({
            where: { id: deviceId },
            data: {
              isOnline: true,
              status: DeviceStatus.ONLINE,
              lastSyncAt: new Date(),
            },
          })
          .catch(() => {});

        this.discoveryService.clearCache(tenantId, deviceId);

        await this.auditLogsService
          .log({
            tenantId,
            userId: userId ?? null,
            action: 'AUTO_PROVISIONING_COMPLETED',
            entity: 'provisioning_operation',
            entityId: operationId,
            newValues: {
              deviceId,
              template: plan.template || dto.template,
              executionMode: 'LOCAL',
              overallVerificationStatus: verification.overallStatus,
              succeededCommands: plan.totalPlannedCommands,
            },
          })
          .catch(() => {});
      } else if (isSuccess) {
        // The client reported that the commands were executed, but the
        // verification report is missing, structurally invalid or incomplete.
        // Fail-closed: the operation is FAILED, the device is never promoted
        // to ONLINE, VERIFIED_READY is never persisted, and the state cache is
        // not cleared (the router state was not proven).
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: 'FAILED',
            failureReason: verdict.reason,
            verificationResult: verification as any,
            succeededCommands: plan.totalPlannedCommands,
            failedCommands: 0,
            skippedCommands: 0,
            completedAt: new Date(),
            durationMs: Math.max(Date.now() - startMs, 1),
          },
        });

        this.logger.warn(
          `LOCAL verification gate blocked success for operation ${operationId}: ${verdict.reason}`,
        );
      } else if (executionCompleted) {
        // EXECUTION completed, VERIFICATION incomplete — a verification-only
        // gap (e.g. PARTIALLY_VERIFIED with ping UNKNOWN because no explicit
        // internet test destination was supplied). Mirrors the CLOUD path,
        // which stores COMPLETED for PARTIALLY_VERIFIED: the operation records
        // the EXECUTION state, while verificationResult carries the honest
        // partial verdict (clamped by the gate — never VERIFIED_READY). The
        // device is NOT promoted and the state cache is NOT cleared: the
        // router's readiness was not fully proven.
        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: 'COMPLETED',
            progressPercent: 100,
            verificationResult: verification as any,
            succeededCommands: plan.totalPlannedCommands,
            failedCommands: 0,
            skippedCommands: 0,
            failureReason: null,
            completedAt: new Date(),
            durationMs: Math.max(Date.now() - startMs, 1),
          },
        });

        this.logger.warn(
          `LOCAL execution completed without full verification for operation ${operationId}: ${verdict.reason}`,
        );

        await this.auditLogsService
          .log({
            tenantId,
            userId: userId ?? null,
            action: 'AUTO_PROVISIONING_COMPLETED',
            entity: 'provisioning_operation',
            entityId: operationId,
            newValues: {
              deviceId,
              template: plan.template || dto.template,
              executionMode: 'LOCAL',
              overallVerificationStatus: verification.overallStatus,
              executionCompleted: true,
              succeededCommands: plan.totalPlannedCommands,
            },
          })
          .catch(() => {});
      } else {
        const failedStageName = clientRes.failedStage || 'EXECUTION';
        const stepId = stepIdByStage.get(failedStageName);
        if (stepId) {
          await this.prisma.provisioningStep
            .update({
              where: { id: stepId },
              data: {
                status: 'FAILED',
                errorMessage: failureReason || 'فشل تطبيق المرحلة على الراوتر محلياً.',
                completedAt: new Date(),
              },
            })
            .catch(() => {});
        }

        // When the client explicitly CLAIMED the commands completed but the
        // claim was rejected (its own record holds a FAILED stage, or the
        // attached report is missing/invalid), the stored reason must explain
        // the rejection instead of presenting the claim as a plain execution
        // failure. Real failures without a claim keep the client's reason.
        const rejectedClaimReason =
          declaredExecutionCompleted && !hasFailedStage && !verdict.reportValid
            ? `${verdict.reason} — زُعم اكتمال تنفيذ الأوامر من العميل لكن تقرير التحقق الوارد غير صالح؛ الحالة FAILED.`
            : undefined;

        await this.prisma.provisioningOperation.update({
          where: { id: operationId },
          data: {
            status: 'FAILED',
            failureReason:
              rejectedClaimReason || failureReason || 'فشل تطبيق البرمجة على الراوتر محلياً.',
            verificationResult: verification as any,
            failedCommands: 1,
            completedAt: new Date(),
            durationMs: Math.max(Date.now() - startMs, 1),
          },
        });
      }

      return await this.loggerService.getOperationDetails(tenantId, operationId);
    } finally {
      DevicesService.activeDeviceOperations.delete(deviceId);
    }
  }

  private async isCancelled(operationId: string): Promise<boolean> {
    if (this.activeCancellations.has(operationId)) return true;
    if (typeof this.prisma.provisioningOperation?.findFirst === 'function') {
      const row = await this.prisma.provisioningOperation
        .findFirst({
          where: { id: operationId },
          select: { id: true, cancelRequested: true },
        })
        .catch(() => null);
      if (row && (!row.id || row.id === operationId) && row.cancelRequested === true) {
        this.activeCancellations.add(operationId);
        return true;
      }
    }
    return false;
  }

  private assertCommandSafeToExecute(cmd: PlannedCommandSpec): void {
    const mainCmd = cmd.executionWords[0] || '';
    if (mainCmd.endsWith('/remove')) {
      for (const w of cmd.executionWords.slice(1)) {
        if (/\[find/i.test(w) || /^find\s*=/i.test(w)) {
          throw new BadRequestException({
            code: 'UNSAFE_WILDCARD_COMMAND_BLOCKED',
            message: 'تم حظر أمر غير آمن يستخدم [find] بدلاً من تحديد الملكية بالمعرف (.id).',
          });
        }
      }
    }
    for (const w of cmd.executionWords) {
      if (
        !w.startsWith('=on-login=') &&
        !w.startsWith('=on-logout=') &&
        !w.startsWith('=on-event=') &&
        !w.startsWith('=source=') &&
        !w.startsWith('=script=')
      ) {
        if (/remove\s+\[find/i.test(w) || /\[find/i.test(w)) {
          throw new BadRequestException({
            code: 'UNSAFE_WILDCARD_COMMAND_BLOCKED',
            message: 'تم حظر أمر غير آمن يستخدم [find] بدلاً من تحديد الملكية بالمعرف (.id).',
          });
        }
      }
    }
  }

  private async persistRollbackJournal(
    operationId: string,
    rollbackStack: TrackedCreatedResource[],
  ): Promise<void> {
    if (typeof this.prisma.provisioningOperation?.update !== 'function') return;
    const journal = rollbackStack.map((item) => ({
      order: item.order,
      stage: item.stage,
      createdId: item.createdId,
      basePath: item.basePath,
      rollbackCommandMasked: maskExecutionWords(item.rollbackWords).join(' '),
    }));
    await this.prisma.provisioningOperation
      .update({
        where: { id: operationId },
        data: {
          verificationResult: { rollbackJournal: journal } as any,
        },
      })
      .catch(() => {});
  }

  private normalizeRawPrintRows(raw: any): Array<Record<string, any>> {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => item && typeof item === 'object')
      .map((item) => (item.attributes && typeof item.attributes === 'object' ? item.attributes : item));
  }

  private async captureDynamicPreChangeRollback(
    client: IMikrotikClient,
    cmd: PlannedCommandSpec,
  ): Promise<string[] | undefined> {
    const cmdPath = cmd.executionWords[0] || '';
    const isSet = cmdPath.endsWith('/set');
    const isRemove = cmdPath.endsWith('/remove');
    if ((!isSet && !isRemove) || typeof client.runRawCommand !== 'function') {
      return undefined;
    }

    const basePath = cmdPath.replace(/\/(set|remove)$/, '');
    try {
      const printPromise = client.runRawCommand([`${basePath}/print`]);
      const rawRows = await Promise.race([
        printPromise,
        new Promise<null>((resolve) => {
          const t = setTimeout(() => resolve(null), 4000);
          t.unref?.();
        }),
      ]);
      const rows = this.normalizeRawPrintRows(rawRows);
      if (rows.length === 0) return undefined;

      const idArg = cmd.executionWords.find((w) => w.startsWith('=.id='))?.slice(5);
      const numbersArg = cmd.executionWords.find((w) => w.startsWith('=numbers='))?.slice(9);
      const isSingleton =
        !idArg &&
        !numbersArg &&
        [
          '/ip/dns',
          '/system/identity',
          '/system/clock',
          '/system/ntp/client',
          '/system/note',
        ].includes(basePath);

      const targetRow = idArg
        ? rows.find((r) => r['.id'] === idArg)
        : numbersArg
          ? rows.find((r) => r.name === numbersArg || r['default-name'] === numbersArg || r['.id'] === numbersArg)
          : isSingleton
            ? rows[0]
            : undefined;

      if (!targetRow) return undefined;

      if (isRemove) {
        const addWords = [`${basePath}/add`];
        for (const [k, v] of Object.entries(targetRow)) {
          if (READONLY_ROUTEROS_ATTRS.has(k) || v === undefined || v === null) continue;
          const strVal = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
          addWords.push(`=${k}=${strVal}`);
        }
        return addWords.length > 1 ? addWords : undefined;
      }

      // For /set: restore exact previous attribute values for every field being changed
      const setWords = [cmdPath];
      if (!isSingleton) {
        if (targetRow['.id']) {
          setWords.push(`=.id=${targetRow['.id']}`);
        } else if (idArg) {
          setWords.push(`=.id=${idArg}`);
        } else if (numbersArg) {
          setWords.push(`=numbers=${numbersArg}`);
        }
      }

      let capturedAttr = 0;
      for (const word of cmd.executionWords.slice(1)) {
        if (!word.startsWith('=')) continue;
        const eqIdx = word.indexOf('=', 1);
        if (eqIdx <= 1) continue;
        const key = word.slice(1, eqIdx);
        if (key === '.id' || key === 'numbers') continue;
        if (Object.prototype.hasOwnProperty.call(targetRow, key)) {
          const prevVal = targetRow[key];
          const strVal =
            prevVal === undefined || prevVal === null
              ? ''
              : typeof prevVal === 'boolean'
                ? prevVal
                  ? 'yes'
                  : 'no'
                : String(prevVal);
          setWords.push(`=${key}=${strVal}`);
          capturedAttr++;
        }
      }

      return capturedAttr > 0 ? setWords : undefined;
    } catch {
      return undefined;
    }
  }

  private async verifyIfAddAlreadyApplied(
    client: IMikrotikClient,
    cmd: PlannedCommandSpec,
  ): Promise<{ ret: string } | undefined> {
    const cmdPath = cmd.executionWords[0] || '';
    if (!cmdPath.endsWith('/add') || typeof client.runRawCommand !== 'function') {
      return undefined;
    }

    const basePath = cmdPath.replace(/\/add$/, '');
    const attrs = new Map<string, string>();
    for (const w of cmd.executionWords.slice(1)) {
      if (!w.startsWith('=')) continue;
      const idx = w.indexOf('=', 1);
      if (idx > 1) attrs.set(w.slice(1, idx), w.slice(idx + 1));
    }

    const matchKeys = ['name', 'address', 'comment', 'host'].filter((k) => attrs.has(k));
    if (matchKeys.length === 0 && !(attrs.has('bridge') && attrs.has('interface'))) {
      return undefined;
    }

    try {
      const rows = this.normalizeRawPrintRows(await client.runRawCommand([`${basePath}/print`]));
      const found = rows.find((row) => {
        if (attrs.has('name')) return row.name === attrs.get('name');
        if (attrs.has('bridge') && attrs.has('interface')) {
          return row.bridge === attrs.get('bridge') && row.interface === attrs.get('interface');
        }
        if (attrs.has('address') && attrs.has('interface')) {
          return row.address === attrs.get('address') && row.interface === attrs.get('interface');
        }
        if (attrs.has('host')) return row.host === attrs.get('host');
        if (attrs.has('comment')) return row.comment === attrs.get('comment');
        return false;
      });
      if (found && typeof found['.id'] === 'string' && isValidRouterOsId(found['.id'])) {
        return { ret: found['.id'] };
      }
    } catch {}
    return undefined;
  }

  /**
   * Re-reads the target table after a RouterOS duplicate-resource error and
   * reports whether the exact target of the failed `/add` really exists on the router:
   *  - 'VERIFIED'  -> row found WITH matching identifying attributes: the duplicate
   *                   is genuine, the desired state already holds
   *  - 'NOT_FOUND' -> table readable but no matching row (or attributes differ):
   *                   a real failure, must not be success
   *  - 'UNKNOWN'   -> table unreadable (or command has no stable identity): must not be success
   *
   * Identity selection mirrors RouterOS duplicate wordings AND the resources
   * that carry no `name` at all: name conflicts (`with such name exists` /
   * `already have ... with this name`) are proven by `name`, address conflicts
   * (`failure: duplicate address`) by `address`, and firewall/NAT/mangle/
   * walled-garden rules — which are identified solely by their comment — by
   * `comment`. A row that matches the identity but disagrees on any identifying
   * attribute the print actually exposes (interface, address-pool, profile,
   * ranges, ...) is NOT our desired resource: success requires fresh proof of
   * existence AND attribute match (§8). `ranges` is compared semantically
   * (equivalent notations describe the same address set).
   */
  private async verifyDuplicateResourceExists(
    client: IMikrotikClient,
    cmd: PlannedCommandSpec,
  ): Promise<'VERIFIED' | 'NOT_FOUND' | 'UNKNOWN'> {
    const cmdPath = cmd.executionWords[0] || '';
    if (!cmdPath.endsWith('/add') || typeof client.runRawCommand !== 'function') {
      return 'UNKNOWN';
    }
    const basePath = cmdPath.replace(/\/add$/, '');
    const attrs = new Map<string, string>();
    for (const w of cmd.executionWords.slice(1)) {
      if (!w.startsWith('=')) continue;
      const idx = w.indexOf('=', 1);
      if (idx > 1) attrs.set(w.slice(1, idx), w.slice(idx + 1));
    }
    const name = attrs.get('name');
    const address = attrs.get('address');
    const comment = attrs.get('comment');
    // Identity priority: name > address > comment > (bridge + interface).
    // No identity → verification is impossible → UNKNOWN (never success).
    let matchRow: ((row: Record<string, unknown>) => boolean) | undefined;
    const identityKeys: string[] = [];
    if (name) {
      matchRow = (row) => String(row.name ?? '').trim() === name;
      identityKeys.push('name');
    } else if (address) {
      matchRow = (row) => String(row.address ?? '').trim() === address;
      identityKeys.push('address');
    } else if (comment) {
      matchRow = (row) => String(row.comment ?? '').trim() === comment;
      identityKeys.push('comment');
    } else if (attrs.has('bridge') && attrs.has('interface')) {
      matchRow = (row) =>
        String(row.bridge ?? '').trim() === attrs.get('bridge') &&
        String(row.interface ?? '').trim() === attrs.get('interface');
      identityKeys.push('bridge', 'interface');
    }
    if (!matchRow) return 'UNKNOWN';
    try {
      const rows = this.normalizeRawPrintRows(await client.runRawCommand([`${basePath}/print`]));
      const found = rows.find((row) => matchRow!(row));
      if (!found) return 'NOT_FOUND';
      // Existence proven — now verify the identifying attributes the add
      // requested. Attributes the print does not expose are skipped (they can
      // neither prove nor disprove a match); any exposed attribute that
      // disagrees means a DIFFERENT resource carries this identity.
      // RouterOS `yes/no` booleans may arrive as real booleans from typed
      // harnesses — normalize both sides so `disabled=no` matches `false`
      // and never produces a false mismatch.
      const norm = (v: unknown): string => {
        const s = String(v ?? '').trim().toLowerCase();
        return s === 'yes' ? 'true' : s === 'no' ? 'false' : s;
      };
      for (const [key, expected] of attrs) {
        if (identityKeys.includes(key)) continue;
        if (!(key in found)) continue;
        const equal =
          key === 'ranges'
            ? routerOsRangesEqual(String(found[key] ?? '').trim(), String(expected).trim())
            : norm(found[key]) === norm(expected);
        if (!equal) return 'NOT_FOUND';
      }
      return 'VERIFIED';
    } catch {
      return 'UNKNOWN';
    }
  }

  private async executeSingleCommandWithTimeoutAndSafeRetry(
    client: IMikrotikClient,
    cmd: PlannedCommandSpec,
  ): Promise<any> {
    if (!client.runRawCommand) {
      throw new Error('عميل الاتصال لا يدعم تنفيذ أوامر RouterOS.');
    }

    const runOnce = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          client.runRawCommand!(cmd.executionWords),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`انتهت مهلة تنفيذ الأمر (${this.defaultCommandTimeoutMs}ms)`)),
              this.defaultCommandTimeoutMs,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      return await runOnce();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /timeout|انتهت مهلة|ECONNRESET|ETIMEDOUT|socket|disconnect|Not connected/i.test(msg);
      if (isTransient) {
        if (typeof client.connect === 'function') {
          await client.connect().catch(() => {});
        }
        const alreadyApplied = await this.verifyIfAddAlreadyApplied(client, cmd);
        if (alreadyApplied) {
          return alreadyApplied;
        }
      }
      // Policy: ONLY retry commands explicitly marked safeToRetry after confirming reconnection/absence
      if (isTransient && cmd.safeToRetry) {
        return await runOnce();
      }
      throw err;
    }
  }

  private extractCreatedResourceId(rawResp: any): string | undefined {
    if (Array.isArray(rawResp)) {
      const done = rawResp.find((r) => r?.type === '!done');
      if (done?.attributes?.ret && isValidRouterOsId(done.attributes.ret)) {
        return done.attributes.ret;
      }
    } else if (rawResp && typeof rawResp === 'object') {
      const candidate = rawResp.ret || rawResp['.id'];
      if (typeof candidate === 'string' && isValidRouterOsId(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  private async runTrackedRollback(
    client: IMikrotikClient,
    operationId: string,
    rollbackStack: TrackedCreatedResource[],
  ): Promise<RollbackExecutionReport> {
    const items: RollbackExecutionReport['items'] = [];
    if (!client.runRawCommand || rollbackStack.length === 0) {
      return { attempted: 0, succeeded: 0, failed: 0, verified: true, allSucceeded: true, items };
    }

    if (typeof client.connect === 'function') {
      await client.connect().catch(() => {});
    }

    let succeeded = 0;
    let failed = 0;

    for (const item of [...rollbackStack].reverse()) {
      const runRb = async () => {
        let rbTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            client.runRawCommand!(item.rollbackWords),
            new Promise((_, reject) => {
              rbTimer = setTimeout(() => reject(new Error('Rollback timeout')), 8000);
              rbTimer.unref?.();
            }),
          ]);
        } finally {
          if (rbTimer) clearTimeout(rbTimer);
        }
      };

      const masked = maskExecutionWords(item.rollbackWords).join(' ');
      try {
        await runRb();
        succeeded++;
        items.push({ order: item.order, stage: item.stage, commandMasked: masked, status: 'ROLLED_BACK' });
      } catch (rbErr) {
        const msg1 = rbErr instanceof Error ? rbErr.message : String(rbErr);
        // Attempt reconnect & single retry if transient connection drop occurred during rollback
        if (/timeout|ECONNRESET|ETIMEDOUT|socket|disconnect|Not connected/i.test(msg1) && typeof client.connect === 'function') {
          try {
            await client.connect();
            await runRb();
            succeeded++;
            items.push({ order: item.order, stage: item.stage, commandMasked: masked, status: 'ROLLED_BACK' });
            continue;
          } catch (retryErr) {
            const msg2 = retryErr instanceof Error ? retryErr.message : String(retryErr);
            failed++;
            items.push({ order: item.order, stage: item.stage, commandMasked: masked, status: 'ROLLBACK_FAILED', error: msg2 });
            this.logger.warn(`[Rollback Failure] Op=${operationId} order=${item.order}: ${msg2}`);
            continue;
          }
        }
        failed++;
        items.push({ order: item.order, stage: item.stage, commandMasked: masked, status: 'ROLLBACK_FAILED', error: msg1 });
        this.logger.warn(`[Rollback Failure] Op=${operationId} order=${item.order}: ${msg1}`);
      }
    }

    // Post-rollback router verification
    let verified = failed === 0;
    if (verified && typeof client.ping === 'function') {
      const aliveAfter = await client.ping().catch(() => false);
      if (!aliveAfter) verified = false;
    }
    if (verified) {
      for (const created of rollbackStack) {
        if (!created.createdId || !created.basePath) continue;
        try {
          const rows = this.normalizeRawPrintRows(await client.runRawCommand([`${created.basePath}/print`]));
          if (rows.some((r) => r['.id'] === created.createdId)) {
            verified = false;
            failed++;
            items.push({
              order: created.order,
              stage: created.stage,
              commandMasked: `${created.basePath}/print verify gone ${created.createdId}`,
              status: 'ROLLBACK_FAILED',
              error: 'المورد المستحدث لا يزال ظاهراً على الراوتر بعد التراجع',
            });
          }
        } catch {}
      }
    }

    return {
      attempted: rollbackStack.length,
      succeeded,
      failed,
      verified,
      allSucceeded: failed === 0 && verified,
      items,
    };
  }

  private async handleCancellationRollback(params: {
    client: IMikrotikClient;
    operationId: string;
    rollbackStack: TrackedCreatedResource[];
    startMs: number;
    succeededCount: number;
    failedCount: number;
    skippedCount: number;
  }): Promise<void> {
    const rollbackReport = await this.runTrackedRollback(
      params.client,
      params.operationId,
      params.rollbackStack,
    );
    const reason =
      rollbackReport.attempted === 0 || rollbackReport.allSucceeded
        ? 'تم إيقاف عملية البرمجة بناءً على طلب المستخدم والتراجع عن الموارد المستحدثة.'
        : `تم إيقاف العملية بطلب المستخدم لكن فشل التراجع عن (${rollbackReport.failed}/${rollbackReport.attempted}) إجراء.`;

    await this.prisma.provisioningOperation.update({
      where: { id: params.operationId },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        completedAt: new Date(),
        failureReason: reason,
        verificationResult: { rollbackReport } as any,
        succeededCommands: params.succeededCount,
        failedCommands: params.failedCount,
        skippedCommands: params.skippedCount,
        durationMs: Date.now() - params.startMs,
      },
    });
  }

  async verifyPostProvisioning(client: IMikrotikClient, dto: StartAutoProvisioningDto) {
    let wanConfigured = false;
    let defaultRouteActive = false;
    let defaultRouteEgressValid = false;
    let internetReachable = false;
    let hotspotOperational = false;
    let pingPacketsReceived = 0;
    // GATEWAY_REACHABLE vs INTERNET_REACHABLE — two strictly separate verdicts.
    let gatewayPingStatus: 'VERIFIED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
    let gatewayPingDetail = 'لم يُنفَّذ فحص البوابة (لا مسار افتراضي نشط أو العميل لا يوفر Ping).';
    let gatewayPingPacketsReceived = 0;
    let internetPingStatus: 'VERIFIED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
    let internetPingDetail = 'إثبات الإنترنت الخارجي لم يُنفَّذ (UNKNOWN).';

    const wanIface = (dto.wan.renameInterfaceTo || dto.wan.interface).trim();
    const origWan = dto.wan.interface.trim();

    let ips: any[] = [];
    let ifaces: any[] = [];
    let pppoeClients: any[] = [];
    try {
      ips = client.listIpAddresses ? await client.listIpAddresses() : [];
      ifaces = client.listInterfaces ? await client.listInterfaces() : [];
      if (ips.some((ip) => (ip.interface === wanIface || ip.interface === origWan) && !ip.disabled)) {
        wanConfigured = true;
      }
      if (!wanConfigured && dto.wan.mode === 'DHCP' && client.listDhcpClients) {
        const dhs = await client.listDhcpClients();
        if (dhs.some((d) => (d.interface === wanIface || d.interface === origWan) && !d.disabled)) {
          wanConfigured = true;
        }
      }
      if (dto.wan.mode === 'PPPOE' && client.listPppoeClients) {
        pppoeClients = await client.listPppoeClients();
        if (
          pppoeClients.some(
            (p) => (p.interface === wanIface || p.interface === origWan) && !p.disabled,
          )
        ) {
          wanConfigured = true;
        }
      }
    } catch {}

    let conflictingRouteEgress = false;
    // Live default-route gateway (first hop of 0.0.0.0/0) read from the
    // router itself — the ONLY ping target this verification may use.
    let liveDefaultGateway: string | undefined;
    try {
      const routes = client.listRoutes ? await client.listRoutes() : [];
      const routeSummary = resolveActiveDefaultRoutesEgress(routes, ifaces, ips);
      defaultRouteActive = routeSummary.activeDefaultRoutes.length > 0;
      liveDefaultGateway = routeSummary.activeDefaultRoutes
        .map((r) => (r.gateway || '').split(',')[0].split('%')[0].trim())
        .find((gw) => gw.length > 0);

      const allowedWanIfaces = new Set<string>([
        wanIface,
        origWan,
        ...pppoeClients
          .filter((p) => (p.interface === wanIface || p.interface === origWan) && !p.disabled)
          .map((p) => p.name),
      ]);

      if (defaultRouteActive) {
        if (
          !routeSummary.hasAmbiguousEgress &&
          routeSummary.egressInterfaces.length > 0 &&
          routeSummary.egressInterfaces.every((e) => allowedWanIfaces.has(e))
        ) {
          defaultRouteEgressValid = true;
        } else if (
          routeSummary.egressInterfaces.some((e) => !allowedWanIfaces.has(e))
        ) {
          conflictingRouteEgress = true;
        }
      }
    } catch {}

    // Real Firewall NAT / Mangle / Filter verification (never hardcode true!)
    let masqueradeVerified = dto.wan.enableNat === false;
    let natVerified = masqueradeVerified && dto.securityPolicies?.forceRouterDns === false;
    let mangleVerified = dto.securityPolicies?.antiTethering === false;
    let filterVerified =
      dto.securityPolicies?.protectWanAccess !== true &&
      dto.securityPolicies?.protectManagementAccess === false;

    try {
      if (dto.wan.enableNat !== false || dto.securityPolicies?.forceRouterDns !== false) {
        if (typeof client.listNatRules !== 'function') {
          masqueradeVerified = dto.wan.enableNat === false;
          natVerified = false;
        } else {
          const natRules = await client.listNatRules();
          masqueradeVerified =
            dto.wan.enableNat === false ||
            natRules.some(
              (r) =>
                !r.disabled &&
                r.action === 'masquerade' &&
                (!r.outInterface ||
                  r.outInterface === wanIface ||
                  r.outInterface === origWan ||
                  pppoeClients.some((p) => p.name === r.outInterface)),
            );
          const hasForceDns =
            dto.securityPolicies?.forceRouterDns === false ||
            natRules.some(
              (r) =>
                !r.disabled &&
                (r.comment === 'SudaFi_Force_DNS_UDP' ||
                  r.comment === 'SudaFi_Force_DNS_TCP' ||
                  r.action === 'redirect'),
            );
          natVerified = masqueradeVerified && hasForceDns;
        }
      }
    } catch {
      masqueradeVerified = dto.wan.enableNat === false ? true : false;
      natVerified = false;
    }

    try {
      if (dto.securityPolicies?.antiTethering !== false) {
        if (typeof client.listMangleRules !== 'function') {
          mangleVerified = false;
        } else {
          const mangles = await client.listMangleRules();
          mangleVerified = mangles.some(
            (m) => !m.disabled && (m.action === 'change-ttl' || (m.comment || '').includes('SudaFi')),
          );
        }
      }
    } catch {
      mangleVerified = false;
    }

    try {
      if (
        dto.securityPolicies?.protectWanAccess === true ||
        dto.securityPolicies?.protectManagementAccess !== false
      ) {
        if (typeof client.listFilterRules !== 'function') {
          filterVerified = false;
        } else {
          const filters = await client.listFilterRules();
          const hasWanDrop =
            dto.securityPolicies?.protectWanAccess !== true ||
            filters.some(
              (f) =>
                !f.disabled &&
                f.action === 'drop' &&
                (f.inInterface === wanIface ||
                  f.inInterface === origWan ||
                  f.comment === 'SudaFi_Drop_WAN_Admin_Ports' ||
                  (f.comment || '').includes('SudaFi')),
            );
          const hasMgmtDrop =
            dto.securityPolicies?.protectManagementAccess === false ||
            filters.some(
              (f) =>
                !f.disabled &&
                f.action === 'drop' &&
                (f.comment === 'SudaFi_Drop_Subscriber_Admin_Ports' ||
                  (f.comment || '').includes('SudaFi')),
            );
          filterVerified = hasWanDrop && hasMgmtDrop;
        }
      }
    } catch {
      filterVerified = false;
    }

    const securityPoliciesVerified = Boolean(natVerified && mangleVerified && filterVerified);

    // --- GATEWAY probe (diagnostic first hop — NEVER internet proof) -------
    // The target comes ONLY from live router state (the active default route's
    // gateway read from `/ip/route`). A reachable gateway proves GATEWAY_
    // REACHABLE and nothing more: it never raises `internetReachable`.
    try {
      if (!client.pingHost) {
        gatewayPingDetail = 'العميل لا يوفر فحص Ping — GATEWAY_REACHABLE غير مثبت.';
      } else if (!liveDefaultGateway) {
        gatewayPingDetail =
          'لا يوجد مسار افتراضي نشط لاشتقاق بوابة القياس — GATEWAY_REACHABLE غير مثبت.';
      } else {
        const gwRes = await client.pingHost(liveDefaultGateway, 3);
        gatewayPingPacketsReceived = gwRes.packetsReceived;
        gatewayPingStatus =
          gwRes.isReachable || gwRes.packetsReceived > 0 ? 'VERIFIED' : 'FAILED';
        gatewayPingDetail =
          gatewayPingStatus === 'VERIFIED'
            ? `بوابة المسار الافتراضي ${liveDefaultGateway} تستجيب (${gwRes.packetsReceived} حزمة) — إثبات الوصول للبوابة فقط.`
            : `بوابة المسار الافتراضي ${liveDefaultGateway} لا تستجيب للـ Ping — هذه نتيجة فحص البوابة وليست دليلاً على انقطاع الإنترنت.`;
      }
    } catch (e) {
      gatewayPingStatus = 'UNKNOWN';
      gatewayPingDetail = `تعذر تنفيذ فحص البوابة: ${e instanceof Error ? e.message : String(e)}`;
    }

    // --- INTERNET probe (the ONLY internet evidence) ------------------------
    // Target: the EXPLICIT operator-supplied public IPv4 "internet test
    // destination". A default such as 8.8.8.8 is never substituted, and a
    // private/LAN address is rejected as proof. Without a valid external
    // target the internet verdict stays UNKNOWN — never a success, never a
    // proven network failure.
    const probe = resolveInternetProbeTarget(dto.internetProbeTarget);
    if (!probe.target) {
      internetPingStatus = 'UNKNOWN';
      internetPingDetail = probe.reason as string;
    } else if (!client.pingHost) {
      internetPingStatus = 'UNKNOWN';
      internetPingDetail = 'العميل لا يوفر فحص Ping — إثبات الإنترنت الخارجي متعذّر (UNKNOWN).';
    } else {
      try {
        const extRes = await client.pingHost(probe.target, 3);
        pingPacketsReceived = extRes.packetsReceived;
        internetPingStatus =
          extRes.isReachable || extRes.packetsReceived > 0 ? 'VERIFIED' : 'FAILED';
        internetPingDetail =
          internetPingStatus === 'VERIFIED'
            ? `استجاب الفحص الخارجي إلى ${probe.target} (${extRes.packetsReceived} حزمة) — إثبات الوصول للإنترنت.`
            : `لم يستجب الفحص الخارجي إلى ${probe.target} — إما انقطاع الوصول أو حظر ICMP من الوجهة/الشبكة؛ الوصول للإنترنت غير مثبت (وليس انقطاعاً مؤكداً).`;
      } catch (e) {
        internetPingStatus = 'UNKNOWN';
        internetPingDetail = `تعذر تنفيذ الفحص الخارجي إلى ${probe.target}: ${
          e instanceof Error ? e.message : String(e)
        }`;
      }
    }
    // `internetReachable` is raised ONLY by the external probe above.
    internetReachable = internetPingStatus === 'VERIFIED';

    try {
      const servers = client.listHotspotServers ? await client.listHotspotServers() : [];
      const targetName = dto.hotspot?.serverName?.trim() || SMART_RESOURCE_DEFAULTS.HOTSPOT_SERVER_NAME;
      const bridgeName = dto.lan.bridgeName?.trim() || 'bridge-hotspot';
      const match = servers.find((s) => s.name === targetName || s.interface === bridgeName);
      if (match && !match.disabled && !match.invalid) {
        hotspotOperational = true;
      }
    } catch {}

    let overallStatus: 'VERIFIED_READY' | 'PARTIALLY_VERIFIED' | 'DEGRADED' | 'VERIFICATION_FAILED' =
      'VERIFICATION_FAILED';
    if (!hotspotOperational || !wanConfigured || conflictingRouteEgress || (dto.wan.enableNat !== false && !masqueradeVerified)) {
      overallStatus = 'VERIFICATION_FAILED';
    } else if (
      internetPingStatus === 'VERIFIED' &&
      defaultRouteEgressValid &&
      securityPoliciesVerified
    ) {
      // Full readiness requires the EXPLICIT external probe to prove internet
      // access — a reachable gateway alone is never enough.
      overallStatus = 'VERIFIED_READY';
    } else if (internetPingStatus === 'FAILED' || !defaultRouteEgressValid) {
      // FAILED = the external probe actually ran and got no reply (the
      // destination or the network may be filtering ICMP, so this is reported
      // as "not proven", never as a conclusive outage). An invalid route egress
      // is a proven problem of its own.
      overallStatus = 'DEGRADED';
    } else {
      // Internet UNKNOWN (no explicit external target / probe not runnable)
      // or security policies unproven: neither a success nor a proven failure.
      overallStatus = 'PARTIALLY_VERIFIED';
    }

    const diagnosticsMessage =
      overallStatus === 'VERIFIED_READY'
        ? `تم التحقق الفعلي من جاهزية الراوتر وعمل خادم الهوتسبوت واتصال WAN وسياسات الجدار الناري${internetPingDetail}`
        : overallStatus === 'DEGRADED'
          ? internetPingStatus === 'FAILED'
            ? `خادم الهوتسبوت وواجهة WAN مفعّلان لكن الفحص الخارجي للإنترنت لم يستجب — إما انقطاع الوصول أو حظر ICMP من الوجهة/الشبكة (وليس انقطاعاً مؤكداً)${gatewayPingStatus === 'FAILED' ? '، كما أن البوابة لا تستجيب' : ''}.`
            : 'خادم الهوتسبوت وواجهة WAN مفعّلان لكن الوصول الخارجي للإنترنت أو المسار الافتراضي متدهور أو غير مكتمل.'
          : overallStatus === 'PARTIALLY_VERIFIED'
            ? internetPingStatus === 'UNKNOWN'
              ? `الخدمات الأساسية تعمل لكن إثبات الإنترنت الخارجي غير مثبت (UNKNOWN): ${internetPingDetail}`
              : 'الخدمات الأساسية تعمل لكن بعض قواعد الحماية أو الجدار الناري لم يتم إثباتها بالكامل.'
            : conflictingRouteEgress
              ? 'فشل التحقق: المسار الافتراضي النشط يخرج عبر واجهة مختلفة عن منفذ WAN المحدد.'
              : 'فشل التحقق المستقل بعد التنفيذ: خادم الهوتسبوت أو إعداد WAN أو NAT غير عامل.';

    return {
      // INTERNET evidence only — raised exclusively by the external probe.
      internetReachable,
      // GATEWAY evidence (first hop) — reported separately, never merged
      // into `internetReachable`.
      gatewayReachable: gatewayPingStatus === 'VERIFIED',
      wanConfigured,
      defaultRouteActive,
      defaultRouteEgressValid,
      hotspotOperational,
      securityPoliciesVerified,
      firewallChecks: {
        natVerified,
        mangleVerified,
        filterVerified,
      },
      pingPacketsReceived,
      // INTERNET probe outcome (explicit external target only).
      internetPingStatus,
      internetPingDetail,
      // GATEWAY probe outcome (diagnostic first hop).
      gatewayPingStatus,
      gatewayPingDetail,
      gatewayPingPacketsReceived,
      // Parity keys with ProvisioningVerificationResult (internet probe).
      pingStatus: internetPingStatus,
      pingDetail: internetPingDetail,
      overallStatus,
      diagnosticsMessage,
    };
  }

  private async persistSuccessState(
    tenantId: string,
    deviceId: string,
    operationId: string,
    userId: string | undefined,
    dto: StartAutoProvisioningDto,
    isVerifiedOnline = false,
  ): Promise<void> {
    const profileName = dto.hotspot?.userProfileName?.trim() || SMART_RESOURCE_DEFAULTS.USER_PROFILE_NAME;
    await this.prisma.hotspotProfile.upsert({
      where: {
        tenantId_deviceId_name: { tenantId, deviceId, name: profileName },
      },
      create: {
        tenantId,
        deviceId,
        name: profileName,
        rateLimit: dto.hotspot?.defaultRateLimit?.trim() || '2M/5M',
        sessionTimeout: dto.hotspot?.sessionTimeout?.trim() || '1d',
        sharedUsers: dto.hotspot?.sharedUsers || 1,
      },
      update: {
        rateLimit: dto.hotspot?.defaultRateLimit?.trim() || '2M/5M',
        sessionTimeout: dto.hotspot?.sessionTimeout?.trim() || '1d',
      },
    });

    // Ownership provenance keys are EVIDENCE, not intention. The three name
    // keys below are read by `HotspotOwnershipService` to prove that WE
    // created a resource, so they may only be recorded when THIS operation
    // holds a SUCCESS `/add` command log for that exact resource+name:
    //   * an adopted / pre-existing resource is never recorded as ours
    //     (no false ownership by name),
    //   * a FAILED creation records nothing (fail closed).
    // Every other hotspot setting (rate limits, dns-name, ...) is ordinary
    // configuration and is persisted unchanged.
    const requestedHotspot = { ...(dto.hotspot || {}) } as Record<string, unknown>;
    const PROVENANCE_NAME_KEYS: Array<{ key: string; resource: string }> = [
      { key: 'serverName', resource: 'HOTSPOT_SERVER' },
      { key: 'serverProfileName', resource: 'HOTSPOT_SERVER_PROFILE' },
      { key: 'userProfileName', resource: 'HOTSPOT_USER_PROFILE' },
    ];
    let createdResourceNames = new Set<string>();
    try {
      const successLogs = await this.prisma.provisioningCommandLog.findMany({
        where: { operationId, status: 'SUCCESS' },
        select: { commandMasked: true },
        take: 300,
      });
      createdResourceNames = new Set(
        successLogs
          .flatMap((log) => extractCreatedNames(log.commandMasked))
          .map(([resource, name]) => `${resource} ${name}`),
      );
    } catch {
      // Fail closed: without proof the provenance keys are simply dropped.
      createdResourceNames = new Set();
    }
    for (const { key, resource } of PROVENANCE_NAME_KEYS) {
      const name = requestedHotspot[key];
      if (typeof name !== 'string' || !createdResourceNames.has(`${resource} ${name.trim()}`)) {
        delete requestedHotspot[key];
      }
    }

    await this.prisma.provisioningConfiguration.create({
      data: {
        tenantId,
        deviceId,
        operationId,
        createdById: userId ?? null,
        // D2 SAFETY: mark the row as EXPLICIT provenance so the evidence read
        // admits it; historical (pre-gate) rows keep the default configName
        // and are never admitted as ownership evidence.
        configName: OWNERSHIP_PROVENANCE_CONFIG_NAME,
        wanConfig: {
          interface: dto.wan.interface,
          mode: dto.wan.mode,
          enableNat: dto.wan.enableNat !== false,
        },
        lanConfig: dto.lan as any,
        wirelessConfig: dto.wireless ? { ...dto.wireless, password: dto.wireless.password ? '********' : undefined } : undefined,
        hotspotConfig: requestedHotspot as any,
        systemConfig: (dto.system || {}) as any,
        securityConfig: (dto.securityPolicies || {}) as any,
        schedulerConfig: (dto.scheduler || {}) as any,
      },
    });

    const syncedAt = new Date();
    await this.prisma.mikroTikDevice.update({
      where: { id: deviceId },
      data: {
        isOnline: isVerifiedOnline,
        status: isVerifiedOnline ? DeviceStatus.ONLINE : DeviceStatus.ERROR,
        lastSyncAt: syncedAt,
        ...(isVerifiedOnline ? { lastError: null } : {}),
      },
    });
    DevicesService.updateChannelState(deviceId, {
      cloudStatus: isVerifiedOnline ? 'ONLINE' : 'ERROR',
      cloudCheckedAt: syncedAt,
      ...(isVerifiedOnline
        ? {
            lastVerifiedSource: 'PROVISIONING',
            lastVerifiedAt: syncedAt,
          }
        : {}),
    });
  }
}
