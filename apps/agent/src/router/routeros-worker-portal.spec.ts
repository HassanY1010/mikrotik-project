import { RouterOsWorker } from './routeros-worker';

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
}

const makeState = (overrides: Partial<FakeRouterState> = {}): FakeRouterState => ({
  files: new Map(),
  profiles: [{ id: '*1', name: 'hsprof1', htmlDirectory: 'hotspot' }],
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
              attributes: { '.id': idFor(name), name, ...sizeAttr(name, state.files.get(name)!) },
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
      return profileRows(() => undefined);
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
      return state.activeServerProfile
        ? [{ type: '!re', attributes: { profile: state.activeServerProfile } }]
        : [];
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

  it('falls back to the canonical profile when no profile was requested and none is active', async () => {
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

    expect(result.profileResolution).toBe('canonical');
    expect(result.profileUpdated).toBe('default');
    expect(result.profileSwitchVerified).toBe(true);
    expect(state.profiles[0].htmlDirectory).toBe('hotspot-staging');
    expect(state.profiles[1].htmlDirectory).toBe('hotspot'); // untouched
  });

  it('resolves via the active hotspot server when applyToProfile does not exist', async () => {
    const state = makeState({
      profiles: [
        { id: '*1', name: 'default', htmlDirectory: 'hotspot' },
        { id: '*2', name: 'hsprof1', htmlDirectory: 'hotspot' },
      ],
      activeServerProfile: 'hsprof1',
    });
    const { worker } = makeWorker(state);

    const result = await worker.publishHotspotPortal({
      directoryName: 'hotspot',
      files: [{ name: 'login.html', content: loginHtml }],
      applyToProfile: 'missing-profile',
    });

    expect(result.published).toBe(true);
    expect(result.profileResolution).toBe('active-server');
    expect(result.profileUpdated).toBe('hsprof1');
    expect(state.profiles[1].htmlDirectory).toBe('hotspot-staging');
    expect(state.profiles[0].htmlDirectory).toBe('hotspot'); // untouched
  });

  it('refuses to publish when the router exposes no hotspot profile (no false success)', async () => {
    const state = makeState({ profiles: [] });
    const { worker, commands } = makeWorker(state);

    await expect(
      worker.publishHotspotPortal({
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: loginHtml }],
      }),
    ).rejects.toThrow('No Hotspot Profile could be resolved');

    // Resolution runs before upload: nothing was written and no switch attempted
    expect(commands.some((c) => c[0] === '/file/add')).toBe(false);
    expect(commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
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
});
