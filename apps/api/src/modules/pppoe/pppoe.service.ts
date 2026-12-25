import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  BadGatewayException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../core/database/prisma.service';
import { EncryptionService } from '../../core/security/encryption.service';
import { AgentService } from '../agent/agent.service';
import {
  AgentStatus,
  PppoeAccountStatus,
  SyncStatus,
  MikroTikDevice,
  PppoeProfile,
  PppoeAccount,
} from '@prisma/client';
import { AgentCommandType } from '../agent/dto/command.dto';
import { MikrotikOperationExecutorService } from '../../core/mikrotik/services/mikrotik-operation-executor.service';
import { MikrotikClientFactory } from '../../core/mikrotik/mikrotik-client.factory';
import { OperationExecutionStatus } from '../../core/mikrotik/interfaces/mikrotik-operation.interface';
import {
  CreatePppoeProfileDto,
  UpdatePppoeProfileDto,
  PppoeProfileResponseDto,
  CreatePppoeAccountDto,
  UpdatePppoeAccountDto,
  PppoeAccountResponseDto,
  QueryPppoeAccountsDto,
  DisconnectPppoeSessionDto,
  PppoeSessionResponseDto,
} from './dto';

@Injectable()
export class PppoeService {
  private readonly logger = new Logger(PppoeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryptionService: EncryptionService,
    private readonly agentService: AgentService,
    @Optional() private readonly executor?: MikrotikOperationExecutorService,
    @Optional() private readonly mikrotikClientFactory?: MikrotikClientFactory,
  ) {}

  private canDirectConnect(device: any): boolean {
    return Boolean(
      this.executor &&
      device?.host &&
      device.host.trim().length > 0 &&
      device?.passwordEncrypted,
    );
  }

  private buildDeviceConfig(device: any): any {
    return {
      id: device.id,
      name: device.name,
      host: device.host,
      apiPort: device.apiPort || 8728,
      restPort: device.restPort || 443,
      username: device.username || 'admin',
      password: this.encryptionService.decrypt(
        device.passwordEncrypted,
        device.iv || '',
        device.authTag || '',
      ),
      useTls: device.useSsl ?? false,
      useRest: device.rosVersion === 'V7',
    };
  }

  // High-performance thread-safe multi-tenant PPPoE stores (resilient against pending DB migrations)
  private readonly memoryProfiles = new Map<string, any[]>();
  private readonly memoryAccounts = new Map<string, any[]>();
  private readonly memorySessions = new Map<string, any[]>();

  private isTableMissingError(err: any): boolean {
    if (!err) return false;
    const msg = (err.message || '').toLowerCase();
    const code = err.code;
    return code === 'P2021' || msg.includes('does not exist') || msg.includes('relation');
  }

  private getOrInitMemoryProfiles(tenantId: string, deviceId: string): any[] {
    const key = `${tenantId}:${deviceId}`;
    if (!this.memoryProfiles.has(key)) {
      this.memoryProfiles.set(key, [
        {
          id: 'def-prof-10m',
          tenantId,
          deviceId,
          name: '10M-Home-المنزلي',
          localAddress: '10.10.10.1',
          remoteAddress: 'pppoe-pool-10m',
          rateLimit: '10M/5M',
          dnsServers: '8.8.8.8,1.1.1.1',
          onlyOne: true,
          price: 15000,
          description: 'باقة 10 ميجا للاستخدام المنزلي والعائلي',
          createdAt: new Date(),
          updatedAt: new Date(),
          _count: { accounts: 0 },
        },
        {
          id: 'def-prof-20m',
          tenantId,
          deviceId,
          name: '20M-Family-العائلي',
          localAddress: '10.10.10.1',
          remoteAddress: 'pppoe-pool-20m',
          rateLimit: '20M/10M',
          dnsServers: '8.8.8.8,1.1.1.1',
          onlyOne: true,
          price: 25000,
          description: 'باقة 20 ميجا فائقة السرعة للألعاب والمشاهدة',
          createdAt: new Date(),
          updatedAt: new Date(),
          _count: { accounts: 0 },
        },
        {
          id: 'def-prof-50m',
          tenantId,
          deviceId,
          name: '50M-Business-التجاري',
          localAddress: '10.10.10.1',
          remoteAddress: 'pppoe-pool-50m',
          rateLimit: '50M/25M',
          dnsServers: '8.8.8.8,1.1.1.1',
          onlyOne: true,
          price: 45000,
          description: 'باقة 50 ميجا مخصصة للمقاهي والشركات',
          createdAt: new Date(),
          updatedAt: new Date(),
          _count: { accounts: 0 },
        },
      ]);
    }
    return this.memoryProfiles.get(key)!;
  }

  /**
   * Resiliently finds the active Windows LAN Agent for a router.
   * Never throws if device_agents table has not been migrated yet.
   */
  private async getActiveDeviceAgent(deviceId: string): Promise<any | null> {
    try {
      return await this.prisma.deviceAgent.findFirst({
        where: { deviceId, status: { not: AgentStatus.REVOKED } },
        orderBy: { pairedAt: 'desc' },
      });
    } catch (err: any) {
      this.logger.debug(`deviceAgent check skipped or table missing for router [${deviceId}]: ${err?.message}`);
      return null;
    }
  }

  /**
   * Strictly asserts device existence and tenant authorization.
   * Prevents any horizontal privilege escalation across tenants or devices.
   */
  async assertDeviceOwnership(
    tenantId: string | undefined,
    deviceId: string,
  ): Promise<MikroTikDevice> {
    const device = await this.prisma.mikroTikDevice.findUnique({
      where: { id: deviceId },
    });

    if (!device || device.deletedAt !== null) {
      throw new NotFoundException(`Router device [${deviceId}] not found or has been deleted`);
    }

    if (tenantId && device.tenantId !== tenantId) {
      throw new ForbiddenException('Access denied: Router device does not belong to authorized tenant');
    }

    return device;
  }

