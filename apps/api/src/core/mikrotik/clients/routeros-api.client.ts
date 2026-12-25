import * as net from 'net';
import * as tls from 'tls';
import * as crypto from 'crypto';
import { RouterOsSocketProtocol } from '../protocols/routeros-socket-protocol';
import { downloadRouterFileOverHttp } from '../utils/router-file-transfer.util';
import {
  mapHotspotUserProfileRows,
  mapPppProfileRows,
  buildHotspotUserProfileRead,
  buildPppProfileRead,
} from '../routeros-profile-mapper';
import {
  mapHotspotUserRow,
  mapHotspotUserSentences,
} from '../routeros-user-mapper';
import type { RouterosReadResult } from '@mikrotik-saas/shared-types';
import type {
  IMikrotikClient,
  RouterResource,
  RouterboardInfo,
  RouterPackageItem,
  RouterVlanItem,
  RouterWirelessInterfaceItem,
  RouterWifiInterfaceItem,
  RouterIpPoolItem,
  RouterDhcpNetworkItem,
  RouterDnsConfigItem,
  RouterHotspotServerProfileItem,
  RouterQueueTypeItem,
  RouterSchedulerItem,
  HotspotProfileItem,
  HotspotUserItem,
  HotspotActiveSessionItem,
  RouterBackupItem,
  RouterInterfaceItem,
  RouterBridgeItem,
  RouterBridgePortItem,
  RouterIpAddressItem,
  RouterDhcpClientItem,
  RouterDhcpServerItem,
  RouterDhcpLeaseItem,
  RouterArpItem,
  RouterNeighborItem,
  RouterNatRuleItem,
  RouterNtpServerItem,
  RouterRouteItem,
  RouterBondingItem,
  RouterPppoeClientItem,
  RouterPppProfileItem,
  RouterPppSecretItem,
  RouterPppActiveSessionItem,
  RouterHotspotServerItem,
  RouterPingResult,
} from '../interfaces/mikrotik-client.interface';

export interface RouterOsApiConfig {
  /**
   * Device identity of the router this client talks to. Used to attribute read
   * results to the right router so a profile row can never be presented as
   * belonging to a different device.
   */
  deviceId?: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  useSsl?: boolean;
  timeoutMs?: number;
}

interface CommandResponse {
  type: '!re' | '!done' | '!trap' | '!fatal';
  attributes: Record<string, string>;
}

