import { mapHotspotUserRow } from '../routeros-user-mapper';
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
import { isValidRouterOsId } from '../../security/snapshot-integrity.util';
import { downloadRouterFileOverHttp } from '../utils/router-file-transfer.util';
import {
  mapHotspotUserProfileRows,
  mapPppProfileRows,
} from '../routeros-profile-mapper';
import type { ParsedRouterosSentence } from '../routeros-profile-mapper';

/**
 * Normalise a REST collection reply into the same sentence shape the binary
 * client produces, so ONE mapper serves both transports (RC-09 parity).
 *
 * REST returns either an array of attribute bags or a single bag; a REST error
 * body never reaches here because `request()` throws first — so a failed read
 * still rejects instead of becoming an empty list.
 */
function toSentences(list: unknown): ParsedRouterosSentence[] {
  const items = Array.isArray(list)
    ? list
    : list && typeof list === 'object'
      ? [list as Record<string, string>]
      : [];
  return items.map((item) => ({
    type: '!re' as const,
    attributes: (item ?? {}) as Record<string, string>,
  }));
}

export interface RouterOsRestConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  useSsl?: boolean;
  timeoutMs?: number;
}

export class RouterOsRestClient implements IMikrotikClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private connected = false;

  constructor(private readonly config: RouterOsRestConfig) {
    const protocol = config.useSsl ? 'https' : 'http';
    this.baseUrl = `${protocol}://${config.host}:${config.port}/rest`;
    const credentials = Buffer.from(`${config.username}:${config.password ?? ''}`, 'utf8').toString(
      'base64',
    );
    this.authHeader = `Basic ${credentials}`;
    this.timeoutMs = config.timeoutMs ?? 10000;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const isOk = await this.ping();
    if (!isOk) {
      this.connected = false;
      throw new Error(
        `Failed to reach MikroTik REST API at ${this.config.host}:${this.config.port}`,
      );
    }
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  private async request<T = unknown>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          Authorization: this.authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(options.headers ?? {}),
        },
      });

      clearTimeout(timer);

      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || response.status >= 500) {
          this.connected = false;
        }
        const errorText = await response.text();
        throw new Error(
          `MikroTik REST error (${response.status} ${response.statusText}): ${errorText}`,
        );
      }

      if (response.status === 204) {
        return undefined as unknown as T;
      }

      const text = await response.text();
      if (!text || text.trim() === '') {
        return undefined as unknown as T;
      }

      try {
        return JSON.parse(text) as T;
      } catch {
        return text as unknown as T;
      }
    } catch (err) {
      clearTimeout(timer);
      this.connected = false;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`MikroTik REST request to ${endpoint} failed: ${msg}`);
    }
  }

  private toArray<T>(res: unknown): T[] {
    if (!res) return [];
    if (Array.isArray(res)) return res as T[];
    if (typeof res === 'object' && Object.keys(res).length > 0) return [res as T];
    return [];
  }

  private isNotFoundError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /404|not found|no such item/i.test(msg);
  }

  // ===========================================================================
  // IMikrotikClient Implementation
  // ===========================================================================

  async ping(): Promise<boolean> {
    try {
      const res = await this.request<any>('/system/resource', {
        method: 'GET',
      });
      return res !== null && (typeof res === 'object' || Array.isArray(res));
    } catch {
      return false;
    }
  }

  async getSystemResource(): Promise<RouterResource> {
    const raw = await this.request<any>('/system/resource', {
      method: 'GET',
    });
    const list = this.toArray<Record<string, string>>(raw);
    const res = list.length > 0 ? list[0] : (typeof raw === 'object' && raw !== null ? raw : {});

    return {
      uptime: res['uptime'] ?? '0s',
      version: res['version'] ?? 'unknown',
      cpuLoad: parseInt(res['cpu-load'] ?? '0', 10),
      freeMemory: parseInt(res['free-memory'] ?? '0', 10),
      totalMemory: parseInt(res['total-memory'] ?? '0', 10),
      freeHdd: parseInt(res['free-hdd-space'] ?? '0', 10),
      totalHdd: parseInt(res['total-hdd-space'] ?? '0', 10),
      boardName: res['board-name'],
      architecture: res['architecture-name'],
      platform: res['platform'],
      model: res['board-name'] || res['platform'],
      factorySoftware: res['factory-software'],
    };
  }

  async listHotspotProfiles(): Promise<HotspotProfileItem[]> {
    const list = await this.request<any>('/ip/hotspot/user/profile', {
      method: 'GET',
    });

    // Same mapper as the binary API client — the two transports cannot drift.
    return mapHotspotUserProfileRows(toSentences(list));
  }

  async createHotspotProfile(profile: HotspotProfileItem): Promise<string> {
    const payload: Record<string, unknown> = {
      name: profile.name,
    };
    if (profile.rateLimit !== undefined) payload['rate-limit'] = profile.rateLimit;
    if (profile.sessionTimeout !== undefined) payload['session-timeout'] = profile.sessionTimeout;
    if (profile.idleTimeout !== undefined) payload['idle-timeout'] = profile.idleTimeout;
    if (profile.keepaliveTimeout !== undefined) payload['keepalive-timeout'] = profile.keepaliveTimeout;
    if (profile.sharedUsers !== undefined) payload['shared-users'] = Number(profile.sharedUsers);
    if (profile.addressPool !== undefined) payload['address-pool'] = profile.addressPool;
    if (profile.addMacCookie !== undefined) payload['add-mac-cookie'] = profile.addMacCookie;
    if (profile.macCookieTimeout !== undefined) payload['mac-cookie-timeout'] = profile.macCookieTimeout;
    if (profile.onLogin !== undefined) payload['on-login'] = profile.onLogin;

    try {
      const res = await this.request<Record<string, string>>('/ip/hotspot/user/profile', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });

      return (res && res['ret']) ? res['ret'] : profile.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have profile with (such|this) name/i.test(msg) || /409|already exists/i.test(msg)) {
        await this.updateHotspotProfile(profile.name, profile);
        return profile.name;
      }
      throw err;
    }
  }

  private async resolveIdByName(
    endpoint: string,
    name: string,
    nameField: string = 'name',
  ): Promise<string | null> {
    try {
      const list = await this.request<any>(endpoint, { method: 'GET' });
      const items = this.toArray<Record<string, string>>(list);
      const match = items.find((i) => i[nameField] === name || i['.id'] === name);
      return match?.['.id'] ?? null;
    } catch {
      return null;
    }
  }

  async updateHotspotProfile(name: string, profile: Partial<HotspotProfileItem>): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user/profile', name);
    if (!targetId) {
      throw new Error(`Hotspot profile '${name}' not found on router`);
    }

    const payload: Record<string, unknown> = {};
    if (profile.rateLimit !== undefined) payload['rate-limit'] = profile.rateLimit;
    if (profile.sessionTimeout !== undefined) payload['session-timeout'] = profile.sessionTimeout;
    if (profile.idleTimeout !== undefined) payload['idle-timeout'] = profile.idleTimeout;
    if (profile.keepaliveTimeout !== undefined) payload['keepalive-timeout'] = profile.keepaliveTimeout;
    if (profile.sharedUsers !== undefined) payload['shared-users'] = Number(profile.sharedUsers);
    if (profile.addressPool !== undefined) payload['address-pool'] = profile.addressPool;
    if (profile.addMacCookie !== undefined) payload['add-mac-cookie'] = profile.addMacCookie;
    if (profile.macCookieTimeout !== undefined) payload['mac-cookie-timeout'] = profile.macCookieTimeout;
    if (profile.onLogin !== undefined) payload['on-login'] = profile.onLogin;

    await this.request(`/ip/hotspot/user/profile/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deleteHotspotProfile(name: string): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user/profile', name);
    if (!targetId) {
      throw new Error(`Hotspot profile '${name}' not found on router`);
    }

    await this.request(`/ip/hotspot/user/profile/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }

  async listHotspotUsers(): Promise<HotspotUserItem[]> {
    const list = await this.request<any>('/ip/hotspot/user', {
      method: 'GET',
    });

    return this.toArray<Record<string, unknown>>(list)
      .map((item) => mapHotspotUserRow(item))
      .filter((item): item is HotspotUserItem => item !== null);
  }

  async getHotspotUser(nameOrId: string): Promise<HotspotUserItem | null> {
    try {
      if (nameOrId.startsWith('*')) {
        const item = await this.request<Record<string, unknown>>(
          `/ip/hotspot/user/${encodeURIComponent(nameOrId)}`,
          { method: 'GET' },
        );
        if (!item) return null;
        return mapHotspotUserRow(item);
      } else {
        const list = await this.request<any>(`/ip/hotspot/user?name=${encodeURIComponent(nameOrId)}`, {
          method: 'GET',
        });
        const items = this.toArray<Record<string, string>>(list);
        if (items.length === 0) return null;
        const item = items[0];
        return {
          id: item['.id'],
          name: item['name'],
          profile: item['profile'],
          limitUptime: item['limit-uptime'],
          limitBytesTotal: item['limit-bytes-total']
            ? parseInt(item['limit-bytes-total'], 10)
            : undefined,
          comment: item['comment'],
          disabled: item['disabled'] === 'true' || (item['disabled'] as any) === true,
          uptime: item['uptime'],
          bytesIn: item['bytes-in'] ? parseInt(item['bytes-in'], 10) : 0,
          bytesOut: item['bytes-out'] ? parseInt(item['bytes-out'], 10) : 0,
        };
      }
    } catch (err) {
      if (this.isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async createHotspotUser(user: HotspotUserItem): Promise<string> {
    const payload: Record<string, unknown> = {
      name: user.name,
    };
    if (user.password) payload['password'] = user.password;
    if (user.profile) payload['profile'] = user.profile;
    if (user.limitUptime) payload['limit-uptime'] = user.limitUptime;
    if (user.limitBytesTotal !== undefined)
      payload['limit-bytes-total'] = String(user.limitBytesTotal);
    if (user.comment) payload['comment'] = user.comment;
    if (user.disabled !== undefined) payload['disabled'] = user.disabled ? 'true' : 'false';

    const res = await this.request<Record<string, string>>('/ip/hotspot/user', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });

    return res['ret'] ?? user.name;
  }

  async updateHotspotUser(name: string, user: Partial<HotspotUserItem>): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user', name);
    if (!targetId) {
      throw new Error(`Hotspot user '${name}' not found on router`);
    }

    const payload: Record<string, unknown> = {};
    if (user.password !== undefined) payload['password'] = user.password;
    if (user.profile !== undefined) payload['profile'] = user.profile;
    if (user.limitUptime !== undefined && user.limitUptime !== null) {
      payload['limit-uptime'] = user.limitUptime;
    }
    if (user.comment !== undefined) payload['comment'] = user.comment;
    if (user.limitBytesTotal !== undefined && user.limitBytesTotal !== null) {
      payload['limit-bytes-total'] = String(user.limitBytesTotal);
    }
    if (user.disabled !== undefined) {
      payload['disabled'] = user.disabled ? 'true' : 'false';
    }

    if (Object.keys(payload).length > 0) {
      await this.request(`/ip/hotspot/user/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
    }

    if (user.limitUptime === null) {
      await this.request('/ip/hotspot/user/unset', {
        method: 'POST',
        body: JSON.stringify({ '.id': targetId, 'value-name': 'limit-uptime' }),
      });
    }
    if (user.limitBytesTotal === null) {
      await this.request('/ip/hotspot/user/unset', {
        method: 'POST',
        body: JSON.stringify({ '.id': targetId, 'value-name': 'limit-bytes-total' }),
      });
    }
  }

  async disableHotspotUser(name: string): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user', name);
    if (!targetId) {
      throw new Error(`Hotspot user '${name}' not found on router`);
    }

    await this.request(`/ip/hotspot/user/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled: 'true' }),
    });
  }

  async enableHotspotUser(name: string): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user', name);
    if (!targetId) {
      throw new Error(`Hotspot user '${name}' not found on router`);
    }

    await this.request(`/ip/hotspot/user/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled: 'false' }),
    });
  }

  async deleteHotspotUser(name: string): Promise<void> {
    const targetId = await this.resolveIdByName('/ip/hotspot/user', name);
    if (!targetId) {
      throw new Error(`Hotspot user '${name}' not found on router`);
    }

    await this.request(`/ip/hotspot/user/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }

  async listActiveSessions(): Promise<HotspotActiveSessionItem[]> {
    const list = await this.request<Record<string, string>[]>('/ip/hotspot/active', {
      method: 'GET',
    });

    return list.map((item) => ({
      id: item['.id'],
      user: item['user'],
      address: item['address'],
      macAddress: item['mac-address'],
      uptime: item['uptime'] ?? '0s',
      bytesIn: parseInt(item['bytes-in'] ?? '0', 10),
      bytesOut: parseInt(item['bytes-out'] ?? '0', 10),
      sessionId: item['session-id'],
      server: item['server'],
      loginBy: item['login-by'],
      sessionTimeLeft: item['session-time-left'],
      idleTime: item['idle-time'],
      limitBytesTotal: item['limit-bytes-total']
        ? parseInt(item['limit-bytes-total'], 10)
        : undefined,
    }));
  }

  async removeActiveSession(sessionOrUserId: string): Promise<void> {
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
    await this.request(`/ip/hotspot/active/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }

  async reboot(): Promise<void> {
    await this.request('/system/reboot', {
      method: 'POST',
    });
  }

  async setAntiTethering(enabled: boolean): Promise<void> {
    const list = await this.request<Record<string, string>[]>('/ip/firewall/mangle', {
      method: 'GET',
    });
    const target = list.find((item) => item['comment'] === 'SudaFi_Anti_Tethering_TTL');

    if (enabled) {
      if (target?.['.id']) {
        await this.request(`/ip/firewall/mangle/${encodeURIComponent(target['.id'])}`, {
          method: 'PATCH',
          body: JSON.stringify({ disabled: 'false' }),
        });
      } else {
        await this.request('/ip/firewall/mangle', {
          method: 'PUT',
          body: JSON.stringify({
            chain: 'postrouting',
            action: 'change-ttl',
            'new-ttl': 'set:1',
            comment: 'SudaFi_Anti_Tethering_TTL',
            disabled: 'false',
          }),
        });
      }
    } else {
      if (target?.['.id']) {
        await this.request(`/ip/firewall/mangle/${encodeURIComponent(target['.id'])}`, {
          method: 'PATCH',
          body: JSON.stringify({ disabled: 'true' }),
        });
      }
    }
  }

  async setEmergencyLock(locked: boolean): Promise<void> {
    const list = await this.request<Record<string, string>[]>('/ip/firewall/filter', {
      method: 'GET',
    });
    const target = list.find((item) => item['comment'] === 'SudaFi_Emergency_Lock');

    if (locked) {
      if (target?.['.id']) {
        await this.request(`/ip/firewall/filter/${encodeURIComponent(target['.id'])}`, {
          method: 'PATCH',
          body: JSON.stringify({ disabled: 'false' }),
        });
      } else {
        await this.request('/ip/firewall/filter', {
          method: 'PUT',
          body: JSON.stringify({
            chain: 'forward',
            action: 'drop',
            comment: 'SudaFi_Emergency_Lock',
            disabled: 'false',
          }),
        });
      }
    } else {
      if (target?.['.id']) {
        await this.request(`/ip/firewall/filter/${encodeURIComponent(target['.id'])}`, {
          method: 'PATCH',
          body: JSON.stringify({ disabled: 'true' }),
        });
      }
    }
  }

  async createBackup(
    name?: string,
    password?: string,
  ): Promise<{ filename: string; size?: number; creationTime?: string }> {
    const safeName = (name || `sudafi_backup_${Date.now()}`)
      .replace(/\.backup$/i, '')
      .replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!password || password.trim().length === 0) {
      throw new Error(
        'النسخ الاحتياطي غير المشفر غير مسموح به. يجب توفير كلمة مرور لتشفير النسخة الاحتياطية (AES) وحمايتها.',
      );
    }

    const payload: Record<string, string> = {
      name: safeName,
      password: password.trim(),
    };

    await this.request('/system/backup/save', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    const expectedFilename = `${safeName}.backup`;
    let target: Record<string, string> | undefined;

    // Verify actual file creation on router flash (retry up to 4 attempts)
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      try {
        const files = await this.request<Record<string, string>[]>('/file', { method: 'GET' });
        if (Array.isArray(files)) {
          target = files.find(
            (f) => f['name'] === expectedFilename || f['name'] === safeName,
          );
          if (target) {
            break;
          }
        }
      } catch {
        // Retry
      }
    }

    if (!target) {
      throw new Error(
        `فشل التحقق من إنشاء ملف النسخة الاحتياطية (${expectedFilename}) على ذاكرة الراوتر عبر REST API. تحقق من مساحة التخزين وصلاحيات الحساب.`,
      );
    }

    const size = target['size'] ? parseInt(target['size'], 10) : undefined;
    const creationTime = target['creation-time'] || new Date().toISOString();

    return {
      filename: expectedFilename,
      size,
      creationTime,
    };
  }

  async listBackups(): Promise<RouterBackupItem[]> {
    const files = await this.request<Record<string, string>[]>('/file', { method: 'GET' });
    if (!Array.isArray(files)) {
      return [];
    }
    return files
      .filter(
        (f) =>
          f['type'] === 'backup' ||
          (f['name'] && f['name'].toLowerCase().endsWith('.backup')),
      )
      .map((f) => ({
        name: f['name'] ?? '',
        size: f['size'] ? parseInt(f['size'], 10) : undefined,
        type: f['type'] ?? 'backup',
        creationTime: f['creation-time'] ?? '',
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
    const baseHttpUrl = `${protocol}://${this.config.host}:${this.config.port}`;
    const url = `${baseHttpUrl}/${encodeURIComponent(safeFilename)}`;

    try {
      let response = await fetch(url, {
        headers: {
          Authorization: this.authHeader,
        },
        signal: AbortSignal.timeout(15000),
      });

      // If file is stored under flash/ directory on some RouterBOARD models
      if (response.status === 404 && !safeFilename.startsWith('flash')) {
        const flashUrl = `${baseHttpUrl}/flash/${encodeURIComponent(safeFilename)}`;
        const flashResponse = await fetch(flashUrl, {
          headers: {
            Authorization: this.authHeader,
          },
          signal: AbortSignal.timeout(15000),
        });
        if (flashResponse.ok) {
          response = flashResponse;
        }
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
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
        `تعذر تنزيل ملف النسخة الاحتياطية (${safeFilename}) من الراوتر (${this.config.host}): ${errMsg}. النسخة محفوظة في قائمة Files على الراوتر.`,
      );
    }
  }

  async restoreBackup(
    filename: string,
    password?: string,
  ): Promise<{ success: boolean; message: string; rebootTriggered: boolean; targetFileName?: string }> {
    const safeFilename = filename
      .replace(/[^a-zA-Z0-9_.\-\/]/g, '')
      .replace(/\.{2,}/g, '')
      .replace(/^\/+/, '');

    // 1. Verify file exists on router
    const files = await this.request<Record<string, string>[]>('/file', { method: 'GET' });
    const target = Array.isArray(files)
      ? files.find(
          (f) =>
            f['name'] === safeFilename ||
            f['name'] === safeFilename.replace(/\.backup$/i, '') ||
            f['name'] === `flash/${safeFilename}` ||
            f['name'] === `flash/${safeFilename.replace(/\.backup$/i, '')}`,
        )
      : undefined;

    if (!target) {
      throw new Error(`ملف النسخة الاحتياطية (${safeFilename}) غير موجود على ذاكرة الراوتر.`);
    }

    const matchedFullName = target['name'] ?? safeFilename;
    const nameWithoutExt = matchedFullName.replace(/\.backup$/i, '');
    const candidateNames = [nameWithoutExt, matchedFullName];

    let commandDispatched = false;
    let lastError: Error | null = null;

    for (const loadName of candidateNames) {
      const payload: Record<string, string> = { name: loadName };
      if (password && password.trim().length > 0) {
        payload['password'] = password.trim();
      }

      try {
        await this.request('/system/backup/load', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        commandDispatched = true;
        break;
      } catch (loadErr) {
        const errMsg = loadErr instanceof Error ? loadErr.message : String(loadErr);

        // HTTP 4xx / 5xx errors from RouterOS REST (e.g. wrong password, bad request) MUST be thrown as fatal errors!
        const isRestApiError =
          errMsg.includes('HTTP 400') ||
          errMsg.includes('HTTP 401') ||
          errMsg.includes('HTTP 403') ||
          errMsg.includes('wrong password') ||
          errMsg.includes('corrupted') ||
          errMsg.includes('detail');

        if (isRestApiError && !errMsg.includes('file not found')) {
          throw new Error(`فشل تنفيذ استعادة النسخة عبر REST: ${errMsg}`);
        }

        if (errMsg.includes('file not found')) {
          lastError = loadErr instanceof Error ? loadErr : new Error(errMsg);
          continue;
        }

        // Connection terminated as router initiates kernel reboot
        const isRebootSignal =
          errMsg.toLowerCase().includes('closed') ||
          errMsg.toLowerCase().includes('reset') ||
          errMsg.toLowerCase().includes('end of stream') ||
          errMsg.toLowerCase().includes('socket') ||
          errMsg.toLowerCase().includes('econnreset') ||
          errMsg.toLowerCase().includes('timeout') ||
          errMsg.toLowerCase().includes('networkerror') ||
          errMsg.toLowerCase().includes('fetch failed');

        if (isRebootSignal) {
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
    const items = await this.request<any>('/interface');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      type: r['type'] ?? 'unknown',
      running: r['running'] === 'true' || r['running'] === true,
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      macAddress: r['mac-address'],
      comment: r['comment'],
      mtu: r['mtu'] ? parseInt(String(r['mtu']), 10) : undefined,
    }));
  }

  async listBridges(): Promise<RouterBridgeItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/bridge');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listBridgePorts(): Promise<RouterBridgePortItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/bridge/port');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      bridge: r['bridge'] ?? '',
      interface: r['interface'] ?? '',
      horizon: r['horizon'] ? parseInt(String(r['horizon']), 10) : undefined,
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
    }));
  }

  async listIpAddresses(): Promise<RouterIpAddressItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/address');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      address: r['address'] ?? '',
      network: r['network'] ?? '',
      interface: r['interface'] ?? '',
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listDhcpClients(): Promise<RouterDhcpClientItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/dhcp-client');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      interface: r['interface'] ?? '',
      status: r['status'],
      address: r['address'],
      gateway: r['gateway'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      addDefaultRoute: r['add-default-route'] === 'yes' || r['add-default-route'] === true,
      usePeerDns: r['use-peer-dns'] === 'yes' || r['use-peer-dns'] === true,
      comment: r['comment'],
    }));
  }

  async listDhcpServers(): Promise<RouterDhcpServerItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/dhcp-server');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      interface: r['interface'] ?? '',
      addressPool: r['address-pool'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listDhcpLeases(): Promise<RouterDhcpLeaseItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/dhcp-server/lease');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      address: r['active-address'] || r['address'] || '',
      macAddress: r['active-mac-address'] || r['mac-address'] || '',
      hostName: r['host-name'],
      server: r['server'],
      status: r['status'],
      expiresAfter: r['expires-after'],
      lastSeen: r['last-seen'],
      activeAddress: r['active-address'],
      activeMacAddress: r['active-mac-address'],
      comment: r['comment'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listArpTable(): Promise<RouterArpItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/arp');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      address: r['address'] ?? '',
      macAddress: r['mac-address'] ?? '',
      interface: r['interface'],
      complete: r['complete'] === 'true' || r['complete'] === true,
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
      comment: r['comment'],
    }));
  }

  async listNeighbors(): Promise<RouterNeighborItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/neighbor');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      interface: r['interface'],
      address: r['address4'] || r['address'],
      macAddress: r['mac-address'],
      identity: r['identity'],
      platform: r['platform'],
      version: r['version'],
      board: r['board'],
      uptime: r['uptime'],
      age: r['age'],
    }));
  }

  async listNatRules(): Promise<RouterNatRuleItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/firewall/nat');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      chain: r['chain'] ?? '',
      action: r['action'] ?? '',
      outInterface: r['out-interface'],
      protocol: r['protocol'],
      dstPort: r['dst-port'],
      toPorts: r['to-ports'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listMangleRules(): Promise<
    Array<{ id?: string; chain?: string; action?: string; outInterface?: string; comment?: string; disabled?: boolean }>
  > {
    await this.connect();
    const items = await this.request<any>('/ip/firewall/mangle');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      chain: r['chain'] ?? '',
      action: r['action'] ?? '',
      outInterface: r['out-interface'],
      comment: r['comment'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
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
    const items = await this.request<any>('/ip/firewall/filter');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      chain: r['chain'] ?? '',
      action: r['action'] ?? '',
      inInterface: r['in-interface'],
      protocol: r['protocol'],
      dstPort: r['dst-port'],
      comment: r['comment'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
    }));
  }

  async listRoutes(): Promise<RouterRouteItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/route');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      dstAddress: r['dst-address'] ?? '',
      gateway: r['gateway'],
      gatewayStatus: r['gateway-status'],
      immediateGw: r['immediate-gw'],
      distance: r['distance'] !== undefined ? parseInt(String(r['distance']), 10) : undefined,
      routingTable: r['routing-table'],
      active: r['active'] === 'true' || r['active'] === true,
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
      dynamic: r['dynamic'] === 'true' || r['dynamic'] === true,
    }));
  }

  async listBondingInterfaces(): Promise<RouterBondingItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/bonding');
    return this.toArray<any>(items).map((r) => {
      const rawSlaves = r['slaves'];
      let slaves: string[] = [];
      if (typeof rawSlaves === 'string') {
        slaves = rawSlaves.split(',').map((s) => s.trim()).filter(Boolean);
      } else if (Array.isArray(rawSlaves)) {
        const allStrings = rawSlaves.every((s) => typeof s === 'string');
        slaves = allStrings
          ? rawSlaves.map((s) => (s as string).trim()).filter(Boolean)
          : [];
      } else {
        // Reject Object / non-String / unknown shapes instead of coercing to "[object Object]"
        slaves = [];
      }
      return {
        id: r['.id'],
        name: r['name'] ?? '',
        slaves,
        mode: r['mode'],
        disabled: r['disabled'] === 'true' || r['disabled'] === true,
        running: r['running'] === 'true' || r['running'] === true,
        comment: r['comment'],
      };
    });
  }

  async listPppoeClients(): Promise<RouterPppoeClientItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/pppoe-client');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      interface: r['interface'] ?? '',
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      running: r['running'] === 'true' || r['running'] === true,
      addDefaultRoute: r['add-default-route'] === 'yes' || r['add-default-route'] === true,
      comment: r['comment'],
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
    await this.request('/tool/fetch', {
      method: 'POST',
      body: JSON.stringify({
        url,
        mode: 'https',
        'dst-path': safeDst,
      }),
    });
    return { filename: safeDst };
  }

  async listHotspotServers(): Promise<RouterHotspotServerItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/hotspot');
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      interface: r['interface'] ?? '',
      profile: r['profile'],
      addressPool: r['address-pool'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      invalid: r['invalid'] === 'true' || r['invalid'] === true,
      comment: r['comment'],
    }));
  }

  async pingHost(host: string, count = 3): Promise<RouterPingResult> {
    await this.connect();
    try {
      const res = await this.request<any>('/ping', {
        method: 'POST',
        body: JSON.stringify({ address: host, count }),
      });
      const results = Array.isArray(res) ? res : [res];
      const received = results.filter((r) => {
        const rec = parseInt(r?.['received'] ?? '0', 10);
        return rec > 0 || r?.['status'] === undefined;
      }).length;
      const loss = count > 0 ? Math.round(((count - received) / count) * 100) : 100;
      return {
        host,
        packetsSent: count,
        packetsReceived: received,
        packetLossPercent: loss,
        isReachable: received > 0,
      };
    } catch {
      return {
        host,
        packetsSent: count,
        packetsReceived: 0,
        packetLossPercent: 100,
        isReachable: false,
      };
    }
  }

  private static readonly SINGLETON_SET_PATHS = new Set([
    '/ip/dns/set',
    '/system/identity/set',
    '/system/clock/set',
    '/system/ntp/client/set',
    '/system/note/set',
  ]);

  async runRawCommand(words: string[]): Promise<any> {
    if (!words || words.length === 0) {
      throw new Error('أمر RouterOS فارغ.');
    }

    const rawCmd = words[0];
    const normalizedCmd = rawCmd.startsWith('/') ? rawCmd : `/${rawCmd}`;
    let path = normalizedCmd;
    let method: 'PUT' | 'POST' | 'PATCH' = 'POST';

    const payload: Record<string, any> = {};
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (w.startsWith('=')) {
        const eqIdx = w.indexOf('=', 1);
        if (eqIdx > 1) {
          const k = w.substring(1, eqIdx);
          const v = w.substring(eqIdx + 1);
          payload[k] = v;
        }
      }
    }

    if (normalizedCmd.endsWith('/add')) {
      path = normalizedCmd.slice(0, -4);
      method = 'PUT';
    } else if (normalizedCmd.endsWith('/remove')) {
      const targetNumber = payload['numbers'] || payload['.id'];
      if (!targetNumber || !isValidRouterOsId(targetNumber)) {
        throw new Error(
          `معرف RouterOS غير صالح للحذف عبر REST: "${targetNumber || ''}". يتطلب معرفاً ست عشرياً صالحاً مثل *1.`,
        );
      }
      payload['numbers'] = targetNumber;
      delete payload['.id'];
      method = 'POST';
    } else if (normalizedCmd.endsWith('/set')) {
      if (RouterOsRestClient.SINGLETON_SET_PATHS.has(normalizedCmd)) {
        delete payload['.id'];
        delete payload['numbers'];
        method = 'POST';
      } else {
        const targetId = payload['.id'] || payload['numbers'];
        if (!targetId || typeof targetId !== 'string' || !targetId.trim()) {
          throw new Error(
            `أمر التعديل (${normalizedCmd}) عبر REST يتطلب تحديد المعرف (.id أو numbers).`,
          );
        }
        const trimmedTarget = targetId.trim();
        delete payload['.id'];
        delete payload['numbers'];

        await this.connect();
        if (isValidRouterOsId(trimmedTarget)) {
          const collection = normalizedCmd.slice(0, -4);
          try {
            return await this.request(`${collection}/${encodeURIComponent(trimmedTarget)}`, {
              method: 'PATCH',
              body: JSON.stringify(payload),
            });
          } catch (patchErr) {
            const msg = patchErr instanceof Error ? patchErr.message : String(patchErr);
            // Only fallback to CLI POST .../set if REST server rejected PATCH syntax/method
            if (/\(405\b|\(400\b|\(501\b/i.test(msg)) {
              return this.request(normalizedCmd, {
                method: 'POST',
                body: JSON.stringify({ ...payload, numbers: trimmedTarget }),
              });
            }
            throw patchErr;
          }
        }

        // Named target (e.g., =numbers=wlan1 or =numbers=default): RouterOS 7 CLI POST /set accepts numbers by name
        return this.request(normalizedCmd, {
          method: 'POST',
          body: JSON.stringify({ ...payload, numbers: trimmedTarget }),
        });
      }
    } else if (normalizedCmd.endsWith('/enable') || normalizedCmd.endsWith('/disable')) {
      const targetNumber = payload['numbers'] || payload['.id'];
      if (!targetNumber) {
        throw new Error(`الأمر (${normalizedCmd}) عبر REST يتطلب المعرف (.id أو numbers).`);
      }
      payload['numbers'] = targetNumber;
      delete payload['.id'];
      method = 'POST';
    }

    await this.connect();
    return this.request(path, {
      method,
      body: JSON.stringify(payload),
    });
  }

  async getSystemIdentity(): Promise<string> {
    await this.connect();
    const res = await this.request<Record<string, string>>('/system/identity', { method: 'GET' });
    return res?.['name'] ?? 'MikroTik';
  }

  async getRouterboardInfo(): Promise<RouterboardInfo> {
    await this.connect();
    try {
      const res = await this.request<Record<string, string>>('/system/routerboard', { method: 'GET' });
      return {
        model: res?.['model'],
        serialNumber: res?.['serial-number'],
        firmwareType: res?.['firmware-type'],
        currentFirmware: res?.['current-firmware'],
        upgradeFirmware: res?.['upgrade-firmware'],
        factoryFirmware: res?.['factory-firmware'],
      };
    } catch {
      return {};
    }
  }

  async listPackages(): Promise<RouterPackageItem[]> {
    await this.connect();
    const items = await this.request<any>('/system/package', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      version: r['version'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      scheduled: r['scheduled'],
    }));
  }

  async listVlans(): Promise<RouterVlanItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/vlan', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      vlanId: parseInt(String(r['vlan-id'] ?? '0'), 10),
      interface: r['interface'] ?? '',
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      running: r['running'] === 'true' || r['running'] === true,
      comment: r['comment'],
    }));
  }

  async listWirelessInterfaces(): Promise<RouterWirelessInterfaceItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/wireless', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      defaultName: r['default-name'],
      ssid: r['ssid'],
      mode: r['mode'],
      band: r['band'],
      frequency: r['frequency'],
      securityProfile: r['security-profile'],
      wpsMode: r['wps-mode'],
      country: r['country'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      running: r['running'] === 'true' || r['running'] === true,
      comment: r['comment'],
    }));
  }

  async listWifiInterfaces(): Promise<RouterWifiInterfaceItem[]> {
    await this.connect();
    const items = await this.request<any>('/interface/wifi', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      defaultName: r['default-name'],
      ssid: r['configuration.ssid'] ?? r['ssid'],
      mode: r['configuration.mode'] ?? r['mode'],
      country: r['configuration.country'] ?? r['country'],
      securityAuthenticationTypes: r['security.authentication-types'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      running: r['running'] === 'true' || r['running'] === true,
      masterInterface: r['master-interface'],
      comment: r['comment'],
    }));
  }

  async listPools(): Promise<RouterIpPoolItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/pool', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      ranges: r['ranges'] ?? '',
      nextPool: r['next-pool'],
      comment: r['comment'],
    }));
  }

  async listDhcpNetworks(): Promise<RouterDhcpNetworkItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/dhcp-server/network', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      address: r['address'] ?? '',
      gateway: r['gateway'],
      dnsServer: r['dns-server'],
      domain: r['domain'],
      comment: r['comment'],
    }));
  }

  async getDnsConfig(): Promise<RouterDnsConfigItem> {
    await this.connect();
    const res = await this.request<any>('/ip/dns', { method: 'GET' });
    const record = Array.isArray(res) ? (res[0] ?? {}) : (res ?? {});
    const splitCsv = (val: unknown) =>
      typeof val === 'string'
        ? val.split(',').map((s) => s.trim()).filter(Boolean)
        : Array.isArray(val)
          ? val.map(String)
          : [];
    return {
      servers: splitCsv(record['servers']),
      dynamicServers: splitCsv(record['dynamic-servers']),
      allowRemoteRequests:
        record['allow-remote-requests'] === 'true' || record['allow-remote-requests'] === true,
      cacheSize: record['cache-size'] ? parseInt(String(record['cache-size']), 10) : undefined,
    };
  }

  async listHotspotServerProfiles(): Promise<RouterHotspotServerProfileItem[]> {
    await this.connect();
    const items = await this.request<any>('/ip/hotspot/profile', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      hotspotAddress: r['hotspot-address'],
      dnsName: r['dns-name'],
      htmlDirectory: r['html-directory'],
      loginBy: r['login-by'],
      httpCookieLifetime: r['http-cookie-lifetime'],
      useRadius: r['use-radius'] === 'true' || r['use-radius'] === true,
      isDefault: r['default'] === 'true' || r['default'] === true,
    }));
  }

  async listQueueTypes(): Promise<RouterQueueTypeItem[]> {
    await this.connect();
    const items = await this.request<any>('/queue/type', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      kind: r['kind'] ?? '',
      isDefault: r['default'] === 'true' || r['default'] === true,
    }));
  }

  async listSimpleQueues(): Promise<import('../interfaces/mikrotik-client.interface').RouterSimpleQueueItem[]> {
    await this.connect();
    const items = await this.request<any>('/queue/simple', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      target: r['target'],
      maxLimit: r['max-limit'],
      limitAt: r['limit-at'],
      burstLimit: r['burst-limit'],
      burstThreshold: r['burst-threshold'],
      burstTime: r['burst-time'],
      bytes: r['bytes'],
      packets: r['packets'],
      rate: r['rate'],
      disabled: r['disabled'] === true || r['disabled'] === 'true',
      comment: r['comment'],
    }));
  }

  async listSchedulers(): Promise<RouterSchedulerItem[]> {
    await this.connect();
    const items = await this.request<any>('/system/scheduler', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      name: r['name'] ?? '',
      interval: r['interval'],
      startDate: r['start-date'],
      startTime: r['start-time'],
      onEvent: r['on-event'],
      disabled: r['disabled'] === 'true' || r['disabled'] === true,
      comment: r['comment'],
    }));
  }

  async listNtpServers(): Promise<RouterNtpServerItem[]> {
    await this.connect();
    const items = await this.request<any>('/system/ntp/client/servers', { method: 'GET' });
    return this.toArray<any>(items).map((r) => ({
      id: r['.id'],
      address: r['address'] ?? '',
      disabled:
        r.disabled === undefined ? undefined : r.disabled === 'yes' || r.disabled === true,
    }));
  }

  async listFiles(): Promise<RouterBackupItem[]> {
    await this.connect();
    const files = await this.request<Record<string, string>[]>('/file', { method: 'GET' });
    return this.toArray<Record<string, string>>(files).map((f) => ({
      name: f['name'] ?? '',
      size: f['size'] ? parseInt(String(f['size']), 10) : undefined,
      type: f['type'] ?? '',
      creationTime: f['creation-time'] ?? '',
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

    const payload: Record<string, string> = { file: safeName };
    if (redactSensitive) {
      payload['show-sensitive'] = 'no';
    }

    try {
      await this.request('/export', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown parameter|show-sensitive/i.test(msg)) {
        await this.request('/export', {
          method: 'POST',
          body: JSON.stringify({ file: safeName }),
        });
      } else {
        throw err;
      }
    }

    const expectedFilename = `${safeName}.rsc`;
    let fileRecord: Record<string, string> | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      try {
        const files = await this.request<Record<string, string>[] | Record<string, string>>('/file', {
          method: 'GET',
        });
        fileRecord = this.toArray<Record<string, string>>(files).find(
          (f) => f['name'] === expectedFilename || f['name'] === `flash/${expectedFilename}`,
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
      filename: fileRecord['name'] || expectedFilename,
      size: fileRecord['size'] ? parseInt(String(fileRecord['size']), 10) : undefined,
      creationTime: fileRecord['creation-time'] || new Date().toISOString(),
    };
  }

  async downloadFile(filename: string): Promise<Buffer> {
    return downloadRouterFileOverHttp({
      host: this.config.host,
      port: this.config.port,
      useSsl: Boolean(this.config.useSsl),
      username: this.config.username,
      password: this.config.password,
      filename,
    });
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
    const files = await this.listFiles();
    const existing = files.find(
      (f) => f.name === cleanFilename || f.name === `flash/${cleanFilename}`,
    );

    let targetId: string | null = null;
    if (existing) {
      targetId = await this.resolveIdByName('/file', existing.name);
    }

    if (!targetId) {
      // In ROS 7 REST, files can be created via /file print with file parameter or direct set
      try {
        await this.request('/file', {
          method: 'PUT',
          body: JSON.stringify({ name: cleanFilename }),
        });
      } catch {
        // Fallback for systems where file print creates file
        try {
          await this.runRawCommand([`/file/print`, `=file=${cleanFilename}`]);
        } catch (_) {}
      }

      await new Promise((res) => setTimeout(res, 300));
      targetId = await this.resolveIdByName('/file', cleanFilename);
      if (!targetId) {
        targetId = await this.resolveIdByName('/file', `flash/${cleanFilename}`);
      }
    }

    if (targetId) {
      // In ROS 7 REST, setting contents on /file is supported as base64 or string
      await this.request(`/file/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ contents: buf.toString('utf8') }),
      });
    }

    return { filename: cleanFilename, size: buf.length };
  }

  async deleteFile(filename: string): Promise<void> {
    await this.connect();
    const cleanFilename = filename.replace(/^\/+/, '').trim();
    const targetId =
      (await this.resolveIdByName('/file', cleanFilename)) ||
      (await this.resolveIdByName('/file', `flash/${cleanFilename}`));

    if (targetId) {
      await this.request(`/file/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
      });
    }
  }

  // =========================================================================
  // PPPoE / PPP Management
  // =========================================================================

  async listPppProfiles(): Promise<RouterPppProfileItem[]> {
    await this.connect();
    const list = await this.request<any>('/ppp/profile', { method: 'GET' });
    // Same mapper as the binary API client — `only-one` absence stays absent.
    return mapPppProfileRows(toSentences(list));
  }

  async createPppProfile(profile: RouterPppProfileItem): Promise<string> {
    await this.connect();
    const payload: Record<string, unknown> = {
      name: profile.name,
    };
    if (profile.localAddress) payload['local-address'] = profile.localAddress;
    if (profile.remoteAddress) payload['remote-address'] = profile.remoteAddress;
    if (profile.rateLimit) payload['rate-limit'] = profile.rateLimit;
    if (profile.dnsServer) payload['dns-server'] = profile.dnsServer;
    if (profile.onlyOne !== undefined) {
      payload['only-one'] = profile.onlyOne ? 'yes' : 'no';
    }
    if (profile.comment) payload['comment'] = profile.comment;

    try {
      const res = await this.request<Record<string, string>>('/ppp/profile', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      return res['ret'] ?? profile.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have profile with (such|this) name|already exists|409/i.test(msg)) {
        await this.updatePppProfile(profile.name, profile);
        return profile.name;
      }
      throw err;
    }
  }

  async updatePppProfile(name: string, profile: Partial<RouterPppProfileItem>): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/profile', name);
    if (!targetId) throw new Error(`PPP profile '${name}' not found on router`);

    const payload: Record<string, unknown> = {};
    if (profile.localAddress !== undefined) payload['local-address'] = profile.localAddress;
    if (profile.remoteAddress !== undefined) payload['remote-address'] = profile.remoteAddress;
    if (profile.rateLimit !== undefined) payload['rate-limit'] = profile.rateLimit;
    if (profile.dnsServer !== undefined) payload['dns-server'] = profile.dnsServer;
    if (profile.onlyOne !== undefined) {
      payload['only-one'] = profile.onlyOne ? 'yes' : 'no';
    }
    if (profile.comment !== undefined) payload['comment'] = profile.comment;

    await this.request(`/ppp/profile/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deletePppProfile(name: string): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/profile', name);
    if (!targetId) {
      throw new Error(`PPP profile '${name}' not found on router`);
    }
    await this.request(`/ppp/profile/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }

  async listPppSecrets(): Promise<RouterPppSecretItem[]> {
    await this.connect();
    const list = await this.request<any>('/ppp/secret', { method: 'GET' });
    return this.toArray<Record<string, string>>(list).map((item) => ({
      id: item['.id'],
      name: item['name'] ?? '',
      password: item['password'],
      service: item['service'] ?? 'any',
      profile: item['profile'] ?? 'default',
      localAddress: item['local-address'],
      remoteAddress: item['remote-address'],
      callerId: item['caller-id'],
      comment: item['comment'],
      disabled: item['disabled'] === 'true',
      lastLoggedOut: item['last-logged-out'],
      uptime: item['uptime'],
    }));
  }

  async createPppSecret(secret: RouterPppSecretItem): Promise<string> {
    await this.connect();
    const payload: Record<string, unknown> = {
      name: secret.name,
    };
    if (secret.password !== undefined) payload['password'] = secret.password;
    if (secret.service) payload['service'] = secret.service;
    if (secret.profile) payload['profile'] = secret.profile;
    if (secret.localAddress) payload['local-address'] = secret.localAddress;
    if (secret.remoteAddress) payload['remote-address'] = secret.remoteAddress;
    if (secret.callerId) payload['caller-id'] = secret.callerId;
    if (secret.comment) payload['comment'] = secret.comment;
    if (secret.disabled !== undefined) {
      payload['disabled'] = secret.disabled ? 'true' : 'false';
    }

    try {
      const res = await this.request<Record<string, string>>('/ppp/secret', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      return res['ret'] ?? secret.name;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already have secret with (such|this) name|already exists|409/i.test(msg)) {
        await this.updatePppSecret(secret.name, secret);
        return secret.name;
      }
      throw err;
    }
  }

  async updatePppSecret(name: string, secret: Partial<RouterPppSecretItem>): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/secret', name);
    if (!targetId) throw new Error(`PPP secret '${name}' not found on router`);

    const payload: Record<string, unknown> = {};
    if (secret.password !== undefined) payload['password'] = secret.password;
    if (secret.service !== undefined) payload['service'] = secret.service;
    if (secret.profile !== undefined) payload['profile'] = secret.profile;
    if (secret.localAddress !== undefined) payload['local-address'] = secret.localAddress;
    if (secret.remoteAddress !== undefined) payload['remote-address'] = secret.remoteAddress;
    if (secret.callerId !== undefined) payload['caller-id'] = secret.callerId;
    if (secret.comment !== undefined) payload['comment'] = secret.comment;
    if (secret.disabled !== undefined) {
      payload['disabled'] = secret.disabled ? 'true' : 'false';
    }

    await this.request(`/ppp/secret/${encodeURIComponent(targetId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deletePppSecret(name: string): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/secret', name);
    if (!targetId) {
      throw new Error(`PPP secret '${name}' not found on router`);
    }
    await this.request(`/ppp/secret/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }

  async enablePppSecret(name: string): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/secret', name);
    if (targetId) {
      await this.request(`/ppp/secret/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ disabled: 'false' }),
      });
    }
  }

  async disablePppSecret(name: string): Promise<void> {
    await this.connect();
    const targetId = await this.resolveIdByName('/ppp/secret', name);
    if (targetId) {
      await this.request(`/ppp/secret/${encodeURIComponent(targetId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ disabled: 'true' }),
      });
    }
  }

  async listPppActiveSessions(): Promise<RouterPppActiveSessionItem[]> {
    await this.connect();
    const list = await this.request<any>('/ppp/active', { method: 'GET' });
    return this.toArray<Record<string, string>>(list).map((item) => ({
      id: item['.id'] ?? '',
      name: item['name'] ?? '',
      service: item['service'],
      callerId: item['caller-id'],
      address: item['address'],
      uptime: item['uptime'],
      encoding: item['encoding'],
      sessionId: item['session-id'],
      comment: item['comment'],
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
    await this.request(`/ppp/active/${encodeURIComponent(targetId)}`, {
      method: 'DELETE',
    });
  }
}

