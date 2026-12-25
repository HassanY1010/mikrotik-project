import { RouterOsApiClient } from './clients/routeros-api.client';
import { RouterOsRestClient } from './clients/routeros-rest.client';

describe('RouterOS v6 & v7 Hotspot User Clear Semantics', () => {
  describe('RouterOsApiClient (v6 Socket API)', () => {
    it('sends /ip/hotspot/user/unset for limit-uptime and limit-bytes-total when set to null', async () => {
      const client = new RouterOsApiClient({
        host: '192.168.88.1',
        port: 8728,
        username: 'admin',
        password: 'password',
      });

      jest.spyOn(client, 'connect').mockResolvedValue(undefined);
      jest.spyOn(client, 'listHotspotUsers').mockResolvedValue([
        { id: '*1A', name: 'card1', limitUptime: '1h', limitBytesTotal: 1048576 },
      ]);
      const execSpy = jest.spyOn(client as any, 'executeCommand').mockResolvedValue([] as any);

      await client.updateHotspotUser('card1', {
        limitUptime: null as any,
        limitBytesTotal: null as any,
      });

      expect(execSpy).toHaveBeenCalledWith([
        '/ip/hotspot/user/unset',
        '=.id=*1A',
        '=value-name=limit-uptime',
      ]);
      expect(execSpy).toHaveBeenCalledWith([
        '/ip/hotspot/user/unset',
        '=.id=*1A',
        '=value-name=limit-bytes-total',
      ]);
    });

    it('sends /ip/hotspot/user/set when updating to new limited values', async () => {
      const client = new RouterOsApiClient({
        host: '192.168.88.1',
        port: 8728,
        username: 'admin',
        password: 'password',
      });

      jest.spyOn(client, 'connect').mockResolvedValue(undefined);
      jest.spyOn(client, 'listHotspotUsers').mockResolvedValue([
        { id: '*1A', name: 'card1' },
      ]);
      const execSpy = jest.spyOn(client as any, 'executeCommand').mockResolvedValue([] as any);

      await client.updateHotspotUser('card1', {
        limitUptime: '5h',
        limitBytesTotal: 5368709120,
      });

      expect(execSpy).toHaveBeenCalledWith([
        '/ip/hotspot/user/set',
        '=.id=*1A',
        '=limit-uptime=5h',
        '=limit-bytes-total=5368709120',
      ]);
    });
  });

  describe('RouterOsRestClient (v7 REST API)', () => {
    it('sends POST /ip/hotspot/user/unset for limit-uptime and limit-bytes-total when set to null', async () => {
      const client = new RouterOsRestClient({
        host: '192.168.88.1',
        port: 443,
        useSsl: true,
        username: 'admin',
        password: 'password',
      });

      jest.spyOn(client as any, 'resolveIdByName').mockResolvedValue('*2B');
      const reqSpy = jest.spyOn(client as any, 'request').mockResolvedValue({});

      await client.updateHotspotUser('card2', {
        limitUptime: null as any,
        limitBytesTotal: null as any,
      });

      expect(reqSpy).toHaveBeenCalledWith('/ip/hotspot/user/unset', {
        method: 'POST',
        body: JSON.stringify({ '.id': '*2B', 'value-name': 'limit-uptime' }),
      });
      expect(reqSpy).toHaveBeenCalledWith('/ip/hotspot/user/unset', {
        method: 'POST',
        body: JSON.stringify({ '.id': '*2B', 'value-name': 'limit-bytes-total' }),
      });
    });

    it('sends PUT /ip/hotspot/user with limit-uptime=4h and limit-bytes-total=524288000 on createHotspotUser', async () => {
      const client = new RouterOsRestClient({
        host: '192.168.88.1',
        port: 443,
        useSsl: true,
        username: 'admin',
        password: 'password',
      });

      const reqSpy = jest.spyOn(client as any, 'request').mockResolvedValue({ ret: '*3C' });

      await client.createHotspotUser({
        name: 'card-v7',
        password: '123',
        profile: 'default',
        limitUptime: '4h',
        limitBytesTotal: 524288000,
      });

      expect(reqSpy).toHaveBeenCalledWith('/ip/hotspot/user', {
        method: 'PUT',
        body: JSON.stringify({
          name: 'card-v7',
          password: '123',
          profile: 'default',
          'limit-uptime': '4h',
          'limit-bytes-total': '524288000',
        }),
      });
    });

    it('omits limit-uptime and limit-bytes-total on createHotspotUser when OPEN (undefined)', async () => {
      const client = new RouterOsRestClient({
        host: '192.168.88.1',
        port: 443,
        useSsl: true,
        username: 'admin',
        password: 'password',
      });

      const reqSpy = jest.spyOn(client as any, 'request').mockResolvedValue({ ret: '*3D' });

      await client.createHotspotUser({
        name: 'card-v7-open',
        profile: 'default',
      });

      expect(reqSpy).toHaveBeenCalledWith('/ip/hotspot/user', {
        method: 'PUT',
        body: JSON.stringify({
          name: 'card-v7-open',
          profile: 'default',
        }),
      });
    });
  });

  describe('RouterOsApiClient (v6 API) createHotspotUser', () => {
    it('sends /ip/hotspot/user/add with =limit-uptime=4h and =limit-bytes-total=524288000', async () => {
      const client = new RouterOsApiClient({
        host: '192.168.88.1',
        port: 8728,
        useSsl: false,
        username: 'admin',
        password: 'password',
      });

      jest.spyOn(client as any, 'connect').mockResolvedValue(undefined);
      const execSpy = jest
        .spyOn(client as any, 'executeCommand')
        .mockResolvedValue([{ type: '!done', attributes: { ret: '*1C' } }]);

      await client.createHotspotUser({
        name: 'card-v6',
        password: '123',
        profile: 'default',
        limitUptime: '4h',
        limitBytesTotal: 524288000,
      });

      expect(execSpy).toHaveBeenCalledWith([
        '/ip/hotspot/user/add',
        '=name=card-v6',
        '=password=123',
        '=profile=default',
        '=limit-uptime=4h',
        '=limit-bytes-total=524288000',
      ]);
    });

    it('omits =limit-uptime and =limit-bytes-total on createHotspotUser when OPEN (undefined)', async () => {
      const client = new RouterOsApiClient({
        host: '192.168.88.1',
        port: 8728,
        useSsl: false,
        username: 'admin',
        password: 'password',
      });

      jest.spyOn(client as any, 'connect').mockResolvedValue(undefined);
      const execSpy = jest
        .spyOn(client as any, 'executeCommand')
        .mockResolvedValue([{ type: '!done', attributes: { ret: '*1D' } }]);

      await client.createHotspotUser({
        name: 'card-v6-open',
        profile: 'default',
      });

      expect(execSpy).toHaveBeenCalledWith([
        '/ip/hotspot/user/add',
        '=name=card-v6-open',
        '=profile=default',
      ]);
    });
  });
});
