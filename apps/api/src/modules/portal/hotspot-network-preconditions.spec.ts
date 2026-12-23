import {
  evaluateNetworkPreconditions,
  ipInCidr,
  networkPreconditionStage,
  parseCidr,
  readNetworkPreconditionReads,
  type NetworkPreconditionReads,
  type RouterRow,
} from '@mikrotik-saas/shared-types';

/**
 * Contract tests for the READ-ONLY network prerequisites that portal
 * publishing used to skip entirely (/ip/address, /interface,
 * /interface/bridge/port, /ip/dhcp-server, /ip/dhcp-server/network, /ip/dns).
 *
 * These encode the remediation requirements:
 *   - hotspot address not on the hotspot interface → FAIL (its own code);
 *   - DHCP missing or disabled → FAIL (its own code);
 *   - several possible client interfaces → REQUIRES_USER_SELECTION, never a
 *     silent pick;
 *   - an unreadable slice → NOT_TESTED, never a pass;
 *   - the evaluation is pure and never writes to the router.
 */

const profile: RouterRow = {
  name: 'hsprof1',
  'hotspot-address': '10.5.50.1',
  'dns-name': 'login.sudafi.net',
  'html-directory': 'hotspot-staging',
};

const healthyReads: NetworkPreconditionReads = {
  interfaces: [
    { name: 'bridge-local', type: 'bridge', disabled: 'no' },
    { name: 'ether1', type: 'ether', disabled: 'no' },
    { name: 'wlan2', type: 'wlan', disabled: 'yes' },
  ],
  bridgePorts: [{ bridge: 'bridge-local', interface: 'wlan1', disabled: 'no' }],
  ipAddresses: [
    { address: '10.5.50.1/24', interface: 'bridge-local' },
    { address: '192.168.1.1/24', interface: 'ether1' },
  ],
  dhcpServers: [{ name: 'dhcp1', interface: 'bridge-local', disabled: 'no' }],
  dhcpNetworks: [{ network: '10.5.50.0/24', gateway: '10.5.50.1' }],
  dns: { 'allow-remote-requests': 'yes', servers: '1.1.1.1' },
  hotspotServers: [{ name: 'hotspot1', interface: 'bridge-local', profile: 'hsprof1', disabled: 'no' }],
  profile,
};

function codes(result: { checks: Array<{ code: string }> }): string[] {
  return result.checks.map((c) => c.code);
}

describe('ip helpers', () => {
  it('parses CIDR and tests containment', () => {
    expect(parseCidr('10.5.50.1/24')).toEqual({ network: (10 << 24) + (5 << 16) + (50 << 8) + 0, prefix: 24 });
    expect(parseCidr('not-an-ip')).toBeNull();
    expect(ipInCidr('10.5.50.7', '10.5.50.0/24')).toBe(true);
    expect(ipInCidr('10.5.51.7', '10.5.50.0/24')).toBe(false);
  });
});

