import { RouterOsWorker } from './routeros-worker';
import { isPortalFullyOperational } from '@mikrotik-saas/shared-types';

/**
 * Stateful fake RouterOS command layer for publishHotspotPortal.
 * Simulates the file system (existence + byte sizes), hotspot profiles
 * (with real html-directory persistence) and the active hotspot server,
 * so the unified publish path can be verified without real hardware.
 */
interface FakeRouterState {
  files: Map<string, number>; // path -> byte size
  profiles: Array<{ id: string; name: string; htmlDirectory: string; htmlDirectoryOverride?: string }>;
  activeServerProfile?: string;
  /** When false, /ip/hotspot/profile/set returns !done but does NOT persist. */
  persistSet: boolean;
  /** When true, uploads store fewer bytes than sent (simulates truncation). */
  truncateWrites: boolean;
  /** When true, uploads store MORE bytes than sent (simulates size mismatch upward). */
  inflateWrites: boolean;
  /** When true, /file/add silently drops staging writes (file never lands). */
  dropStagingWrites: boolean;
  /** Paths for which RouterOS omits the `size` attribute entirely. */
  omitSizeFor: Set<string>;
  /** profile/set returns !trap when the html-directory value equals this. */
  failSetForDir?: string;
  /** The restore (2nd+) profile/set command returns !trap. */
  failRestoreSet?: boolean;
  /** html-directory returned by the read-after-write verification print only. */
  verifyReadBackValue?: string;
  /** The read print after a restore returns !trap (restore read fails). */
  failRollbackRead?: boolean;
  /** html-directory returned by the read print after a restore (mismatch case). */
  rollbackReadBackValue?: string;
  /** Create a file under this directory during upload (concurrent change). */
  spawnOverrideDirOnUpload?: string;
  /**
   * Returned as `contents` on `?name=` file reads — drives the content
   * read-back verification stage (byte size alone is never enough).
   */
  contentsValue?: string;
  /** When true the only Hotspot server present is DISABLED. */
  serverDisabled?: boolean;
  /** Extra enabled servers (ambiguity scenarios). */
  extraServers?: Array<{ name?: string; interface?: string; profile: string }>;
  /** Extra profiles visible to /ip/hotspot/profile/print. */
  extraProfiles?: Array<{ id: string; name: string; htmlDirectory?: string }>;
  /** Make /ip/hotspot/profile/print fail (read failure is never swallowed). */
  failProfileRead?: boolean;
  /** Make /ip/hotspot/print fail (read failure is never swallowed). */
  failServerRead?: boolean;
  /**
   * RouterOS `comment` on every profile row. `null` simulates a LEGACY
   * resource created outside the app — ownership is then UNKNOWN and the
   * publish must require explicit approval instead of touching it silently.
   */
  profileComment?: string | null;
}

/**
 * A resolution failure must never mutate the router. Read-only discovery
 * commands (file print, hotspot profile print, hotspot server print) are
 * expected and harmless.
 */
const expectNoWrites = (commands: string[][]) => {
  expect(commands.some((c) => c[0] === '/file/add')).toBe(false);
  expect(commands.some((c) => c[0] === '/file/set')).toBe(false);
  expect(commands.some((c) => c[0] === '/ip/hotspot/profile/add')).toBe(false);
  expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
  expect(commands.some((c) => c[0] === '/ip/hotspot/server/add')).toBe(false);
};

const makeState = (overrides: Partial<FakeRouterState> = {}): FakeRouterState => ({
  files: new Map(),
  profiles: [{ id: '*1', name: 'hsprof1', htmlDirectory: 'hotspot' }],
  // Default: an ENABLED Hotspot server bound to the profile under test —
  // the unified resolver refuses to publish without that binding.
  activeServerProfile: 'hsprof1',
  persistSet: true,
  truncateWrites: false,
  inflateWrites: false,
  dropStagingWrites: false,
  omitSizeFor: new Set<string>(),
  ...overrides,
});

