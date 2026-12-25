import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { HotspotService } from './hotspot.service';

describe('HotspotService Active Sessions Router-First', () => {
  const tenantId = 'tenant-1';
  const deviceIdA = 'dev-a';
  const deviceIdB = 'dev-b';

  const makeService = (overrides?: {
    device?: any;
    sessions?: any[];
    clientError?: Error;
    kickError?: Error;
  }) => {
    const prisma: any = {
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue(
          overrides?.device === null
            ? null
            : overrides?.device ?? {
                id: deviceIdA,
                name: 'Router-A',
                host: '192.168.88.1',
                apiPort: 8728,
                restPort: 443,
                useSsl: false,
                username: 'admin',
                passwordEncrypted: 'enc',
                iv: 'iv',
                authTag: 'tag',
                rosVersion: RouterOsVersion.V7,
              },
        ),
        findMany: jest.fn().mockResolvedValue([
          overrides?.device ?? {
            id: deviceIdA,
            name: 'Router-A',
            host: '192.168.88.1',
            apiPort: 8728,
            rosVersion: RouterOsVersion.V7,
          },
        ]),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      hotspotActiveSession: { deleteMany: jest.fn().mockResolvedValue({}) },
    };

    const mikrotikClient = {
      listActiveSessions: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(overrides?.sessions ?? []),
      removeActiveSession: overrides?.kickError
        ? jest.fn().mockRejectedValue(overrides.kickError)
        : jest.fn().mockResolvedValue(undefined),
    };

    const mikrotikClientFactory: any = {
      getClient: overrides?.clientError
        ? jest.fn().mockRejectedValue(overrides.clientError)
        : jest.fn().mockResolvedValue(mikrotikClient),
    };

    const service = new HotspotService(prisma, mikrotikClientFactory);
    return { service, prisma, mikrotikClient };
  };

  it('throws NotFoundException when device does not exist', async () => {
    const { service } = makeService({ device: null });
    await expect(service.listActiveSessions(tenantId, deviceIdA)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('reads live active sessions from RouterOS (v7/v6) and returns empty array when none', async () => {
    const { service } = makeService({ sessions: [] });
    const res = await service.listActiveSessions(tenantId, deviceIdA);
    expect(res).toEqual([]);
  });

  it('isolates active sessions by deviceId between Router A and Router B', async () => {
    const { service, prisma } = makeService({
      device: {
        id: deviceIdB,
        name: 'Router-B',
        host: '192.168.89.1',
        apiPort: 8728,
        rosVersion: RouterOsVersion.V6,
      },
      sessions: [{ id: '*1', user: 'bob', address: '10.0.0.5', uptime: '10m' }],
    });

    const res = await service.listActiveSessions(tenantId, deviceIdB);
    expect(res).toHaveLength(1);
    expect(res[0].user).toBe('bob');
    expect(prisma.mikroTikDevice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: deviceIdB }) }),
    );
  });

  it('throws BadGatewayException when kickSession fails on RouterOS', async () => {
    const { service } = makeService({
      sessions: [{ id: '*1', user: 'alice' }],
      kickError: new Error('Router timeout'),
    });

    await expect(
      service.kickSession(tenantId, deviceIdA, '*1', 'alice'),
    ).rejects.toThrow(BadGatewayException);
  });

  it('succeeds on kickSession only when read-back listActiveSessions confirms session disappeared', async () => {
    const { service, mikrotikClient } = makeService();
    mikrotikClient.listActiveSessions = jest
      .fn()
      .mockResolvedValueOnce([{ id: '*1', user: 'alice' }]) // pre-check
      .mockResolvedValueOnce([]); // post-kick read-back

    const res = await service.kickSession(tenantId, deviceIdA, '*1', 'alice');
    expect(res.success).toBe(true);
    expect(mikrotikClient.removeActiveSession).toHaveBeenCalledTimes(1);
    expect(mikrotikClient.listActiveSessions).toHaveBeenCalledTimes(2);
  });

  it('throws BadGatewayException when removeActiveSession succeeds but session still exists on read-back', async () => {
    const { service, mikrotikClient } = makeService();
    mikrotikClient.listActiveSessions = jest
      .fn()
      .mockResolvedValue([{ id: '*1', user: 'alice' }]); // still present on read-back

    await expect(
      service.kickSession(tenantId, deviceIdA, '*1', 'alice'),
    ).rejects.toThrow(BadGatewayException);
  });

  it('throws BadGatewayException when read-back listActiveSessions fails after removeActiveSession', async () => {
    const { service, mikrotikClient } = makeService();
    mikrotikClient.listActiveSessions = jest
      .fn()
      .mockResolvedValueOnce([{ id: '*1', user: 'alice' }])
      .mockRejectedValueOnce(new Error('Read-back timeout'));

    await expect(
      service.kickSession(tenantId, deviceIdA, '*1', 'alice'),
    ).rejects.toThrow(BadGatewayException);
  });
});