describe('evaluateNetworkPreconditions', () => {
  it('healthy router → every check PASS', () => {
    const result = evaluateNetworkPreconditions(healthyReads, { serverInterface: 'bridge-local' });
    expect(result.status).toBe('PASS');
    expect(result.checks).toHaveLength(6);
    expect(result.checks.every((c) => c.status === 'PASS')).toBe(true);
    expect(networkPreconditionStage(result).status).toBe('PASS');
  });

  it('hotspot-address NOT on the hotspot interface → FAIL with its own code', () => {
    const reads: NetworkPreconditionReads = {
      ...healthyReads,
      ipAddresses: [{ address: '192.168.88.1/24', interface: 'ether1' }],
      dhcpNetworks: [{ network: '192.168.88.0/24' }],
    };
    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('HOTSPOT_ADDRESS_NOT_LOCAL');
  });

  it('hotspot-address on a DIFFERENT interface than the server → FAIL', () => {
    const reads: NetworkPreconditionReads = {
      ...healthyReads,
      ipAddresses: [
        { address: '10.5.50.1/24', interface: 'ether2' },
        { address: '192.168.1.1/24', interface: 'ether1' },
      ],
    };
    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('HOTSPOT_ADDRESS_WRONG_INTERFACE');
  });

  it('DHCP server missing → FAIL with DHCP_MISSING', () => {
    const result = evaluateNetworkPreconditions({ ...healthyReads, dhcpServers: [] }, { serverInterface: 'bridge-local' });
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('DHCP_MISSING');
  });

  it('DHCP server present but disabled → FAIL with DHCP_DISABLED', () => {
    const result = evaluateNetworkPreconditions(
      { ...healthyReads, dhcpServers: [{ name: 'dhcp1', interface: 'bridge-local', disabled: 'yes' }] },
      { serverInterface: 'bridge-local' },
    );
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('DHCP_DISABLED');
  });

  it('DHCP on an unrelated network → NOT_TESTED with REQUIRES_USER_SELECTION', () => {
    const result = evaluateNetworkPreconditions(
      { ...healthyReads, dhcpServers: [{ name: 'dhcp1', interface: 'ether3', disabled: 'no' }] },
      { serverInterface: 'bridge-local' },
    );
    expect(result.status).toBe('NOT_TESTED');
    expect(codes(result)).toContain('REQUIRES_USER_SELECTION');
    expect(result.checks.find((c) => c.code === 'REQUIRES_USER_SELECTION')?.detail).toContain('REQUIRES_USER_SELECTION');
  });

  it('DNS not serving clients → FAIL with DNS_NOT_SERVING_CLIENTS', () => {
    const result = evaluateNetworkPreconditions(
      { ...healthyReads, dns: { 'allow-remote-requests': 'no' } },
      { serverInterface: 'bridge-local' },
    );
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('DNS_NOT_SERVING_CLIENTS');
  });

  it('no dns-name configured → NOT_TESTED (unknown, never a pass)', () => {
    const result = evaluateNetworkPreconditions(
      { ...healthyReads, profile: { ...profile, 'dns-name': '' } },
      { serverInterface: 'bridge-local' },
    );
    expect(result.status).toBe('NOT_TESTED');
    expect(codes(result)).toContain('DNS_NAME_NOT_SET');
  });

  it('operator-selected clientInterface that does not match → FAIL', () => {
    const result = evaluateNetworkPreconditions(healthyReads, {
      serverInterface: 'bridge-local',
      clientInterface: 'wlan9',
    });
    expect(result.status).toBe('FAIL');
    expect(codes(result)).toContain('CLIENT_INTERFACE_MISMATCH');
  });

  it('several possible client interfaces → REQUIRES_USER_SELECTION, never a silent pick', () => {
    // The Hotspot server sits on a bridge, but the only DHCP servers live on
    // two OTHER interfaces and no bridge port ties them to it: the evaluator
    // refuses to guess which network actually serves clients.
    const reads: NetworkPreconditionReads = {
      ...healthyReads,
      interfaces: [
        { name: 'bridge-local', type: 'bridge', disabled: 'no' },
        { name: 'wlan1', type: 'wlan', disabled: 'no' },
        { name: 'wlan2', type: 'wlan', disabled: 'no' },
      ],
      bridgePorts: [],
      dhcpServers: [
        { name: 'dhcp1', interface: 'wlan1', disabled: 'no' },
        { name: 'dhcp2', interface: 'wlan2', disabled: 'no' },
      ],
    };
    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    // Not a silent PASS: at least one check is explicitly unresolved.
    expect(result.status).not.toBe('PASS');
    expect(result.status).toBe('NOT_TESTED');
    expect(codes(result)).toContain('REQUIRES_USER_SELECTION');
    expect(result.checks.find((c) => c.code === 'REQUIRES_USER_SELECTION')?.detail).toContain(
      'REQUIRES_USER_SELECTION',
    );
  });

  it('missing hotspot server interface → FAIL with INTERFACE_MISSING', () => {
    const reads: NetworkPreconditionReads = {
      ...healthyReads,
      interfaces: [{ name: 'ether1', type: 'ether', disabled: 'no' }],
    };
    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    expect(codes(result)).toContain('INTERFACE_MISSING');
    expect(result.status).toBe('FAIL');
  });

  it('disabled hotspot server interface → FAIL with INTERFACE_DISABLED', () => {
    const reads: NetworkPreconditionReads = {
      ...healthyReads,
      interfaces: [{ name: 'bridge-local', type: 'bridge', disabled: 'yes' }],
    };
    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    expect(codes(result)).toContain('INTERFACE_DISABLED');
  });

  it('unknown server interface → NOT_TESTED with UNKNOWN (never a pass)', () => {
    const result = evaluateNetworkPreconditions(healthyReads, { serverInterface: null });
    expect(result.status).toBe('NOT_TESTED');
    expect(codes(result)).toContain('UNKNOWN_SERVER_INTERFACE');
    expect(result.checks[0].detail).toContain('UNKNOWN');
    // With the server interface unknown the address alignment is UNKNOWN too
    // — it must not be reported as a proven mismatch.
    expect(codes(result)).toContain('HOTSPOT_ADDRESS_ALIGNMENT_UNKNOWN');
    expect(codes(result)).not.toContain('HOTSPOT_ADDRESS_WRONG_INTERFACE');
  });

  it('every read failed (readFailed populated) → NOT_TESTED everywhere, never PASS and never a fake FAIL', () => {
    const empty: NetworkPreconditionReads = {
      ipAddresses: [],
      interfaces: [],
      bridgePorts: [],
      dhcpServers: [],
      dhcpNetworks: [],
      dns: null,
      hotspotServers: [],
      profile,
      readFailed: [
        'ip-address',
        'interface',
        'bridge-port',
        'dhcp-server',
        'dhcp-network',
        'dns',
      ],
    };
    const result = evaluateNetworkPreconditions(empty, { serverInterface: 'bridge-local' });
    expect(result.status).toBe('NOT_TESTED');
    // No slice may be claimed proven…
    expect(result.checks.some((c) => c.status === 'PASS')).toBe(false);
    // …and a failed DHCP read must not be misreported as DHCP_MISSING.
    expect(codes(result)).toContain('DHCP_READ_FAILED');
    expect(codes(result)).not.toContain('DHCP_MISSING');
    expect(codes(result)).toContain('INTERFACE_READ_FAILED');
    expect(codes(result)).toContain('ADDRESS_READ_FAILED');
    expect(codes(result)).toContain('DNS_READ_FAILED');
  });

  it('an empty DHCP list with SUCCESSFUL reads is a proven DHCP_MISSING (FAIL)', () => {
    // The reads worked (interfaces + addresses came back) but no DHCP server
    // exists: this IS a proven breakage, unlike the failed-read case above.
    const result = evaluateNetworkPreconditions(
      { ...healthyReads, dhcpServers: [], readFailed: [] },
      { serverInterface: 'bridge-local' },
    );
    expect(codes(result)).toContain('DHCP_MISSING');
    expect(result.status).toBe('FAIL');
  });

  it('the stage detail lists every check with its own status', () => {
    const result = evaluateNetworkPreconditions({ ...healthyReads, dhcpServers: [] }, { serverInterface: 'bridge-local' });
    const stage = networkPreconditionStage(result);
    expect(stage.status).toBe('FAIL');
    expect(stage.detail).toContain('DHCP_MISSING');
    expect(stage.detail).toContain('INTERFACE_OK');
  });
});

