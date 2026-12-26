import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import Redis from 'ioredis';

export interface ProvisioningJobPayload {
  tenantId: string;
  deviceId: string;
  reason: 'device_created' | 'connection_updated';
}

export interface ProvisioningJobMeta {
  attemptsMade: number;
  maxAttempts: number;
  jobId?: string;
}

export type ProvisioningJobProcessor = (
  payload: ProvisioningJobPayload,
  meta?: ProvisioningJobMeta,
) => Promise<void>;

@Injectable()
export class ProvisioningQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProvisioningQueueService.name);
  static readonly QUEUE_NAME = 'mikrotik-provisioning';

  private connection: Redis | null = null;
  private queue: Queue<ProvisioningJobPayload> | null = null;
  private worker: Worker<ProvisioningJobPayload> | null = null;
  private processor: ProvisioningJobProcessor | null = null;

  registerProcessor(processor: ProvisioningJobProcessor): void {
    this.processor = processor;
  }

  buildJobId(tenantId: string, deviceId: string): string {
    // BullMQ v5 forbids ':' in custom job IDs; use '_' separator
    return `provision_${tenantId}_${deviceId}`;
  }

  isDurableQueueEnabled(): boolean {
    return Boolean(this.queue);
  }

  async getJobState(
    tenantId: string,
    deviceId: string,
  ): Promise<'waiting' | 'active' | 'delayed' | 'completed' | 'failed' | 'missing'> {
    if (!this.queue) return 'missing';
    const jobId = this.buildJobId(tenantId, deviceId);
    const job = await this.queue.getJob(jobId);
    if (!job) return 'missing';
    const state = await job.getState();
    if (
      state === 'waiting' ||
      state === 'active' ||
      state === 'delayed' ||
      state === 'completed' ||
      state === 'failed'
    ) {
      return state;
    }
    return 'missing';
  }

  async onModuleInit(): Promise<void> {
    const redisUrl = process.env.REDIS_URL;
    const redisHost = process.env.REDIS_HOST;
    if (!redisUrl && !redisHost) {
      this.logger.log(
        'REDIS_URL / REDIS_HOST not configured; using in-process fallback for background provisioning.',
      );
      return;
    }

    try {
      this.connection = redisUrl
        ? new Redis(redisUrl, { maxRetriesPerRequest: null })
        : new Redis({
            host: redisHost,
            port: Number(process.env.REDIS_PORT || 6379),
            password: process.env.REDIS_PASSWORD || undefined,
            maxRetriesPerRequest: null,
          });

      this.queue = new Queue<ProvisioningJobPayload>(ProvisioningQueueService.QUEUE_NAME, {
        connection: this.connection as any,
        defaultJobOptions: {
          attempts: 4,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 200,
        },
      });

      this.worker = new Worker<ProvisioningJobPayload>(
        ProvisioningQueueService.QUEUE_NAME,
        async (job: Job<ProvisioningJobPayload>) => {
          if (!this.processor) {
            throw new Error('Provisioning job processor not registered');
          }
          await this.processor(job.data, {
            attemptsMade: job.attemptsMade ?? 0,
            maxAttempts: job.opts?.attempts ?? 4,
            jobId: job.id,
          });
        },
        {
          connection: this.connection as any,
          concurrency: 5,
        },
      );

      this.worker.on('failed', (job, err) => {
        this.logger.warn(
          `Provisioning job ${job?.id} failed (attempt ${job?.attemptsMade}): ${err?.message || err}`,
        );
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to initialize BullMQ provisioning queue/worker: ${err?.message || err}`,
      );
      this.queue = null;
      this.worker = null;
    }
  }

  async enqueue(payload: ProvisioningJobPayload): Promise<{ queued: boolean; jobId: string }> {
    const jobId = this.buildJobId(payload.tenantId, payload.deviceId);

    if (this.queue) {
      await this.queue.add('auto-provision', payload, { jobId });
      return { queued: true, jobId };
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'REDIS_UNAVAILABLE_FAIL_CLOSED: Durable provisioning queue requires Redis in production.',
      );
    }

    // Fallback when Redis is not configured
    if (this.processor) {
      setImmediate(() => {
        this.processor?.(payload).catch((err) => {
          this.logger.warn(
            `Fallback background provisioning failed for ${payload.deviceId}: ${err?.message || err}`,
          );
        });
      });
    }
    return { queued: false, jobId };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close().catch(() => {});
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close().catch(() => {});
      this.queue = null;
    }
    if (this.connection) {
      await this.connection.quit().catch(() => {});
      this.connection = null;
    }
  }
}
