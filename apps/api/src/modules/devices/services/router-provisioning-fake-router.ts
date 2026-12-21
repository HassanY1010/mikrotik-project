/**
 * In-memory RouterOS simulator used by provisioning tests.
 *
 * It reproduces exactly what the provisioning engine sees from a real router
 * through `runRawCommand`:
 *  - `print`  → `!re` sentences (one per stored row, `.id` first)
 *  - `add`    → stores the row, or throws a RouterOS-style
 *               `failure: already ...` error when the collection's unique key
 *               already exists
 *  - `set`    → merges attributes into the addressed row (by `=.id=` or by
 *               name); singleton settings are created on the first `set`
 *  - `remove` → deletes the addressed row, throws when it does not exist
 *  - anything else (`/login`, `/system/backup/save`, ...) succeeds silently
 *
 * Test hooks:
 *  - `swallow`      → reply success WITHOUT storing (accepted-but-lost command)
 *  - `trapOn`       → reply with a RouterOS trap (thrown error)
 *  - `failPrintOn`  → `print` fails with a read error (unreadable state)
 *
 * Nothing here ever contacts a real device.
 */

export interface FakeRouterOsOptions {
  /** Rows that already exist on the simulated router, keyed by collection path. */
  seed?: Record<string, Array<Record<string, string>>>;
  /** Command paths that reply success WITHOUT storing anything. */
  swallow?: string[];
  /** Command paths that fail with a RouterOS-style trap (thrown error). */
  trapOn?: Record<string, string>;
  /** Collection paths whose `print` fails with a read error. */
  failPrintOn?: Record<string, string>;
}

/** Collections where RouterOS rejects a second object with the same key. */
const UNIQUE_KEYS: Record<string, string[]> = {
  '/interface/bridge': ['name'],
  '/interface/bridge/port': ['bridge', 'interface'],
  '/ip/address': ['address'],
  '/ip/dhcp-client': ['interface'],
  '/interface/pppoe-client': ['name'],
  '/ip/pool': ['name'],
  '/ip/dhcp-server': ['name'],
  '/ip/dhcp-server/network': ['address'],
  '/ip/hotspot': ['name'],
  '/ip/hotspot/profile': ['name'],
  '/ip/hotspot/user/profile': ['name'],
  '/ip/hotspot/walled-garden': ['dst-host'],
  '/ip/hotspot/walled-garden/ip': ['dst-address'],
  '/system/ntp/client/servers': ['address'],
};

/** Collections that hold a single configuration record (created on first set). */
const SINGLETON_COLLECTIONS = new Set(['/ip/dns', '/system/identity', '/system/ntp/client']);

/** RouterOS kebab-case attributes exposed by typed client methods in camelCase. */
const TYPED_ALIASES: Record<string, string> = {
  'rate-limit': 'rateLimit',
  'shared-users': 'sharedUsers',
  'session-timeout': 'sessionTimeout',
  'address-pool': 'addressPool',
  'add-default-route': 'addDefaultRoute',
  'use-peer-dns': 'usePeerDns',
  'lease-time': 'leaseTime',
  'dst-address': 'dstAddress',
  'keepalive-timeout': 'keepaliveTimeout',
  'status-autorefresh': 'statusAutorefresh',
  'transparent-proxy': 'transparentProxy',
  'mac-cookie-timeout': 'macCookieTimeout',
  'html-directory': 'htmlDirectory',
  'dns-name': 'dnsName',
  'hotspot-address': 'hotspotAddress',
};

const REVERSE_ALIASES: Record<string, string> = Object.fromEntries(
  Object.entries(TYPED_ALIASES).map(([raw, typed]) => [typed, raw]),
);

/** Attributes the typed client exposes as booleans instead of yes/no strings. */
const BOOLEAN_KEYS = new Set(['disabled', 'invalid', 'active', 'dynamic', 'running']);

interface FakeRow {
  id: string;
  attrs: Record<string, string>;
}