const makeWorker = (state: FakeRouterState) => {
  const worker = new RouterOsWorker({
    host: '192.168.88.1',
    port: 8728,
    username: 'admin',
    password: 'secret',
  });
  // Never touch the network from unit tests: the default probe would issue a
  // real HTTP request to the configured host.
  worker.pageProbe = {
    probe: async () => ({
      status: 'NOT_TESTED',
      url: 'http://stub/login.html',
      detail: 'Stubbed probe — no network access in unit tests.',
      vantage: 'agent' as const,
      evidence: {
        pageServedOverHttp: {
          status: 'NOT_TESTED' as const,
          detail: 'Stubbed probe — no network access in unit tests.',
        },
        captiveRedirect: {
          status: 'NOT_TESTED' as const,
          detail: 'Stubbed probe — لم يُجرَ اختبار الاعتراض في الاختبارات.',
        },
        loginPageRendered: {
          status: 'NOT_TESTED' as const,
          detail: 'Stubbed probe — لم يُجرَ اختبار عرض نموذج الدخول في الاختبارات.',
        },
      },
    }),
  };

  const commands: string[][] = [];
  const idByName = new Map<string, string>();
  let seq = 0;
  const idFor = (name: string): string => {
    if (!idByName.has(name)) {
      seq += 1;
      idByName.set(name, `*f${seq}`);
    }
    return idByName.get(name)!;
  };

  // Runtime bookkeeping for read-back sequencing (verify print vs the
  // read print that follows a restore attempt).
  let setCount = 0;
  let verifyPrintConsumed = false;
  let rollbackPrintConsumed = false;

  const sizeAttr = (name: string, size: number): Record<string, string> =>
    state.omitSizeFor.has(name) ? {} : { size: String(size) };

  const profileRows = (dirOverride: (p: (typeof state.profiles)[number]) => string | undefined) =>
    state.profiles.map((p) => ({
      type: '!re',
      attributes: {
        '.id': p.id,
        name: p.name,
        'html-directory': dirOverride(p) ?? p.htmlDirectory,
        'html-directory-override': p.htmlDirectoryOverride ?? '',
        // The default mock router represents a device THIS app provisioned, so
        // its profiles carry our ownership marker (see hotspot-ownership).
        // `profileComment: null` simulates a legacy, unmarked resource whose
        // ownership is UNKNOWN.
        ...(state.profileComment === null
          ? {}
          : { comment: state.profileComment ?? 'SudaFi-Profile' }),
      },
    }));

  (worker as any).executeCommand = jest.fn(async (words: (string | Buffer)[]) => {
    const args = words
      .slice(1)
      .map((w) => (Buffer.isBuffer(w) ? '<buffer>' : String(w)));
    commands.push([String(words[0]), ...args]);
    const cmd = String(words[0]);

    if (cmd === '/file/print') {
      const nameArg = args.find((a) => a.startsWith('?name='));
      if (nameArg) {
        const name = nameArg.slice('?name='.length);
        if (state.files.has(name)) {
          return [
            {
              type: '!re',
              attributes: {
                '.id': idFor(name),
                name,
                ...sizeAttr(name, state.files.get(name)!),
                ...(state.contentsValue !== undefined ? { contents: state.contentsValue } : {}),
              },
            },
          ];
        }
        return [];
      }
      const out: any[] = [];
      for (const [name, size] of state.files) {
        out.push({
          type: '!re',
          attributes: { '.id': idFor(name), name, ...sizeAttr(name, size) },
        });
      }
      return out;
    }

    if (cmd === '/file/add' || cmd === '/file/set') {
      const nameArg = args.find((a) => a.startsWith('=name='));
      const idArg = args.find((a) => a.startsWith('=.id='));
      const contentsStr = words.find(
        (w) => !Buffer.isBuffer(w) && String(w).startsWith('=contents='),
      ) as string | undefined;
      const contentsBuf = words.find((w) => Buffer.isBuffer(w)) as Buffer | undefined;

      let byteLen = 0;
      if (contentsBuf) {
        byteLen = contentsBuf.length - '=contents='.length;
      } else if (contentsStr) {
        byteLen = Buffer.byteLength(contentsStr.slice('=contents='.length), 'utf8');
      }
      if (state.truncateWrites) byteLen = Math.max(0, byteLen - 20);
      if (state.inflateWrites) byteLen = byteLen + 20;

      let name: string | undefined;
      if (nameArg) {
        name = nameArg.slice('=name='.length);
      } else if (idArg) {
        const id = idArg.slice('=.id='.length);
        name = Array.from(idByName.entries()).find(([, v]) => v === id)?.[0];
      }
      if (name) {
        const isStagingWrite = name.includes('-staging/');
        if (!(state.dropStagingWrites && isStagingWrite)) {
          idFor(name);
          state.files.set(name, byteLen);
          // Concurrent change: a file appears under the override directory
          // while the upload runs (the pre-upload gate could not see it).
          const spawnDir = state.spawnOverrideDirOnUpload;
          if (spawnDir && cmd === '/file/add' && !state.files.has(`${spawnDir}/index.html`)) {
            idFor(`${spawnDir}/index.html`);
            state.files.set(`${spawnDir}/index.html`, 10);
          }
        }
      }
      return [{ type: '!done' }];
    }

    if (cmd === '/ip/hotspot/profile/print') {
      if (state.failProfileRead) throw new Error('profile list read failed');
      // Read print AFTER a restore attempt (2nd profile/set).
      if (setCount >= 2 && !rollbackPrintConsumed) {
        rollbackPrintConsumed = true;
        if (state.failRollbackRead) {
          throw new Error('profile read failed after restore');
        }
        const rbValue = state.rollbackReadBackValue;
        return profileRows(() => rbValue);
      }
      // Read-after-write verification print (after the 1st profile/set).
      if (setCount >= 1 && !verifyPrintConsumed) {
        verifyPrintConsumed = true;
        const verifyValue = state.verifyReadBackValue;
        return profileRows(() => verifyValue);
      }
      return [
        ...profileRows(() => undefined),
        ...(state.extraProfiles ?? []).map((p) => ({
          type: '!re',
          attributes: {
            '.id': p.id,
            name: p.name,
            'html-directory': p.htmlDirectory ?? 'hotspot',
            'html-directory-override': '',
            ...(state.profileComment === null
              ? {}
              : { comment: state.profileComment ?? 'SudaFi-Profile' }),
          },
        })),
      ];
    }

    if (cmd === '/ip/hotspot/profile/set') {
      setCount += 1;
      const idArg = args.find((a) => a.startsWith('=.id='));
      const dirArg = args.find((a) => a.startsWith('=html-directory='));
      const dirValue = dirArg ? dirArg.slice('=html-directory='.length) : undefined;
      if (state.failSetForDir !== undefined && dirValue === state.failSetForDir) {
        return [{ type: '!trap', attributes: { message: `cannot set html-directory to ${dirValue}` } }];
      }
      if (state.failRestoreSet && setCount >= 2) {
        return [{ type: '!trap', attributes: { message: 'restore command rejected' } }];
      }
      if (state.persistSet && idArg && dirValue !== undefined) {
        const id = idArg.slice('=.id='.length);
        const prof = state.profiles.find((p) => p.id === id);
        if (prof) prof.htmlDirectory = dirValue;
      }
      return [{ type: '!done' }];
    }

    if (cmd === '/ip/hotspot/print') {
      if (state.failServerRead) throw new Error('hotspot server list read failed');
      if (state.serverDisabled) {
        return [
          {
            type: '!re',
            attributes: {
              '.id': '*s1',
              name: 'hs-sudafi',
              interface: 'bridge-local',
              profile: state.activeServerProfile ?? state.profiles[0]?.name ?? 'hsprof1',
              disabled: 'yes',
            },
          },
        ];
      }
      if (!state.activeServerProfile) return [];
      const servers = [
        {
          type: '!re',
          attributes: {
            '.id': '*s1',
            name: 'hs-sudafi',
            interface: 'bridge-local',
            profile: state.activeServerProfile,
          },
        },
      ];
      const extras = (state.extraServers ?? []).map((s, i) => ({
        type: '!re',
        attributes: {
          '.id': `*x${i + 1}`,
          name: s.name ?? `extra-${i + 1}`,
          interface: s.interface ?? `ether-x${i + 1}`,
          profile: s.profile,
        },
      }));
      return [...servers, ...extras];
    }

    return [{ type: '!done' }];
  });

  return { worker, commands };
};