export class RouterOsApiClient implements IMikrotikClient {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private currentSentence: string[] = [];
  private pendingResolver: ((responses: CommandResponse[]) => void) | null = null;
  private pendingRejecter: ((error: Error) => void) | null = null;
  private currentResponses: CommandResponse[] = [];
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private commandQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly config: RouterOsApiConfig) {}

  isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;

    const timeout = this.config.timeoutMs ?? 10000;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const err = new Error(
            `Connection to MikroTik (${this.config.host}:${this.config.port}) timed out after ${timeout}ms`,
          );
          void this.disconnect(err);
          reject(err);
        }
      }, timeout);

      const onConnect = async (): Promise<void> => {
        clearTimeout(timer);
        try {
          await this.performLogin();
          this.connected = true;
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (err) {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          void this.disconnect(wrapped);
          if (!settled) {
            settled = true;
            reject(wrapped);
          }
        }
      };

      const onError = (err: Error): void => {
        clearTimeout(timer);
        const wrapped = new Error(
          `Failed to connect to MikroTik (${this.config.host}:${this.config.port}): ${err.message}`,
        );
        void this.disconnect(wrapped);
        if (!settled) {
          settled = true;
          reject(wrapped);
        }
      };

      if (this.config.useSsl) {
        this.socket = tls.connect(
          {
            host: this.config.host,
            port: this.config.port,
            rejectUnauthorized: false, // Self-signed certs common on routers
          },
          onConnect,
        );
      } else {
        this.socket = net.createConnection(
          {
            host: this.config.host,
            port: this.config.port,
          },
          onConnect,
        );
      }

      this.socket.on('data', (data: Buffer) => this.onData(data));
      this.socket.on('error', onError);
      this.socket.on('end', () => {
        this.connected = false;
      });
      this.socket.on('close', () => {
        this.connected = false;
        this.socket = null;
        if (this.pendingRejecter) {
          const rejecter = this.pendingRejecter;
          this.pendingResolver = null;
          this.pendingRejecter = null;
          rejecter(new Error('Connection closed by remote MikroTik host'));
        }
      });
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  async disconnect(reason?: Error): Promise<void> {
    this.connected = false;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.buffer = Buffer.alloc(0);
    this.currentSentence = [];
    this.currentResponses = [];
    if (this.pendingRejecter) {
      const rejecter = this.pendingRejecter;
      this.pendingResolver = null;
      this.pendingRejecter = null;
      rejecter(reason ?? new Error('Connection closed'));
    }
  }

  private async performLogin(): Promise<void> {
    const password = this.config.password ?? '';

    // Step 1: Initial login command
    const step1 = await this.executeCommand([
      '/login',
      `=name=${this.config.username}`,
      `=password=${password}`,
    ]);

    // Check if challenge is requested (ROS < 6.43)
    const doneResponse = step1.find((r) => r.type === '!done');
    if (doneResponse && doneResponse.attributes['ret']) {
      const challengeHex = doneResponse.attributes['ret'];
      const challengeBuffer = Buffer.from(challengeHex, 'hex');

      // MD5: 0x00 + password + challenge
      const md5 = crypto.createHash('md5');
      md5.update(Buffer.from([0x00]));
      md5.update(Buffer.from(password, 'utf8'));
      md5.update(challengeBuffer);
      const responseHex = '00' + md5.digest('hex');

      await this.executeCommand([
        '/login',
        `=name=${this.config.username}`,
        `=response=${responseHex}`,
      ]);
    }
  }

  private onData(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);

    while (this.buffer.length > 0) {
      const decoded = RouterOsSocketProtocol.decodeLength(this.buffer, 0);
      if (!decoded) break;

      const [length, lengthBytes] = decoded;
      const totalWordBytes = lengthBytes + length;

      if (this.buffer.length < totalWordBytes) break;

      const word = this.buffer.subarray(lengthBytes, totalWordBytes).toString('utf8');
      this.buffer = this.buffer.subarray(totalWordBytes);

      if (word.length === 0) {
        // Sentence complete
        this.onSentenceComplete(this.currentSentence);
        this.currentSentence = [];
      } else {
        this.currentSentence.push(word);
      }
    }
  }

  private onSentenceComplete(words: string[]): void {
    if (words.length === 0) return;

    const type = words[0] as CommandResponse['type'];
    const attributes: Record<string, string> = {};

    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      if (word.startsWith('=')) {
        const eqIdx = word.indexOf('=', 1);
        if (eqIdx !== -1) {
          const key = word.substring(1, eqIdx);
          const val = word.substring(eqIdx + 1);
          attributes[key] = val;
        }
      }
    }

    const response: CommandResponse = { type, attributes };
    this.currentResponses.push(response);

    if (type === '!done') {
      if (this.pendingResolver) {
        const res = this.currentResponses;
        this.currentResponses = [];
        const resolver = this.pendingResolver;
        this.pendingResolver = null;
        this.pendingRejecter = null;
        resolver(res);
      }
    } else if (type === '!trap' || type === '!fatal') {
      const errorMsg = attributes['message'] ?? 'RouterOS command failed';
      if (this.pendingRejecter) {
        this.currentResponses = [];
        const rejecter = this.pendingRejecter;
        this.pendingResolver = null;
        this.pendingRejecter = null;
        rejecter(new Error(errorMsg));
      }
    }
  }

  private executeCommand(words: (string | Buffer)[], timeoutMs?: number): Promise<CommandResponse[]> {
    const run = this.commandQueue.then(
      () => this.executeCommandImmediate(words, timeoutMs),
      () => this.executeCommandImmediate(words, timeoutMs),
    );
    this.commandQueue = run.catch(() => undefined);
    return run;
  }

  private async executeCommandImmediate(
    words: (string | Buffer)[],
    timeoutMs?: number,
  ): Promise<CommandResponse[]> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('Socket not initialized');
    }

    const effectiveTimeout = timeoutMs ?? this.config.timeoutMs ?? 15000;

    return new Promise<CommandResponse[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRejecter) {
          const timeoutErr = new Error(`RouterOS command timed out after ${effectiveTimeout}ms`);
          this.pendingResolver = null;
          this.pendingRejecter = null;
          // Destroy socket on timeout so stale partial/late frames cannot poison subsequent commands.
          void this.disconnect(timeoutErr);
          reject(timeoutErr);
        }
      }, effectiveTimeout);

      this.pendingResolver = (res) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingRejecter = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this.currentResponses = [];

      const encoded = RouterOsSocketProtocol.encodeSentence(words);
      this.socket!.write(encoded, (writeErr) => {
        if (writeErr && this.pendingRejecter) {
          clearTimeout(timer);
          const rejecter = this.pendingRejecter;
          this.pendingResolver = null;
          this.pendingRejecter = null;
          void this.disconnect(writeErr);
          rejecter(writeErr);
        }
      });
    });
  }


  // ===========================================================================
  // IMikrotikClient Implementation
  // ===========================================================================

  async ping(): Promise<boolean> {
    try {
      await this.connect();
      const res = await this.executeCommand(['/system/resource/print']);
      return res.some((r) => r.type === '!re' || r.type === '!done');
    } catch {
      return false;
    }
  }

  async getSystemResource(): Promise<RouterResource> {
    await this.connect();
    const responses = await this.executeCommand(['/system/resource/print']);
    const record = responses.find((r) => r.type === '!re')?.attributes ?? {};

    return {
      uptime: record['uptime'] ?? '0s',
      version: record['version'] ?? 'unknown',
      cpuLoad: parseInt(record['cpu-load'] ?? '0', 10),
      freeMemory: parseInt(record['free-memory'] ?? '0', 10),
      totalMemory: parseInt(record['total-memory'] ?? '0', 10),
      freeHdd: parseInt(record['free-hdd-space'] ?? '0', 10),
      totalHdd: parseInt(record['total-hdd-space'] ?? '0', 10),
      boardName: record['board-name'],
      architecture: record['architecture-name'],
      platform: record['platform'],
      model: record['board-name'] || record['platform'],
      factorySoftware: record['factory-software'],
    };
  }

  async listHotspotProfiles(): Promise<HotspotProfileItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/user/profile/print']);
    return mapHotspotUserProfileRows(responses);
  }

  /**
   * Read `/ip/hotspot/user/profile` with an explicit completeness verdict.
   *
   * Guarantees (see shared-types `profile-contract.ts`):
   *  - a `!trap`/`!fatal` rejects the promise (never an empty success);
   *  - rows without a usable `name` are REJECTED with a reason, never returned
   *    as a valid profile with `name: ''`;
   *  - attributes the router did not send stay `undefined` (absent) — they are
   *    never coerced to `1`, `false` or `''`;
   *  - attributes that are not modelled are preserved in `extra`, not dropped.
   */
  async readHotspotUserProfileProfiles(): Promise<
    RouterosReadResult<HotspotProfileItem>
  > {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/user/profile/print']);
    return buildHotspotUserProfileRead(this.config.deviceId ?? '', responses);
  }

  async createHotspotProfile(profile: HotspotProfileItem): Promise<string> {
    await this.connect();
    const words = ['/ip/hotspot/user/profile/add', `=name=${profile.name}`];
    if (profile.rateLimit !== undefined) words.push(`=rate-limit=${profile.rateLimit}`);
    if (profile.sessionTimeout !== undefined) words.push(`=session-timeout=${profile.sessionTimeout}`);
    if (profile.idleTimeout !== undefined) words.push(`=idle-timeout=${profile.idleTimeout}`);
    if (profile.keepaliveTimeout !== undefined) words.push(`=keepalive-timeout=${profile.keepaliveTimeout}`);
    if (profile.sharedUsers !== undefined) words.push(`=shared-users=${profile.sharedUsers}`);
    if (profile.addressPool !== undefined) words.push(`=address-pool=${profile.addressPool}`);
    if (profile.addMacCookie !== undefined) words.push(`=add-mac-cookie=${profile.addMacCookie ? 'yes' : 'no'}`);
    if (profile.macCookieTimeout !== undefined) words.push(`=mac-cookie-timeout=${profile.macCookieTimeout}`);
    if (profile.onLogin !== undefined) words.push(`=on-login=${profile.onLogin}`);

    try {
      const res = await this.executeCommand(words);
      const done = res.find((r) => r.type === '!done');
      return done?.attributes['ret'] ?? profile.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have profile with (such|this) name/i.test(msg)) {
        await this.updateHotspotProfile(profile.name, profile);
        return profile.name;
      }
      throw err;
    }
  }

  async updateHotspotProfile(name: string, profile: Partial<HotspotProfileItem>): Promise<void> {
    await this.connect();
    // Find profile ID by name
    const profiles = await this.listHotspotProfiles();
    const target = profiles.find((p) => p.name === name);
    if (!target?.id) throw new Error(`Profile '${name}' not found on router`);

    const words = ['/ip/hotspot/user/profile/set', `=.id=${target.id}`];
    if (profile.rateLimit !== undefined) words.push(`=rate-limit=${profile.rateLimit}`);
    if (profile.sessionTimeout !== undefined)
      words.push(`=session-timeout=${profile.sessionTimeout}`);
    if (profile.idleTimeout !== undefined) words.push(`=idle-timeout=${profile.idleTimeout}`);
    if (profile.keepaliveTimeout !== undefined)
      words.push(`=keepalive-timeout=${profile.keepaliveTimeout}`);
    if (profile.sharedUsers !== undefined) words.push(`=shared-users=${profile.sharedUsers}`);
    if (profile.addressPool !== undefined) words.push(`=address-pool=${profile.addressPool}`);
    if (profile.addMacCookie !== undefined) words.push(`=add-mac-cookie=${profile.addMacCookie ? 'yes' : 'no'}`);
    if (profile.macCookieTimeout !== undefined) words.push(`=mac-cookie-timeout=${profile.macCookieTimeout}`);
    if (profile.onLogin !== undefined) words.push(`=on-login=${profile.onLogin}`);

    await this.executeCommand(words);
  }

  async deleteHotspotProfile(name: string): Promise<void> {
    await this.connect();
    const profiles = await this.listHotspotProfiles();
    const target = profiles.find((p) => p.name === name);
    if (!target?.id) return;

    await this.executeCommand(['/ip/hotspot/user/profile/remove', `=.id=${target.id}`]);
  }

  async listHotspotUsers(): Promise<HotspotUserItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/user/print']);
    return mapHotspotUserSentences(responses);
  }

  async getHotspotUser(nameOrId: string): Promise<HotspotUserItem | null> {
    await this.connect();
    const query = nameOrId.startsWith('*') ? `?=.id=${nameOrId}` : `?name=${nameOrId}`;
    const responses = await this.executeCommand(['/ip/hotspot/user/print', query]);
    const r = responses.find((resp) => resp.type === '!re');
    if (!r) return null;
    return mapHotspotUserRow(r.attributes ?? {});
  }

  async createHotspotUser(user: HotspotUserItem): Promise<string> {
    await this.connect();
    const words = ['/ip/hotspot/user/add', `=name=${user.name}`];
    if (user.password) words.push(`=password=${user.password}`);
    if (user.profile) words.push(`=profile=${user.profile}`);
    if (user.server) words.push(`=server=${user.server}`);
    if (user.macAddress) words.push(`=mac-address=${user.macAddress}`);
    if (user.limitUptime) words.push(`=limit-uptime=${user.limitUptime}`);
    if (user.limitBytesTotal !== undefined)
      words.push(`=limit-bytes-total=${user.limitBytesTotal}`);
    if (user.comment) words.push(`=comment=${user.comment}`);
    if (user.disabled !== undefined) words.push(`=disabled=${user.disabled ? 'yes' : 'no'}`);

    const res = await this.executeCommand(words);
    const done = res.find((r) => r.type === '!done');
    return done?.attributes['ret'] ?? user.name;
  }

  async updateHotspotUser(name: string, user: Partial<HotspotUserItem>): Promise<void> {
    await this.connect();
    const users = await this.listHotspotUsers();
    const target = users.find((u) => u.name === name);
    if (!target?.id) throw new Error(`Hotspot user '${name}' not found on router`);

    const words = ['/ip/hotspot/user/set', `=.id=${target.id}`];
    if (user.password !== undefined) words.push(`=password=${user.password}`);
    if (user.profile) words.push(`=profile=${user.profile}`);
    if (user.limitUptime) words.push(`=limit-uptime=${user.limitUptime}`);
    if (user.comment) words.push(`=comment=${user.comment}`);
    if (user.limitBytesTotal !== undefined && user.limitBytesTotal !== null) {
      words.push(`=limit-bytes-total=${user.limitBytesTotal}`);
    }
    if (user.disabled !== undefined) {
      words.push(`=disabled=${user.disabled ? 'yes' : 'no'}`);
    }

    if (words.length > 2) {
      await this.executeCommand(words);
    }

    if (user.limitUptime === null) {
      await this.executeCommand([
        '/ip/hotspot/user/unset',
        `=.id=${target.id}`,
        '=value-name=limit-uptime',
      ]);
    }
    if (user.limitBytesTotal === null) {
      await this.executeCommand([
        '/ip/hotspot/user/unset',
        `=.id=${target.id}`,
        '=value-name=limit-bytes-total',
      ]);
    }
  }

  async disableHotspotUser(name: string): Promise<void> {
    await this.connect();
    const users = await this.listHotspotUsers();
    const target = users.find((u) => u.name === name);
    if (target?.id) {
      await this.executeCommand(['/ip/hotspot/user/set', `=.id=${target.id}`, '=disabled=yes']);
    }
  }

  async enableHotspotUser(name: string): Promise<void> {
    await this.connect();
    const users = await this.listHotspotUsers();
    const target = users.find((u) => u.name === name);
    if (target?.id) {
      await this.executeCommand(['/ip/hotspot/user/set', `=.id=${target.id}`, '=disabled=no']);
    }
  }

  async deleteHotspotUser(name: string): Promise<void> {
    await this.connect();
    const users = await this.listHotspotUsers();
    const target = users.find((u) => u.name === name);
    if (!target?.id) {
      throw new Error(`Hotspot user '${name}' not found on router`);
    }
    await this.executeCommand(['/ip/hotspot/user/remove', `=.id=${target.id}`]);
  }

  async listActiveSessions(): Promise<HotspotActiveSessionItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/active/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'] ?? '',
        user: r.attributes['user'] ?? '',
        address: r.attributes['address'] ?? '',
        macAddress: r.attributes['mac-address'] ?? '',
        uptime: r.attributes['uptime'] ?? '0s',
        bytesIn: parseInt(r.attributes['bytes-in'] ?? '0', 10),
        bytesOut: parseInt(r.attributes['bytes-out'] ?? '0', 10),
        sessionId: r.attributes['session-id'],
        server: r.attributes['server'],
        loginBy: r.attributes['login-by'],
        sessionTimeLeft: r.attributes['session-time-left'],
        idleTime: r.attributes['idle-time'],
        limitBytesTotal: r.attributes['limit-bytes-total']
          ? parseInt(r.attributes['limit-bytes-total'], 10)
          : undefined,
      }));
  }

  async removeActiveSession(sessionOrUserId: string): Promise<void> {
    await this.connect();
    const activeList = await this.listActiveSessions();
    const match = activeList.find(
      (s) =>
        s.id === sessionOrUserId ||
        s.user === sessionOrUserId ||
        s.address === sessionOrUserId ||
        s.sessionId === sessionOrUserId ||
        s.macAddress.toLowerCase() === sessionOrUserId.toLowerCase(),
    );
    const targetId = match?.id ?? sessionOrUserId;
    await this.executeCommand(['/ip/hotspot/active/remove', `=.id=${targetId}`]);
  }

  async reboot(): Promise<void> {
    await this.connect();
    await this.executeCommand(['/system/reboot']);
  }

  async setAntiTethering(enabled: boolean): Promise<void> {
    await this.connect();
    const mangles = await this.executeCommand(['/ip/firewall/mangle/print']);
    const target = mangles
      .filter((r) => r.type === '!re')
      .find((r) => r.attributes['comment'] === 'SudaFi_Anti_Tethering_TTL');

    if (enabled) {
      if (target?.attributes['.id']) {
        await this.executeCommand([
          '/ip/firewall/mangle/set',
          `numbers=${target.attributes['.id']}`,
          '=disabled=no',
        ]);
      } else {
        await this.executeCommand([
          '/ip/firewall/mangle/add',
          '=chain=postrouting',
          '=action=change-ttl',
          '=new-ttl=set:1',
          '=comment=SudaFi_Anti_Tethering_TTL',
          '=disabled=no',
        ]);
      }
    } else {
      if (target?.attributes['.id']) {
        await this.executeCommand([
          '/ip/firewall/mangle/set',
          `numbers=${target.attributes['.id']}`,
          '=disabled=yes',
        ]);
      }
    }
  }

  async setEmergencyLock(locked: boolean): Promise<void> {
    await this.connect();
    const filters = await this.executeCommand(['/ip/firewall/filter/print']);
    const target = filters
      .filter((r) => r.type === '!re')
      .find((r) => r.attributes['comment'] === 'SudaFi_Emergency_Lock');

    if (locked) {
      if (target?.attributes['.id']) {
        await this.executeCommand([
          '/ip/firewall/filter/set',
          `numbers=${target.attributes['.id']}`,
          '=disabled=no',
        ]);
      } else {
        await this.executeCommand([
          '/ip/firewall/filter/add',
          '=chain=forward',
          '=action=drop',
          '=comment=SudaFi_Emergency_Lock',
          '=disabled=no',
        ]);
      }
    } else {
      if (target?.attributes['.id']) {
        await this.executeCommand([
          '/ip/firewall/filter/set',
          `numbers=${target.attributes['.id']}`,
          '=disabled=yes',
        ]);
      }
    }
  }

  async createBackup(
    name?: string,
    password?: string,
  ): Promise<{ filename: string; size?: number; creationTime?: string }> {
    await this.connect();
    const safeName = (name || `sudafi_backup_${Date.now()}`)
      .replace(/\.backup$/i, '')
      .replace(/[^a-zA-Z0-9_-]/g, '_');

    if (!password || password.trim().length === 0) {
      throw new Error(
        'النسخ الاحتياطي غير المشفر غير مسموح به. يجب توفير كلمة مرور لتشفير النسخة الاحتياطية (AES) وحمايتها.',
      );
    }

    const words = ['/system/backup/save', `=name=${safeName}`, `=password=${password.trim()}`];
    await this.executeCommand(words);

    const expectedFilename = `${safeName}.backup`;
    let fileRecord: CommandResponse | undefined;

    // Verify actual file creation on router flash (retry up to 4 attempts)
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      try {
        const files = await this.executeCommand(['/file/print']);
        fileRecord = files
          .filter((r) => r.type === '!re')
          .find(
            (r) =>
              r.attributes['name'] === expectedFilename ||
              r.attributes['name'] === safeName,
          );
        if (fileRecord) {
          break;
        }
      } catch {
        // Retry
      }
    }

    if (!fileRecord) {
      throw new Error(
        `فشل التحقق من إنشاء ملف النسخة الاحتياطية (${expectedFilename}) على ذاكرة الراوتر. تحقق من مساحة القرص وصلاحية المستخدم.`,
      );
    }

    const size = fileRecord.attributes['size']
      ? parseInt(fileRecord.attributes['size'], 10)
      : undefined;
    const creationTime = fileRecord.attributes['creation-time'] || new Date().toISOString();

    return {
      filename: expectedFilename,
      size,
      creationTime,
    };
  }

  async listBackups(): Promise<RouterBackupItem[]> {
    await this.connect();
    const files = await this.executeCommand(['/file/print']);
    return files
      .filter((r) => r.type === '!re')
      .map((r) => r.attributes)
      .filter(
        (attr) =>
          attr['type'] === 'backup' ||
          (attr['name'] && attr['name'].toLowerCase().endsWith('.backup')),
      )
      .map((attr) => ({
        name: attr['name'] ?? '',
        size: attr['size'] ? parseInt(attr['size'], 10) : undefined,
        type: attr['type'] ?? 'backup',
        creationTime: attr['creation-time'] ?? '',
      }));
  }

  async downloadBackup(filename: string): Promise<Buffer> {
    const safeFilename = filename.replace(/[^a-zA-Z0-9_.-]/g, '');

    // Disallow cleartext HTTP credential transmission over non-loopback connections
    const isLoopback =
      this.config.host === 'localhost' ||
      this.config.host === '127.0.0.1' ||
      this.config.host === '::1';

    if (!this.config.useSsl && !isLoopback) {
      throw new Error(
        `لا يُسمح بإرسال بيانات اعتماد الراوتر عبر بروتوكول HTTP غير مشفر (${this.config.host}). يلزم تفعيل الاتصال المشفر (useSsl: true / HTTPS) لحماية بيانات الاعتماد من التنصت.`,
      );
    }

    const protocol = this.config.useSsl ? 'https' : 'http';
    const port = this.config.useSsl ? 443 : 80;
    const baseHttpUrl = `${protocol}://${this.config.host}:${port}`;
    const url = `${baseHttpUrl}/${encodeURIComponent(safeFilename)}`;

    const authHeader =
      'Basic ' +
      Buffer.from(`${this.config.username}:${this.config.password ?? ''}`).toString('base64');

    try {
      let response = await fetch(url, {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(15000),
      });

      // If file is stored under flash/ directory on some RouterBOARD models
      if (response.status === 404 && !safeFilename.startsWith('flash')) {
        const flashUrl = `${baseHttpUrl}/flash/${encodeURIComponent(safeFilename)}`;
        const flashResponse = await fetch(flashUrl, {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(15000),
        });
        if (flashResponse.ok) {
          response = flashResponse;
        }
      }

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText} from RouterOS web server`,
        );
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        throw new Error(`استجاب الراوتر بنوع محتوى غير متوقع (${contentType}) بدلاً من ملف ثنائي.`);
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const expectedLen = parseInt(contentLengthHeader, 10);
        if (!isNaN(expectedLen) && expectedLen > 0 && buffer.length !== expectedLen) {
          throw new Error(
            `حجم بايتات الملف المستلم (${buffer.length}) لا يطابق Content-Length (${expectedLen}). انقطع الاتصال أثناء النقل.`,
          );
        }
      }

      // Verify the buffer is binary and not an HTML error page or JSON error
      const headerSample = buffer.subarray(0, 50).toString('utf8').toLowerCase();
      if (headerSample.includes('<!doctype') || headerSample.includes('<html') || headerSample.startsWith('{')) {
        throw new Error('Router returned an HTML error page or JSON instead of a binary backup file');
      }

      return buffer;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `تعذر تنزيل ملف النسخة الاحتياطية (${safeFilename}) من الراوتر (${this.config.host}): ${errMsg}. النسخة محفوظة داخل ذاكرة الراوتر في Files.`,
      );
    }
  }

  async restoreBackup(
    filename: string,
    password?: string,
  ): Promise<{ success: boolean; message: string; rebootTriggered: boolean; targetFileName?: string }> {
    await this.connect();
    const safeFilename = filename
      .replace(/[^a-zA-Z0-9_.\-\/]/g, '')
      .replace(/\.{2,}/g, '')
      .replace(/^\/+/, '');

    // 1. Verify file exists on router
    const files = await this.executeCommand(['/file/print']);
    const target = files
      .filter((r) => r.type === '!re')
      .find(
        (r) =>
          r.attributes['name'] === safeFilename ||
          r.attributes['name'] === safeFilename.replace(/\.backup$/i, '') ||
          r.attributes['name'] === `flash/${safeFilename}` ||
          r.attributes['name'] === `flash/${safeFilename.replace(/\.backup$/i, '')}`,
      );

    if (!target) {
      throw new Error(`ملف النسخة الاحتياطية (${safeFilename}) غير موجود على ذاكرة الراوتر.`);
    }

    const matchedFullName = target.attributes['name'] ?? safeFilename;
    // In RouterOS 6, backup load strictly requires the name without .backup (it automatically appends .backup)
    // In RouterOS 7, it accepts both, but stripping .backup is universally compatible.
    const nameWithoutExt = matchedFullName.replace(/\.backup$/i, '');
    const candidateNames = [nameWithoutExt, matchedFullName];

    let lastError: Error | null = null;
    let commandDispatched = false;

    for (const loadName of candidateNames) {
      const words = ['/system/backup/load', `=name=${loadName}`];
      if (password && password.trim().length > 0) {
        words.push(`=password=${password.trim()}`);
      }

      try {
        await this.executeCommand(words);
        commandDispatched = true;
        break;
      } catch (loadErr) {
        const errMsg = loadErr instanceof Error ? loadErr.message : String(loadErr);
        // Explicit RouterOS traps (e.g. wrong password, action failed, corrupt file) MUST NOT be treated as reboots
        const isTrapError =
          errMsg.toLowerCase().includes('trap') ||
          errMsg.toLowerCase().includes('wrong password') ||
          errMsg.toLowerCase().includes('corrupted') ||
          errMsg.toLowerCase().includes('invalid password');

        if (isTrapError) {
          throw new Error(`فشل تنفيذ الاستعادة من الراوتر: ${errMsg}`);
        }

        // If it's a file not found trap on the first candidate, try the second candidate
        if (errMsg.toLowerCase().includes('file not found') || errMsg.toLowerCase().includes('no such file')) {
          lastError = loadErr instanceof Error ? loadErr : new Error(errMsg);
          continue;
        }

        // Check if connection was severed after the command was received by the router (reboot signal)
        const isSocketDrop =
          errMsg.toLowerCase().includes('closed') ||
          errMsg.toLowerCase().includes('reset') ||
          errMsg.toLowerCase().includes('end of stream') ||
          errMsg.toLowerCase().includes('socket') ||
          errMsg.toLowerCase().includes('econnreset') ||
          errMsg.toLowerCase().includes('timeout');

        if (isSocketDrop) {
          commandDispatched = true;
          break;
        }

        throw loadErr;
      }
    }

    if (!commandDispatched) {
      throw lastError || new Error(`تعذر تحميل النسخة الاحتياطية (${safeFilename}) على الراوتر`);
    }

    return {
      success: true,
      message: `تم إرسال أمر استعادة النسخة الاحتياطية (${safeFilename}) وبدأت إعادة تشغيل الراوتر. لا تكتمل الاستعادة إلا بعد عودة الراوتر للعمل ومطابقة إعداداته.`,
      rebootTriggered: true,
      targetFileName: matchedFullName,
    };
  }

  async listInterfaces(): Promise<RouterInterfaceItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        type: r.attributes['type'] ?? 'unknown',
        running: r.attributes['running'] === 'true',
        disabled: r.attributes['disabled'] === 'true',
        macAddress: r.attributes['mac-address'],
        comment: r.attributes['comment'],
        mtu: r.attributes['mtu'] ? parseInt(r.attributes['mtu'], 10) : undefined,
      }));
  }

  async listBridges(): Promise<RouterBridgeItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/bridge/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listBridgePorts(): Promise<RouterBridgePortItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/bridge/port/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        bridge: r.attributes['bridge'] ?? '',
        interface: r.attributes['interface'] ?? '',
        horizon: r.attributes['horizon'] ? parseInt(r.attributes['horizon'], 10) : undefined,
        disabled: r.attributes['disabled'] === 'true',
      }));
  }

  async listIpAddresses(): Promise<RouterIpAddressItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/address/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        address: r.attributes['address'] ?? '',
        network: r.attributes['network'] ?? '',
        interface: r.attributes['interface'] ?? '',
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listDhcpClients(): Promise<RouterDhcpClientItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/dhcp-client/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        interface: r.attributes['interface'] ?? '',
        status: r.attributes['status'],
        address: r.attributes['address'],
        gateway: r.attributes['gateway'],
        disabled: r.attributes['disabled'] === 'true',
        addDefaultRoute: r.attributes['add-default-route'] === 'yes',
        usePeerDns: r.attributes['use-peer-dns'] === 'yes',
        comment: r.attributes['comment'],
      }));
  }

  async listDhcpServers(): Promise<RouterDhcpServerItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/dhcp-server/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        interface: r.attributes['interface'] ?? '',
        addressPool: r.attributes['address-pool'],
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listDhcpLeases(): Promise<RouterDhcpLeaseItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/dhcp-server/lease/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        address: r.attributes['active-address'] || r.attributes['address'] || '',
        macAddress: r.attributes['active-mac-address'] || r.attributes['mac-address'] || '',
        hostName: r.attributes['host-name'],
        server: r.attributes['server'],
        status: r.attributes['status'],
        expiresAfter: r.attributes['expires-after'],
        lastSeen: r.attributes['last-seen'],
        activeAddress: r.attributes['active-address'],
        activeMacAddress: r.attributes['active-mac-address'],
        comment: r.attributes['comment'],
        disabled: r.attributes['disabled'] === 'true',
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listArpTable(): Promise<RouterArpItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/arp/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        address: r.attributes['address'] ?? '',
        macAddress: r.attributes['mac-address'] ?? '',
        interface: r.attributes['interface'],
        complete: r.attributes['complete'] === 'true',
        disabled: r.attributes['disabled'] === 'true',
        dynamic: r.attributes['dynamic'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listNeighbors(): Promise<RouterNeighborItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/neighbor/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        interface: r.attributes['interface'],
        address: r.attributes['address4'] || r.attributes['address'],
        macAddress: r.attributes['mac-address'],
        identity: r.attributes['identity'],
        platform: r.attributes['platform'],
        version: r.attributes['version'],
        board: r.attributes['board'],
        uptime: r.attributes['uptime'],
        age: r.attributes['age'],
      }));
  }

  async listNatRules(): Promise<RouterNatRuleItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/firewall/nat/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        chain: r.attributes['chain'] ?? '',
        action: r.attributes['action'] ?? '',
        outInterface: r.attributes['out-interface'],
        protocol: r.attributes['protocol'],
        dstPort: r.attributes['dst-port'],
        toPorts: r.attributes['to-ports'],
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listMangleRules(): Promise<
    Array<{ id?: string; chain?: string; action?: string; outInterface?: string; comment?: string; disabled?: boolean }>
  > {
    await this.connect();
    const responses = await this.executeCommand(['/ip/firewall/mangle/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        chain: r.attributes['chain'] ?? '',
        action: r.attributes['action'] ?? '',
        outInterface: r.attributes['out-interface'],
        comment: r.attributes['comment'],
        disabled: r.attributes['disabled'] === 'true',
      }));
  }

  async listFilterRules(): Promise<
    Array<{
      id?: string;
      chain?: string;
      action?: string;
      inInterface?: string;
      protocol?: string;
      dstPort?: string;
      comment?: string;
      disabled?: boolean;
    }>
  > {
    await this.connect();
    const responses = await this.executeCommand(['/ip/firewall/filter/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        chain: r.attributes['chain'] ?? '',
        action: r.attributes['action'] ?? '',
        inInterface: r.attributes['in-interface'],
        protocol: r.attributes['protocol'],
        dstPort: r.attributes['dst-port'],
        comment: r.attributes['comment'],
        disabled: r.attributes['disabled'] === 'true',
      }));
  }

  async listRoutes(): Promise<RouterRouteItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/route/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        dstAddress: r.attributes['dst-address'] ?? '',
        gateway: r.attributes['gateway'],
        gatewayStatus: r.attributes['gateway-status'],
        immediateGw: r.attributes['immediate-gw'],
        distance: r.attributes['distance'] ? parseInt(r.attributes['distance'], 10) : undefined,
        routingTable: r.attributes['routing-table'],
        active: r.attributes['active'] === 'true',
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
        dynamic: r.attributes['dynamic'] === 'true',
      }));
  }

  async listHotspotServers(): Promise<RouterHotspotServerItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        interface: r.attributes['interface'] ?? '',
        profile: r.attributes['profile'],
        addressPool: r.attributes['address-pool'],
        disabled: r.attributes['disabled'] === 'true',
        invalid: r.attributes['invalid'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async pingHost(host: string, count = 3): Promise<RouterPingResult> {
    await this.connect();
    const responses = await this.executeCommand([
      '/ping',
      `=address=${host}`,
      `=count=${count}`,
    ]);
    const reResponses = responses.filter((r) => r.type === '!re');
    const received = reResponses.filter((r) => {
      const rec = parseInt(r.attributes['received'] ?? '0', 10);
      return rec > 0 || r.attributes['status'] === undefined;
    }).length;
    const loss = count > 0 ? Math.round(((count - received) / count) * 100) : 100;
    const rtts = reResponses
      .map((r) => parseFloat(r.attributes['avg-rtt'] ?? r.attributes['time'] ?? '0'))
      .filter((t) => t > 0);
    const avgRtt = rtts.length > 0 ? rtts.reduce((a, b) => a + b, 0) / rtts.length : undefined;

    return {
      host,
      packetsSent: count,
      packetsReceived: received,
      packetLossPercent: loss,
      avgRttMs: avgRtt,
      isReachable: received > 0,
    };
  }

  async runRawCommand(words: string[]): Promise<any> {
    await this.connect();
    return this.executeCommand(words);
  }

  async getSystemIdentity(): Promise<string> {
    await this.connect();
    const responses = await this.executeCommand(['/system/identity/print']);
    const record = responses.find((r) => r.type === '!re')?.attributes ?? {};
    return record['name'] ?? 'MikroTik';
  }

  async getRouterboardInfo(): Promise<RouterboardInfo> {
    await this.connect();
    try {
      const responses = await this.executeCommand(['/system/routerboard/print']);
      const record = responses.find((r) => r.type === '!re')?.attributes ?? {};
      return {
        model: record['model'],
        serialNumber: record['serial-number'],
        firmwareType: record['firmware-type'],
        currentFirmware: record['current-firmware'],
        upgradeFirmware: record['upgrade-firmware'],
        factoryFirmware: record['factory-firmware'],
      };
    } catch {
      return {};
    }
  }

  async listPackages(): Promise<RouterPackageItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/system/package/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        version: r.attributes['version'],
        disabled: r.attributes['disabled'] === 'true',
        scheduled: r.attributes['scheduled'],
      }));
  }

  async listVlans(): Promise<RouterVlanItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/vlan/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        vlanId: parseInt(r.attributes['vlan-id'] ?? '0', 10),
        interface: r.attributes['interface'] ?? '',
        disabled: r.attributes['disabled'] === 'true',
        running: r.attributes['running'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listWirelessInterfaces(): Promise<RouterWirelessInterfaceItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/wireless/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        defaultName: r.attributes['default-name'],
        ssid: r.attributes['ssid'],
        mode: r.attributes['mode'],
        band: r.attributes['band'],
        frequency: r.attributes['frequency'],
        securityProfile: r.attributes['security-profile'],
        wpsMode: r.attributes['wps-mode'],
        country: r.attributes['country'],
        disabled: r.attributes['disabled'] === 'true',
        running: r.attributes['running'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listWifiInterfaces(): Promise<RouterWifiInterfaceItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/wifi/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        defaultName: r.attributes['default-name'],
        ssid: r.attributes['configuration.ssid'] ?? r.attributes['ssid'],
        mode: r.attributes['configuration.mode'] ?? r.attributes['mode'],
        country: r.attributes['configuration.country'] ?? r.attributes['country'],
        securityAuthenticationTypes: r.attributes['security.authentication-types'],
        disabled: r.attributes['disabled'] === 'true',
        running: r.attributes['running'] === 'true',
        masterInterface: r.attributes['master-interface'],
        comment: r.attributes['comment'],
      }));
  }

  async listPools(): Promise<RouterIpPoolItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/pool/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        ranges: r.attributes['ranges'] ?? '',
        nextPool: r.attributes['next-pool'],
        comment: r.attributes['comment'],
      }));
  }

  async listDhcpNetworks(): Promise<RouterDhcpNetworkItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/dhcp-server/network/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        address: r.attributes['address'] ?? '',
        gateway: r.attributes['gateway'],
        dnsServer: r.attributes['dns-server'],
        domain: r.attributes['domain'],
        comment: r.attributes['comment'],
      }));
  }

  async getDnsConfig(): Promise<RouterDnsConfigItem> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/dns/print']);
    const record = responses.find((r) => r.type === '!re')?.attributes ?? {};
    return {
      servers: record['servers'] ? record['servers'].split(',').map((s) => s.trim()).filter(Boolean) : [],
      dynamicServers: record['dynamic-servers']
        ? record['dynamic-servers'].split(',').map((s) => s.trim()).filter(Boolean)
        : [],
      allowRemoteRequests: record['allow-remote-requests'] === 'true',
      cacheSize: record['cache-size'] ? parseInt(record['cache-size'], 10) : undefined,
    };
  }

  async listHotspotServerProfiles(): Promise<RouterHotspotServerProfileItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/ip/hotspot/profile/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        hotspotAddress: r.attributes['hotspot-address'],
        dnsName: r.attributes['dns-name'],
        htmlDirectory: r.attributes['html-directory'],
        loginBy: r.attributes['login-by'],
        httpCookieLifetime: r.attributes['http-cookie-lifetime'],
        useRadius: r.attributes['use-radius'] === 'true',
        isDefault: r.attributes['default'] === 'true',
      }));
  }

  async listQueueTypes(): Promise<RouterQueueTypeItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/queue/type/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        kind: r.attributes['kind'] ?? '',
        isDefault: r.attributes['default'] === 'true',
      }));
  }

  async listSimpleQueues(): Promise<import('../interfaces/mikrotik-client.interface').RouterSimpleQueueItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/queue/simple/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        target: r.attributes['target'],
        maxLimit: r.attributes['max-limit'],
        limitAt: r.attributes['limit-at'],
        burstLimit: r.attributes['burst-limit'],
        burstThreshold: r.attributes['burst-threshold'],
        burstTime: r.attributes['burst-time'],
        bytes: r.attributes['bytes'],
        packets: r.attributes['packets'],
        rate: r.attributes['rate'],
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listSchedulers(): Promise<RouterSchedulerItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/system/scheduler/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        interval: r.attributes['interval'],
        startDate: r.attributes['start-date'],
        startTime: r.attributes['start-time'],
        onEvent: r.attributes['on-event'],
        disabled: r.attributes['disabled'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listNtpServers(): Promise<RouterNtpServerItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/system/ntp/client/servers/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        address: r.attributes['address'] ?? '',
        disabled:
          r.attributes.disabled === undefined
            ? undefined
            : r.attributes.disabled === 'yes',
      }));
  }

  async listFiles(): Promise<RouterBackupItem[]> {
    await this.connect();
    const files = await this.executeCommand(['/file/print']);
    return files
      .filter((r) => r.type === '!re')
      .map((r) => ({
        name: r.attributes['name'] ?? '',
        size: r.attributes['size'] ? parseInt(r.attributes['size'], 10) : undefined,
        type: r.attributes['type'] ?? '',
        creationTime: r.attributes['creation-time'] ?? '',
      }));
  }

  async createRscExport(
    name?: string,
    redactSensitive = true,
  ): Promise<{ filename: string; size?: number; creationTime?: string }> {
    await this.connect();
    const safeName = (name || `sudafi_export_${Date.now()}`)
      .replace(/\.rsc$/i, '')
      .replace(/[^a-zA-Z0-9_-]/g, '_');

    const words = ['/export', `=file=${safeName}`];
    if (redactSensitive) {
      words.push('=show-sensitive=no');
    }

    try {
      await this.executeCommand(words);
    } catch (err) {
      // Fallback for RouterOS 6.x where /export uses default redacted export without show-sensitive param
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown parameter|invalid.*show-sensitive|expected end of command/i.test(msg)) {
        await this.executeCommand(['/export', `=file=${safeName}`]);
      } else {
        throw err;
      }
    }

    const expectedFilename = `${safeName}.rsc`;
    let fileRecord: CommandResponse | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      try {
        const files = await this.executeCommand(['/file/print']);
        fileRecord = files
          .filter((r) => r.type === '!re')
          .find(
            (r) =>
              r.attributes['name'] === expectedFilename ||
              r.attributes['name'] === `flash/${expectedFilename}`,
          );
        if (fileRecord) break;
      } catch {
        // Retry poll
      }
    }

    if (!fileRecord) {
      throw new Error(
        `فشل التحقق من إنشاء ملف التصدير النصي (${expectedFilename}) على ذاكرة الراوتر.`,
      );
    }

    return {
      filename: fileRecord.attributes['name'] || expectedFilename,
      size: fileRecord.attributes['size'] ? parseInt(fileRecord.attributes['size'], 10) : undefined,
      creationTime: fileRecord.attributes['creation-time'] || new Date().toISOString(),
    };
  }

  async downloadFile(filename: string): Promise<Buffer> {
    return downloadRouterFileOverHttp({
      host: this.config.host,
      port: this.config.useSsl ? 443 : 80,
      useSsl: Boolean(this.config.useSsl),
      username: this.config.username,
      password: this.config.password,
      filename,
    });
  }

  async listBondingInterfaces(): Promise<RouterBondingItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/bonding/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        slaves: (r.attributes['slaves'] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        mode: r.attributes['mode'],
        disabled: r.attributes['disabled'] === 'true',
        running: r.attributes['running'] === 'true',
        comment: r.attributes['comment'],
      }));
  }

  async listPppoeClients(): Promise<RouterPppoeClientItem[]> {
    await this.connect();
    const responses = await this.executeCommand(['/interface/pppoe-client/print']);
    return responses
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        interface: r.attributes['interface'] ?? '',
        disabled: r.attributes['disabled'] === 'true',
        running: r.attributes['running'] === 'true',
        addDefaultRoute: r.attributes['add-default-route'] === 'yes',
        comment: r.attributes['comment'],
      }));
  }

  async fetchFileFromUrl(url: string, dstPath: string): Promise<{ filename: string }> {
    if (!url || !url.toLowerCase().startsWith('https://')) {
      throw new Error('يُشترط استخدام رابط HTTPS موثق لتحميل النسخة الاحتياطية إلى الراوتر.');
    }
    const safeDst = dstPath.replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!safeDst) {
      throw new Error('اسم الملف الوجهة غير صالح على ذاكرة الراوتر.');
    }
    await this.connect();
    await this.executeCommand([
      '/tool/fetch',
      `=url=${url}`,
      '=mode=https',
      `=dst-path=${safeDst}`,
    ]);
    return { filename: safeDst };
  }

  // =========================================================================
  // File Management
  // =========================================================================

  async uploadFile(
    filename: string,
    content: Buffer | string,
  ): Promise<{ filename: string; size: number }> {
    await this.connect();
    const cleanFilename = filename.replace(/^\/+/, '').trim();
    if (!cleanFilename || cleanFilename.includes('..')) {
      throw new Error(`Invalid file name: "${filename}"`);
    }

    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

    // 1. Check if file exists on router
    const files = await this.executeCommand(['/file/print']);
    const existing = files
      .filter((r) => r.type === '!re')
      .find(
        (r) =>
          r.attributes['name'] === cleanFilename ||
          r.attributes['name'] === `flash/${cleanFilename}`,
      );

    let targetId = existing?.attributes['.id'];

    if (!targetId) {
      // Create file via /file/print with file parameter
      try {
        await this.executeCommand(['/file/print', `=file=${cleanFilename}`]);
      } catch {
        // Fallback: some ROS versions require plain file creation
        try {
          await this.executeCommand(['/file/add', `=name=${cleanFilename}`]);
        } catch (_) {}
      }

      // Re-scan to get newly assigned .id
      await new Promise((res) => setTimeout(res, 300));
      const postFiles = await this.executeCommand(['/file/print']);
      const created = postFiles
        .filter((r) => r.type === '!re')
        .find(
          (r) =>
            r.attributes['name'] === cleanFilename ||
            r.attributes['name'] === `flash/${cleanFilename}`,
        );
      targetId = created?.attributes['.id'];
    }

    if (targetId) {
      const contentsWord = Buffer.concat([Buffer.from('=contents='), buf]);
      await this.executeCommand(['/file/set', `=.id=${targetId}`, contentsWord]);
    }

    return { filename: cleanFilename, size: buf.length };
  }

  async deleteFile(filename: string): Promise<void> {
    await this.connect();
    const cleanFilename = filename.replace(/^\/+/, '').trim();
    const files = await this.executeCommand(['/file/print']);
    const target = files
      .filter((r) => r.type === '!re')
      .find(
        (r) =>
          r.attributes['name'] === cleanFilename ||
          r.attributes['name'] === `flash/${cleanFilename}`,
      );

    if (target?.attributes['.id']) {
      await this.executeCommand(['/file/remove', `=.id=${target.attributes['.id']}`]);
    }
  }

  // =========================================================================
  // PPPoE / PPP Management
  // =========================================================================

  async listPppProfiles(): Promise<RouterPppProfileItem[]> {
    await this.connect();
    const res = await this.executeCommand(['/ppp/profile/print']);
    return mapPppProfileRows(res);
  }

  /**
   * Read `/ppp/profile` with an explicit completeness verdict.
   *
   * `only-one` is a boolean that RouterOS OMITS when it holds the default.
   * `=== 'yes'` therefore turned every omitted value into `false`, while the
   * Flutter model defaulted the same absence to `true` — two contradictory
   * answers for one row. The mapper now leaves an omitted `only-one` as
   * `undefined` (absent) so neither side invents a value.
   */
  async readPppProfiles(): Promise<RouterosReadResult<RouterPppProfileItem>> {
    await this.connect();
    const res = await this.executeCommand(['/ppp/profile/print']);
    return buildPppProfileRead(this.config.deviceId ?? '', res);
  }

  async createPppProfile(profile: RouterPppProfileItem): Promise<string> {
    await this.connect();
    const words = ['/ppp/profile/add', `=name=${profile.name}`];
    if (profile.localAddress) words.push(`=local-address=${profile.localAddress}`);
    if (profile.remoteAddress) words.push(`=remote-address=${profile.remoteAddress}`);
    if (profile.rateLimit) words.push(`=rate-limit=${profile.rateLimit}`);
    if (profile.dnsServer) words.push(`=dns-server=${profile.dnsServer}`);
    if (profile.onlyOne !== undefined) {
      words.push(`=only-one=${profile.onlyOne ? 'yes' : 'no'}`);
    }
    if (profile.comment) words.push(`=comment=${profile.comment}`);

    try {
      const res = await this.executeCommand(words);
      const done = res.find((r) => r.type === '!done');
      return done?.attributes['ret'] ?? profile.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have profile with (such|this) name|already exists/i.test(msg)) {
        await this.updatePppProfile(profile.name, profile);
        return profile.name;
      }
      throw err;
    }
  }

  async updatePppProfile(name: string, profile: Partial<RouterPppProfileItem>): Promise<void> {
    await this.connect();
    const profiles = await this.listPppProfiles();
    const target = profiles.find((p) => p.name === name);
    if (!target?.id) throw new Error(`PPP profile '${name}' not found on router`);

    const words = ['/ppp/profile/set', `=.id=${target.id}`];
    if (profile.localAddress !== undefined) words.push(`=local-address=${profile.localAddress}`);
    if (profile.remoteAddress !== undefined) words.push(`=remote-address=${profile.remoteAddress}`);
    if (profile.rateLimit !== undefined) words.push(`=rate-limit=${profile.rateLimit}`);
    if (profile.dnsServer !== undefined) words.push(`=dns-server=${profile.dnsServer}`);
    if (profile.onlyOne !== undefined) {
      words.push(`=only-one=${profile.onlyOne ? 'yes' : 'no'}`);
    }
    if (profile.comment !== undefined) words.push(`=comment=${profile.comment}`);

    await this.executeCommand(words);
  }

  async deletePppProfile(name: string): Promise<void> {
    await this.connect();
    const profiles = await this.listPppProfiles();
    const target = profiles.find((p) => p.name === name);
    if (!target?.id) {
      throw new Error(`PPP profile '${name}' not found on router`);
    }
    await this.executeCommand(['/ppp/profile/remove', `=.id=${target.id}`]);
  }

  async listPppSecrets(): Promise<RouterPppSecretItem[]> {
    await this.connect();
    const res = await this.executeCommand(['/ppp/secret/print']);
    return res
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'],
        name: r.attributes['name'] ?? '',
        password: r.attributes['password'],
        service: r.attributes['service'] ?? 'any',
        profile: r.attributes['profile'] ?? 'default',
        localAddress: r.attributes['local-address'],
        remoteAddress: r.attributes['remote-address'],
        callerId: r.attributes['caller-id'],
        comment: r.attributes['comment'],
        disabled: r.attributes['disabled'] === 'true',
        lastLoggedOut: r.attributes['last-logged-out'],
        uptime: r.attributes['uptime'],
      }));
  }

  async createPppSecret(secret: RouterPppSecretItem): Promise<string> {
    await this.connect();
    const words = ['/ppp/secret/add', `=name=${secret.name}`];
    if (secret.password !== undefined) words.push(`=password=${secret.password}`);
    if (secret.service) words.push(`=service=${secret.service}`);
    if (secret.profile) words.push(`=profile=${secret.profile}`);
    if (secret.localAddress) words.push(`=local-address=${secret.localAddress}`);
    if (secret.remoteAddress) words.push(`=remote-address=${secret.remoteAddress}`);
    if (secret.callerId) words.push(`=caller-id=${secret.callerId}`);
    if (secret.comment) words.push(`=comment=${secret.comment}`);
    if (secret.disabled !== undefined) {
      words.push(`=disabled=${secret.disabled ? 'yes' : 'no'}`);
    }

    try {
      const res = await this.executeCommand(words);
      const done = res.find((r) => r.type === '!done');
      return done?.attributes['ret'] ?? secret.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have secret with (such|this) name|already exists/i.test(msg)) {
        await this.updatePppSecret(secret.name, secret);
        return secret.name;
      }
      throw err;
    }
  }

  async updatePppSecret(name: string, secret: Partial<RouterPppSecretItem>): Promise<void> {
    await this.connect();
    const secrets = await this.listPppSecrets();
    const target = secrets.find((s) => s.name === name);
    if (!target?.id) throw new Error(`PPP secret '${name}' not found on router`);

    const words = ['/ppp/secret/set', `=.id=${target.id}`];
    if (secret.password !== undefined) words.push(`=password=${secret.password}`);
    if (secret.service !== undefined) words.push(`=service=${secret.service}`);
    if (secret.profile !== undefined) words.push(`=profile=${secret.profile}`);
    if (secret.localAddress !== undefined) words.push(`=local-address=${secret.localAddress}`);
    if (secret.remoteAddress !== undefined) words.push(`=remote-address=${secret.remoteAddress}`);
    if (secret.callerId !== undefined) words.push(`=caller-id=${secret.callerId}`);
    if (secret.comment !== undefined) words.push(`=comment=${secret.comment}`);
    if (secret.disabled !== undefined) {
      words.push(`=disabled=${secret.disabled ? 'yes' : 'no'}`);
    }

    await this.executeCommand(words);
  }

  async deletePppSecret(name: string): Promise<void> {
    await this.connect();
    const secrets = await this.listPppSecrets();
    const target = secrets.find((s) => s.name === name);
    if (!target?.id) {
      throw new Error(`PPP secret '${name}' not found on router`);
    }
    await this.executeCommand(['/ppp/secret/remove', `=.id=${target.id}`]);
  }

  async enablePppSecret(name: string): Promise<void> {
    await this.connect();
    const secrets = await this.listPppSecrets();
    const target = secrets.find((s) => s.name === name);
    if (target?.id) {
      await this.executeCommand(['/ppp/secret/set', `=.id=${target.id}`, '=disabled=no']);
    }
  }

  async disablePppSecret(name: string): Promise<void> {
    await this.connect();
    const secrets = await this.listPppSecrets();
    const target = secrets.find((s) => s.name === name);
    if (target?.id) {
      await this.executeCommand(['/ppp/secret/set', `=.id=${target.id}`, '=disabled=yes']);
    }
  }

  async listPppActiveSessions(): Promise<RouterPppActiveSessionItem[]> {
    await this.connect();
    const res = await this.executeCommand(['/ppp/active/print']);
    return res
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'] ?? '',
        name: r.attributes['name'] ?? '',
        service: r.attributes['service'],
        callerId: r.attributes['caller-id'],
        address: r.attributes['address'],
        uptime: r.attributes['uptime'],
        encoding: r.attributes['encoding'],
        sessionId: r.attributes['session-id'],
        comment: r.attributes['comment'],
      }));
  }

  async removePppActiveSession(sessionOrUsername: string): Promise<void> {
    await this.connect();
    const activeList = await this.listPppActiveSessions();
    const match = activeList.find(
      (s) =>
        s.id === sessionOrUsername ||
        s.name === sessionOrUsername ||
        s.address === sessionOrUsername ||
        s.sessionId === sessionOrUsername ||
        s.callerId?.toLowerCase() === sessionOrUsername.toLowerCase(),
    );
    const targetId = match?.id ?? sessionOrUsername;
    await this.executeCommand(['/ppp/active/remove', `=.id=${targetId}`]);
  }
}

