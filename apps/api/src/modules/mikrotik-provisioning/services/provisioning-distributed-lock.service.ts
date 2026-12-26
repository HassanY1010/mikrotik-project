import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';

export interface DistributedLockHandle {
  key: string;
  token: string;
  ttlMs: number;
}

@Injectable()
export class ProvisioningDistributedLockService implements OnModuleDestroy {
  private readonly logger = new Logger(ProvisioningDistributedLockService.name);
  private redis: Redis | null = null;
  private readonly memoryLocks = new Map<string, { token: string; expiresAt: number }>();

  private static readonly RENEW_LUA = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("pexpire", KEYS[1], ARGV[2])
    else
      return 0
    end
  `;

  private static readonly RELEASE_LUA = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
      return redis.call("del", KEYS[1])
    else
      return 0
    end
  `;

  constructor() {
    const redisUrl = process.env.REDIS_URL;
    const redisHost = process.env.REDIS_HOST;
    if (redisUrl || redisHost) {
      try {
        this.redis = redisUrl
          ? new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true })
          : new Redis({
              host: redisHost,
              port: Number(process.env.REDIS_PORT || 6379),
              password: process.env.REDIS_PASSWORD || undefined,
              maxRetriesPerRequest: null,
              lazyConnect: true,
            });
        this.redis.on('error', (err) => {
          this.logger.warn(`Redis lock client error: ${err.message}`);
        });
      } catch (err: any) {
        this.logger.warn(`Failed to initialize Redis lock client: ${err?.message || err}`);
        this.redis = null;
      }
    }
  }

  /** Allows injecting a mock or shared Redis client in tests. */
  setRedisClient(client: Redis | null): void {
    this.redis = client;
  }

  buildLockKey(tenantId: string, deviceId: string): string {
    return `sudafi:provision:lock:${tenantId}:${deviceId}`;
  }

  async acquire(
    tenantId: string,
    deviceId: string,
    ttlMs = 120_000,
  ): Promise<DistributedLockHandle | null> {
    const key = this.buildLockKey(tenantId, deviceId);
    const token = randomUUID();

    if (this.redis) {
      const res = await this.redis.set(key, token, 'PX', ttlMs, 'NX');
      if (res !== 'OK') {
        return null;
      }
      return { key, token, ttlMs };
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'REDIS_UNAVAILABLE_FAIL_CLOSED: Distributed lock requires Redis in production.',
      );
    }

    const now = Date.now();
    const existing = this.memoryLocks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    this.memoryLocks.set(key, { token, expiresAt: now + ttlMs });
    return { key, token, ttlMs };
  }

  async renew(handle: DistributedLockHandle, ttlMs = handle.ttlMs): Promise<boolean> {
    if (this.redis) {
      const res = await this.redis.eval(
        ProvisioningDistributedLockService.RENEW_LUA,
        1,
        handle.key,
        handle.token,
        String(ttlMs),
      );
      return Number(res) === 1;
    }

    const now = Date.now();
    const existing = this.memoryLocks.get(handle.key);
    if (!existing || existing.token !== handle.token || existing.expiresAt <= now) {
      return false;
    }
    existing.expiresAt = now + ttlMs;
    return true;
  }

  async release(handle: DistributedLockHandle): Promise<boolean> {
    if (this.redis) {
      const res = await this.redis.eval(
        ProvisioningDistributedLockService.RELEASE_LUA,
        1,
        handle.key,
        handle.token,
      );
      return Number(res) === 1;
    }

    const existing = this.memoryLocks.get(handle.key);
    if (!existing || existing.token !== handle.token) {
      return false;
    }
    this.memoryLocks.delete(handle.key);
    return true;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => {});
      this.redis = null;
    }
  }
}