const loginHtml = '<html><body><form name="login"><input name="username"></form></body></html>';

describe('RouterOsWorker.publishHotspotPortal (unified publish path)', () => {
  it('rejects text files above the central budget before sending any router command', async () => {
    const state = makeState();
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [
          { name: 'login.html', content: '<html></html>' },
          { name: 'big.css', content: `/* ${'x'.repeat(5000)} */` },
        ],
      }),
    ).rejects.toThrow('exceeding the 4096-byte portal file budget');

    expect(commands).toHaveLength(0);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('publishes, verifies byte sizes, switches the profile and confirms via read-back', async () => {
    const state = makeState();
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [
        { name: 'login.html', content: loginHtml },
        { name: 'style.css', content: 'body{margin:0}' },
      ],
      applyToProfile: 'hsprof1',
    });

    expect(result.published).toBe(true);
    expect(result.filesWritten).toEqual(['login.html', 'style.css']);
    expect(result.filesVerified).toEqual(['login.html', 'style.css']);
    expect(result.profileUpdated).toBe('hsprof1');
    expect(result.profileResolution).toBe('requested');
    expect(result.profileSwitchVerified).toBe(true);
    expect(result.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
    expect(result.loginHtmlExpectedBytes).toBe(Buffer.byteLength(loginHtml, 'utf8'));
    expect(result.loginHtmlVerifiedBytes).toBe(Buffer.byteLength(loginHtml, 'utf8'));
    // Router state actually reflects the switch
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');
    expect(state.files.get('hotspot-staging/login.html')).toBe(Buffer.byteLength(loginHtml, 'utf8'));
  });

  it('discovers the profile bound to the enabled Hotspot server when no profile is requested', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'default', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'hsprof1', htmlDirectory: 'hotspot' },
      ],
    });
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
    });

    // Discovery follows the ENABLED server binding — never a "first profile
    // wins" or canonical-name fallback.
    expect(result.profileResolution).toBe('bound-server');
    expect(result.serverInterface).toBe('bridge-local');
    expect(result.profileUpdated).toBe('hsprof1');
    expect(result.profileSwitchVerified).toBe(true);
    expect(state.profiles[1].htmlDirectory).toBe('hotspot-staging');
    expect(state.profiles[0].htmlDirectory).toBe('hotspot'); // untouched
  });

  it('rejects an explicit profile that does not exist instead of substituting another one', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'default', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'hsprof1', htmlDirectory: 'hotspot' },
      ],
      activeServerProfile: 'hsprof1',
    });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'missing-profile',
      }),
    ).rejects.toThrow('[hotspot-resolution:REQUESTED_PROFILE_NOT_FOUND]');

    // Nothing was written and no profile was touched
    expect(commands.some((c) => c[0] === '/file/add')).toBe(false);
    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    expect(state.profiles[1].htmlDirectory).toBe('hotspot');
  });

  it('refuses to publish when the router exposes no hotspot profile (no false success)', async () => {
    const state = makeState({ profiles: [] });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:NO_BOUND_HOTSPOT_SERVER]');

    // Resolution runs before upload: nothing was written and no switch attempted
    expect(commands.some((c) => c[0] === '/file/add')).toBe(false);
    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
  });

  it('refuses to publish when there is no Hotspot server at all (profile ≠ service)', async () => {
    const state = makeState({ activeServerProfile: undefined });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:NO_HOTSPOT_SERVER]');

    // Fail-closed BEFORE any write: no upload, no profile switch.
    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('refuses to publish when the only Hotspot server is disabled', async () => {
    const state = makeState({ serverDisabled: true });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:NO_HOTSPOT_SERVER]');

    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('refuses to publish when the requested profile is not bound to any server', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'hsprof1', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'orphan', htmlDirectory: 'hotspot' },
      ],
      activeServerProfile: 'other-profile',
    });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'orphan',
      }),
    ).rejects.toThrow('[hotspot-resolution:PROFILE_NOT_BOUND_TO_SERVER]');

    expectNoWrites(commands);
    expect(state.profiles[1].htmlDirectory).toBe('hotspot');
  });

  it('refuses to publish when several enabled servers make the target ambiguous', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'hsprof1', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'hsprof2', htmlDirectory: 'hotspot' },
      ],
      activeServerProfile: 'hsprof1',
      extraServers: [{ name: 'second', profile: 'hsprof2' }],
    });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:AMBIGUOUS_SERVER]');

    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    expect(state.profiles[1].htmlDirectory).toBe('hotspot');
  });

  it('disambiguates a multi-server router through clientInterface', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'hsprof1', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'hsprof2', htmlDirectory: 'hotspot' },
      ],
      activeServerProfile: 'hsprof1',
      extraServers: [{ name: 'second', interface: 'wlan2', profile: 'hsprof2' }],
    });
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      clientInterface: 'wlan2',
    });

    expect(result.published).toBe(true);
    expect(result.serverInterface).toBe('wlan2');
    expect(result.profileUpdated).toBe('hsprof2');
    expect(state.profiles[1].htmlDirectory).toBe('hotspot-staging');
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('fails loudly when the profile list cannot be read (no silent fallback)', async () => {
    const state = makeState({ failProfileRead: true });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:ROUTER_READ_FAILED]');

    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('fails loudly when the Hotspot server list cannot be read (no silent fallback)', async () => {
    const state = makeState({ failServerRead: true });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[hotspot-resolution:ROUTER_READ_FAILED]');

    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('returns a staged verification report (upload, content, binding, switch, http probe)', async () => {
    const state = makeState({ contentsValue: loginHtml });
    const { worker } = makeWorker(state);
    worker.pageProbe = {
      probe: async () => ({
        status: 'PASS',
        url: 'http://192.168.1.114/login.html',
        detail: 'HTTP 200 with a login form.',
        vantage: 'agent' as const,
        evidence: {
          pageServedOverHttp: {
            status: 'PASS' as const,
            detail: 'HTTP 200 direct from the login URL — the file is served.',
          },
          captiveRedirect: {
            status: 'PASS' as const,
            detail: '302 interception to the configured portal.',
          },
          loginPageRendered: {
            status: 'PASS' as const,
            detail: 'login form present',
          },
        },
      }),
    };

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
    });

    const v = result.verification;
    expect(v).toBeDefined();
    expect(v?.filesUploaded.status).toBe('PASS');
    expect(v?.filesVerifiedBySize.status).toBe('PASS');
    expect(v?.filesVerifiedByContent.status).toBe('PASS');
    expect(v?.profileBoundToServer.status).toBe('PASS');
    expect(v?.htmlDirectorySwitch.status).toBe('PASS');
    expect(v?.pageServedOverHttp.status).toBe('PASS');
    // Authentication is NEVER claimed without a real credential round-trip.
    expect(v?.authentication.status).toBe('NOT_TESTED');
    expect(isPortalFullyOperational(v!)).toBe(false);
  });

  it('never fails a publish because the HTTP probe could not run', async () => {
    const state = makeState({ contentsValue: loginHtml });
    const { worker } = makeWorker(state);
    worker.pageProbe = {
      probe: async () => ({
        status: 'NOT_TESTED',
        url: 'http://192.168.1.114/login.html',
        detail: 'Could not reach the router from the Agent.',
        vantage: 'agent' as const,
        evidence: {
          pageServedOverHttp: {
            status: 'NOT_TESTED' as const,
            detail: 'Could not reach the router from the Agent.',
          },
          captiveRedirect: {
            status: 'NOT_TESTED' as const,
            detail: 'لم يُجرَ اختبار الاعتراض — الهدف غير قابل للوصول من موقع التنفيذ.',
          },
          loginPageRendered: {
            status: 'NOT_TESTED' as const,
            detail: 'لم يُجرَ اختبار عرض نموذج الدخول — الهدف غير قابل للوصول من موقع التنفيذ.',
          },
        },
      }),
    };

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
    });

    expect(result.published).toBe(true); // publish is never failed by the probe
    expect(result.verification?.pageServedOverHttp.status).toBe('NOT_TESTED');
    expect(result.verification?.pageServedOverHttp.detail).toContain('Could not reach');
  });

  it('labels the probe stage FAIL (without failing the publish) when no portal answers', async () => {
    const state = makeState({ contentsValue: loginHtml });
    const { worker } = makeWorker(state);
    worker.pageProbe = {
      probe: async () => ({
        status: 'FAIL',
        url: 'http://192.168.1.114/login.html',
        detail: 'The address answers but no HTTP portal service is listening on port 80 (ECONNREFUSED).',
        vantage: 'agent' as const,
        evidence: {
          pageServedOverHttp: {
            status: 'FAIL' as const,
            detail: 'The address answers but no HTTP portal service is listening on port 80 (ECONNREFUSED).',
          },
          // A refused connection proves NOTHING about interception or
          // rendering: those two stages stay honestly NOT_TESTED.
          captiveRedirect: {
            status: 'NOT_TESTED' as const,
            detail: 'تعذر الوصول — لم يُجرَ اختبار الاعتراض (فشل HTTPS لا يُستخدم أبداً كدليل على HTTP).',
          },
          loginPageRendered: {
            status: 'NOT_TESTED' as const,
            detail: 'تعذر الوصول — لم يُجرَ اختبار عرض نموذج الدخول.',
          },
        },
      }),
    };

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
    });

    expect(result.published).toBe(true);
    expect(result.verification?.pageServedOverHttp.status).toBe('FAIL');
    // The three probe stages stay independent: a refused direct connection
    // never becomes a redirect failure (and never a redirect pass).
    expect(result.verification?.captiveRedirect?.status).toBe('NOT_TESTED');
    expect(result.verification?.loginPageRendered?.status).toBe('NOT_TESTED');
    expect(result.publishOutcome).not.toBe('FULLY_VERIFIED');
    expect(result.message).toContain('FAIL');
    expect(isPortalFullyOperational(result.verification!)).toBe(false);
  });

  it('never claims success when the stored content differs from what was sent', async () => {
    const state = makeState({ contentsValue: '<html>stale</html>' });
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('[content-verification]');
  });

  it('treats a missing contents attribute as NOT_TESTED, never as a pass', async () => {
    const state = makeState(); // contentsValue undefined -> no contents attr
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
    });

    expect(result.published).toBe(true);
    expect(result.verification?.filesVerifiedByContent.status).toBe('NOT_TESTED');
    expect(result.verification?.filesVerifiedByContent.detail).toContain('contents');
  });

  it('aborts before the profile switch when the router stores a truncated file', async () => {
    const state = makeState({ truncateWrites: true });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('[size-verification]');

    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('rolls back and reports failure when read-back does not match the staging directory', async () => {
    const state = makeState({ persistSet: false }); // silent write failure
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('[profile-switch]');

    const setCommands = commands.filter((c) => c[0] === '/ip/hotspot/profile/set');
    // Staging switch attempted, then original directory restored via rollback
    expect(setCommands).toContainEqual([
      '/ip/hotspot/profile/set',
      '=.id=*1',
      '=html-directory=hotspot-staging',
    ]);
    expect(setCommands).toContainEqual([
      '/ip/hotspot/profile/set',
      '=.id=*1',
      '=html-directory=hotspot',
    ]);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('requires explicit overwriteConfirmed when staging already contains files', async () => {
    const state = makeState();
    state.files.set('hotspot-ovr-staging/login.html', 10);
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot-ovr',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('Overwrite confirmation required');

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot-ovr',
      files: [{ name: 'login.html', content: loginHtml }],
      overwriteConfirmed: true,
    });

    expect(result.published).toBe(true);
    expect(result.filesVerified).toEqual(['login.html']);
    expect(state.files.get('hotspot-ovr-staging/login.html')).toBe(
      Buffer.byteLength(loginHtml, 'utf8'),
    );
  });

  // --- html-directory-override (P0) -----------------------------------------

  it('publishes normally and reports an empty override when html-directory-override is not set', async () => {
    const state = makeState();
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'hsprof1',
    });

    expect(result.published).toBe(true);
    expect(result.originalHtmlDirectoryOverride).toBe('');
    expect(result.profileSwitchVerified).toBe(true);
    expect(result.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
  });

  it('refuses to publish when html-directory-override points to an existing directory', async () => {
    const state = makeState({
      profiles: [
        {
          id: '*1',
          name: 'hsprof1',
          htmlDirectory: 'hotspot',
          htmlDirectoryOverride: 'custom-portal',
        },
      ],
    });
    state.files.set('custom-portal/index.html', 10);
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('[html-directory-override]');

    // Nothing was written and the override/user settings were never touched
    expect(commands.some((c) => c[0] === '/file/add')).toBe(false);
    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    expect(state.profiles[0].htmlDirectoryOverride).toBe('custom-portal');
  });

  it('publishes when html-directory-override points to a directory that does not exist', async () => {
    const state = makeState({
      profiles: [
        {
          id: '*1',
          name: 'hsprof1',
          htmlDirectory: 'hotspot',
          htmlDirectoryOverride: 'ghost-dir',
        },
      ],
    });
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'hsprof1',
    });

    expect(result.published).toBe(true);
    expect(result.originalHtmlDirectoryOverride).toBe('ghost-dir');
    // Read-back proved the served directory is the staging directory
    expect(result.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');
    // The user's override setting was preserved untouched
    expect(state.profiles[0].htmlDirectoryOverride).toBe('ghost-dir');
  });

  it('fails read-back verification when the override becomes the effective served directory', async () => {
    // The override directory does not exist at the pre-upload gate, but a file
    // appears under it during upload — the effective served directory check
    // must catch it instead of declaring success.
    const state = makeState({
      profiles: [
        {
          id: '*1',
          name: 'hsprof1',
          htmlDirectory: 'hotspot',
          htmlDirectoryOverride: 'later-dir',
        },
      ],
      spawnOverrideDirOnUpload: 'later-dir',
    });
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('effective served directory');

    // Rollback restored the original html-directory and proved it by read-back
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    expect(state.profiles[0].htmlDirectoryOverride).toBe('later-dir');
  });

  // --- Verified rollback (P0) ------------------------------------------------

  it('fails the switch, restores the original directory and VERIFIES the restore by read-back', async () => {
    const state = makeState({ failSetForDir: 'hotspot-staging' });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('restored and VERIFIED by a read-back');

    const setCommands = commands.filter((c) => c[0] === '/ip/hotspot/profile/set');
    expect(setCommands).toContainEqual([
      '/ip/hotspot/profile/set',
      '=.id=*1',
      '=html-directory=hotspot-staging',
    ]);
    const restoreIdx = setCommands.findIndex((c) => c.includes('=html-directory=hotspot'));
    const allSetIdx = commands.findIndex(
      (c, i) =>
        c[0] === '/ip/hotspot/profile/set' && commands[i].includes('=html-directory=hotspot'),
    );
    expect(allSetIdx).toBeGreaterThan(-1);
    // A profile read happened AFTER the restore command (proof, not assumption)
    const readAfterRestore = commands.findIndex(
      (c, i) => i > allSetIdx && c[0] === '/ip/hotspot/profile/print',
    );
    expect(readAfterRestore).toBeGreaterThan(allSetIdx);
    expect(restoreIdx).toBeGreaterThanOrEqual(0);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('reports rollbackVerified=false when the restore command itself fails', async () => {
    const state = makeState({
      verifyReadBackValue: 'wrong-dir', // forces the switch to fail verification
      failRestoreSet: true,
    });
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('rollbackVerified=false');

    // The router stayed on the staging value — the failure is NOT hidden
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');
  });

  it('reports rollbackVerified=false when the read after a successful restore fails', async () => {
    const state = makeState({
      verifyReadBackValue: 'wrong-dir',
      failRollbackRead: true,
    });
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('profile read failed after restore');

    // The restore command ran, but without a successful read no restore is claimed
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('reports rollbackVerified=false when the value read after restore does not match the original', async () => {
    const state = makeState({
      verifyReadBackValue: 'wrong-dir',
      rollbackReadBackValue: 'stale-value',
    });
    const { worker } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('instead of the original "hotspot"');

    // The restore command itself persisted, but the read-back disagreed, so
    // no restore success is claimed.
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  // --- Fail-closed size verification (P1) -----------------------------------

  it('fails verification when RouterOS omits the size attribute (existence alone is not a pass)', async () => {
    const state = makeState({ omitSizeFor: new Set(['hotspot-staging/login.html']) });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('no size attribute');

    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('never accepts a root file with the same basename instead of the staging file', async () => {
    const state = makeState({ dropStagingWrites: true });
    // Root file with the EXACT expected bytes: the old basename fallback would
    // have accepted it; the full-path rule must reject it.
    state.files.set('login.html', Buffer.byteLength(loginHtml, 'utf8'));
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('was NOT found at its full target path');

    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('rejects when the stored size differs from the bytes sent (larger than expected)', async () => {
    const state = makeState({ inflateWrites: true });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      }),
    ).rejects.toThrow('mismatched size');

    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  // --- SMART LEGACY RECONCILIATION: publish-path safety gates (AC-01..AC-25) ---
  // The Agent mirrors the API exactly: the plan runs AFTER the override gate
  // and strictly BEFORE the first file write, and a resource whose ownership
  // is UNKNOWN is never modified without an explicit operator approval.

  const FORBIDDEN_ROUTER_COMMANDS = [
    '/ip/hotspot/remove',
    '/ip/hotspot/profile/remove',
    '/ip/hotspot/user/remove',
    '/ip/hotspot/user/profile/remove',
    '/interface/remove',
    '/ip/pool/remove',
    '/ip/dhcp-server/remove',
    '/ip/firewall/nat/remove',
    '/ip/firewall/filter/remove',
    '/ip/route/remove',
    '/system/reset-configuration',
    '/system/reboot',
  ];

  const expectNoForbiddenCommands = (commands: string[][]) => {
    const heads = commands.map((c) => String(c[0]));
    for (const forbidden of FORBIDDEN_ROUTER_COMMANDS) {
      expect(heads).not.toContain(forbidden);
    }
    expect(heads.filter((h) => /remove$|reset-configuration|reboot/.test(h))).toEqual([]);
    // No sensitive Hotspot field may ever be written in the publish path.
    for (const cmd of commands) {
      for (const word of cmd.slice(1)) {
        expect(String(word)).not.toMatch(
          /^=(interface|profile|address-pool|hotspot-address|dns-name|mac-cookie|use-radius|disabled)=/,
        );
      }
    }
  };

  it('AC-20: an UNKNOWN-owned profile stops the Agent BEFORE the first file write', async () => {
    const state = makeState({ profileComment: null });
    const { worker, commands } = makeWorker(state);

    const err: any = await worker
      .publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
      })
      .catch((e) => e);

    expect(String(err.message)).toContain('[hotspot-reconciliation:TARGET_SELECTION_REQUIRED]');
    // The Arabic, renderable message the UI shows in the dialog.
    expect(String(err.message)).toContain('استخدام المقترح');
    // Candidates are carried so the caller can offer a real choice.
    expect(String(err.message)).toContain('hsprof1');
    expect(String(err.message)).toContain(':UNKNOWN');

    expectNoWrites(commands);
    expectNoForbiddenCommands(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');
  });

  it('AC-21: explicit approval BOUND to the exact context allows ONLY the html-directory write', async () => {
    const state = makeState({ profileComment: null });
    const { worker, commands } = makeWorker(state);

    // Step 1 — the approval flag ALONE (no context binding) is refused, and
    // the thrown plan carries the authoritative binding to echo back.
    const refusal: any = await worker
      .publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
        applyToProfile: 'hsprof1',
        htmlDirectoryConfirmed: true,
      })
      .catch((e) => e);

    expect(String(refusal.message)).toContain(
      '[hotspot-reconciliation:TARGET_SELECTION_REQUIRED]',
    );
    expect(refusal.reconciliationPlan.reason).toBe('APPROVAL_BINDING_MISSING');
    expect(refusal.reconciliationPlan.approvalBindingMismatch).toBe('MISSING');
    expect(refusal.reconciliationPlan.updates).toEqual([]);
    expectNoWrites(commands);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot');

    // The binding is built from THIS worker's session identity + the freshly
    // resolved target — never from client-supplied values.
    const binding = refusal.reconciliationPlan.approvalBinding;
    expect(binding).toEqual({
      routerIdentity: '192.168.88.1',
      tenantId: 'agent-paired-device',
      deviceId: 'agent-paired-device',
      serverId: '*s1',
      serverName: 'hs-sudafi',
      profileName: 'hsprof1',
      profileId: '*1',
      currentHtmlDirectory: 'hotspot',
      desiredHtmlDirectory: 'hotspot-staging',
    });

    // Step 2 — echo the binding unchanged: only the html-directory switches.
    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'hsprof1',
      htmlDirectoryConfirmed: true,
      htmlDirectoryApproval: binding,
    });

    expect(result.published).toBe(true);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');

    const sets = commands.filter((c) => c[0] === '/ip/hotspot/profile/set');
    expect(sets).toHaveLength(1);
    expect(sets[0]).toEqual([
      '/ip/hotspot/profile/set',
      '=.id=*1',
      '=html-directory=hotspot-staging',
    ]);
    expectNoForbiddenCommands(commands);
  });

  it('AC-26..AC-33 (integration): ANY drifted field of the approval binding voids it — zero writes', async () => {
    const drifts: Array<[string, Record<string, string>]> = [
      ['desiredHtmlDirectory', { desiredHtmlDirectory: 'another-staging' }],
      ['profileName', { profileName: 'another-profile' }],
      ['profileId', { profileId: '*9' }],
      ['serverId', { serverId: '*s9' }],
      ['serverName', { serverName: 'another-server' }],
      ['currentHtmlDirectory', { currentHtmlDirectory: 'legacy-dir' }],
      ['routerIdentity', { routerIdentity: '10.99.88.77' }],
      ['tenantId', { tenantId: 'another-tenant' }],
      ['deviceId', { deviceId: 'another-device' }],
    ];

    for (const [field, patch] of drifts) {
      const state = makeState({ profileComment: null });
      const { worker, commands } = makeWorker(state);

      // Capture the authoritative binding from the first refusal.
      const first: any = await worker
        .publishHotspotPortal({
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: loginHtml }],
          applyToProfile: 'hsprof1',
          htmlDirectoryConfirmed: true,
        })
        .catch((e) => e);
      const binding = first.reconciliationPlan?.approvalBinding;
      expect(binding).toBeTruthy();

      // Replay with ONE field drifted (a stale/reused consent).
      const err: any = await worker
        .publishHotspotPortal({
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: loginHtml }],
          applyToProfile: 'hsprof1',
          htmlDirectoryConfirmed: true,
          htmlDirectoryApproval: { ...binding, ...patch },
        })
        .catch((e) => e);

      expect(String(err.message)).toContain(
        '[hotspot-reconciliation:TARGET_SELECTION_REQUIRED]',
      );
      expect(err.reconciliationPlan.reason).toBe('APPROVAL_BINDING_MISMATCH');
      expect(err.reconciliationPlan.approvalBindingMismatch).toBe(field);
      expect(err.reconciliationPlan.updates).toEqual([]);
      expectNoWrites(commands);
      expectNoForbiddenCommands(commands);
      expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    }
  });

  it('AC-19: a provably-owned profile (marker comment) is updated WITHOUT approval', async () => {
    const state = makeState();
    const { worker, commands } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'hsprof1',
    });

    expect(result.published).toBe(true);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');
    const sets = commands.filter((c) => c[0] === '/ip/hotspot/profile/set');
    expect(sets).toHaveLength(1);
    expectNoForbiddenCommands(commands);
  });

  it('AC-13/AC-15: an ambiguous router is refused until an explicit applyToServer hint arrives', async () => {
    const makeAmbiguous = () =>
      makeState({
        extraProfiles: [{ id: '*2', name: 'hsp-legacy', htmlDirectory: 'hotspot' }],
        extraServers: [{ name: 'hs-legacy', interface: 'ether2', profile: 'hsp-legacy' }],
      });

    // 1) No hint -> refuse, never a first-record pick, zero writes.
    const refused = makeAmbiguous();
    const refusedRun = makeWorker(refused);
    const err: any = await refusedRun.worker
      .publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      })
      .catch((e) => e);
    expect(String(err.message)).toContain('AMBIGUOUS_SERVER');
    expectNoWrites(refusedRun.commands);
    expectNoForbiddenCommands(refusedRun.commands);
    expect(refused.profiles[0].htmlDirectory).toBe('hotspot');

    // 2) The dialog answer (applyToServer) narrows the choice -> publish runs.
    const hinted = makeAmbiguous();
    const hintedRun = makeWorker(hinted);
    const result = await hintedRun.worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToServer: 'hs-sudafi',
    });
    expect(result.published).toBe(true);
    expect(hinted.profiles[0].htmlDirectory).toBe('hotspot-staging');
    // Only the hinted server's profile was switched — the legacy profile
    // (*2 / hsp-legacy) was never targeted by any settings write.
    const hintedSets = hintedRun.commands.filter((c) => c[0] === '/ip/hotspot/profile/set');
    expect(hintedSets).toHaveLength(1);
    expect(hintedSets[0]).toContain('=.id=*1');
    expect(hintedSets.flat()).not.toContain('=.id=*2');
    expectNoForbiddenCommands(hintedRun.commands);
  });

  it('AC-08/AC-09: a failed read or a missing server is never bypassed, even with approval', async () => {
    const scenarios: Array<{
      label: string;
      overrides: Partial<FakeRouterState>;
      expectedCode: string;
    }> = [
      {
        label: 'profile list read failed',
        overrides: { failProfileRead: true },
        expectedCode: 'ROUTER_READ_FAILED',
      },
      {
        label: 'no enabled Hotspot server',
        overrides: { activeServerProfile: undefined },
        expectedCode: 'NO_HOTSPOT_SERVER',
      },
    ];

    for (const scenario of scenarios) {
      const state = makeState(scenario.overrides);
      const { worker, commands } = makeWorker(state);

      const err: any = await worker
        .publishHotspotPortal({
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: loginHtml }],
          applyToProfile: 'hsprof1',
          htmlDirectoryConfirmed: true,
          // A context-PERFECT looking binding: still worthless — Discovery
          // runs first and a failed read/missing server blocks unconditionally.
          htmlDirectoryApproval: {
            routerIdentity: '192.168.88.1',
            tenantId: 'agent-paired-device',
            deviceId: 'agent-paired-device',
            serverId: '*s1',
            serverName: 'hs-sudafi',
            profileName: 'hsprof1',
            profileId: '*1',
            currentHtmlDirectory: 'hotspot',
            desiredHtmlDirectory: 'hotspot-staging',
          },
        })
        .catch((e) => e);
      expect(String(err.message)).toContain(scenario.expectedCode);

      expectNoWrites(commands);
      expectNoForbiddenCommands(commands);
      expect(state.profiles[0].htmlDirectory).toBe('hotspot');
    }
  });

  it('AC-24: a successful publish only ever writes html-directory — never a destructive command', async () => {
    const state = makeState();
    const { worker, commands } = makeWorker(state);

    await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'hsprof1',
    });

    const heads = commands.map((c) => String(c[0]));
    const settingsWrites = heads.filter(
      (h) =>
        h === '/ip/hotspot/profile/set' ||
        h === '/ip/hotspot/set' ||
        h === '/ip/hotspot/add' ||
        h === '/ip/hotspot/enable' ||
        h === '/ip/hotspot/disable' ||
        h === '/ip/hotspot/profile/add' ||
        h === '/interface/set' ||
        h === '/ip/pool/set' ||
        h === '/ip/dhcp-server/set',
    );
    expect(settingsWrites).toEqual(['/ip/hotspot/profile/set']);
    expectNoForbiddenCommands(commands);
  });
});