describe('readNetworkPreconditionReads', () => {
  it('collects all six reads and maps them onto the evaluation shape', async () => {
    const seen: string[][] = [];
    const executor = async (command: string[]) => {
      seen.push(command);
      if (command[0] === '/ip/dns/print') return [{ 'allow-remote-requests': 'yes' }];
      return [];
    };

    const { reads, errors } = await readNetworkPreconditionReads(executor, {
      hotspotServers: [],
      profile,
    });

    expect(errors).toHaveLength(0);
    expect(seen.map((c) => c[0])).toEqual([
      '/ip/address/print',
      '/interface/print',
      '/interface/bridge/port/print',
      '/ip/dhcp-server/print',
      '/ip/dhcp-server/network/print',
      '/ip/dns/print',
    ]);
    expect(reads.dns).toEqual({ 'allow-remote-requests': 'yes' });
    expect(reads.profile).toEqual(profile);
  });

  it('an individual read failure degrades to null + an error, never to a pass', async () => {
    const executor = async (command: string[]) => {
      if (command[0] === '/ip/dhcp-server/print') throw new Error('no such command');
      return [];
    };

    const { reads, errors } = await readNetworkPreconditionReads(executor, { hotspotServers: [], profile });
    expect(reads.dhcpServers).toEqual([]);
    expect(errors.join(' ')).toContain('no such command');
    // The failure is recorded so the evaluator can stay NOT_TESTED instead
    // of claiming the router proved "no DHCP exists".
    expect(reads.readFailed).toContain('dhcp-server');

    const result = evaluateNetworkPreconditions(reads, { serverInterface: 'bridge-local' });
    // The failed slice cannot produce a PASS for DHCP…
    const dhcpCheck = result.checks.find((c) => c.label === 'خادم DHCP');
    expect(dhcpCheck?.status).toBe('NOT_TESTED');
    expect(dhcpCheck?.code).toBe('DHCP_READ_FAILED');
    expect(result.status).not.toBe('PASS');
  });

  it('never issues a write command (read-only contract)', async () => {
    const seen: string[] = [];
    await readNetworkPreconditionReads(
      async (command) => {
        seen.push(command.join(' '));
        return [];
      },
      { hotspotServers: [], profile },
    );
    expect(seen.every((c) => c.endsWith('/print'))).toBe(true);
  });
});
