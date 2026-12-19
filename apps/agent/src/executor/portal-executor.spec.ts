import { CommandExecutor } from './command-executor';
import { MockRouterWorker } from '../router/mock-router-worker';
import { AgentCommandType, CommandItem } from '../types';

describe('Hotspot Portal Command Executor (Task 5.1)', () => {
  let worker: MockRouterWorker;
  let executor: CommandExecutor;

  beforeEach(() => {
    worker = new MockRouterWorker();
    executor = new CommandExecutor(worker);
  });

  it('should successfully publish captive portal files to router', async () => {
    const command: CommandItem = {
      id: 'cmd-portal-1',
      operationId: 'op-portal-publish-1',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: 'hotspot-sudafi',
        files: [
          { name: 'login.html', content: '<html><body><h1>$(error)</h1><form action="$(link-login-only)"></form></body></html>' },
          { name: 'status.html', content: '<html><body>Status: $(username)</body></html>' },
          { name: 'style.css', content: 'body { background: #0f172a; }' },
        ],
        applyToProfile: 'hsprof1',
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };

    const res = await executor.execute(command);

    expect(res.status).toBe('COMPLETED');
    expect(res.operationId).toBe('op-portal-publish-1');
    expect(res.result).toBeDefined();
    expect(res.result!.published).toBe(true);
    expect(res.result!.directory).toBe('hotspot-sudafi');
    expect(res.result!.filesWritten).toEqual(['login.html', 'status.html', 'style.css']);
    expect(res.result!.profileUpdated).toBe('hsprof1');

    // Verify stored in mock worker
    expect(res.result!.stagingDirectory).toBe('hotspot-sudafi-staging');
    expect(worker.hasHotspotFile('hotspot-sudafi-staging/login.html')).toBe(true);
    expect(worker.getHotspotFile('hotspot-sudafi-staging/login.html')).toContain('$(link-login-only)');
    expect(worker.getHotspotFile('hotspot-sudafi-staging/style.css')).toBe('body { background: #0f172a; }');
  });

  it('should fail when files payload is missing or empty', async () => {
    const command: CommandItem = {
      id: 'cmd-portal-2',
      operationId: 'op-portal-publish-2',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: 'hotspot',
        files: [],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };

    const res = await executor.execute(command);

    expect(res.status).toBe('FAILED');
    expect(res.errorMessage).toContain('files');
  });

  it('should fail safely when directory name attempts traversal attack', async () => {
    const command: CommandItem = {
      id: 'cmd-portal-3',
      operationId: 'op-portal-publish-3',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: '../etc/hotspot',
        files: [{ name: 'login.html', content: 'test' }],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };

    const res = await executor.execute(command);

    expect(res.status).toBe('FAILED');
    expect(res.errorMessage).toContain('Invalid directory name');
  });

  it('should forward overwriteConfirmed so re-publishing existing staging files succeeds only with consent', async () => {
    const basePayload = {
      directoryName: 'hotspot-repub',
      files: [{ name: 'login.html', content: '<html><body><input name="username"></body></html>' }],
      applyToProfile: 'hsprof1',
    };
    const makeCommand = (overwriteConfirmed: boolean, id: string): CommandItem => ({
      id,
      operationId: `op-${id}`,
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: { ...basePayload, overwriteConfirmed },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    });

    // First publish: staging is empty -> succeeds regardless of the flag
    const first = await executor.execute(makeCommand(false, 'cmd-repub-1'));
    expect(first.status).toBe('COMPLETED');

    // Second publish without explicit consent -> worker refuses to overwrite
    const second = await executor.execute(makeCommand(false, 'cmd-repub-2'));
    expect(second.status).toBe('FAILED');
    expect(second.errorMessage).toContain('Overwrite confirmation required');

    // Third publish WITH overwriteConfirmed forwarded through the executor -> succeeds
    const third = await executor.execute(makeCommand(true, 'cmd-repub-3'));
    expect(third.status).toBe('COMPLETED');
    expect(third.result!.published).toBe(true);
    expect(third.result!.profileSwitchVerified).toBe(true);
  });

  it('should reject text files above the central size budget before touching the router', async () => {
    const command: CommandItem = {
      id: 'cmd-portal-budget',
      operationId: 'op-portal-budget',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: 'hotspot',
        files: [
          { name: 'login.html', content: '<html><body><input name="username"></body></html>' },
          { name: 'big.css', content: `/* ${'x'.repeat(5000)} */` },
        ],
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    };

    const res = await executor.execute(command);

    expect(res.status).toBe('FAILED');
    expect(res.errorMessage).toContain('exceeding the 4096-byte portal file budget');
  });

  it('forwards htmlDirectoryApproval + publishContext so the approval binding reaches the worker', async () => {
    const approval = {
      routerIdentity: '192.168.88.1',
      tenantId: 'tenant-1',
      deviceId: 'device-1',
      serverId: '*s1',
      serverName: 'hs-sudafi',
      profileName: 'hsprof1',
      profileId: '*1',
      currentHtmlDirectory: 'hotspot',
      desiredHtmlDirectory: 'hotspot-staging',
    };
    const publishContext = {
      routerIdentity: '192.168.88.1',
      tenantId: 'tenant-1',
      deviceId: 'device-1',
    };
    const spy = jest.spyOn(worker, 'publishHotspotPortal');

    const res = await executor.execute({
      id: 'cmd-binding-1',
      operationId: 'op-binding-1',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: '<html><body><input name="username"></body></html>' }],
        applyToProfile: 'hsprof1',
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: approval,
        publishContext,
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    });

    expect(res.status).toBe('COMPLETED');
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: approval,
        publishContext,
      }),
    );
    spy.mockRestore();
  });

  it('attaches the structured reconciliation plan to the FAILED result (authoritative binding for re-approval)', async () => {
    const plan = {
      action: 'REQUIRE_USER_SELECTION',
      reason: 'APPROVAL_BINDING_MISMATCH',
      approvalBindingMismatch: 'serverId',
      approvalBinding: {
        routerIdentity: '192.168.88.1',
        tenantId: 'tenant-1',
        deviceId: 'device-1',
        serverId: '*s1',
        serverName: 'hs-sudafi',
        profileName: 'hsprof1',
        profileId: '*1',
        currentHtmlDirectory: 'hotspot',
        desiredHtmlDirectory: 'hotspot-staging',
      },
      candidates: [],
      updates: [],
    };
    const stopError: any = new Error(
      '[hotspot-reconciliation:TARGET_SELECTION_REQUIRED] approval binding drifted',
    );
    stopError.reconciliationPlan = plan;
    const spy = jest.spyOn(worker, 'publishHotspotPortal').mockRejectedValue(stopError);

    const res = await executor.execute({
      id: 'cmd-binding-2',
      operationId: 'op-binding-2',
      type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
      payload: {
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: '<html><body><input name="username"></body></html>' }],
        applyToProfile: 'hsprof1',
        htmlDirectoryConfirmed: true,
      },
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      attempts: 0,
    });

    expect(res.status).toBe('FAILED');
    expect(res.errorMessage).toContain('TARGET_SELECTION_REQUIRED');
    // The structured plan rides on the FAILED result so the admin UI can
    // re-request approval against the CURRENT binding, not message text.
    expect(res.result).toEqual({ reconciliationPlan: plan });
    spy.mockRestore();
  });
});