function parseAttrWords(words: string[]): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const raw of words) {
    if (typeof raw !== 'string' || !raw.startsWith('=')) continue;
    const eq = raw.indexOf('=', 1);
    if (eq <= 1) continue;
    let key = raw.substring(1, eq);
    let value = raw.substring(eq + 1);
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.substring(1, value.length - 1);
    }
    if (key === 'numbers' || key === 'id') key = '.id';
    attrs[key] = value;
  }
  return attrs;
}

function duplicateError(collection: string, attrs: Record<string, string>): Error {
  if (collection === '/interface/bridge') {
    return new Error('failure: already have bridge with this name');
  }
  if (collection === '/ip/hotspot/user/profile') {
    return new Error('failure: already have user profile with this name');
  }
  if (collection === '/ip/pool') {
    return new Error(`failure: pool with such name exists (${attrs['name'] ?? ''})`);
  }
  if (collection === '/ip/dhcp-server') {
    return new Error('failure: already have dhcp server with this name');
  }
  return new Error(`failure: already exists in ${collection}`);
}

function actionOf(path: string): 'print' | 'add' | 'set' | 'remove' | 'other' {
  if (path.endsWith('/print')) return 'print';
  if (path.endsWith('/add')) return 'add';
  if (path.endsWith('/set')) return 'set';
  if (path.endsWith('/remove') || path.endsWith('/delete')) return 'remove';
  return 'other';
}

export class FakeRouterOs {
  /** Every command the engine sent, in order (path + words). */
  readonly commandLog: string[][] = [];

  private readonly store = new Map<string, FakeRow[]>();
  private nextId = 1;

  constructor(private readonly options: FakeRouterOsOptions = {}) {
    // Every RouterOS install ships the built-in `default` hotspot user profile
    // at the well-known id `*0` (plans address it as `=.id=*0`).
    this.appendRow('/ip/hotspot/user/profile', { name: 'default', 'shared-users': '1' }, '*0');
    // A provisioned router carries an ACTIVE default route. The verification
    // gate proves WAN reachability from the LIVE `/ip/route` table (and derives
    // the ping target from it), so the fake must behave like a healthy router —
    // unless the test seeds its own route rows (e.g. a disabled default route).
    if (!options.seed?.['/ip/route']) {
      this.appendRow('/ip/route', {
        'dst-address': '0.0.0.0/0',
        gateway: '192.168.1.1',
        'gateway-status': '192.168.1.1 reachable',
        active: 'yes',
        disabled: 'no',
      });
    }
    for (const [collection, rows] of Object.entries(options.seed ?? {})) {
      for (const row of rows) this.appendRow(collection, { ...row });
    }
  }

  /** The raw `runRawCommand` implementation (bound, safe to hand out). */
  runRawCommand = async (words: string[]): Promise<unknown> => {
    if (!Array.isArray(words) || words.length === 0 || !words[0]) {
      throw new Error('failure: empty command');
    }
    this.commandLog.push([...words]);

    const path = String(words[0]);
    const action = actionOf(path);
    const collection =
      action === 'other' ? path : path.substring(0, path.length - (action.length + 1));

    if (action === 'print') {
      const failMessage = this.options.failPrintOn?.[collection];
      if (failMessage) throw new Error(failMessage);
      return this.rawRows(collection);
    }

    const attrs = parseAttrWords(words.slice(1));

    if (action === 'add') {
      if (this.options.swallow?.includes(path)) {
        // RouterOS replied `!done` but nothing was ever stored.
        return undefined;
      }
      const trap = this.options.trapOn?.[path];
      if (trap) throw new Error(trap);

      const unique = UNIQUE_KEYS[collection];
      if (unique && unique.length > 0) {
        const duplicate = this.rowsOf(collection).find((row) =>
          unique.every((key) => attrs[key] !== undefined && row.attrs[key] === attrs[key]),
        );
        if (duplicate) throw new Error(duplicateError(collection, attrs).message);
      }
      this.appendRow(collection, attrs);
      return undefined;
    }

    if (action === 'set') {
      const trap = this.options.trapOn?.[path];
      if (trap) throw new Error(trap);

      const targetId = attrs['.id'];
      delete attrs['.id'];
      let row = targetId ? this.findRow(collection, targetId) : null;
      if (!row && targetId && !targetId.startsWith('*')) {
        row = this.rowsOf(collection).find((r) => r.attrs['name'] === targetId) ?? null;
      }
      if (!row) {
        if (SINGLETON_COLLECTIONS.has(collection)) {
          row = this.appendRow(collection, {});
        } else {
          throw new Error(`failure: no such entry in ${collection} (${targetId ?? ''})`);
        }
      }
      Object.assign(row.attrs, attrs);
      return undefined;
    }

    if (action === 'remove') {
      const targetId = attrs['.id'] ?? attrs['numbers'];
      const rows = this.rowsOf(collection);
      const index = rows.findIndex((r) => r.id === targetId || r.attrs['name'] === targetId);
      if (index < 0) {
        throw new Error(`failure: no such entry in ${collection} (${targetId ?? ''})`);
      }
      rows.splice(index, 1);
      return undefined;
    }

    // `/login`, `/system/backup/save`, `/ping`, ... → simple `!done`.
    return undefined;
  };

