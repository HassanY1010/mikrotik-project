// =============================================================================
// STRICT ROUTEROS SIMULATOR  —  test-only, NOT a real RouterOS integration
// =============================================================================
// WHY THIS EXISTS
//   The 2026-12-21 `unknown parameter comment` incident shipped because every
//   RouterOS double in the test suite accepted ANY property on ANY resource:
//   `provisioning_regression_test.dart` stores whatever attributes it is given
//   and answers `!done` for unknown paths. A mock that agrees with everything
//   cannot discover a compatibility defect.
//
// WHAT THIS IS
//   A per-resource, per-operation property table plus a stateful fake that
//   *rejects* properties the resource does not declare, returns RouterOS-shaped
//   `!trap` errors, and never mutates state for a rejected command.
//
// WHAT THIS IS NOT
//   It is NOT RouterOS and it does NOT establish hardware compatibility. Its
//   property tables are derived from (a) the project's own command contracts
//   in `routeros-resource-contract.ts` (which carries explicit evidence levels)
//   and (b) parameters the planners are known to emit. `UNVERIFIED` means the
//   simulator accepts the property while flagging it — never that a real
//   router is proven to accept it. Running this suite green is a software
//   regression result, nothing more.
// =============================================================================

import { splitRouterosCliCommand, splitAttributeWord } from '@mikrotik-saas/shared-types';

export type RouterosMajorProfile = 'v6' | 'v7';

/**
 * `SUPPORTED`    — observed accepted (field evidence) or a project contract.
 * `UNSUPPORTED`  — observed rejected / removed by the project as unsupported.
 * `UNVERIFIED`   — accepted by the simulator, reported as unverified.
 */
export type StrictParamSupport = 'SUPPORTED' | 'UNSUPPORTED' | 'UNVERIFIED';

export interface StrictCollectionSchema {
  /**
   * RouterOS collection, e.g. `/ip/hotspot/profile`.
   */
  collection: string;
  /**
   * Properties accepted by `<collection>/add` (`.id` is never accepted).
   */
  add: Record<string, StrictParamSupport>;
  /**
   * Properties accepted by `<collection>/set`. For non-singleton collections
   * `.id` is required (RouterOS refuses a `set` that targets no item).
   */
  set: Record<string, StrictParamSupport>;
  /**
   * True for implicit one-row collections (`/ip/dns`, `/system/identity`, ...)
   * where RouterOS accepts `set` WITHOUT `.id`.
   */
  singleton?: boolean;
}

/**
 * Version-specific property differences.
 *
 * EMPTY BY DESIGN: no v6/v7 property divergence has been established by
 * evidence in this project, so none is declared. Adding an entry here without
 * evidence would be exactly the "guessing version-specific capabilities"
 * this contract forbids — `routeros-resource-contract.spec.ts` asserts the
 * table stays empty until real evidence lands.
 */
export const STRICT_ROUTEROS_VERSION_DIFFERENCES: Record<
  RouterosMajorProfile,
  Record<string, string[]>
> = { v6: {}, v7: {} };

const UNVERIFIED: StrictParamSupport = 'UNVERIFIED';
const OK: StrictParamSupport = 'SUPPORTED';
const NO: StrictParamSupport = 'UNSUPPORTED';

/**
 * Property tables for the resources in the RouterOS compatibility audit.
 * Unknown collections are NOT registered: the simulator reports them as
 * `unregistered` instead of guessing at their shape.
 */
