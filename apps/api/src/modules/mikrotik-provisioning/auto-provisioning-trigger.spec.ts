import { MikrotikProvisioningService } from './mikrotik-provisioning.service';
import { ProvisioningDistributedLockService } from './services/provisioning-distributed-lock.service';
import { ProvisioningLoggerService } from './services/provisioning-logger.service';
import { ProvisioningQueueService } from './services/provisioning-queue.service';

describe('MikrotikProvisioningService — Durable Queue, Distributed Lock & Lease Recovery', () => {
  let service: MikrotikProvisioningService;
  let lockService: ProvisioningDistributedLockService;
  let queueService: ProvisioningQueueService;
  let mockPrisma: any;
  let mockDevicesService: any;

  beforeEach(() => {
    lockService = new ProvisioningDistributedLockService();
    lockService.setRedisClient(null);
    queueService = new ProvisioningQueueService();

    mockPrisma = {
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue({ id: 'dev-1' }),
      },
      provisioningOperation: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    mockDevicesService = {
      setAutoProvisioningHandler: jest.fn(),
      assertUserDeviceAccess: jest.fn().mockResolvedValue(undefined),
    };

    service = new MikrotikProvisioningService(
      mockPrisma,
      mockDevicesService,
      { discover: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { log: jest.fn() } as any,
      lockService,
      queueService,
    );
  });

  describe('ProvisioningQueueService', () => {
    it('builds BullMQ-safe jobId without colon separators', () => {
      const jobId = queueService.buildJobId('tenant-1', 'dev-1');
      expect(jobId).toBe('provision_tenant-1_dev-1');
      expect(jobId).not.toContain(':');
    });
  });

  describe('ProvisioningDistributedLockService', () => {
    it('prevents two workers from acquiring the same tenant/device lock concurrently', async () => {
      const h1 = await lockService.acquire('t-1', 'dev-1', 5000);
      const h2 = await lockService.acquire('t-1', 'dev-1', 5000);
      expect(h1).not.toBeNull();
      expect(h2).toBeNull();
      await lockService.release(h1!);
    });

    it('isolates locks across different tenants and different devices', async () => {
      const h1 = await lockService.acquire('t-1', 'dev-1', 5000);
      const h2 = await lockService.acquire('t-2', 'dev-1', 5000);
      const h3 = await lockService.acquire('t-1', 'dev-2', 5000);
      expect(h1).not.toBeNull();
      expect(h2).not.toBeNull();
      expect(h3).not.toBeNull();
      await lockService.release(h1!);
      await lockService.release(h2!);
      await lockService.release(h3!);
    });

    it('renews lock and prevents old owner from releasing a new owner lock', async () => {
      const h1 = await lockService.acquire('t-1', 'dev-1', 50);
      expect(h1).not.toBeNull();
      expect(await lockService.renew(h1!, 5000)).toBe(true);

      // Simulate expiry by acquiring with a different token after release
      await lockService.release(h1!);
      const h2 = await lockService.acquire('t-1', 'dev-1', 5000);
      expect(h2).not.toBeNull();

      // Old handle cannot release new owner's lock
      expect(await lockService.release(h1!)).toBe(false);
      expect(await lockService.release(h2!)).toBe(true);
    });
  });

  describe('MikrotikProvisioningService', () => {
    it('registers queue processor and auto-provisioning handler on module init', () => {
      service.onModuleInit();
      expect(mockDevicesService.setAutoProvisioningHandler).toHaveBeenCalledTimes(1);
    });

    it('skips when an active non-expired-lease operation exists', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'op-active-1',
        status: 'RUNNING',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        leaseOwner: 'worker-1',
      });

      const result = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created');
      expect(result).toEqual({ started: false, reason: 'ACTIVE_OPERATION_EXISTS' });
    });

    it('recovers expired-lease RUNNING operations and proceeds with provisioning', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'op-expired-1',
        status: 'RUNNING',
        leaseExpiresAt: new Date(Date.now() - 10_000),
        leaseOwner: 'crashed-worker',
      });

      jest.spyOn(service, 'discoverDevice').mockResolvedValue({} as any);
      jest.spyOn(service, 'buildPlan').mockResolvedValue({
        steps: [{ id: 'step-1' }],
        planToken: 'tok-1',
        planNonce: 'nonce-1',
      } as any);
      const applySpy = jest.spyOn(service, 'applyProvisioning').mockResolvedValue({} as any);

      const result = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'connection_updated');

      expect(mockPrisma.provisioningOperation.update).toHaveBeenCalledWith({
        where: { id: 'op-expired-1' },
        data: { status: 'FAILED' },
      });
      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ started: true, reason: 'PROVISIONING_APPLIED' });
    });

    it('prevents concurrent provisioning for the same deviceId via distributed lock', async () => {
      let resolveDiscover!: (v: any) => void;
      jest.spyOn(service, 'discoverDevice').mockImplementation(
        () =>
          new Promise((res) => {
            resolveDiscover = res;
          }),
      );
      jest.spyOn(service, 'buildPlan').mockResolvedValue({ steps: [] } as any);

      const firstRun = service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created');
      await new Promise((r) => setImmediate(r));

      const secondRun = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'connection_updated');
      expect(secondRun).toEqual({ started: false, reason: 'CONCURRENT_LOCK_ACTIVE' });

      resolveDiscover({});
      const firstResult = await firstRun;
      expect(firstResult).toEqual({ started: true, reason: 'ALREADY_COMPLIANT' });
    });

    it('catches and reports errors without throwing', async () => {
      jest.spyOn(service, 'discoverDevice').mockRejectedValue(new Error('ETIMEDOUT'));

      const result = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created');
      expect(result).toEqual({ started: false, reason: 'ETIMEDOUT' });
    });
  });

  describe('Production Redis Fail-Closed & Outbox Recovery', () => {
    it('fails closed in production when Redis is unavailable for distributed lock', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(lockService.acquire('t-1', 'dev-1', 5000)).rejects.toThrow(
          'REDIS_UNAVAILABLE_FAIL_CLOSED',
        );
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('fails closed in production when Redis is unavailable for BullMQ queue', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(
          queueService.enqueue({ tenantId: 't-1', deviceId: 'dev-1', reason: 'device_created' }),
        ).rejects.toThrow('REDIS_UNAVAILABLE_FAIL_CLOSED');
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('persists outbox operation when queue enqueue fails and reconciles pending outbox', async () => {
      mockPrisma.provisioningOperation.create = jest.fn().mockResolvedValue({ id: 'outbox-1' });
      mockPrisma.provisioningOperation.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 'outbox-1', tenantId: 't-1', deviceId: 'dev-1' }]);

      jest.spyOn(queueService, 'enqueue').mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));
      const res = await service.enqueueWithOutbox('t-1', 'dev-1', 'device_created');
      expect(res).toEqual({ enqueued: false, outboxOperationId: 'outbox-1' });

      jest.spyOn(queueService, 'enqueue').mockResolvedValueOnce({ queued: true, jobId: 'provision_t-1_dev-1' });
      const reconciled = await service.reconcilePendingOutboxOperations();
      expect(reconciled).toBe(1);
    });

    it('finalizes SAFE_AUTO_OUTBOX row to COMPLETED on successful provisioning', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'outbox-ok-1',
        status: 'PENDING',
        leaseExpiresAt: null,
        leaseOwner: null,
        template: 'SAFE_AUTO_OUTBOX',
      });
      mockPrisma.provisioningOperation.updateMany = jest.fn().mockResolvedValue({ count: 1 });

      jest.spyOn(service, 'discoverDevice').mockResolvedValue({} as any);
      jest.spyOn(service, 'buildPlan').mockResolvedValue({
        steps: [{ id: 'step-1' }],
        planToken: 'tok-1',
        planNonce: 'nonce-1',
      } as any);
      const applySpy = jest.spyOn(service, 'applyProvisioning').mockResolvedValue({ id: 'real-op-1' } as any);

      const res = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created');
      expect(res).toEqual({ started: true, reason: 'PROVISIONING_APPLIED' });
      expect(applySpy).toHaveBeenCalledWith(
        't-1',
        'dev-1',
        expect.any(Object),
        undefined,
        expect.objectContaining({ sourceOutboxId: 'outbox-ok-1' }),
      );
      expect(mockPrisma.provisioningOperation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'outbox-ok-1' }),
          data: expect.objectContaining({
            status: 'COMPLETED',
            leaseExpiresAt: null,
            leaseOwner: null,
            actualOperationId: 'real-op-1',
          }),
        }),
      );
    });

    it('finalizes SAFE_AUTO_OUTBOX row to FAILED with failureReason when provisioning throws', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'outbox-fail-1',
        status: 'PENDING',
        leaseExpiresAt: null,
        leaseOwner: null,
        template: 'SAFE_AUTO_OUTBOX',
      });
      mockPrisma.provisioningOperation.updateMany = jest.fn().mockResolvedValue({ count: 1 });

      jest.spyOn(service, 'discoverDevice').mockRejectedValue(new Error('ROUTER_UNREACHABLE'));

      const res = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created');
      expect(res).toEqual({ started: false, reason: 'ROUTER_UNREACHABLE' });
      expect(mockPrisma.provisioningOperation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'outbox-fail-1' }),
          data: expect.objectContaining({
            status: 'FAILED',
            failureReason: 'ROUTER_UNREACHABLE',
            leaseExpiresAt: null,
            leaseOwner: null,
          }),
        }),
      );
    });

    it('re-throws retryable errors while BullMQ retries remain and keeps outbox PENDING', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'outbox-retry-1',
        status: 'PENDING',
        leaseExpiresAt: null,
        leaseOwner: null,
        template: 'SAFE_AUTO_OUTBOX',
      });
      mockPrisma.provisioningOperation.updateMany = jest.fn().mockResolvedValue({ count: 1 });

      jest.spyOn(service, 'discoverDevice').mockRejectedValue(new Error('ETIMEDOUT'));

      await expect(
        service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created', {
          attemptsMade: 0,
          maxAttempts: 4,
        }),
      ).rejects.toThrow('ETIMEDOUT');

      expect(mockPrisma.provisioningOperation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'outbox-retry-1' }),
          data: expect.objectContaining({
            status: 'PENDING',
            failureReason: 'ETIMEDOUT',
            leaseExpiresAt: null,
            leaseOwner: null,
          }),
        }),
      );
    });

    it('finalizes outbox as FAILED when retryable error exhausts all BullMQ attempts', async () => {
      mockPrisma.provisioningOperation.findFirst.mockResolvedValue({
        id: 'outbox-exhausted-1',
        status: 'PENDING',
        leaseExpiresAt: null,
        leaseOwner: null,
        template: 'SAFE_AUTO_OUTBOX',
      });
      mockPrisma.provisioningOperation.updateMany = jest.fn().mockResolvedValue({ count: 1 });

      jest.spyOn(service, 'discoverDevice').mockRejectedValue(new Error('ETIMEDOUT'));

      const res = await service.triggerBackgroundProvisioning('t-1', 'dev-1', 'device_created', {
        attemptsMade: 3,
        maxAttempts: 4,
      });
      expect(res).toEqual({ started: false, reason: 'ETIMEDOUT' });
      expect(mockPrisma.provisioningOperation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'outbox-exhausted-1' }),
          data: expect.objectContaining({ status: 'FAILED', failureReason: 'ETIMEDOUT' }),
        }),
      );
    });

    it('recovers expired RUNNING outbox row during reconciliation when BullMQ job is missing, and skips active jobs', async () => {
      mockPrisma.provisioningOperation.findMany = jest.fn().mockResolvedValue([
        { id: 'outbox-expired-run', tenantId: 't-1', deviceId: 'dev-1', status: 'RUNNING' },
        { id: 'outbox-active-job', tenantId: 't-1', deviceId: 'dev-2', status: 'PENDING' },
      ]);
      mockPrisma.provisioningOperation.updateMany = jest.fn().mockResolvedValue({ count: 1 });

      jest
        .spyOn(queueService, 'getJobState')
        .mockResolvedValueOnce('missing')
        .mockResolvedValueOnce('active');
      const enqueueSpy = jest
        .spyOn(queueService, 'enqueue')
        .mockResolvedValue({ queued: true, jobId: 'provision_t-1_dev-1' });

      const count = await service.reconcilePendingOutboxOperations();
      expect(count).toBe(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 't-1', deviceId: 'dev-1' }),
      );
    });
  });

  describe('ProvisioningLoggerService — Atomic Attempt Registration & Multi-Attempt History', () => {
    it('registers actualOperationId at creation time across two attempts and preserves failed attempt 1', async () => {
      const store = new Map<string, any>([
        [
          'outbox-1',
          {
            id: 'outbox-1',
            tenantId: 't-1',
            deviceId: 'dev-1',
            template: 'SAFE_AUTO_OUTBOX',
            status: 'RUNNING',
            actualOperationId: null,
          },
        ],
      ]);

      const fakePrisma: any = {
        $transaction: jest.fn().mockImplementation((fn: any) => fn(fakePrisma)),
        provisioningOperation: {
          findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
            const row = store.get(where.id);
            if (
              row &&
              row.tenantId === where.tenantId &&
              row.deviceId === where.deviceId &&
              row.template === where.template
            ) {
              return { id: row.id };
            }
            return null;
          }),
          create: jest.fn().mockImplementation(async ({ data }: any) => {
            store.set(data.id, { ...data });
            return store.get(data.id);
          }),
          updateMany: jest.fn().mockImplementation(async ({ where, data }: any) => {
            const row = store.get(where.id);
            if (
              row &&
              row.tenantId === where.tenantId &&
              row.deviceId === where.deviceId &&
              row.template === where.template
            ) {
              Object.assign(row, data);
              return { count: 1 };
            }
            return { count: 0 };
          }),
        },
        provisioningStep: { create: jest.fn() },
        provisioningCommandLog: { create: jest.fn() },
      };

      const loggerSvc = new ProvisioningLoggerService(fakePrisma);
      const basePlan: any = {
        template: 'SAFE_AUTO',
        rosVersion: '7.14',
        boardName: 'RB750Gr3',
        model: 'hEX',
        planHash: 'a'.repeat(64),
        totalPlannedCommands: 0,
        capabilities: { majorVersion: 7, architecture: 'mmips' },
        stages: [],
      };

      // Attempt 1 created -> actualOperationId immediately points to attempt-1
      await loggerSvc.createOperationRecord({
        operationId: 'attempt-1',
        tenantId: 't-1',
        deviceId: 'dev-1',
        executionMode: 'CLOUD',
        plan: basePlan,
        configSnapshot: {},
        sourceOutboxId: 'outbox-1',
      });
      expect(store.get('outbox-1').actualOperationId).toBe('attempt-1');
      expect(store.get('attempt-1').sourceOutboxId).toBe('outbox-1');

      // Simulate attempt-1 failing
      store.get('attempt-1').status = 'FAILED';

      // Attempt 2 created -> actualOperationId advances to attempt-2, attempt-1 preserved
      await loggerSvc.createOperationRecord({
        operationId: 'attempt-2',
        tenantId: 't-1',
        deviceId: 'dev-1',
        executionMode: 'CLOUD',
        plan: basePlan,
        configSnapshot: {},
        sourceOutboxId: 'outbox-1',
      });
      expect(store.get('outbox-1').actualOperationId).toBe('attempt-2');
      expect(store.get('attempt-1').status).toBe('FAILED');
      expect(store.get('attempt-1').sourceOutboxId).toBe('outbox-1');
      expect(store.get('attempt-2').sourceOutboxId).toBe('outbox-1');

      // Tenant / device mismatch rejected
      await expect(
        loggerSvc.createOperationRecord({
          operationId: 'attempt-bad-tenant',
          tenantId: 't-other',
          deviceId: 'dev-1',
          executionMode: 'CLOUD',
          plan: basePlan,
          configSnapshot: {},
          sourceOutboxId: 'outbox-1',
        }),
      ).rejects.toThrow('OUTBOX_PARENT_INVALID_OR_MISMATCH');

      await expect(
        loggerSvc.createOperationRecord({
          operationId: 'attempt-bad-device',
          tenantId: 't-1',
          deviceId: 'dev-other',
          executionMode: 'CLOUD',
          plan: basePlan,
          configSnapshot: {},
          sourceOutboxId: 'outbox-1',
        }),
      ).rejects.toThrow('OUTBOX_PARENT_INVALID_OR_MISMATCH');

      // Non-Outbox operation works with sourceOutboxId = null
      await loggerSvc.createOperationRecord({
        operationId: 'manual-op-1',
        tenantId: 't-1',
        deviceId: 'dev-1',
        executionMode: 'CLOUD',
        plan: basePlan,
        configSnapshot: {},
      });
      expect(store.get('manual-op-1').sourceOutboxId).toBeNull();
      expect(store.get('outbox-1').actualOperationId).toBe('attempt-2');
    });
  });
});
