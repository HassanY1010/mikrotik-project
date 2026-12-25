import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { RouterOsVersion } from '@prisma/client';
import { DevicesService } from './devices.service';

describe('Interfaces / DHCP / Firewall Router-First (DevicesService)', () => {
  const tenantId = 'tenant-1';
  const deviceA = {
    id: 'dev-a',
    tenantId,
    name: 'Router-A',
    host: '192.168.88.1',
    apiPort: 8728,
    rosVersion: RouterOsVersion.V7,
    deletedAt: null,
  };

  const makeService = (clientOverrides?: Record<string, any>, device: any = deviceA) => {
    const prisma: any = {
      mikroTikDevice: {
        findFirst: jest.fn().mockResolvedValue(device),
      },
    };
    const client = {
      listInterfaces: jest.fn().mockResolvedValue([{ name: 'ether1', running: true }]),
      listDhcpServers: jest.fn().mockResolvedValue([{ name: 'dhcp1', interface: 'bridge' }]),
      listDhcpLeases: jest.fn().mockResolvedValue([{ address: '192.168.88.10', macAddress: 'AA:BB:CC:DD:EE:FF' }]),
      listNatRules: jest.fn().mockResolvedValue([{ chain: 'srcnat', action: 'masquerade' }]),
      listMangleRules: jest.fn().mockResolvedValue([{ chain: 'prerouting', action: 'mark-packet' }]),
      listFilterRules: jest.fn().mockResolvedValue([{ chain: 'input', action: 'accept' }]),
      ...clientOverrides,
    };
    const factory: any = {
      getClient: jest.fn().mockResolvedValue(client),
    };
    const service = new DevicesService(prisma, {} as any, factory);
    return { service, prisma, client, factory };
  };

  it('listInterfaces reads live from RouterOS, handles empty [], NotFound, and ROUTER_UNREACHABLE', async () => {
    const { service, factory } = makeService();
    const res = await service.listInterfaces(tenantId, 'dev-a');
    expect(res).toEqual([{ name: 'ether1', running: true }]);
    expect(factory.getClient).toHaveBeenCalledWith(expect.objectContaining({ id: 'dev-a' }));

    const emptySvc = makeService({ listInterfaces: jest.fn().mockResolvedValue([]) }).service;
    expect(await emptySvc.listInterfaces(tenantId, 'dev-a')).toEqual([]);

    factory.getClient.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await expect(service.listInterfaces(tenantId, 'dev-a')).rejects.toThrow(BadGatewayException);

    const missingSvc = makeService({}, null).service;
    await expect(missingSvc.listInterfaces(tenantId, 'missing')).rejects.toThrow(NotFoundException);
  });

  it('listDhcp returns separated servers & leases, and fails with ROUTER_UNREACHABLE if either part fails (no partial)', async () => {
    const { service } = makeService();
    const res = await service.listDhcp(tenantId, 'dev-a');
    expect(res.servers).toHaveLength(1);
    expect(res.leases).toHaveLength(1);

    const partialFail = makeService({
      listDhcpLeases: jest.fn().mockRejectedValue(new Error('Lease timeout')),
    }).service;
    await expect(partialFail.listDhcp(tenantId, 'dev-a')).rejects.toThrow(BadGatewayException);
  });

  it('listFirewall returns separated natRules, mangleRules, filterRules, and fails with ROUTER_UNREACHABLE if any part fails', async () => {
    const { service } = makeService();
    const res = await service.listFirewall(tenantId, 'dev-a');
    expect(res.natRules).toHaveLength(1);
    expect(res.mangleRules).toHaveLength(1);
    expect(res.filterRules).toHaveLength(1);

    const partialFail = makeService({
      listFilterRules: jest.fn().mockRejectedValue(new Error('Filter timeout')),
    }).service;
    await expect(partialFail.listFirewall(tenantId, 'dev-a')).rejects.toThrow(BadGatewayException);
  });
});