export const STRICT_ROUTEROS_SCHEMA: StrictCollectionSchema[] = [
  {
    collection: '/ip/hotspot/profile',
    add: {
      name: OK,
      'hotspot-address': OK,
      'dns-name': OK,
      'html-directory': OK,
      'login-by': OK,
      'http-cookie-lifetime': OK,
      'use-radius': OK,
      // FIELD_REJECTED — customer router answered `unknown parameter comment`.
      comment: NO,
    },
    set: {
      '.id': OK,
      name: OK,
      'hotspot-address': OK,
      'dns-name': OK,
      'html-directory': OK,
      'login-by': OK,
      'http-cookie-lifetime': OK,
      'use-radius': OK,
      comment: NO,
    },
  },
  {
    collection: '/ip/hotspot',
    add: {
      name: OK,
      interface: OK,
      'address-pool': OK,
      profile: OK,
      disabled: OK,
      // PROJECT_EVIDENCE (commit-4f81a6b removed it as unsupported).
      comment: NO,
    },
    set: {
      '.id': OK,
      name: OK,
      interface: OK,
      'address-pool': OK,
      profile: OK,
      disabled: OK,
      comment: NO,
    },
  },
  {
    collection: '/ip/hotspot/user/profile',
    add: {
      name: OK,
      'rate-limit': OK,
      'shared-users': OK,
      'keepalive-timeout': OK,
      'status-autorefresh': OK,
      'transparent-proxy': OK,
      'add-mac-cookie': OK,
      'mac-cookie-timeout': OK,
      // PROJECT_EVIDENCE (commit-4f81a6b removed it as unsupported).
      comment: NO,
    },
    set: {
      '.id': OK,
      name: OK,
      'rate-limit': OK,
      'shared-users': OK,
      'keepalive-timeout': OK,
      'status-autorefresh': OK,
      'transparent-proxy': OK,
      'add-mac-cookie': OK,
      'mac-cookie-timeout': OK,
      comment: NO,
    },
  },
  {
    collection: '/ip/pool',
    add: { name: OK, ranges: OK, comment: OK },
    set: { '.id': OK, name: OK, ranges: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/dhcp-server',
    add: {
      name: OK,
      interface: OK,
      'address-pool': OK,
      'lease-time': OK,
      disabled: OK,
      comment: OK,
    },
    set: { '.id': OK, name: OK, interface: OK, 'address-pool': OK, 'lease-time': OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/dhcp-server/network',
    add: { address: OK, gateway: OK, 'dns-server': OK, comment: OK },
    set: { '.id': OK, address: OK, gateway: OK, 'dns-server': OK, comment: UNVERIFIED },
  },
  {
    collection: '/interface/bridge',
    add: { name: OK, 'auto-mac': OK, 'protocol-mode': OK, comment: OK },
    set: { '.id': OK, name: OK, 'protocol-mode': OK, comment: UNVERIFIED },
  },
  {
    collection: '/interface/bridge/port',
    add: { bridge: OK, interface: OK, horizon: OK, comment: OK },
    set: { '.id': OK, bridge: OK, interface: OK, horizon: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/address',
    add: { address: OK, interface: OK, comment: OK },
    set: { '.id': OK, address: OK, interface: OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/dhcp-client',
    add: {
      interface: OK,
      'add-default-route': OK,
      'use-peer-dns': OK,
      'use-peer-ntp': OK,
      disabled: OK,
      comment: UNVERIFIED,
    },
    set: { '.id': OK, interface: OK, 'add-default-route': OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/interface/pppoe-client',
    add: {
      name: OK,
      interface: OK,
      user: OK,
      password: OK,
      'add-default-route': OK,
      'use-peer-dns': OK,
      disabled: OK,
      comment: UNVERIFIED,
    },
    set: { '.id': OK, name: OK, user: OK, password: OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/route',
    add: { 'dst-address': OK, gateway: OK, comment: UNVERIFIED },
    set: { '.id': OK, 'dst-address': OK, gateway: OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/firewall/nat',
    add: {
      chain: OK,
      action: OK,
      'out-interface': OK,
      'in-interface': OK,
      protocol: OK,
      'dst-port': OK,
      comment: OK,
    },
    set: {
      '.id': OK,
      chain: OK,
      action: OK,
      'out-interface': OK,
      'in-interface': OK,
      protocol: OK,
      'dst-port': OK,
      disabled: OK,
      comment: UNVERIFIED,
    },
  },
  {
    collection: '/ip/firewall/mangle',
    add: {
      chain: OK,
      action: OK,
      'out-interface': OK,
      'in-interface': OK,
      'new-ttl': OK,
      passthrough: OK,
      comment: UNVERIFIED,
    },
    set: { '.id': OK, chain: OK, action: OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/firewall/filter',
    add: {
      chain: OK,
      action: OK,
      'in-interface': OK,
      'out-interface': OK,
      protocol: OK,
      'dst-port': OK,
      'connection-state': OK,
      'place-before': OK,
      comment: UNVERIFIED,
    },
    set: { '.id': OK, chain: OK, action: OK, disabled: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/dns',
    add: { 'allow-remote-requests': OK, servers: OK },
    set: { 'allow-remote-requests': OK, servers: OK },
    singleton: true,
  },
  {
    // ROS7 wireless interface (planner emits `/interface/wifi/set`).
    collection: '/interface/wifi',
    add: { name: OK, disabled: OK, comment: UNVERIFIED },
    set: {
      '.id': OK,
      disabled: OK,
      'configuration.mode': OK,
      'configuration.ssid': OK,
      'configuration.country': OK,
      'security.authentication-types': OK,
      'security.passphrase': OK,
    },
  },
  {
    collection: '/queue/type',
    add: { name: OK, kind: OK },
    set: { '.id': OK, name: OK, kind: OK },
  },
  {
    collection: '/system/identity',
    add: { name: OK },
    set: { name: OK },
    singleton: true,
  },
  {
    collection: '/system/ntp/client',
    add: { enabled: OK },
    set: { enabled: OK },
    singleton: true,
  },
  {
    collection: '/system/ntp/client/servers',
    add: { address: OK },
    set: { '.id': OK, address: OK, disabled: OK },
  },
  {
    collection: '/ip/hotspot/walled-garden',
    add: { 'dst-host': OK, action: OK, comment: UNVERIFIED },
    set: { '.id': OK, 'dst-host': OK, action: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ip/hotspot/walled-garden/ip',
    add: { 'dst-address': OK, action: OK, comment: UNVERIFIED },
    set: { '.id': OK, 'dst-address': OK, action: OK, comment: UNVERIFIED },
  },
  {
    collection: '/ppp/profile',
    add: {
      name: OK,
      'rate-limit': OK,
      'local-address': OK,
      'remote-address': OK,
      'dns-server': OK,
      'only-one': OK,
      comment: UNVERIFIED,
    },
    set: { '.id': OK, name: OK, 'rate-limit': OK, comment: UNVERIFIED },
  },
  {
    collection: '/system/scheduler',
    add: { name: OK, 'on-event': OK, interval: OK, 'start-time': OK, comment: UNVERIFIED },
    set: { '.id': OK, name: OK, 'on-event': OK, interval: OK, comment: UNVERIFIED },
  },
  {
    collection: '/tool/netwatch',
    add: { host: OK, interval: OK, comment: UNVERIFIED },
    set: { '.id': OK, host: OK, interval: OK, comment: UNVERIFIED },
  },
];

const SCHEMA_BY_COLLECTION = new Map(STRICT_ROUTEROS_SCHEMA.map((s) => [s.collection, s]));

export interface StrictRouterosReply {
  ok: boolean;
  /** RouterOS `!trap` / `!re` style message. */
  message?: string;
  /** Full reply words, shaped like a Binary API exchange. */
  words: string[];
  rows?: Array<Record<string, string>>;
  /** Collection the command targeted (null when unregistered). */
  collection: string | null;
  /** Registered but never verified against real hardware / official docs. */
  unverifiedWarnings: string[];
}

interface SimulatorCommandRecord {
  words: string[];
  ok: boolean;
  message?: string;
}

/**
 * Stateful strict fake for the audited RouterOS collections.
 *
 * Guarantees exercised by the tests:
 *  - unknown properties are rejected with a RouterOS-shaped trap;
 *  - `add` and `set` are validated against SEPARATE property sets;
 *  - a rejected command never mutates state;
 *  - duplicate `name` on `add` fails the way RouterOS does;
 *  - `set` against a missing `.id` fails instead of inventing a row.
 */
export class StrictRouterosSimulator {
  private readonly rows = new Map<string, Array<Record<string, string>>>();
  private readonly executed: SimulatorCommandRecord[] = [];
  private readonly warnings: string[] = [];
  private nextId = 1;
  private mutationCount = 0;

  constructor(private readonly profile: RouterosMajorProfile = 'v7') {}

  get profileName(): RouterosMajorProfile {
    return this.profile;
  }

  get rejectedCommands(): SimulatorCommandRecord[] {
    return this.executed.filter((c) => !c.ok);
  }

  get acceptedCommands(): SimulatorCommandRecord[] {
    return this.executed.filter((c) => c.ok);
  }

  get mutations(): number {
    return this.mutationCount;
  }

  get unverifiedWarnings(): string[] {
    return [...this.warnings];
  }

  collectionRows(collection: string): Array<Record<string, string>> {
    return [...(this.rows.get(collection) ?? [])];
  }

  seed(collection: string, row: Record<string, string>): void {
    const list = this.rows.get(collection) ?? [];
    list.push({ '.id': `*${this.nextId++}`, ...row });
    this.rows.set(collection, list);
  }

  executeCli(cli: string): StrictRouterosReply {
    return this.execute(splitRouterosCliCommand(cli).words);
  }

  execute(words: string[]): StrictRouterosReply {
    const path = words[0] ?? '';
    const unverifiedWarnings: string[] = [];
    const record: SimulatorCommandRecord = { words: [...words], ok: false };

    const fail = (message: string): StrictRouterosReply => {
      record.message = message;
      this.executed.push(record);
      return {
        ok: false,
        message,
        words: ['!trap', `=message=${message}`, '!done'],
        collection: null,
        unverifiedWarnings,
      };
    };

    if (!path) return fail('empty command');

    // ---- read-only commands ------------------------------------------------
    if (path.endsWith('/print')) {
      const collection = path.slice(0, -'/print'.length);
      if (!SCHEMA_BY_COLLECTION.has(collection)) {
        return fail(`unknown command ${path}`);
      }
      record.ok = true;
      this.executed.push(record);
      return {
        ok: true,
        words: [
          ...(this.rows.get(collection) ?? []).flatMap((row) => [
            '!re',
            ...Object.entries(row).map(([k, v]) => `=${k}=${v}`),
          ]),
          '!done',
        ],
        rows: this.collectionRows(collection),
        collection,
        unverifiedWarnings,
      };
    }

    const operation: 'add' | 'set' | 'remove' | null = path.endsWith('/add')
      ? 'add'
      : path.endsWith('/set')
        ? 'set'
        : path.endsWith('/remove')
          ? 'remove'
          : null;
    if (!operation) {
      // Honest about what is NOT modelled: enable/disable/move/... are not
      // registered operations, so they fail instead of silently mutating.
      return fail(`unknown operation ${path}`);
    }

    const collection = path.slice(0, path.lastIndexOf('/'));
    const schema = SCHEMA_BY_COLLECTION.get(collection);
    if (!schema) return fail(`unknown command ${path}`);

    const attrs = new Map<string, string>();
    for (let i = 1; i < words.length; i++) {
      const attr = splitAttributeWord(words[i]);
      if (!attr) return fail(`invalid word ${words[i]}`);
      attrs.set(attr.key, attr.value);
    }

    if (operation === 'remove') {
      const id = attrs.get('.id');
      if (!id) return fail('input does not match any item');
      const list = this.rows.get(collection) ?? [];
      const idx = list.findIndex((r) => r['.id'] === id);
      if (idx < 0) return fail('no such item');
      list.splice(idx, 1);
      this.rows.set(collection, list);
      this.mutationCount++;
      record.ok = true;
      this.executed.push(record);
      return { ok: true, words: ['!done'], collection, unverifiedWarnings };
    }

    const allowed = operation === 'add' ? schema.add : schema.set;
    const versionDifferences = STRICT_ROUTEROS_VERSION_DIFFERENCES[this.profile][collection] ?? [];

    // ---- property validation (BEFORE any mutation) -------------------------
    for (const [key, value] of attrs) {
      if (versionDifferences.includes(key)) {
        // A declared version difference would be handled here. None is declared.
        continue;
      }
      const support = allowed[key];
      if (support === undefined) {
        return fail(`unknown parameter ${key}`);
      }
      if (support === 'UNSUPPORTED') {
        return fail(`unknown parameter ${key}`);
      }
      if (support === 'UNVERIFIED') {
        unverifiedWarnings.push(
          `${path}: parameter "${key}=${value}" is accepted by the simulator but has NO verified RouterOS support`,
        );
      }
    }

    if (operation === 'set') {
      const id = attrs.get('.id');
      if (!id && !schema.singleton) return fail('expected .id= when setting an item');
      const list = this.rows.get(collection) ?? [];
      // A singleton (`/ip/dns`, `/system/identity`, ...) is an implicit
      // one-row collection: RouterOS accepts `set` without `.id` and merges
      // into the single existing row (creating it if the router is fresh).
      let row: Record<string, string> | undefined;
      if (schema.singleton) {
        row = list[0] ?? { '.id': `*${this.nextId++}` };
        if (list.length === 0) list.push(row);
      } else {
        row = list.find((r) => r['.id'] === id);
      }
      if (!row) return fail('no such item');
      for (const [key, value] of attrs) {
        if (key === '.id') continue;
        row[key] = value;
      }
      this.rows.set(collection, list);
      this.mutationCount++;
      record.ok = true;
      this.executed.push(record);
      this.warnings.push(...unverifiedWarnings);
      return { ok: true, words: ['!done'], collection, unverifiedWarnings };
    }

    // ---- create ------------------------------------------------------------
    const list = this.rows.get(collection) ?? [];
    const name = attrs.get('name');
    if (name && list.some((r) => r['name'] === name)) {
      return fail(`failure: already have ${name} with this name`);
    }
    const row: Record<string, string> = { '.id': `*${this.nextId++}` };
    for (const [key, value] of attrs) row[key] = value;
    list.push(row);
    this.rows.set(collection, list);
    this.mutationCount++;
    record.ok = true;
    this.executed.push(record);
    this.warnings.push(...unverifiedWarnings);
    return { ok: true, words: ['!done'], collection, unverifiedWarnings };
  }
}
