import { AgentDaemon } from './agent-daemon';
import { CredentialVault } from '../security/credential-vault';
import { ApiClient, AgentRevokedError } from '../transport/api-client';
import { MockRouterWorker } from '../router/mock-router-worker';
import { CommandExecutor } from '../executor/command-executor';
import { AgentCommandType, CommandItem, StoredCredentials } from '../types';

describe('AgentDaemon Integration Tests', () => {
  let vault: jest.Mocked<CredentialVault>;
  let apiClient: jest.Mocked<ApiClient>;
  let routerWorker: MockRouterWorker;
  let commandExecutor: CommandExecutor;
  let daemon: AgentDaemon;

  const mockCreds: StoredCredentials = {
    agentId: 'agent-uuid-1',
    deviceId: 'device-uuid-1',
    tenantId: 'tenant-uuid-1',
    token: 'token-64-hex',
    pairedAt: new Date().toISOString(),
    serverUrl: 'http://localhost:3000/api/v1',
    router: { host: '192.168.88.1', port: 8728, username: 'admin' },
  };

  beforeEach(() => {
    vault = {
      load: jest.fn().mockResolvedValue(mockCreds),
      save: jest.fn().mockResolvedValue(undefined),
      clear: jest.fn().mockResolvedValue(undefined),
      isPaired: jest.fn().mockResolvedValue(true),
      getFilePath: jest.fn().mockReturnValue('/mock/path'),
    } as any;

    apiClient = {
      pair: jest.fn().mockResolvedValue({
        agentId: 'new-agent-id',
        deviceId: 'new-device-id',
        tenantId: 'new-tenant-id',
        token: 'new-token',
      }),
      sendHeartbeat: jest.fn().mockResolvedValue({
        serverTime: new Date().toISOString(),
        status: 'ACK',
        pendingCommands: [],
      }),
      submitCommandResult: jest.fn().mockResolvedValue({ success: true, message: 'Result recorded' }),
      sendTelemetry: jest.fn().mockResolvedValue(undefined),
    } as any;

    routerWorker = new MockRouterWorker();
    commandExecutor = new CommandExecutor(routerWorker);

    daemon = new AgentDaemon(
      {
        serverUrl: 'http://localhost:3000/api/v1',
        agentName: 'Test-PC',
        heartbeatIntervalMs: 5000,
        mockRouter: true,
      },
      vault,
      apiClient,
      routerWorker,
      commandExecutor,
      '0.1.0',
    );
  });

  afterEach(async () => {
    await daemon.stop();
  });

  it('should pair successfully and save encrypted credentials', async () => {
    const creds = await daemon.pair('654321', 'Custom-POS');

    expect(apiClient.pair).toHaveBeenCalledWith('654321', 'Custom-POS', '0.1.0');
    expect(vault.save).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'new-agent-id',
        deviceId: 'new-device-id',
        token: 'new-token',
      }),
    );
    expect(creds.agentId).toBe('new-agent-id');
  });

  it('should transition to UNPAIRED if no credentials exist in vault', async () => {
    vault.load.mockResolvedValueOnce(null);

    await daemon.start();
    expect(daemon.getState()).toBe('UNPAIRED');
  });

  it('should start, verify router connectivity, and transition to ONLINE', async () => {
    await daemon.start();

    expect(daemon.getState()).toBe('ONLINE');
    expect(daemon.isRouterOnline()).toBe(true);
    expect(apiClient.sendHeartbeat).toHaveBeenCalledWith('token-64-hex', expect.any(Object), '0.1.0');
  });

  // ---------------------------------------------------------------------------
  // Tri-state policy proof (Agent scope): the router `ping()` is a DIAGNOSTIC
  // liveness flag only. It must never gate command execution, never influence
  // any provisioning success / VERIFIED_READY / internetReachable decision
  // (those live in the API's shared gate, which the agent does not import),
  // and it must never be conflated with gateway or internet reachability.
  // ---------------------------------------------------------------------------
  it('router ping() failure is diagnostic-only: daemon still starts ONLINE, still executes commands, and exposes no internet/verification state', async () => {
    jest.spyOn(routerWorker, 'ping').mockResolvedValue(false);

    const pendingCmd: CommandItem = {
      id: 'cmd-ping-false',
      operationId: 'op-ping-false',
      type: AgentCommandType.HOTSPOT_BATCH_ADD,
      payload: {
        users: [{ name: 'ping_false_user', password: '123' }],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };
    apiClient.sendHeartbeat.mockResolvedValueOnce({
      serverTime: new Date().toISOString(),
      status: 'ACK',
      pendingCommands: [pendingCmd],
    });

    await daemon.start();

    // 1) An unreachable router is NOT a fatal condition: the daemon comes up
    //    and reports ONLINE (backend connectivity), regardless of ping().
    expect(daemon.getState()).toBe('ONLINE');

    // 2) ping() only sets the diagnostic liveness flag — never "verified".
    expect(daemon.isRouterOnline()).toBe(false);

    // 3) Command execution is NEVER gated on the ping result: the queued
    //    command ran on the router and its result was submitted.
    expect(routerWorker.hasUser('ping_false_user')).toBe(true);
    expect(apiClient.submitCommandResult).toHaveBeenCalledWith(
      'token-64-hex',
      'cmd-ping-false',
      expect.objectContaining({
        operationId: 'op-ping-false',
        status: 'COMPLETED',
      }),
    );

    // 4) The status payload carries ONLY liveness/reporting fields — no
    //    internet, gateway or verification decision can ever come from here.
    const status = daemon.getStatus() as Record<string, unknown>;
    expect(status).toEqual(
      expect.objectContaining({ state: 'ONLINE', routerOnline: false }),
    );
    for (const key of [
      'internetReachable',
      'gatewayReachable',
      'VERIFIED_READY',
      'overallStatus',
      'pingStatus',
      'wanConfigured',
    ]) {
      expect(Object.keys(status)).not.toContain(key);
    }
  });

  it('agent command whitelist contains no provisioning/internet command — readiness decisions can never be ordered through the agent', () => {
    const types = Object.values(AgentCommandType).map(String);
    // Provisioning verification (tri-state gate: GATEWAY_REACHABLE /
    // INTERNET_REACHABLE / WAN_CONFIGURED → VERIFIED_READY) is decided by the
    // API only. The agent executes operational commands (hotspot/pppoe/health)
    // and must never receive a provisioning or internet-related command type.
    expect(types.filter((t) => /provision|internet|verified/i.test(t))).toEqual([]);
  });

  it('should receive pending command from heartbeat, execute it, and submit result', async () => {
    const pendingCmd: CommandItem = {
      id: 'cmd-batch-1',
      operationId: 'op-batch-1',
      type: AgentCommandType.HOTSPOT_BATCH_ADD,
      payload: {
        users: [{ name: 'card_user_01', password: '123' }],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };

    apiClient.sendHeartbeat.mockResolvedValueOnce({
      serverTime: new Date().toISOString(),
      status: 'ACK',
      pendingCommands: [pendingCmd],
    });

    await daemon.start();

    // Verify command was executed on router
    expect(routerWorker.hasUser('card_user_01')).toBe(true);

    // Verify result was reported to backend
    expect(apiClient.submitCommandResult).toHaveBeenCalledWith(
      'token-64-hex',
      'cmd-batch-1',
      expect.objectContaining({
        operationId: 'op-batch-1',
        status: 'COMPLETED',
        result: expect.objectContaining({
          createdCount: 1,
        }),
      }),
    );
  });

  it('should transition to RECONNECTING on backend network drop and return to ONLINE when restored', async () => {
    await daemon.start();
    expect(daemon.getState()).toBe('ONLINE');

    // Simulate backend network outage (Render sleep or internet drop)
    apiClient.sendHeartbeat.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await daemon.tickHeartbeat(mockCreds);
    expect(daemon.getState()).toBe('RECONNECTING');

    // Restore backend connection
    apiClient.sendHeartbeat.mockResolvedValueOnce({
      serverTime: new Date().toISOString(),
      status: 'ACK',
      pendingCommands: [],
    });
    await daemon.tickHeartbeat(mockCreds);
    expect(daemon.getState()).toBe('ONLINE');
  });

  it('should stop cleanly and transition to REVOKED when server returns revocation error', async () => {
    await daemon.start();
    expect(daemon.getState()).toBe('ONLINE');

    // Simulate admin revoked the token
    apiClient.sendHeartbeat.mockRejectedValueOnce(new AgentRevokedError('Token revoked'));
    await daemon.tickHeartbeat(mockCreds);

    expect(daemon.getState()).toBe('REVOKED');
  });

  it('should handle duplicate command execution safely via reconciliation (Lost Ack recovery)', async () => {
    const cmd: CommandItem = {
      id: 'cmd-lost-ack',
      operationId: 'op-lost-ack',
      type: AgentCommandType.HOTSPOT_BATCH_ADD,
      payload: {
        users: [{ name: 'existing_user', password: '123' }],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 1,
    };

    // User was already created on router in prior attempt
    await routerWorker.batchAddHotspotUsers([{ name: 'existing_user', password: '123' }]);

    apiClient.sendHeartbeat.mockResolvedValueOnce({
      serverTime: new Date().toISOString(),
      status: 'ACK',
      pendingCommands: [cmd],
    });

    await daemon.start();

    // Reconciled without error: alreadyExistingCount = 1
    expect(apiClient.submitCommandResult).toHaveBeenCalledWith(
      'token-64-hex',
      'cmd-lost-ack',
      expect.objectContaining({
        operationId: 'op-lost-ack',
        status: 'COMPLETED',
        result: expect.objectContaining({
          alreadyExistingCount: 1,
          createdCount: 0,
        }),
      }),
    );
  });

  describe('Agent CPU telemetry: sampling & flushing (latest-sample path)', () => {
    // Distinct cpuLoad per tick so assertions prove values come from routerWorker.getHealth()
    const mockSequentialHealth = async (): Promise<void> => {
      const baseHealth = await routerWorker.getHealth();
      let nextCpu = 0;
      jest.spyOn(routerWorker, 'getHealth').mockImplementation(() => {
        nextCpu += 10;
        return Promise.resolve({ ...baseHealth, cpuLoad: nextCpu });
      });
    };

    it('appends exactly one sample per sampleTelemetryTick with monotonic seq, then one flush sends ONE ordered batch (buffer cleared on success)', async () => {
      await mockSequentialHealth();

      await daemon.sampleTelemetryTick();
      await daemon.sampleTelemetryTick();
      await daemon.sampleTelemetryTick();

      await daemon.flushTelemetryTick(mockCreds);

      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(1);
      const batch = apiClient.sendTelemetry.mock.calls[0][1];
      expect(batch).toHaveLength(3);
      expect(batch.map((s: any) => s.seq)).toEqual([1, 2, 3]);
      expect(batch.map((s: any) => s.cpuLoad)).toEqual([10, 20, 30]);

      // Buffer cleared after a successful flush: a second flush sends nothing
      await daemon.flushTelemetryTick(mockCreds);
      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(1);
    });

    it('flush failure preserves samples: retry re-sends the SAME samples including the newest (no sample lost)', async () => {
      await mockSequentialHealth();

      await daemon.sampleTelemetryTick(); // seq 1, cpuLoad 10
      await daemon.sampleTelemetryTick(); // seq 2, cpuLoad 20
      await daemon.sampleTelemetryTick(); // seq 3, cpuLoad 30 (newest)

      apiClient.sendTelemetry.mockRejectedValueOnce(new Error('ECONNREFUSED (transient)'));
      await daemon.flushTelemetryTick(mockCreds);
      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(1);

      // Retry flush succeeds and re-sends the same samples, newest included
      await daemon.flushTelemetryTick(mockCreds);
      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(2);
      const retryBatch = apiClient.sendTelemetry.mock.calls[1][1];
      expect(retryBatch.map((s: any) => s.seq)).toEqual([1, 2, 3]);
      expect(retryBatch[retryBatch.length - 1].cpuLoad).toBe(30);

      // Nothing left after the successful retry
      await daemon.flushTelemetryTick(mockCreds);
      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(2);
    });

    it('samples arriving DURING an in-flight flush are not lost and go out in the next batch', async () => {
      await mockSequentialHealth();

      await daemon.sampleTelemetryTick(); // seq 1 buffered

      let resolveSend!: () => void;
      apiClient.sendTelemetry.mockReturnValueOnce(
        new Promise<void>((res) => {
          resolveSend = res;
        }),
      );

      // Start flush without awaiting: buffer is spliced synchronously, send is in-flight
      const flushPromise = daemon.flushTelemetryTick(mockCreds);
      await daemon.sampleTelemetryTick(); // seq 2 taken while flush is in-flight
      resolveSend();
      await flushPromise;

      // Next flush delivers the sample taken during the in-flight flush
      await daemon.flushTelemetryTick(mockCreds);

      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(2);
      expect(apiClient.sendTelemetry.mock.calls[0][1].map((s: any) => s.seq)).toEqual([1]);
      const nextBatch = apiClient.sendTelemetry.mock.calls[1][1];
      expect(nextBatch.map((s: any) => s.seq)).toEqual([2]);
      expect(nextBatch[0].cpuLoad).toBe(20);
    });

    it('does not sample in parallel: concurrent sampleTelemetryTick calls yield exactly ONE sample (skip-if-busy)', async () => {
      const baseHealth = await routerWorker.getHealth();
      let resolveHealth!: (h: typeof baseHealth) => void;
      jest
        .spyOn(routerWorker, 'getHealth')
        .mockReturnValue(new Promise((res) => (resolveHealth = res)));

      const tick1 = daemon.sampleTelemetryTick();
      const tick2 = daemon.sampleTelemetryTick(); // must skip: sampler already busy
      resolveHealth({ ...baseHealth, cpuLoad: 55 });
      await Promise.all([tick1, tick2]);

      await daemon.flushTelemetryTick(mockCreds);

      expect(routerWorker.getHealth).toHaveBeenCalledTimes(1);
      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(1);
      const batch = apiClient.sendTelemetry.mock.calls[0][1];
      expect(batch).toHaveLength(1);
      expect(batch[0].seq).toBe(1);
      expect(batch[0].cpuLoad).toBe(55);
    });

    it('still delivers buffered samples while RECONNECTING after a failed heartbeat (buffer not dropped)', async () => {
      await daemon.start();
      expect(daemon.getState()).toBe('ONLINE');

      // Simulate backend network drop → state RECONNECTING
      apiClient.sendHeartbeat.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await daemon.tickHeartbeat(mockCreds);
      expect(daemon.getState()).toBe('RECONNECTING');

      await daemon.sampleTelemetryTick();
      await daemon.flushTelemetryTick(mockCreds);

      // The buffered sample is flushed even though the daemon is RECONNECTING
      expect(apiClient.sendTelemetry).toHaveBeenCalled();
      const firstBatch = apiClient.sendTelemetry.mock.calls[0][1];
      expect(firstBatch.length).toBeGreaterThanOrEqual(1);
      expect(firstBatch[0].seq).toBe(1);
    });

    it('caps the buffer at 30 samples and flushes the 30 MOST RECENT (newest sample preserved)', async () => {
      await mockSequentialHealth();

      for (let i = 0; i < 35; i++) {
        await daemon.sampleTelemetryTick();
      }

      await daemon.flushTelemetryTick(mockCreds);

      expect(apiClient.sendTelemetry).toHaveBeenCalledTimes(1);
      const batch = apiClient.sendTelemetry.mock.calls[0][1];
      expect(batch).toHaveLength(30);
      expect(batch[0].seq).toBe(6);
      expect(batch[batch.length - 1].seq).toBe(35);
      expect(batch[batch.length - 1].cpuLoad).toBe(350); // newest survives the cap
    });
  });
});
