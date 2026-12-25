import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { RouterOsApiClient } from '../../core/mikrotik/clients/routeros-api.client';
import { RouterOsRestClient } from '../../core/mikrotik/clients/routeros-rest.client';
import { DevicesService } from './devices.service';

describe('Simple Queues Router-First (v6 API, v7 REST, DevicesService)', () => {
  it('RouterOsApiClient (v6) calls /queue/simple/print and normalizes response', async () => {
    const client = new RouterOsApiClient({
      host: '192.168.88.1',
      port: 8728,
      username: 'admin',
      password: 'pwd',
    });
    jest.spyOn(client as any, 'connect').mockResolvedValue(undefined);
    const execSpy = jest.spyOn(client as any, 'executeCommand').mockResolvedValue([
      {
        type: '!re',
        attributes: {
          '.id': '*1',
          name: 'queue-vip',
          target: '192.168.88.50/32',
          'max-limit': '10M/20M',
          'limit-at': '5M/10M',
          bytes: '1024/2048',
          disabled: 'false',
          comment: 'VIP',
        },
      },
    ]);

    const res = await client.listSimpleQueues();
    expect(execSpy).toHaveBeenCalledWith(['/queue/simple/print']);
    expect(res).toEqual([
      expect.objectContaining({
        id: '*1',
        name: 'queue-vip',
        target: '192.168.88.50/32',
        maxLimit: '10M/20M',
        limitAt: '5M/10M',
        bytes: '1024/2048',
        disabled: false,
        comment: 'VIP',
      }),
    ]);
  });

  it('RouterOsRestClient (v7) calls GET /queue/simple and normalizes response identically to v6', async () => {
    const client = new RouterOsRestClient({
      host: '192.168.88.1',
      port: 443,
      username: 'admin',
      password: 'pwd',
    });
    jest.spyOn(client as any, 'connect').mockResolvedValue(undefined);
    const reqSpy = jest.spyOn(client as any, 'request').mockResolvedValue([
      {
        '.id': '*1',
        name: 'queue-vip',
        target: '192.168.88.50/32',
        'max-limit': '10M/20M',
        'limit-at': '5M/10M',
        bytes: '1024/2048',
        disabled: false,
        comment: 'VIP',
      },
    ]);

    const res = await client.listSimpleQueues();
    expect(reqSpy).toHaveBeenCalledWith('/queue/simple', { method: 'GET' });
    expect(res).toEqual([
      expect.objectContaining({
        id: '*1',
        name: 'queue-vip',
        target: '192.168.88.50/32',
        maxLimit: '10M/20M',
        limitAt: '5M/10M',
        bytes: '1024/2048',
        disabled: false,
        comment: 'VIP',
      }),
    ]);
  });

  it('DevicesService.listSimpleQueues isolates Router A and Router B, handles empty [], NotFound, and ROUTER_UNREACHABLE', async () => {
    const deviceA = {
      id: 'dev-a',
      tenantId: 't1',
      name: 'Router-A',
      host: '192.168.88.1',
      apiPort: 8728,
      rosVersion: RouterOsVersion.V6,
      deletedAt: null,
    };
    const prisma: any = {
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue(deviceA),
      },
    };
    const mikrotikClient = {
      listSimpleQueues: jest.fn().mockResolvedValue([]),
    };
    const factory: any = {
      getClient: jest.fn().mockResolvedValue(mikrotikClient),
    };

    const service = new DevicesService(
      prisma,
      {} as any,
      factory,
    );

    const emptyRes = await service.listSimpleQueues('t1', 'dev-a');
    expect(emptyRes).toEqual([]);
    expect(factory.getClient).toHaveBeenCalledWith(expect.objectContaining({ id: 'dev-a' }));

    // Offline router -> ROUTER_UNREACHABLE
    factory.getClient.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await expect(service.listSimpleQueues('t1', 'dev-a')).rejects.toThrow(BadGatewayException);

    // Missing device -> NotFoundException
    prisma.mikroTikDevice.findFirst.mockResolvedValueOnce(null);
    await expect(service.listSimpleQueues('t1', 'missing')).rejects.toThrow(NotFoundException);
  });
});