  /** Seeds a row that already exists on the simulated router. */
  seedRow(collection: string, attrs: Record<string, string>): void {
    this.appendRow(collection, { ...attrs });
  }

  /** Raw rows exactly as `print` returns them (`!re` sentences). */
  rawRows(collection: string): Array<{ type: '!re'; attributes: Record<string, string> }> {
    return this.rowsOf(collection).map((row) => ({
      type: '!re' as const,
      attributes: { '.id': row.id, ...row.attrs },
    }));
  }

  /**
   * Rows as the typed client methods expose them (camelCase aliases, yes/no →
   * boolean). Used to back `listMangleRules`, `listHotspotProfiles`, etc. so
   * discovery and verification read the SAME simulated router state.
   */
  typedRows(collection: string): Array<Record<string, unknown>> {
    return this.rowsOf(collection).map((row) => {
      const out: Record<string, unknown> = { id: row.id };
      for (const [key, value] of Object.entries(row.attrs)) {
        const typedKey = TYPED_ALIASES[key] ?? key;
        if (BOOLEAN_KEYS.has(key)) {
          out[typedKey] = value === 'yes' || value === 'true';
        } else {
          out[typedKey] = value;
        }
      }
      return out;
    });
  }

  /**
   * Applies a typed-client style update (e.g. `updateHotspotProfile(name, { rateLimit })`)
   * back into the simulated router state.
   */
  applyTypedUpdate(
    collection: string,
    name: string,
    attrs: Record<string, unknown>,
  ): void {
    const row = this.rowsOf(collection).find((r) => r.attrs['name'] === name);
    if (!row) throw new Error(`failure: no such entry in ${collection} (${name})`);
    for (const [key, value] of Object.entries(attrs)) {
      const rawKey = REVERSE_ALIASES[key] ?? key;
      row.attrs[rawKey] = String(value);
    }
  }

  /** True when a row matching all given attributes exists. */
  hasRow(collection: string, attrs: Record<string, string>): boolean {
    return this.rowsOf(collection).some((row) =>
      Object.entries(attrs).every(([key, value]) => row.attrs[key] === value),
    );
  }

  private rowsOf(collection: string): FakeRow[] {
    let rows = this.store.get(collection);
    if (!rows) {
      rows = [];
      this.store.set(collection, rows);
    }
    return rows;
  }

  private findRow(collection: string, id: string): FakeRow | null {
    return this.rowsOf(collection).find((row) => row.id === id) ?? null;
  }

  private appendRow(
    collection: string,
    attrs: Record<string, string>,
    explicitId?: string,
  ): FakeRow {
    const row: FakeRow = { id: explicitId ?? `*${this.nextId++}`, attrs: { ...attrs } };
    this.rowsOf(collection).push(row);
    return row;
  }
}
