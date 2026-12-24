import { mapHotspotUserRow, mapHotspotUserSentences } from './routeros-user-mapper';

describe('RouterOS Hotspot User Mapper (Lossless)', () => {
  it('maps full binary API sentences preserving server, mac-address, password, and counters', () => {
    const users = mapHotspotUserSentences([
      {
        type: '!re',
        attributes: {
          '.id': '*1A',
          name: 'card-100',
          password: 'secret',
          profile: 'vip-1h',
          server: 'hotspot1',
          'mac-address': 'AA:BB:CC:DD:EE:FF',
          'limit-uptime': '1h',
          'limit-bytes-total': '1073741824',
          uptime: '10m',
          'bytes-in': '1024',
          'bytes-out': '2048',
          disabled: 'false',
          comment: 'winbox',
          'custom-attr': 'val',
        },
      },
      { type: '!done', attributes: {} },
    ]);

    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      id: '*1A',
      name: 'card-100',
      password: 'secret',
      profile: 'vip-1h',
      server: 'hotspot1',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      limitUptime: '1h',
      limitBytesTotal: 1073741824,
      uptime: '10m',
      bytesIn: 1024,
      bytesOut: 2048,
      disabled: false,
      comment: 'winbox',
    });
    expect(users[0].extra?.['custom-attr']).toBe('val');
  });

  it('does NOT fabricate 0, false, or default when attributes are absent', () => {
    const user = mapHotspotUserRow({
      '.id': '*2',
      name: 'minimal-user',
    });

    expect(user).not.toBeNull();
    expect(user?.profile).toBeUndefined();
    expect(user?.server).toBeUndefined();
    expect(user?.password).toBeUndefined();
    expect(user?.bytesIn).toBeUndefined();
    expect(user?.bytesOut).toBeUndefined();
    expect(user?.disabled).toBeUndefined();
  });

  it('preserves explicit zero bytes-in/bytes-out distinct from absent', () => {
    const user = mapHotspotUserRow({
      '.id': '*3',
      name: 'zero-user',
      'bytes-in': '0',
      'bytes-out': '0',
      disabled: 'true',
    });

    expect(user?.bytesIn).toBe(0);
    expect(user?.bytesOut).toBe(0);
    expect(user?.disabled).toBe(true);
  });

  it('throws on !trap sentence instead of returning empty list', () => {
    expect(() =>
      mapHotspotUserSentences([
        { type: '!trap', attributes: { message: 'permission denied' } },
      ]),
    ).toThrow('permission denied');
  });
});