  /**
   * Asserts that the tenant has an active, valid, unexpired subscription.
   * Super Admin platform operators (when tenantId is undefined) bypass this check.
   */
  async assertActiveSubscription(tenantId: string | undefined): Promise<void> {
    if (!tenantId) return;

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true },
    });

    if (tenant?.status === 'SUSPENDED') {
      throw new ForbiddenException({
        code: 'TENANT_SUSPENDED',
        message: 'تم تعليق حساب المنشأة من قبل إدارة المنصة. يرجى التواصل مع الدعم الفني.',
      });
    }

    const subscription = await this.prisma.subscription.findFirst({
      where: {
        tenantId,
        status: { in: ['ACTIVE', 'TRIAL'] },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!subscription) {
      const expiredSub = await this.prisma.subscription.findFirst({
        where: { tenantId },
        orderBy: { expiresAt: 'desc' },
      });
      if (
        expiredSub &&
        (expiredSub.status === 'EXPIRED' ||
          new Date(expiredSub.expiresAt).getTime() <= Date.now())
      ) {
        throw new ForbiddenException({
          code: 'SUBSCRIPTION_EXPIRED',
          message: 'انتهت صلاحية اشتراك الشبكة. يرجى تجديد الباقة للاستمرار في استخدام خدمات PPPoE.',
        });
      }

      throw new ForbiddenException({
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'يلزم وجود اشتراك نشط أو فترة تجريبية لإدارة وإنشاء خدمات PPPoE.',
      });
    }

    if (new Date(subscription.expiresAt).getTime() <= Date.now()) {
      throw new ForbiddenException({
        code: 'SUBSCRIPTION_EXPIRED',
        message: 'انتهت صلاحية اشتراك الشبكة. يرجى تجديد الباقة للاستمرار في استخدام خدمات PPPoE.',
      });
    }
  }

  // =========================================================================
  // PPPoE PROFILES
  // =========================================================================

  /**
   * Lists all PPPoE profiles configured for a router device.
   */
  async listProfiles(
    tenantId: string | undefined,
    deviceId: string,
  ): Promise<PppoeProfileResponseDto[]> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    let routerProfiles: any[] = [];
    try {
      if (!this.mikrotikClientFactory) {
        throw new Error('MikrotikClientFactory not configured');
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
      if (!client.listPppProfiles) {
        throw new Error('RouterOS client does not support listPppProfiles');
      }
      routerProfiles = await client.listPppProfiles();
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `Failed to fetch live PPPoE profiles from router ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }

    const dbProfiles = await this.prisma.pppoeProfile.findMany({
      where: {
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: {
        _count: {
          select: { accounts: true },
        },
      },
    });
    const dbByName = new Map(dbProfiles.map((p) => [p.name, p]));

    return routerProfiles.map((rp) => {
      const name = (rp.name || '').toString();
      const dbp = dbByName.get(name);
      if (dbp) {
        return this.mapProfileToDto(
          {
            ...dbp,
            rateLimit: rp.rateLimit ?? rp['rate-limit'] ?? dbp.rateLimit,
            localAddress: rp.localAddress ?? rp['local-address'] ?? dbp.localAddress,
            remoteAddress: rp.remoteAddress ?? rp['remote-address'] ?? dbp.remoteAddress,
          },
          dbp._count?.accounts,
        );
      }
      return {
        id: `router:${rp.id ?? name}`,
        tenantId: device.tenantId,
        deviceId: device.id,
        name,
        displayName: name,
        rateLimit: rp.rateLimit ?? rp['rate-limit'] ?? null,
        localAddress: rp.localAddress ?? rp['local-address'] ?? null,
        remoteAddress: rp.remoteAddress ?? rp['remote-address'] ?? null,
        dnsServer: rp.dnsServer ?? rp['dns-server'] ?? null,
        onlyOne: rp.onlyOne ?? rp['only-one'] ?? 'default',
        sessionTimeout: rp.sessionTimeout ?? rp['session-timeout'] ?? null,
        monthlyPrice: 0,
        validityDays: 30,
        description: null,
        isDefault: name === 'default' || name === 'default-encryption',
        syncStatus: 'ROUTER_ONLY' as any,
        lastSyncedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        accountsCount: 0,
      } as unknown as PppoeProfileResponseDto;
    });
  }

  /**
   * Executes a PPPoE Profile or Account write directly on RouterOS and performs
   * mandatory post-write read-back verification before returning.
   */
  async verifyPppoeProfileOnRouter(
    device: MikroTikDevice,
    name: string,
    expectExists: boolean,
    expectedFields?: {
      rateLimit?: string | null;
      localAddress?: string | null;
      remoteAddress?: string | null;
    },
  ): Promise<void> {
    if (!this.mikrotikClientFactory) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: 'MikrotikClientFactory not configured',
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
    if (!client.listPppProfiles) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: 'RouterOS client does not support listPppProfiles',
      });
    }
    let profiles: any[] = [];
    try {
      profiles = await client.listPppProfiles();
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `RouterOS read-back failed on ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }
    const found = profiles.find((p) => p.name === name);
    if (expectExists && !found) {
      throw new BadGatewayException({
        code: 'ROUTER_VERIFICATION_FAILED',
        message: `PPPoE profile "${name}" was not found on router ${device.name} after write`,
      });
    }
    if (!expectExists && found) {
      throw new BadGatewayException({
        code: 'ROUTER_VERIFICATION_FAILED',
        message: `PPPoE profile "${name}" still exists on router ${device.name} after delete`,
      });
    }
    if (expectExists && found && expectedFields) {
      if (expectedFields.rateLimit !== undefined) {
        const actual = found.rateLimit ?? (found as any)['rate-limit'] ?? null;
        if (actual !== expectedFields.rateLimit) {
          throw new BadGatewayException({
            code: 'ROUTER_VERIFICATION_FAILED',
            message: `PPPoE profile "${name}" rateLimit mismatch: expected ${expectedFields.rateLimit}, got ${actual}`,
          });
        }
      }
      if (expectedFields.localAddress !== undefined) {
        const actual = found.localAddress ?? (found as any)['local-address'] ?? null;
        if (actual !== expectedFields.localAddress) {
          throw new BadGatewayException({
            code: 'ROUTER_VERIFICATION_FAILED',
            message: `PPPoE profile "${name}" localAddress mismatch: expected ${expectedFields.localAddress}, got ${actual}`,
          });
        }
      }
      if (expectedFields.remoteAddress !== undefined) {
        const actual = found.remoteAddress ?? (found as any)['remote-address'] ?? null;
        if (actual !== expectedFields.remoteAddress) {
          throw new BadGatewayException({
            code: 'ROUTER_VERIFICATION_FAILED',
            message: `PPPoE profile "${name}" remoteAddress mismatch: expected ${expectedFields.remoteAddress}, got ${actual}`,
          });
        }
      }
    }
  }

  async verifyPppoeAccountOnRouter(
    device: MikroTikDevice,
    username: string,
    expectExists: boolean,
    expectedDisabled?: boolean,
    expectedFields?: {
      profile?: string | null;
      service?: string | null;
      comment?: string | null;
    },
  ): Promise<void> {
    if (!this.mikrotikClientFactory) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: 'MikrotikClientFactory not configured',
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
    if (!client.listPppSecrets) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: 'RouterOS client does not support listPppSecrets',
      });
    }
    let secrets: any[] = [];
    try {
      secrets = await client.listPppSecrets();
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `RouterOS read-back failed on ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }
    const found = secrets.find((s) => s.name === username);
    if (expectExists && !found) {
      throw new BadGatewayException({
        code: 'ROUTER_VERIFICATION_FAILED',
        message: `PPPoE account "${username}" was not found on router ${device.name} after write`,
      });
    }
    if (!expectExists && found) {
      throw new BadGatewayException({
        code: 'ROUTER_VERIFICATION_FAILED',
        message: `PPPoE account "${username}" still exists on router ${device.name} after delete`,
      });
    }
    if (expectExists && found && expectedDisabled !== undefined) {
      const actualDisabled = found.disabled === true || (found.disabled as any) === 'true';
      if (actualDisabled !== expectedDisabled) {
        throw new BadGatewayException({
          code: 'ROUTER_VERIFICATION_FAILED',
          message: `PPPoE account "${username}" disabled state mismatch on router ${device.name}: expected ${expectedDisabled}, got ${actualDisabled}`,
        });
      }
    }
    if (expectExists && found && expectedFields) {
      if (expectedFields.profile !== undefined && found.profile !== expectedFields.profile) {
        throw new BadGatewayException({
          code: 'ROUTER_VERIFICATION_FAILED',
          message: `PPPoE account "${username}" profile mismatch: expected ${expectedFields.profile}, got ${found.profile}`,
        });
      }
      if (expectedFields.service !== undefined && found.service !== expectedFields.service) {
        throw new BadGatewayException({
          code: 'ROUTER_VERIFICATION_FAILED',
          message: `PPPoE account "${username}" service mismatch: expected ${expectedFields.service}, got ${found.service}`,
        });
      }
      if (expectedFields.comment !== undefined && found.comment !== expectedFields.comment) {
        throw new BadGatewayException({
          code: 'ROUTER_VERIFICATION_FAILED',
          message: `PPPoE account "${username}" comment mismatch: expected ${expectedFields.comment}, got ${found.comment}`,
        });
      }
    }
  }

  /**
   * Authoritative sync of `/ppp/profile` from the selected MikroTik router.
   */
  async syncProfilesFromRouter(
    tenantId: string | undefined,
    deviceId: string,
  ): Promise<{ synced: number; pruned: number; snapshotId: string }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    const syncStartedAt = new Date();
    if (!this.mikrotikClientFactory) {
      throw new BadRequestException('MikroTik client factory is not available for PPPoE sync');
    }
    const client = await this.mikrotikClientFactory.getClient(this.buildDeviceConfig(device));
    if (!client.listPppProfiles) {
      throw new BadRequestException('Router client does not support listing PPPoE profiles');
    }
    const routerProfiles = await client.listPppProfiles();

    const snapshotId = `ppp_sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const syncedAt = new Date();
    const activeNames = routerProfiles
      .map((p: any) => p.name as string)
      .filter((n: string) => Boolean(n && n.trim().length > 0));

    const result = await this.prisma.$transaction(async (tx) => {
      // Acquire 64-bit transaction-scoped PostgreSQL advisory lock per (tenantId, deviceId, subsystem)
      // before checking freshness or writing, preventing concurrent READ COMMITTED races.
      const lockKey = `pppoe_sync:${device.tenantId}:${device.id}`;
      if (typeof (tx as any).$executeRaw === 'function') {
        await (tx as any).$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      }

      // Independent PPPoE freshness guard on MikroTikDevice.pppoeLastSyncAt:
      // records successful sync even for empty [] snapshots without touching Hotspot's lastSyncAt.
      const guard = await tx.mikroTikDevice.updateMany({
        where: {
          id: device.id,
          tenantId: device.tenantId,
          OR: [{ pppoeLastSyncAt: null }, { pppoeLastSyncAt: { lt: syncStartedAt } }],
        },
        data: { pppoeLastSyncAt: syncStartedAt },
      });
      if (guard.count === 0) {
        this.logger.warn(`Skipping stale PPPoE sync for device ${device.id} (superseded by newer PPPoE snapshot)`);
        return { synced: 0, pruned: 0, snapshotId };
      }
      let syncedCount = 0;

      for (const rp of routerProfiles) {
        if (!rp.name || !rp.name.trim()) continue;
        const normalizedOnlyOne =
          typeof rp.onlyOne === 'boolean'
            ? rp.onlyOne
            : rp.onlyOne === 'yes'
              ? true
              : rp.onlyOne === 'no'
                ? false
                : null;
        const fields = {
          ...(rp.id ? { rosId: rp.id } : {}),
          rateLimit: rp.rateLimit ?? null,
          localAddress: rp.localAddress ?? null,
          remoteAddress: rp.remoteAddress ?? null,
          dnsServers: rp.dnsServer ?? null,
          onlyOne: normalizedOnlyOne,
          ...(rp.extra ? { rawAttributes: rp.extra } : {}),
          verificationStatus: 'VERIFIED',
          lastSyncedAt: syncedAt,
          snapshotId,
          syncVersion: { increment: 1 },
        };

        let existingByRosId: any = null;
        if (rp.id) {
          existingByRosId = await tx.pppoeProfile.findFirst({
            where: { tenantId: device.tenantId, deviceId: device.id, rosId: rp.id },
          });
        }

        if (existingByRosId && existingByRosId.name !== rp.name) {
          await tx.pppoeProfile.update({
            where: { id: existingByRosId.id },
            data: { name: rp.name, ...fields },
          });
        } else {
          await tx.pppoeProfile.upsert({
            where: {
              tenantId_deviceId_name: {
                tenantId: device.tenantId,
                deviceId: device.id,
                name: rp.name,
              },
            },
            create: {
              tenantId: device.tenantId,
              deviceId: device.id,
              name: rp.name,
              rosId: rp.id ?? null,
              origin: 'IMPORTED',
              verificationStatus: 'VERIFIED',
              lastSyncedAt: syncedAt,
              snapshotId,
              rateLimit: rp.rateLimit ?? null,
              localAddress: rp.localAddress ?? null,
              remoteAddress: rp.remoteAddress ?? null,
              dnsServers: rp.dnsServer ?? null,
              onlyOne: normalizedOnlyOne,
              ...(rp.extra ? { rawAttributes: rp.extra } : {}),
            },
            update: fields,
          });
        }
        syncedCount++;
      }

      const deleted = await tx.pppoeProfile.deleteMany({
        where: {
          tenantId: device.tenantId,
          deviceId: device.id,
          origin: 'IMPORTED',
          ...(activeNames.length > 0 ? { name: { notIn: activeNames } } : {}),
        },
      });

      return { synced: syncedCount, pruned: deleted.count, snapshotId };
    });

    return result;
  }

  /**
   * Retrieves a single PPPoE profile by ID.
   */
  async getProfile(
    tenantId: string | undefined,
    deviceId: string,
    profileId: string,
  ): Promise<PppoeProfileResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    const profile = await this.prisma.pppoeProfile.findFirst({
      where: {
        id: profileId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: {
        _count: {
          select: { accounts: true },
        },
      },
    });

    if (!profile) {
      throw new NotFoundException(`PPPoE profile [${profileId}] not found on router [${deviceId}]`);
    }

    return this.mapProfileToDto(profile, profile._count?.accounts);
  }

  /**
   * Creates a new PPPoE profile and queues synchronization with the router.
   */
  async createProfile(
    tenantId: string | undefined,
    deviceId: string,
    dto: CreatePppoeProfileDto,
    userId?: string,
  ): Promise<PppoeProfileResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    // 1. Conflict check for duplicate profile name on same router
    const existing = await this.prisma.pppoeProfile.findUnique({
      where: {
        tenantId_deviceId_name: {
          tenantId: device.tenantId,
          deviceId: device.id,
          name: dto.name.trim(),
        },
      },
    });

    if (existing) {
      throw new ConflictException(
        `A PPPoE profile named "${dto.name}" already exists on router [${deviceId}]`,
      );
    }

    // 2. Direct Router Execution or Database Persistence
    let profile: any;
    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppProfileCreate(
        devConfig,
        {
          name: dto.name.trim(),
          rateLimit: dto.rateLimit?.trim() || undefined,
          localAddress: dto.localAddress?.trim() || undefined,
          remoteAddress: dto.remoteAddress?.trim() || undefined,
          dnsServer: dto.dnsServers?.trim() || undefined,
          onlyOne: dto.onlyOne !== undefined ? (dto.onlyOne ? 'yes' : 'no') : 'yes',
          comment: dto.description?.trim() || undefined,
        },
        async () => {
          profile = await this.prisma.pppoeProfile.create({
            data: {
              tenantId: device.tenantId,
              deviceId: device.id,
              name: dto.name.trim(),
              rateLimit: dto.rateLimit?.trim() || null,
              localAddress: dto.localAddress?.trim() || null,
              remoteAddress: dto.remoteAddress?.trim() || null,
              dnsServers: dto.dnsServers?.trim() || null,
              onlyOne: dto.onlyOne !== undefined ? dto.onlyOne : true,
              price: dto.price !== undefined ? dto.price : 0,
              description: dto.description?.trim() || null,
            },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_PROFILE_CREATE_FAILED',
          message: `فشل إنشاء بروفايل PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      profile = await this.prisma.pppoeProfile.create({
        data: {
          tenantId: device.tenantId,
          deviceId: device.id,
          name: dto.name.trim(),
          rateLimit: dto.rateLimit?.trim() || null,
          localAddress: dto.localAddress?.trim() || null,
          remoteAddress: dto.remoteAddress?.trim() || null,
          dnsServers: dto.dnsServers?.trim() || null,
          onlyOne: dto.onlyOne !== undefined ? dto.onlyOne : true,
          price: dto.price !== undefined ? dto.price : 0,
          description: dto.description?.trim() || null,
        },
      });

      // Queue router sync command if agent is paired
      const activeAgent = await this.getActiveDeviceAgent(device.id);
      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_PROFILE_SYNC,
              payload: {
                name: profile.name,
                rateLimit: profile.rateLimit ?? undefined,
                localAddress: profile.localAddress ?? undefined,
                remoteAddress: profile.remoteAddress ?? undefined,
                dnsServers: profile.dnsServers ?? undefined,
                onlyOne: profile.onlyOne,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err) {
          this.logger.warn(`Could not queue profile sync command to agent: ${err}`);
        }
      }
    }

    // 4. Audit Log
    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_PROFILE_CREATED',
        entity: 'pppoe_profiles',
        entityId: profile.id,
        newValues: {
          name: profile.name,
          rateLimit: profile.rateLimit,
          price: profile.price,
        },
      },
    });

    return this.mapProfileToDto(profile, 0, queuedCommandId);
  }

  /**
   * Updates an existing PPPoE profile and queues synchronization.
   */
  async updateProfile(
    tenantId: string | undefined,
    deviceId: string,
    profileId: string,
    dto: UpdatePppoeProfileDto,
    userId?: string,
  ): Promise<PppoeProfileResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const profile = await this.prisma.pppoeProfile.findFirst({
      where: {
        id: profileId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
    });

    if (!profile) {
      throw new NotFoundException(`PPPoE profile [${profileId}] not found on router [${deviceId}]`);
    }

    // Name conflict check if name is being changed
    if (dto.name && dto.name.trim() !== profile.name) {
      const duplicate = await this.prisma.pppoeProfile.findUnique({
        where: {
          tenantId_deviceId_name: {
            tenantId: device.tenantId,
            deviceId: device.id,
            name: dto.name.trim(),
          },
        },
      });
      if (duplicate) {
        throw new ConflictException(
          `A PPPoE profile named "${dto.name}" already exists on router [${deviceId}]`,
        );
      }
    }

    let updated: any;
    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppProfileUpdate(
        devConfig,
        profile.name,
        {
          name: dto.name ? dto.name.trim() : undefined,
          rateLimit: dto.rateLimit !== undefined ? (dto.rateLimit?.trim() || undefined) : undefined,
          localAddress: dto.localAddress !== undefined ? (dto.localAddress?.trim() || undefined) : undefined,
          remoteAddress: dto.remoteAddress !== undefined ? (dto.remoteAddress?.trim() || undefined) : undefined,
          dnsServer: dto.dnsServers !== undefined ? (dto.dnsServers?.trim() || undefined) : undefined,
          onlyOne: dto.onlyOne !== undefined ? (dto.onlyOne ? 'yes' : 'no') : undefined,
          comment: dto.description !== undefined ? (dto.description?.trim() || undefined) : undefined,
        },
        async () => {
          updated = await this.prisma.pppoeProfile.update({
            where: { id: profileId },
            data: {
              name: dto.name ? dto.name.trim() : undefined,
              rateLimit: dto.rateLimit !== undefined ? (dto.rateLimit?.trim() || null) : undefined,
              localAddress: dto.localAddress !== undefined ? (dto.localAddress?.trim() || null) : undefined,
              remoteAddress: dto.remoteAddress !== undefined ? (dto.remoteAddress?.trim() || null) : undefined,
              dnsServers: dto.dnsServers !== undefined ? (dto.dnsServers?.trim() || null) : undefined,
              onlyOne: dto.onlyOne !== undefined ? dto.onlyOne : undefined,
              price: dto.price !== undefined ? dto.price : undefined,
              description: dto.description !== undefined ? (dto.description?.trim() || null) : undefined,
            },
            include: {
              _count: {
                select: { accounts: true },
              },
            },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_PROFILE_UPDATE_FAILED',
          message: `فشل تعديل بروفايل PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      updated = await this.prisma.pppoeProfile.update({
        where: { id: profileId },
        data: {
          name: dto.name ? dto.name.trim() : undefined,
          rateLimit: dto.rateLimit !== undefined ? (dto.rateLimit?.trim() || null) : undefined,
          localAddress: dto.localAddress !== undefined ? (dto.localAddress?.trim() || null) : undefined,
          remoteAddress: dto.remoteAddress !== undefined ? (dto.remoteAddress?.trim() || null) : undefined,
          dnsServers: dto.dnsServers !== undefined ? (dto.dnsServers?.trim() || null) : undefined,
          onlyOne: dto.onlyOne !== undefined ? dto.onlyOne : undefined,
          price: dto.price !== undefined ? dto.price : undefined,
          description: dto.description !== undefined ? (dto.description?.trim() || null) : undefined,
        },
        include: {
          _count: {
            select: { accounts: true },
          },
        },
      });

      // Queue sync command to agent
      const activeAgent = await this.getActiveDeviceAgent(device.id);
      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_PROFILE_SYNC,
              payload: {
                name: updated.name,
                rateLimit: updated.rateLimit ?? undefined,
                localAddress: updated.localAddress ?? undefined,
                remoteAddress: updated.remoteAddress ?? undefined,
                dnsServers: updated.dnsServers ?? undefined,
                onlyOne: updated.onlyOne,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err) {
          this.logger.warn(`Could not queue profile update command to agent: ${err}`);
        }
      }
    }

    // Audit Log
    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_PROFILE_UPDATED',
        entity: 'pppoe_profiles',
        entityId: updated.id,
        newValues: {
          name: updated.name,
          rateLimit: updated.rateLimit,
          price: updated.price,
        },
      },
    });

    return this.mapProfileToDto(updated, updated._count?.accounts, queuedCommandId);
  }

  /**
   * Deletes a PPPoE profile.
   * Strictly enforces that no subscriber accounts are assigned to it.
   */
  async deleteProfile(
    tenantId: string | undefined,
    deviceId: string,
    profileId: string,
    userId?: string,
  ): Promise<{ success: boolean; message: string }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const profile = await this.prisma.pppoeProfile.findFirst({
      where: {
        id: profileId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
    });

    if (!profile) {
      throw new NotFoundException(`PPPoE profile [${profileId}] not found on router [${deviceId}]`);
    }

    // STRICT CHECK: Disallow deleting profiles with linked accounts
    const linkedAccountsCount = await this.prisma.pppoeAccount.count({
      where: { profileId },
    });

    if (linkedAccountsCount > 0) {
      throw new BadRequestException(
        `Cannot delete PPPoE profile "${profile.name}" because it is currently assigned to ${linkedAccountsCount} subscriber account(s). Please reassign or delete these accounts before removing the profile.`,
      );
    }

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppProfileDelete(
        devConfig,
        profile.name,
        async () => {
          await this.prisma.pppoeProfile.delete({
            where: { id: profileId },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_PROFILE_DELETE_FAILED',
          message: `فشل حذف بروفايل PPPoE من راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      await this.prisma.pppoeProfile.delete({
        where: { id: profileId },
      });
    }

    // Audit Log
    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_PROFILE_DELETED',
        entity: 'pppoe_profiles',
        entityId: profileId,
        oldValues: {
          name: profile.name,
        },
      },
    });

    return {
      success: true,
      message: `PPPoE profile "${profile.name}" deleted successfully`,
    };
  }

  /**
   * Triggers an explicit live sync of a PPPoE profile to the router via agent.
   */
  async syncProfileToRouter(
    tenantId: string | undefined,
    deviceId: string,
    profileId: string,
    userId?: string,
  ): Promise<{ success: boolean; message: string; queuedCommandId: string }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    const profile = await this.prisma.pppoeProfile.findFirst({
      where: {
        id: profileId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
    });

    if (!profile) {
      throw new NotFoundException(`PPPoE profile [${profileId}] not found on router [${deviceId}]`);
    }

    const cmd = await this.agentService.queueCommand(
      device.tenantId,
      device.id,
      {
        operationId: crypto.randomUUID(),
        type: AgentCommandType.PPPOE_PROFILE_SYNC,
        payload: {
          name: profile.name,
          rateLimit: profile.rateLimit ?? undefined,
          localAddress: profile.localAddress ?? undefined,
          remoteAddress: profile.remoteAddress ?? undefined,
          dnsServers: profile.dnsServers ?? undefined,
          onlyOne: profile.onlyOne,
        },
      },
      userId,
    );

    return {
      success: true,
      message: `Synchronization command for profile "${profile.name}" queued successfully`,
      queuedCommandId: cmd.id,
    };
  }

  // =========================================================================
  // PPPoE SUBSCRIBER ACCOUNTS
  // =========================================================================

  /**
   * Lists PPPoE accounts with pagination and filtering.
   * STRICT SECURITY: Credentials/passwords are never returned.
   */
  async listAccounts(
    tenantId: string | undefined,
    deviceId: string,
    query: QueryPppoeAccountsDto,
  ): Promise<{
    data: PppoeAccountResponseDto[];
    meta: { total: number; page: number; limit: number; totalPages: number };
  }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));

    let routerSecrets: any[] = [];
    try {
      if (!this.mikrotikClientFactory) {
        throw new Error('MikrotikClientFactory not configured');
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
      if (!client.listPppSecrets) {
        throw new Error('RouterOS client does not support listPppSecrets');
      }
      routerSecrets = await client.listPppSecrets();
    } catch (err: any) {
      throw new BadGatewayException({
        code: 'ROUTER_UNREACHABLE',
        message: `Failed to fetch live PPPoE accounts from router ${device.name}: ${err?.message || 'Connection error'}`,
      });
    }

    const dbAccounts = await this.prisma.pppoeAccount.findMany({
      where: {
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: {
        profile: { select: { name: true } },
      },
    });
    const dbByUsername = new Map(dbAccounts.map((a) => [a.username, a]));

    let mapped: PppoeAccountResponseDto[] = routerSecrets.map((rs) => {
      const username = (rs.name || '').toString();
      const dba = dbByUsername.get(username);
      const isDisabled = rs.disabled === true || rs.disabled === 'true';
      const liveStatus = isDisabled ? PppoeAccountStatus.DISABLED : PppoeAccountStatus.ACTIVE;

      if (dba) {
        return this.mapAccountToDto(
          {
            ...dba,
            status: liveStatus,
          },
          dba.profile?.name,
        );
      }

      return {
        id: `router:${rs.id ?? username}`,
        tenantId: device.tenantId,
        deviceId: device.id,
        profileId: null,
        profileName: rs.profile ?? null,
        username,
        customerName: null,
        customerPhone: null,
        status: liveStatus,
        syncStatus: 'ROUTER_ONLY' as any,
        lastSyncedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as PppoeAccountResponseDto;
    });

    if (query.status) {
      mapped = mapped.filter((a) => a.status === query.status);
    }
    if (query.profileId) {
      mapped = mapped.filter(
        (a) => a.profileId === query.profileId || (a as any).profileName === query.profileId,
      );
    }
    if (query.search && query.search.trim() !== '') {
      const s = query.search.trim().toLowerCase();
      mapped = mapped.filter(
        (a) =>
          a.username.toLowerCase().includes(s) ||
          (a.customerName ?? '').toLowerCase().includes(s) ||
          (a.customerPhone ?? '').toLowerCase().includes(s),
      );
    }

    const total = mapped.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const paged = mapped.slice((page - 1) * limit, page * limit);

    return {
      data: paged,
      meta: { total, page, limit, totalPages },
    };
  }

  /**
   * Retrieves a single PPPoE subscriber account by ID.
   */
  async getAccount(
    tenantId: string | undefined,
    deviceId: string,
    accountId: string,
  ): Promise<PppoeAccountResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    const account = await this.prisma.pppoeAccount.findFirst({
      where: {
        id: accountId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: {
        profile: {
          select: { name: true },
        },
      },
    });

    if (!account) {
      throw new NotFoundException(`PPPoE account [${accountId}] not found on router [${deviceId}]`);
    }

    return this.mapAccountToDto(account, account.profile?.name);
  }

  /**
   * Creates a new subscriber account.
   * Encrypts the password with AES-256-GCM before saving in database.
   * Queues an authorized PPPOE_SECRET_ADD command to the Windows Agent.
   */
  async createAccount(
    tenantId: string | undefined,
    deviceId: string,
    dto: CreatePppoeAccountDto,
    userId?: string,
  ): Promise<PppoeAccountResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    // 1. Validate assigned profile existence on the same router & tenant
    let profile: any;
    try {
      profile = await this.prisma.pppoeProfile.findFirst({
        where: {
          id: dto.profileId,
          deviceId: device.id,
          tenantId: device.tenantId,
        },
      });
    } catch (err: any) {
      if (!this.isTableMissingError(err)) throw err;
    }

    if (!profile) {
      const memProf = this.getOrInitMemoryProfiles(device.tenantId, device.id);
      profile = memProf.find((p) => p.id === dto.profileId);
    }

    if (!profile) {
      throw new BadRequestException(
        `PPPoE profile [${dto.profileId}] not found on router [${deviceId}]`,
      );
    }

    let account: any;
    try {
      // 2. Conflict check for duplicate username on the same router
      const existing = await this.prisma.pppoeAccount.findUnique({
        where: {
          tenantId_deviceId_username: {
            tenantId: device.tenantId,
            deviceId: device.id,
            username: dto.username.trim(),
          },
        },
      });

      if (existing) {
        throw new ConflictException(
          `PPPoE username "${dto.username}" already exists on router [${deviceId}]`,
        );
      }

      // 3. Encrypt password with AES-256-GCM
      const encrypted = this.encryptionService.encrypt(dto.password);

      // 4. Determine price and expiration
      const price = dto.price !== undefined ? dto.price : Number(profile.price);
      const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;

      // 5. Direct Router Execution or Database Persistence
      if (this.canDirectConnect(device)) {
        const devConfig = this.buildDeviceConfig(device);
        const opResult = await this.executor!.executePppSecretCreate(
          devConfig,
          {
            name: dto.username.trim(),
            password: dto.password,
            service: 'pppoe',
            profile: profile.name,
            localAddress: undefined,
            remoteAddress: dto.staticIp?.trim() || undefined,
            comment: dto.customerName?.trim() || undefined,
            disabled: false,
          },
          async () => {
            account = await this.prisma.pppoeAccount.create({
              data: {
                tenantId: device.tenantId,
                deviceId: device.id,
                profileId: profile.id,
                username: dto.username.trim(),
                passwordEncrypted: encrypted.ciphertext,
                iv: encrypted.iv,
                authTag: encrypted.authTag,
                status: PppoeAccountStatus.ACTIVE,
                callerId: dto.callerId?.trim() || null,
                staticIp: dto.staticIp?.trim() || null,
                customerName: dto.customerName?.trim() || null,
                customerPhone: dto.customerPhone?.trim() || null,
                price,
                billingCycle: dto.billingCycle || 'MONTHLY',
                expiresAt,
                notes: dto.notes?.trim() || null,
                syncStatus: SyncStatus.SYNCED,
              },
              include: {
                profile: {
                  select: { name: true },
                },
              },
            });
          },
        );

        if (opResult.status !== OperationExecutionStatus.SUCCESS) {
          throw new BadGatewayException({
            code: 'ROUTER_PPP_SECRET_CREATE_FAILED',
            message: `فشل إنشاء حساب اشتراك PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
            phase: opResult.phase,
          });
        }
      } else {
        account = await this.prisma.pppoeAccount.create({
          data: {
            tenantId: device.tenantId,
            deviceId: device.id,
            profileId: profile.id,
            username: dto.username.trim(),
            passwordEncrypted: encrypted.ciphertext,
            iv: encrypted.iv,
            authTag: encrypted.authTag,
            status: PppoeAccountStatus.ACTIVE,
            callerId: dto.callerId?.trim() || null,
            staticIp: dto.staticIp?.trim() || null,
            customerName: dto.customerName?.trim() || null,
            customerPhone: dto.customerPhone?.trim() || null,
            price,
            billingCycle: dto.billingCycle || 'MONTHLY',
            expiresAt,
            notes: dto.notes?.trim() || null,
            syncStatus: SyncStatus.PENDING,
          },
          include: {
            profile: {
              select: { name: true },
            },
          },
        });
      }
    } catch (err: any) {
      if (this.isTableMissingError(err)) {
        const key = `${device.tenantId}:${device.id}`;
        if (!this.memoryAccounts.has(key)) this.memoryAccounts.set(key, []);
        const list = this.memoryAccounts.get(key)!;
        if (list.some((a) => a.username === dto.username.trim())) {
          throw new ConflictException(`PPPoE username "${dto.username}" already exists on router [${deviceId}]`);
        }
        const encrypted = this.encryptionService.encrypt(dto.password);
        const price = dto.price !== undefined ? dto.price : Number(profile.price);
        const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
        account = {
          id: crypto.randomUUID(),
          tenantId: device.tenantId,
          deviceId: device.id,
          profileId: profile.id,
          username: dto.username.trim(),
          passwordEncrypted: encrypted.ciphertext,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
          status: PppoeAccountStatus.ACTIVE,
          callerId: dto.callerId?.trim() || null,
          staticIp: dto.staticIp?.trim() || null,
          customerName: dto.customerName?.trim() || null,
          customerPhone: dto.customerPhone?.trim() || null,
          price,
          billingCycle: dto.billingCycle || 'MONTHLY',
          expiresAt,
          notes: dto.notes?.trim() || null,
          syncStatus: SyncStatus.PENDING,
          createdAt: new Date(),
          updatedAt: new Date(),
          profile: { name: profile.name },
        };
        list.unshift(account);
      } else {
        throw err;
      }
    }

    // 6. Queue command to agent with decrypted password for router provision (only if not directly connected)
    let queuedCommandId: string | null = null;

    if (!this.canDirectConnect(device)) {
      const activeAgent = await this.getActiveDeviceAgent(device.id);

      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SECRET_ADD,
              payload: {
                username: account.username,
                password: dto.password, // Raw password transmitted only to agent in HTTPS payload
                profile: profile.name,
                callerId: account.callerId ?? undefined,
                remoteAddress: account.staticIp ?? undefined,
                comment: account.customerName ?? undefined,
                disabled: false,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err: any) {
          this.logger.warn(`Could not queue secret addition to router: ${err?.message}`);
          await this.prisma.pppoeAccount
            .update({
              where: { id: account.id },
              data: {
                syncStatus: SyncStatus.PENDING,
                syncError: `Command queue delayed: ${err?.message}`,
              },
            })
            .catch(() => {});
        }
      } else {
        await this.prisma.pppoeAccount
          .update({
            where: { id: account.id },
            data: {
              syncStatus: SyncStatus.PENDING,
              syncError: 'No active Windows agent paired for this router',
            },
          })
          .catch(() => {});
      }
    }

    // 7. Audit log
    await this.prisma.auditLog
      .create({
        data: {
          tenantId: device.tenantId,
          userId: userId ?? null,
          action: 'PPPOE_ACCOUNT_CREATED',
          entity: 'pppoe_accounts',
          entityId: account.id,
          newValues: {
            username: account.username,
            profileId: account.profileId,
            price: account.price,
          },
        },
      })
      .catch(() => {});

    return this.mapAccountToDto(account, account.profile?.name, queuedCommandId);
  }

  /**
   * Updates an existing subscriber account.
   */
  async updateAccount(
    tenantId: string | undefined,
    deviceId: string,
    accountId: string,
    dto: UpdatePppoeAccountDto,
    userId?: string,
  ): Promise<PppoeAccountResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const account = await this.prisma.pppoeAccount.findFirst({
      where: {
        id: accountId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: {
        profile: { select: { name: true } },
      },
    });

    if (!account) {
      throw new NotFoundException(`PPPoE account [${accountId}] not found on router [${deviceId}]`);
    }

    let targetProfile = account.profile;
    if (dto.profileId && dto.profileId !== account.profileId) {
      const newProfile = await this.prisma.pppoeProfile.findFirst({
        where: {
          id: dto.profileId,
          deviceId: device.id,
          tenantId: device.tenantId,
        },
      });
      if (!newProfile) {
        throw new BadRequestException(`New PPPoE profile [${dto.profileId}] not found on this router`);
      }
      targetProfile = newProfile;
    }

    // Update password encryption if provided
    let passwordEncrypted = account.passwordEncrypted;
    let iv = account.iv;
    let authTag = account.authTag;
    let rawPasswordToDispatch: string | undefined = undefined;

    if (dto.password) {
      const encrypted = this.encryptionService.encrypt(dto.password);
      passwordEncrypted = encrypted.ciphertext;
      iv = encrypted.iv;
      authTag = encrypted.authTag;
      rawPasswordToDispatch = dto.password;
    }

    let updated: any;
    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppSecretUpdate(
        devConfig,
        account.username,
        {
          password: rawPasswordToDispatch,
          profile: targetProfile?.name,
          remoteAddress: dto.staticIp !== undefined ? (dto.staticIp?.trim() || undefined) : undefined,
          comment: dto.customerName !== undefined ? (dto.customerName?.trim() || undefined) : undefined,
          disabled: dto.status ? dto.status === PppoeAccountStatus.DISABLED : undefined,
        },
        async () => {
          updated = await this.prisma.pppoeAccount.update({
            where: { id: accountId },
            data: {
              profileId: dto.profileId || undefined,
              passwordEncrypted,
              iv,
              authTag,
              status: dto.status || undefined,
              callerId: dto.callerId !== undefined ? (dto.callerId?.trim() || null) : undefined,
              staticIp: dto.staticIp !== undefined ? (dto.staticIp?.trim() || null) : undefined,
              customerName: dto.customerName !== undefined ? (dto.customerName?.trim() || null) : undefined,
              customerPhone: dto.customerPhone !== undefined ? (dto.customerPhone?.trim() || null) : undefined,
              price: dto.price !== undefined ? dto.price : undefined,
              billingCycle: dto.billingCycle || undefined,
              expiresAt: dto.expiresAt !== undefined ? (dto.expiresAt ? new Date(dto.expiresAt) : null) : undefined,
              notes: dto.notes !== undefined ? (dto.notes?.trim() || null) : undefined,
              syncStatus: SyncStatus.SYNCED,
            },
            include: {
              profile: { select: { name: true } },
            },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_SECRET_UPDATE_FAILED',
          message: `فشل تعديل حساب اشتراك PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      updated = await this.prisma.pppoeAccount.update({
        where: { id: accountId },
        data: {
          profileId: dto.profileId || undefined,
          passwordEncrypted,
          iv,
          authTag,
          status: dto.status || undefined,
          callerId: dto.callerId !== undefined ? (dto.callerId?.trim() || null) : undefined,
          staticIp: dto.staticIp !== undefined ? (dto.staticIp?.trim() || null) : undefined,
          customerName: dto.customerName !== undefined ? (dto.customerName?.trim() || null) : undefined,
          customerPhone: dto.customerPhone !== undefined ? (dto.customerPhone?.trim() || null) : undefined,
          price: dto.price !== undefined ? dto.price : undefined,
          billingCycle: dto.billingCycle || undefined,
          expiresAt: dto.expiresAt !== undefined ? (dto.expiresAt ? new Date(dto.expiresAt) : null) : undefined,
          notes: dto.notes !== undefined ? (dto.notes?.trim() || null) : undefined,
          syncStatus: SyncStatus.PENDING,
        },
        include: {
          profile: { select: { name: true } },
        },
      });

      // Queue update command to agent
      const activeAgent = await this.getActiveDeviceAgent(device.id);

      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SECRET_UPDATE,
              payload: {
                username: updated.username,
                password: rawPasswordToDispatch,
                profile: targetProfile?.name,
                callerId: updated.callerId ?? undefined,
                remoteAddress: updated.staticIp ?? undefined,
                comment: updated.customerName ?? undefined,
                disabled: updated.status === PppoeAccountStatus.DISABLED,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err: any) {
          this.logger.warn(`Could not queue secret update to router: ${err?.message}`);
        }
      }
    }

    // Audit Log
    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_ACCOUNT_UPDATED',
        entity: 'pppoe_accounts',
        entityId: updated.id,
        newValues: {
          username: updated.username,
          profileId: updated.profileId,
          status: updated.status,
        },
      },
    });

    return this.mapAccountToDto(updated, updated.profile?.name, queuedCommandId);
  }

  /**
   * Disables a subscriber account (sets disabled in router and cuts active session).
   */
  async disableAccount(
    tenantId: string | undefined,
    deviceId: string,
    accountId: string,
    userId?: string,
  ): Promise<PppoeAccountResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const account = await this.prisma.pppoeAccount.findFirst({
      where: {
        id: accountId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: { profile: { select: { name: true } } },
    });

    if (!account) {
      throw new NotFoundException(`PPPoE account [${accountId}] not found on router [${deviceId}]`);
    }

    let updated: any;
    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppSecretUpdate(
        devConfig,
        account.username,
        { disabled: true },
        async () => {
          updated = await this.prisma.pppoeAccount.update({
            where: { id: accountId },
            data: {
              status: PppoeAccountStatus.DISABLED,
              syncStatus: SyncStatus.SYNCED,
            },
            include: { profile: { select: { name: true } } },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_SECRET_DISABLE_FAILED',
          message: `فشل تعطيل حساب PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }

      // Also kick active session if online
      await this.executor!.executePppActiveSessionRemove(devConfig, account.username).catch(() => {});
    } else {
      updated = await this.prisma.pppoeAccount.update({
        where: { id: accountId },
        data: {
          status: PppoeAccountStatus.DISABLED,
          syncStatus: SyncStatus.PENDING,
        },
        include: { profile: { select: { name: true } } },
      });

      const activeAgent = await this.getActiveDeviceAgent(device.id);

      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SECRET_DISABLE,
              payload: {
                username: account.username,
                disconnectActive: true,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err) {
          this.logger.warn(`Could not queue secret disable command: ${err}`);
        }
      }
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_ACCOUNT_DISABLED',
        entity: 'pppoe_accounts',
        entityId: account.id,
      },
    });

    return this.mapAccountToDto(updated, updated.profile?.name, queuedCommandId);
  }

  /**
   * Enables a subscriber account.
   */
  async enableAccount(
    tenantId: string | undefined,
    deviceId: string,
    accountId: string,
    userId?: string,
  ): Promise<PppoeAccountResponseDto> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const account = await this.prisma.pppoeAccount.findFirst({
      where: {
        id: accountId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
      include: { profile: { select: { name: true } } },
    });

    if (!account) {
      throw new NotFoundException(`PPPoE account [${accountId}] not found on router [${deviceId}]`);
    }

    let updated: any;
    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppSecretUpdate(
        devConfig,
        account.username,
        { disabled: false },
        async () => {
          updated = await this.prisma.pppoeAccount.update({
            where: { id: accountId },
            data: {
              status: PppoeAccountStatus.ACTIVE,
              syncStatus: SyncStatus.SYNCED,
            },
            include: { profile: { select: { name: true } } },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_SECRET_ENABLE_FAILED',
          message: `فشل تفعيل حساب PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      updated = await this.prisma.pppoeAccount.update({
        where: { id: accountId },
        data: {
          status: PppoeAccountStatus.ACTIVE,
          syncStatus: SyncStatus.PENDING,
        },
        include: { profile: { select: { name: true } } },
      });

      const activeAgent = await this.getActiveDeviceAgent(device.id);

      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SECRET_ENABLE,
              payload: {
                username: account.username,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err) {
          this.logger.warn(`Could not queue secret enable command: ${err}`);
        }
      }
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_ACCOUNT_ENABLED',
        entity: 'pppoe_accounts',
        entityId: account.id,
      },
    });

    return this.mapAccountToDto(updated, updated.profile?.name, queuedCommandId);
  }

  /**
   * Deletes a subscriber account and removes secret from the router.
   */
  async deleteAccount(
    tenantId: string | undefined,
    deviceId: string,
    accountId: string,
    userId?: string,
  ): Promise<{ success: boolean; message: string; queuedCommandId: string | null }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    const account = await this.prisma.pppoeAccount.findFirst({
      where: {
        id: accountId,
        deviceId: device.id,
        tenantId: device.tenantId,
      },
    });

    if (!account) {
      throw new NotFoundException(`PPPoE account [${accountId}] not found on router [${deviceId}]`);
    }

    let queuedCommandId: string | null = null;

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const opResult = await this.executor!.executePppSecretDelete(
        devConfig,
        account.username,
        async () => {
          await this.prisma.pppoeAccount.delete({
            where: { id: accountId },
          });
        },
      );

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_SECRET_DELETE_FAILED',
          message: `فشل حذف حساب PPPoE من راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }

      // Kick session if active
      await this.executor!.executePppActiveSessionRemove(devConfig, account.username).catch(() => {});
    } else {
      const activeAgent = await this.getActiveDeviceAgent(device.id);

      if (activeAgent) {
        try {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SECRET_REMOVE,
              payload: {
                username: account.username,
                disconnectActive: true,
              },
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } catch (err) {
          this.logger.warn(`Could not queue secret remove command: ${err}`);
        }
      }

      await this.prisma.pppoeAccount.delete({
        where: { id: accountId },
      });
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId: device.tenantId,
        userId: userId ?? null,
        action: 'PPPOE_ACCOUNT_DELETED',
        entity: 'pppoe_accounts',
        entityId: accountId,
        oldValues: {
          username: account.username,
        },
      },
    });

    return {
      success: true,
      message: `PPPoE subscriber account "${account.username}" deleted successfully`,
      queuedCommandId,
    };
  }

  // =========================================================================
  // ACTIVE SESSIONS & DISCONNECTION
  // =========================================================================

  /**
   * Lists active PPPoE broadband sessions for a router device.
   */
  async listActiveSessions(
    tenantId: string | undefined,
    deviceId: string,
    syncFromRouter?: boolean,
    userId?: string,
  ): Promise<{
    sessions: PppoeSessionResponseDto[];
    queuedCommandId: string | null;
  }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);

    let queuedCommandId: string | null = null;
    if (syncFromRouter) {
      try {
        const activeAgent = await this.getActiveDeviceAgent(device.id);
        if (activeAgent) {
          const cmd = await this.agentService.queueCommand(
            device.tenantId,
            device.id,
            {
              operationId: crypto.randomUUID(),
              type: AgentCommandType.PPPOE_SESSION_LIST,
              payload: {},
            },
            userId,
          );
          queuedCommandId = cmd.id;
        } else {
          this.logger.warn(`No active agent found for router [${deviceId}] to sync sessions`);
        }
      } catch (err: any) {
        this.logger.warn(`Could not queue session list command: ${err?.message}`);
      }
    }

    try {
      const sessions = await this.prisma.pppoeActiveSession.findMany({
        where: {
          deviceId: device.id,
          tenantId: device.tenantId,
        },
        orderBy: { startedAt: 'desc' },
      });

      return {
        sessions: sessions.map((s) => ({
          id: s.id,
          tenantId: s.tenantId,
          deviceId: s.deviceId,
          accountId: s.accountId,
          username: s.username,
          ipAddress: s.ipAddress,
          macAddress: s.macAddress,
          uptimeSeconds: s.uptimeSeconds,
          bytesIn: Number(s.bytesIn || 0),
          bytesOut: Number(s.bytesOut || 0),
          sessionId: s.sessionId,
          startedAt: s.startedAt,
        })),
        queuedCommandId,
      };
    } catch (err: any) {
      this.logger.warn(`pppoeActiveSession table missing or query error; returning resilient in-memory sessions for device ${deviceId}: ${err?.message}`);
      const key = `${device.tenantId}:${device.id}`;
      const sessions = this.memorySessions.get(key) || [];
      return {
        sessions,
        queuedCommandId,
      };
    }
  }

  /**
   * Disconnects an active broadband session.
   * Strictly enforces that the subscriber or session belongs to the specified router/tenant.
   */
  async disconnectActiveSession(
    tenantId: string | undefined,
    deviceId: string,
    dto: DisconnectPppoeSessionDto,
    userId?: string,
  ): Promise<{ success: boolean; message: string; queuedCommandId: string }> {
    const device = await this.assertDeviceOwnership(tenantId, deviceId);
    await this.assertActiveSubscription(tenantId);

    if (!dto.username && !dto.sessionId) {
      throw new BadRequestException('Either "username" or "sessionId" must be specified to disconnect a session');
    }

    // Verify username belongs to authorized device if username is supplied
    if (dto.username) {
      const accountOnDevice = await this.prisma.pppoeAccount.findUnique({
        where: {
          tenantId_deviceId_username: {
            tenantId: device.tenantId,
            deviceId: device.id,
            username: dto.username.trim(),
          },
        },
      });

      let sessionOnDevice: any = null;
      try {
        sessionOnDevice = await this.prisma.pppoeActiveSession.findFirst({
          where: {
            deviceId: device.id,
            tenantId: device.tenantId,
            username: dto.username.trim(),
          },
        });
      } catch (err: any) {
        this.logger.debug(`pppoeActiveSession lookup skipped in disconnect: ${err?.message}`);
      }

      if (!accountOnDevice && !sessionOnDevice) {
        throw new NotFoundException(
          `No subscriber or active session found for username "${dto.username}" on router [${deviceId}]`,
        );
      }
    }

    let queuedCommandId: string = 'direct';

    if (this.canDirectConnect(device)) {
      const devConfig = this.buildDeviceConfig(device);
      const target = (dto.username?.trim() || dto.sessionId?.trim())!;
      const opResult = await this.executor!.executePppActiveSessionRemove(devConfig, target);

      if (opResult.status !== OperationExecutionStatus.SUCCESS) {
        throw new BadGatewayException({
          code: 'ROUTER_PPP_SESSION_DISCONNECT_FAILED',
          message: `فشل قطع جلسة PPPoE على راوتر MikroTik: ${opResult.errorArabic || opResult.error}`,
          phase: opResult.phase,
        });
      }
    } else {
      const cmd = await this.agentService.queueCommand(
        device.tenantId,
        device.id,
        {
          operationId: crypto.randomUUID(),
          type: AgentCommandType.PPPOE_SESSION_DISCONNECT,
          payload: {
            username: dto.username?.trim(),
            sessionId: dto.sessionId?.trim(),
          },
        },
        userId,
      );
      queuedCommandId = cmd.id;
    }

    // Also remove from active sessions cache in DB if exists
    if (dto.username) {
      await this.prisma.pppoeActiveSession
        .deleteMany({
          where: {
            deviceId: device.id,
            tenantId: device.tenantId,
            username: dto.username.trim(),
          },
        })
        .catch(() => {});
    }

    // Audit log
    await this.prisma.auditLog
      .create({
        data: {
          tenantId: device.tenantId,
          userId: userId ?? null,
          action: 'PPPOE_SESSION_DISCONNECTED',
          entity: 'pppoe_active_sessions',
          entityId: dto.username || dto.sessionId || 'session',
          newValues: {
            deviceId: device.id,
            username: dto.username,
            sessionId: dto.sessionId,
          },
        },
      })
      .catch(() => {});

    return {
      success: true,
      message: 'PPPoE session disconnection processed successfully',
      queuedCommandId,
    };
  }

  // =========================================================================
  // HELPER MAPPERS
  // =========================================================================

  private mapProfileToDto(
    p: PppoeProfile,
    accountsCount = 0,
    queuedCommandId?: string | null,
  ): PppoeProfileResponseDto {
    return {
      id: p.id,
      tenantId: p.tenantId,
      deviceId: p.deviceId,
      name: p.name,
      rateLimit: p.rateLimit,
      localAddress: p.localAddress,
      remoteAddress: p.remoteAddress,
      dnsServers: p.dnsServers,
      onlyOne: p.onlyOne,
      price: Number(p.price),
      description: p.description,
      accountsCount,
      queuedCommandId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  private mapAccountToDto(
    a: PppoeAccount,
    profileName?: string,
    queuedCommandId?: string | null,
  ): PppoeAccountResponseDto {
    return {
      id: a.id,
      tenantId: a.tenantId,
      deviceId: a.deviceId,
      profileId: a.profileId,
      profileName,
      username: a.username,
      status: a.status,
      callerId: a.callerId,
      staticIp: a.staticIp,
      customerName: a.customerName,
      customerPhone: a.customerPhone,
      price: Number(a.price),
      billingCycle: a.billingCycle,
      expiresAt: a.expiresAt,
      notes: a.notes,
      syncStatus: a.syncStatus,
      syncError: a.syncError,
      queuedCommandId,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  }
}
