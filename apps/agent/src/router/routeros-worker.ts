import * as net from 'net';
import * as tls from 'tls';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { IRouterWorker } from './interfaces/router-worker.interface';
import { RouterOsSocketProtocol } from './protocols/routeros-socket-protocol';
import {
  RouterConfig,
  RouterHealthResult,
  HotspotBatchAddUser,
  HotspotBatchAddResult,
  HotspotUserRemoveResult,
  HotspotVerifyBatchResult,
  HotspotSessionListResult,
  HotspotActiveSession,
  PppoeProfileSyncPayload,
  PppoeProfileSyncResult,
  PppoeSecretAddPayload,
  PppoeSecretAddResult,
  PppoeSecretUpdatePayload,
  PppoeSecretUpdateResult,
  PppoeSecretStatusPayload,
  PppoeSecretStatusResult,
  PppoeSecretRemovePayload,
  PppoeSecretRemoveResult,
  PppoeSessionListResult,
  PppoeSessionDisconnectPayload,
  PppoeSessionDisconnectResult,
  PppoeActiveSession,
  HotspotPortalPublishPayload,
  HotspotPortalPublishResult,
} from '../types';
import {
  PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES,
  resolveHotspotTarget,
  classifyRouterRows,
  planHotspotReconciliation,
  notTestedStage,
  isPortalFullyOperational,
  readNetworkPreconditionReads,
  evaluateNetworkPreconditions,
  networkPreconditionStage,
  derivePublishOutcome,
  publishOutcomeLabel,
  type HotspotPublishVerification,
  type PublishVerificationStage,
  type RouterAttributes,
  type CaptiveProbeEvidence,
} from '@mikrotik-saas/shared-types';
import { defaultPageProbe, type HotspotPageProbe } from './page-probe';

interface CommandResponse {
  type: '!re' | '!done' | '!trap' | '!fatal';
  attributes: Record<string, string>;
}

export class RouterOsWorker implements IRouterWorker {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private currentSentence: string[] = [];
  private pendingResolver: ((responses: CommandResponse[]) => void) | null = null;
  private pendingRejecter: ((error: Error) => void) | null = null;
  private currentResponses: CommandResponse[] = [];
  private connected = false;

  /**
   * HTTP probe of the login page (never fails a publish; only labels the
   * `pageServedOverHttp` stage). Tests inject a stub so no network is touched.
   */
  pageProbe: HotspotPageProbe = defaultPageProbe;

  constructor(private readonly config: RouterConfig) {}

  isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    const timeout = this.config.timeoutMs ?? 10000;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.disconnect();
        reject(new Error(`RouterOS connection to ${this.config.host}:${this.config.port} timed out after ${timeout}ms`));
      }, timeout);

      const onConnect = async (): Promise<void> => {
        clearTimeout(timer);
        try {
          await this.performLogin();
          this.connected = true;
          resolve();
        } catch (err) {
          this.disconnect();
          reject(err);
        }
      };

      try {
        if (this.config.useSsl) {
          const tlsOptions: tls.ConnectionOptions = {
            host: this.config.host,
            port: this.config.port,
            rejectUnauthorized: this.config.rejectUnauthorized !== false,
          };

          if (this.config.caCertPath && fs.existsSync(this.config.caCertPath)) {
            tlsOptions.ca = fs.readFileSync(this.config.caCertPath);
          }

          if (this.config.rejectUnauthorized === false) {
            console.warn(
              '[RouterOsWorker] WARNING: TLS certificate verification is explicitly disabled. Insecure for untrusted networks.',
            );
          }

          this.socket = tls.connect(tlsOptions, onConnect);
        } else {
          this.socket = net.createConnection(
            {
              host: this.config.host,
              port: this.config.port,
            },
            onConnect,
          );
        }

        this.socket.on('data', (chunk: Buffer) => this.handleData(chunk));
        this.socket.on('error', (err: Error) => {
          this.connected = false;
          if (this.pendingRejecter) {
            this.pendingRejecter(err);
            this.pendingResolver = null;
            this.pendingRejecter = null;
          }
        });
        this.socket.on('close', () => {
          this.connected = false;
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length > 0) {
      const res = RouterOsSocketProtocol.decodeLength(this.buffer, 0);
      if (!res) break;

      const [wordLen, prefixLen] = res;
      const totalLen = prefixLen + wordLen;

      if (this.buffer.length < totalLen) break;

      const wordBuffer = this.buffer.subarray(prefixLen, totalLen);
      const word = wordBuffer.toString('utf8');
      this.buffer = this.buffer.subarray(totalLen);

      if (word.length === 0) {
        // End of sentence
        this.handleSentence(this.currentSentence);
        this.currentSentence = [];
      } else {
        this.currentSentence.push(word);
      }
    }
  }

  private handleSentence(sentence: string[]): void {
    if (sentence.length === 0) return;

    const sentenceType = sentence[0] as '!re' | '!done' | '!trap' | '!fatal';
    const attributes: Record<string, string> = {};

    for (let i = 1; i < sentence.length; i++) {
      const w = sentence[i];
      if (w.startsWith('=')) {
        const eqIdx = w.indexOf('=', 1);
        if (eqIdx !== -1) {
          const key = w.substring(1, eqIdx);
          const val = w.substring(eqIdx + 1);
          attributes[key] = val;
        } else {
          attributes[w.substring(1)] = '';
        }
      }
    }

    const response: CommandResponse = { type: sentenceType, attributes };
    this.currentResponses.push(response);

    if (sentenceType === '!done' || sentenceType === '!fatal') {
      const responses = [...this.currentResponses];
      this.currentResponses = [];

      if (this.pendingResolver) {
        const resolve = this.pendingResolver;
        this.pendingResolver = null;
        this.pendingRejecter = null;
        resolve(responses);
      }
    }
  }

  private async executeCommand(words: (string | Buffer)[]): Promise<CommandResponse[]> {
    if (!this.isConnected()) {
      await this.connect();
    }

    const commandTimeoutMs = this.config.timeoutMs ?? 15000;

    return new Promise<CommandResponse[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResolver = null;
        this.pendingRejecter = null;
        this.disconnect();
        reject(new Error(`RouterOS command timed out after ${commandTimeoutMs}ms`));
      }, commandTimeoutMs);

      this.pendingResolver = (responses) => {
        clearTimeout(timer);
        resolve(responses);
      };
      this.pendingRejecter = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.currentResponses = [];

      const encoded = RouterOsSocketProtocol.encodeSentence(words);
      this.socket?.write(encoded);
    });
  }

  private async performLogin(): Promise<void> {
    const password = this.config.password ?? '';

    // Step 1: Post-6.43 plain login attempt
    const res = await this.executeCommand([
      '/login',
      `=name=${this.config.username}`,
      `=password=${password}`,
    ]);

    const last = res[res.length - 1];
    if (last && last.type === '!done' && !last.attributes['ret']) {
      return; // Login successful
    }

    // Step 2: Challenge-response legacy authentication if challenge returned
    const challenge = last?.attributes['ret'];
    if (challenge) {
      const md5 = crypto.createHash('md5');
      md5.update(Buffer.from([0]));
      md5.update(password, 'utf8');
      md5.update(Buffer.from(challenge, 'hex'));
      const responseHex = md5.digest('hex');

      const legacyRes = await this.executeCommand([
        '/login',
        `=name=${this.config.username}`,
        `=response=00${responseHex}`,
      ]);

      const legacyLast = legacyRes[legacyRes.length - 1];
      if (legacyLast && legacyLast.type === '!done') {
        return;
      }
    }

    throw new Error('RouterOS authentication failed: Invalid username or password');
  }

  /**
   * Router liveness probe ONLY: executes `/system/identity/print` to see if
   * the RouterOS API answers. The boolean feeds the diagnostic `routerOnline`
   * status flag (CLI `test-router`, daemon startup warning) and nothing else.
   *
   * It is NOT a gateway or internet reachability check, it never gates
   * command execution, and it never feeds `internetReachable`,
   * `VERIFIED_READY` or any provisioning success decision — those are made
   * exclusively by the API's shared verification gate (tri-state
   * GATEWAY_REACHABLE / INTERNET_REACHABLE / WAN_CONFIGURED), which lives
   * outside this agent. No default probe destination exists here.
   */
  async ping(): Promise<boolean> {
    try {
      if (!this.isConnected()) {
        await this.connect();
      }
      const responses = await this.executeCommand(['/system/identity/print']);
      return responses.some((r) => r.type === '!done');
    } catch {
      return false;
    }
  }

  async getHealth(): Promise<RouterHealthResult> {
    const responses = await this.executeCommand(['/system/resource/print']);
    const record = responses.find((r) => r.type === '!re')?.attributes ?? {};

    return {
      uptime: record['uptime'] ?? '0s',
      version: record['version'] ?? 'unknown',
      cpuLoad: parseInt(record['cpu-load'] ?? '0', 10),
      memoryFree: parseInt(record['free-memory'] ?? '0', 10),
      memoryTotal: parseInt(record['total-memory'] ?? '0', 10),
      hddFree: parseInt(record['free-hdd-space'] ?? '0', 10),
      hddTotal: parseInt(record['total-hdd-space'] ?? '0', 10),
      boardName: record['board-name'],
      architecture: record['architecture-name'],
    };
  }

  async batchAddHotspotUsers(users: HotspotBatchAddUser[]): Promise<HotspotBatchAddResult> {
    let createdCount = 0;
    let alreadyExistingCount = 0;
    let failedCount = 0;
    const errors: Array<{ name: string; error: string }> = [];

    for (const u of users) {
      try {
        const words = ['/ip/hotspot/user/add', `=name=${u.name}`];
        if (u.password) words.push(`=password=${u.password}`);
        if (u.profile) words.push(`=profile=${u.profile}`);
        if (u.limitUptime) words.push(`=limit-uptime=${u.limitUptime}`);
        if (u.limitBytesTotal) words.push(`=limit-bytes-total=${u.limitBytesTotal}`);
        if (u.comment) words.push(`=comment=${u.comment}`);

        const res = await this.executeCommand(words);
        const trap = res.find((r) => r.type === '!trap');

        if (trap) {
          const msg = trap.attributes['message'] ?? '';
          if (msg.includes('already have user with this name')) {
            // Detailed Reconciliation: verify attributes of pre-existing user before assuming it matches
            const findRes = await this.executeCommand(['/ip/hotspot/user/print', `?name=${u.name}`]);
            const existingUser = findRes.find((r) => r.type === '!re')?.attributes;

            if (existingUser) {
              const existingProfile = existingUser['profile'] ?? 'default';
              const targetProfile = u.profile ?? 'default';
              const existingComment = existingUser['comment'] ?? '';
              const targetComment = u.comment ?? '';

              // Match profile and comment
              const profileMatches = existingProfile === targetProfile;
              const commentMatches = !u.comment || existingComment === targetComment;

              if (profileMatches && commentMatches) {
                // Idempotent reconciliation: exact same card already present from prior attempt
                alreadyExistingCount++;
              } else {
                // Name collision with a DIFFERENT pre-existing user! Do NOT overwrite!
                failedCount++;
                errors.push({
                  name: u.name,
                  error: `Conflict: Pre-existing user has mismatched attributes (profile: "${existingProfile}", comment: "${existingComment}"). Creation aborted to prevent data corruption.`,
                });
              }
            } else {
              failedCount++;
              errors.push({ name: u.name, error: 'User exists but could not be inspected' });
            }
          } else {
            failedCount++;
            errors.push({ name: u.name, error: msg });
          }
        } else {
          createdCount++;
        }
      } catch (err: any) {
        failedCount++;
        errors.push({ name: u.name, error: err.message });
      }
    }

    return {
      total: users.length,
      createdCount,
      alreadyExistingCount,
      failedCount,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  async removeHotspotUsers(names: string[]): Promise<HotspotUserRemoveResult> {
    let removedCount = 0;
    let notFoundCount = 0;
    let failedCount = 0;

    for (const name of names) {
      try {
        // Find user by name
        const findRes = await this.executeCommand(['/ip/hotspot/user/print', `?name=${name}`]);
        const userItem = findRes.find((r) => r.type === '!re');

        if (!userItem || !userItem.attributes['.id']) {
          notFoundCount++;
          continue;
        }

        const id = userItem.attributes['.id'];
        const remRes = await this.executeCommand(['/ip/hotspot/user/remove', `=.id=${id}`]);
        const trap = remRes.find((r) => r.type === '!trap');

        if (trap) {
          failedCount++;
        } else {
          removedCount++;
        }
      } catch {
        failedCount++;
      }
    }

    return {
      total: names.length,
      removedCount,
      notFoundCount,
      failedCount,
    };
  }

  async verifyHotspotUsers(names: string[]): Promise<HotspotVerifyBatchResult> {
    const existingUsers: string[] = [];
    const missingUsers: string[] = [];

    // Fetch all users to minimize round-trips
    const res = await this.executeCommand(['/ip/hotspot/user/print', '=.proplist=name']);
    const existingSet = new Set(
      res.filter((r) => r.type === '!re' && r.attributes['name']).map((r) => r.attributes['name']),
    );

    for (const name of names) {
      if (existingSet.has(name)) {
        existingUsers.push(name);
      } else {
        missingUsers.push(name);
      }
    }

    return {
      existingUsers,
      missingUsers,
    };
  }

  async listActiveSessions(): Promise<HotspotSessionListResult> {
    const res = await this.executeCommand(['/ip/hotspot/active/print']);
    const sessions: HotspotActiveSession[] = res
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'] ?? '',
        user: r.attributes['user'] ?? '',
        address: r.attributes['address'] ?? '',
        macAddress: r.attributes['mac-address'] ?? '',
        uptime: r.attributes['uptime'] ?? '',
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

    return {
      total: sessions.length,
      sessions,
    };
  }

  // =========================================================================
  // PPPoE / Broadband Implementation Methods
  // =========================================================================

  async syncPppoeProfile(payload: PppoeProfileSyncPayload): Promise<PppoeProfileSyncResult> {
    if (!payload.name || payload.name.trim() === '') {
      throw new Error('Profile name is required');
    }

    const findRes = await this.executeCommand(['/ppp/profile/print', `?name=${payload.name}`]);
    const existing = findRes.find((r) => r.type === '!re');

    if (existing && existing.attributes['.id']) {
      const words = ['/ppp/profile/set', `=.id=${existing.attributes['.id']}`];
      if (payload.rateLimit) words.push(`=rate-limit=${payload.rateLimit}`);
      if (payload.localAddress) words.push(`=local-address=${payload.localAddress}`);
      if (payload.remoteAddress) words.push(`=remote-address=${payload.remoteAddress}`);
      if (payload.dnsServers) words.push(`=dns-server=${payload.dnsServers}`);
      if (payload.onlyOne !== undefined) words.push(`=only-one=${payload.onlyOne ? 'yes' : 'no'}`);

      const setRes = await this.executeCommand(words);
      const trap = setRes.find((r) => r.type === '!trap');
      if (trap) {
        throw new Error(`Failed to update PPP profile "${payload.name}": ${trap.attributes['message'] ?? 'unknown error'}`);
      }

      return {
        name: payload.name,
        action: 'UPDATED',
        rateLimit: payload.rateLimit,
      };
    } else {
      const words = ['/ppp/profile/add', `=name=${payload.name}`];
      if (payload.rateLimit) words.push(`=rate-limit=${payload.rateLimit}`);
      if (payload.localAddress) words.push(`=local-address=${payload.localAddress}`);
      if (payload.remoteAddress) words.push(`=remote-address=${payload.remoteAddress}`);
      if (payload.dnsServers) words.push(`=dns-server=${payload.dnsServers}`);
      if (payload.onlyOne !== undefined) words.push(`=only-one=${payload.onlyOne ? 'yes' : 'no'}`);

      const addRes = await this.executeCommand(words);
      const trap = addRes.find((r) => r.type === '!trap');
      if (trap) {
        throw new Error(`Failed to create PPP profile "${payload.name}": ${trap.attributes['message'] ?? 'unknown error'}`);
      }

      return {
        name: payload.name,
        action: 'CREATED',
        rateLimit: payload.rateLimit,
      };
    }
  }

  async addPppoeSecret(payload: PppoeSecretAddPayload): Promise<PppoeSecretAddResult> {
    if (!payload.username || payload.username.trim() === '') {
      throw new Error('Username is required for PPPoE secret');
    }
    if (!payload.profile || payload.profile.trim() === '') {
      throw new Error('Profile is required for PPPoE secret');
    }

    // 1. Reconciliation & Conflict Check
    const findRes = await this.executeCommand(['/ppp/secret/print', `?name=${payload.username}`]);
    const existing = findRes.find((r) => r.type === '!re');

    if (existing && existing.attributes['.id']) {
      const existingProfile = existing.attributes['profile'] ?? 'default';
      const existingCaller = existing.attributes['caller-id'] ?? '';
      const targetCaller = payload.callerId ?? '';
      const existingRemote = existing.attributes['remote-address'] ?? '';
      const targetRemote = payload.remoteAddress ?? '';

      const profileMatches = existingProfile === payload.profile;
      const callerMatches = !payload.callerId || existingCaller === targetCaller;
      const remoteMatches = !payload.remoteAddress || existingRemote === targetRemote;

      if (profileMatches && callerMatches && remoteMatches) {
        return {
          username: payload.username,
          status: 'ALREADY_EXISTS',
          profile: payload.profile,
          reconciled: true,
        };
      } else {
        throw new Error(
          `Conflict: User "${payload.username}" already exists in /ppp/secret with mismatched profile ("${existingProfile}") or settings. Creation aborted to protect existing broadband subscriber.`,
        );
      }
    }

    // 2. Add secret
    const words = ['/ppp/secret/add', `=name=${payload.username}`, '=service=pppoe'];
    if (payload.password) words.push(`=password=${payload.password}`);
    if (payload.profile) words.push(`=profile=${payload.profile}`);
    if (payload.callerId) words.push(`=caller-id=${payload.callerId}`);
    if (payload.remoteAddress) words.push(`=remote-address=${payload.remoteAddress}`);
    if (payload.comment) words.push(`=comment=${payload.comment}`);
    if (payload.disabled !== undefined) words.push(`=disabled=${payload.disabled ? 'yes' : 'no'}`);

    const addRes = await this.executeCommand(words);
    const trap = addRes.find((r) => r.type === '!trap');
    if (trap) {
      const msg = trap.attributes['message'] ?? '';
      if (msg.includes('already have user with this name')) {
        return {
          username: payload.username,
          status: 'ALREADY_EXISTS',
          profile: payload.profile,
          reconciled: true,
        };
      }
      throw new Error(`Failed to create PPPoE secret: ${msg}`);
    }

    return {
      username: payload.username,
      status: 'CREATED',
      profile: payload.profile,
    };
  }

  async updatePppoeSecret(payload: PppoeSecretUpdatePayload): Promise<PppoeSecretUpdateResult> {
    if (!payload.username || payload.username.trim() === '') {
      throw new Error('Username is required');
    }

    const findRes = await this.executeCommand(['/ppp/secret/print', `?name=${payload.username}`]);
    const existing = findRes.find((r) => r.type === '!re');
    if (!existing || !existing.attributes['.id']) {
      throw new Error(`PPPoE secret "${payload.username}" was not found in /ppp/secret`);
    }

    const words = ['/ppp/secret/set', `=.id=${existing.attributes['.id']}`];
    const fieldsModified: string[] = [];

    if (payload.password !== undefined) {
      words.push(`=password=${payload.password}`);
      fieldsModified.push('password');
    }
    if (payload.profile !== undefined) {
      words.push(`=profile=${payload.profile}`);
      fieldsModified.push('profile');
    }
    if (payload.callerId !== undefined) {
      words.push(`=caller-id=${payload.callerId}`);
      fieldsModified.push('callerId');
    }
    if (payload.remoteAddress !== undefined) {
      words.push(`=remote-address=${payload.remoteAddress}`);
      fieldsModified.push('remoteAddress');
    }
    if (payload.comment !== undefined) {
      words.push(`=comment=${payload.comment}`);
      fieldsModified.push('comment');
    }
    if (payload.disabled !== undefined) {
      words.push(`=disabled=${payload.disabled ? 'yes' : 'no'}`);
      fieldsModified.push('disabled');
    }

    const setRes = await this.executeCommand(words);
    const trap = setRes.find((r) => r.type === '!trap');
    if (trap) {
      throw new Error(`Failed to update PPPoE secret "${payload.username}": ${trap.attributes['message'] ?? 'unknown error'}`);
    }

    return {
      username: payload.username,
      updated: true,
      fieldsModified,
    };
  }

  async disablePppoeSecret(payload: PppoeSecretStatusPayload): Promise<PppoeSecretStatusResult> {
    if (!payload.username || payload.username.trim() === '') {
      throw new Error('Username is required');
    }

    const findRes = await this.executeCommand(['/ppp/secret/print', `?name=${payload.username}`]);
    const existing = findRes.find((r) => r.type === '!re');
    if (!existing || !existing.attributes['.id']) {
      throw new Error(`PPPoE secret "${payload.username}" was not found in /ppp/secret`);
    }

    const setRes = await this.executeCommand(['/ppp/secret/set', `=.id=${existing.attributes['.id']}`, '=disabled=yes']);
    const trap = setRes.find((r) => r.type === '!trap');
    if (trap) {
      throw new Error(`Failed to disable PPPoE secret "${payload.username}": ${trap.attributes['message'] ?? 'unknown error'}`);
    }

    let activeDisconnected = false;
    if (payload.disconnectActive !== false) {
      const actRes = await this.executeCommand(['/ppp/active/print', `?name=${payload.username}`]);
      const activeItem = actRes.find((r) => r.type === '!re');
      if (activeItem && activeItem.attributes['.id']) {
        await this.executeCommand(['/ppp/active/remove', `=.id=${activeItem.attributes['.id']}`]);
        activeDisconnected = true;
      }
    }

    return {
      username: payload.username,
      disabled: true,
      activeDisconnected,
    };
  }

  async enablePppoeSecret(payload: PppoeSecretStatusPayload): Promise<PppoeSecretStatusResult> {
    if (!payload.username || payload.username.trim() === '') {
      throw new Error('Username is required');
    }

    const findRes = await this.executeCommand(['/ppp/secret/print', `?name=${payload.username}`]);
    const existing = findRes.find((r) => r.type === '!re');
    if (!existing || !existing.attributes['.id']) {
      throw new Error(`PPPoE secret "${payload.username}" was not found in /ppp/secret`);
    }

    const setRes = await this.executeCommand(['/ppp/secret/set', `=.id=${existing.attributes['.id']}`, '=disabled=no']);
    const trap = setRes.find((r) => r.type === '!trap');
    if (trap) {
      throw new Error(`Failed to enable PPPoE secret "${payload.username}": ${trap.attributes['message'] ?? 'unknown error'}`);
    }

    return {
      username: payload.username,
      disabled: false,
      activeDisconnected: false,
    };
  }

  async removePppoeSecret(payload: PppoeSecretRemovePayload): Promise<PppoeSecretRemoveResult> {
    if (!payload.username || payload.username.trim() === '') {
      throw new Error('Username is required');
    }

    const findRes = await this.executeCommand(['/ppp/secret/print', `?name=${payload.username}`]);
    const existing = findRes.find((r) => r.type === '!re');
    if (!existing || !existing.attributes['.id']) {
      throw new Error(`PPPoE secret "${payload.username}" was not found in /ppp/secret`);
    }

    let activeDisconnected = false;
    if (payload.disconnectActive !== false) {
      const actRes = await this.executeCommand(['/ppp/active/print', `?name=${payload.username}`]);
      const activeItem = actRes.find((r) => r.type === '!re');
      if (activeItem && activeItem.attributes['.id']) {
        await this.executeCommand(['/ppp/active/remove', `=.id=${activeItem.attributes['.id']}`]);
        activeDisconnected = true;
      }
    }

    const remRes = await this.executeCommand(['/ppp/secret/remove', `=.id=${existing.attributes['.id']}`]);
    const trap = remRes.find((r) => r.type === '!trap');
    if (trap) {
      throw new Error(`Failed to remove PPPoE secret "${payload.username}": ${trap.attributes['message'] ?? 'unknown error'}`);
    }

    return {
      username: payload.username,
      removed: true,
      activeDisconnected,
    };
  }

  async listPppoeActiveSessions(): Promise<PppoeSessionListResult> {
    const res = await this.executeCommand(['/ppp/active/print']);
    const sessions: PppoeActiveSession[] = res
      .filter((r) => r.type === '!re')
      .map((r) => ({
        id: r.attributes['.id'] ?? '',
        username: r.attributes['name'] ?? '',
        service: r.attributes['service'] ?? 'pppoe',
        callerId: r.attributes['caller-id'],
        address: r.attributes['address'] ?? '',
        uptime: r.attributes['uptime'] ?? '',
        encoding: r.attributes['encoding'],
        sessionId: r.attributes['session-id'],
      }));

    return {
      total: sessions.length,
      sessions,
    };
  }

  async disconnectPppoeSession(payload: PppoeSessionDisconnectPayload): Promise<PppoeSessionDisconnectResult> {
    if (!payload.username && !payload.sessionId) {
      throw new Error('Either username or sessionId is required to disconnect a PPPoE session');
    }

    const words = ['/ppp/active/print'];
    if (payload.sessionId) {
      words.push(`?session-id=${payload.sessionId}`);
    } else if (payload.username) {
      words.push(`?name=${payload.username}`);
    }

    const res = await this.executeCommand(words);
    const items = res.filter((r) => r.type === '!re' && r.attributes['.id']);

    if (items.length === 0) {
      return {
        disconnected: false,
        matchedCount: 0,
        message: 'Session is no longer active on router',
      };
    }

    for (const item of items) {
      await this.executeCommand(['/ppp/active/remove', `=.id=${item.attributes['.id']}`]);
    }

    return {
      disconnected: true,
      matchedCount: items.length,
    };
  }

  async publishHotspotPortal(payload: HotspotPortalPublishPayload): Promise<HotspotPortalPublishResult> {
    const baseDir = payload.directoryName?.trim() || 'hotspot';
    if (!/^[a-zA-Z0-9_-]+$/.test(baseDir)) {
      throw new Error(`Invalid directory name: "${baseDir}". Must be alphanumeric.`);
    }

    if (!Array.isArray(payload.files) || payload.files.length === 0) {
      throw new Error('No files provided for HotSpot portal deployment.');
    }

    // Stage [validation]: central size budget in UTF-8 BYTES (never characters).
    // Reject before upload so RouterOS can never silently truncate a text file.
    // Binary (base64) files are exempt and rely on post-upload size verification.
    for (const file of payload.files) {
      if (file.encoding === 'base64') continue;
      const actualBytes = Buffer.byteLength(file.content ?? '', 'utf8');
      if (actualBytes > PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES) {
        throw new Error(
          `[validation] File "${file.name}" is ${actualBytes} bytes (UTF-8), exceeding the ${PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES}-byte portal file budget. Upload aborted to prevent silent truncation on the router.`,
        );
      }
    }

    const loginHtmlFile = payload.files.find((f) => (f.name ?? '').toLowerCase().endsWith('login.html'));
    const loginHtmlExpectedBytes = loginHtmlFile
      ? Buffer.byteLength(loginHtmlFile.content ?? '', 'utf8')
      : undefined;

    // 1. Flash Detection & Staging Directory Setup
    let hasFlash = false;
    let existingFileNames = new Set<string>();
    let initialFileListOk = false;
    try {
      const verifyRes = await this.executeCommand(['/file/print']);
      const fileRecs = verifyRes.filter((r) => r.type === '!re');
      existingFileNames = new Set(fileRecs.map((r) => r.attributes['name'] ?? ''));
      hasFlash = Array.from(existingFileNames).some((name) => name.startsWith('flash/'));
      initialFileListOk = true;
    } catch {
      // Non-fatal
    }

    const targetDir = hasFlash && !baseDir.startsWith('flash/') ? `flash/${baseDir}` : baseDir;
    const stagingDir = `${targetDir}-staging`;

    // 2. Overwrite Protection in Staging
    const existingInStaging = Array.from(existingFileNames).filter((name) => name.startsWith(`${stagingDir}/`));
    if (existingInStaging.length > 0 && payload.overwriteConfirmed !== true) {
      throw new Error(`Staging directory "${stagingDir}" contains ${existingInStaging.length} existing files. Overwrite confirmation required.`);
    }

    // 3. UNIFIED TARGET RESOLUTION (shared contract:
    //    packages/shared-types/src/hotspot-target-resolution.ts — identical in
    //    API, Agent and Flutter). BOTH reads are required and neither is
    //    swallowed: a read failure is a hard ROUTER_READ_FAILED, the chosen
    //    profile MUST be referenced by an ENABLED Hotspot Server, and there is
    //    no "first profile wins" fallback anymore — an ambiguous choice is
    //    refused instead of silently resolved.
    //
    //    SMART LEGACY RECONCILIATION: the Agent has no database, so its
    //    provenance evidence is the RouterOS `comment` markers we write at
    //    creation time (the STRONGEST evidence — admissible on its own). The
    //    same shared classifier + reconciler run here, so the Agent can never
    //    be tricked into modifying a resource the API already refused to
    //    modify, and never issues a removal in this path.
    let originalProfileName: string | undefined;
    let originalHtmlDirectory: string | undefined;
    let originalHtmlDirectoryOverride = '';
    let targetProfileId: string | undefined;
    let profileResolution: 'requested' | 'bound-server' = 'bound-server';
    let resolvedServerInterface: string | null = null;
    let resolvedServerName: string | null = null;
    let resolvedServerAmbiguous = false;
    let resolutionNotes: string[] = [];

    let profilesReadOk = false;
    let serversReadOk = false;
    let profileReadError: string | undefined;
    let serverReadError: string | undefined;
    let profRecs: RouterAttributes[] = [];
    let hsRecs: RouterAttributes[] = [];
    try {
      const profRes = await this.executeCommand(['/ip/hotspot/profile/print']);
      profRecs = profRes.filter((r) => r.type === '!re').map((r) => r.attributes ?? {});
      profilesReadOk = true;
    } catch (profErr) {
      // Recorded as a read failure — surfaced by the resolver, never ignored.
      profileReadError = profErr instanceof Error ? profErr.message : String(profErr);
    }
    try {
      const hsRes = await this.executeCommand(['/ip/hotspot/print']);
      hsRecs = hsRes.filter((r) => r.type === '!re').map((r) => r.attributes ?? {});
      serversReadOk = true;
    } catch (hsErr) {
      // Recorded as a read failure — surfaced by the resolver, never ignored.
      serverReadError = hsErr instanceof Error ? hsErr.message : String(hsErr);
    }

    // Provenance from the router itself. The LAN Agent is paired 1:1 with a
    // single device over an authenticated socket, so the tenant/device/router
    // identity binding holds by construction; there is no DB here, therefore
    // no persisted-record evidence (comment markers alone decide).
    const agentOwnership = classifyRouterRows({
      tenantId: 'agent-paired-device',
      deviceId: 'agent-paired-device',
      routerIdentityOk: true,
      servers: hsRecs,
      profiles: profRecs,
    });

    const targetResolution = resolveHotspotTarget({
      profilesReadOk,
      serversReadOk,
      profiles: profRecs,
      servers: hsRecs,
      requestedProfileName: payload.applyToProfile?.trim() || null,
      clientInterface: payload.clientInterface?.trim() || null,
      preferredServerNames: payload.applyToServer?.trim() ? [payload.applyToServer.trim()] : null,
      ownershipByServer: agentOwnership.byServer,
      ownershipByProfile: agentOwnership.byProfile,
      autoReconcile: true,
    });

    if (!targetResolution.ok) {
      const readDetail = [profileReadError && `profile/print: ${profileReadError}`, serverReadError && `hotspot/print: ${serverReadError}`]
        .filter(Boolean)
        .join('; ');
      throw new Error(
        `[hotspot-resolution:${targetResolution.code}] ${targetResolution.message}${readDetail ? ` (${readDetail})` : ''}`,
      );
    }

    originalProfileName = targetResolution.profileName;
    originalHtmlDirectory = targetResolution.htmlDirectory;
    originalHtmlDirectoryOverride = targetResolution.htmlDirectoryOverride;
    targetProfileId = targetResolution.profileId;
    profileResolution = targetResolution.resolution;
    resolvedServerInterface = targetResolution.serverInterface;
    resolvedServerName = targetResolution.serverName;
    resolvedServerAmbiguous = targetResolution.serverAmbiguous;
    resolutionNotes = targetResolution.notes;

    // html-directory-override gate (P0): RouterOS serves the login pages from
    // html-directory-override when it is set AND its directory exists — changing
    // html-directory alone would then be a false success. The override is a user
    // setting: it is never cleared or changed silently, so an active override is
    // a hard rejection. When the file listing is unavailable we cannot prove the
    // override directory is absent, so we fail closed.
    if (originalHtmlDirectoryOverride) {
      const overrideDir = originalHtmlDirectoryOverride;
      const overrideExists =
        !initialFileListOk ||
        Array.from(existingFileNames).some((n) => n === overrideDir || n.startsWith(`${overrideDir}/`));
      if (overrideExists) {
        throw new Error(
          `[html-directory-override] Profile "${originalProfileName}" serves its pages from the active html-directory-override "${overrideDir}" (existing directory); changing html-directory alone would be a false success. Refusing to publish. The override was left untouched — clear or remove html-directory-override on the router manually, then retry.`,
        );
      }
    }

    // 3b-2. RECONCILIATION PLAN — runs AFTER the override gate and strictly
    //       BEFORE any file is written. Nothing here is modified; the plan
    //       either allows REUSE / UPDATE_OWNED or stops the publish with a
    //       structured reason. The Agent never removes a Hotspot server or
    //       profile in this path.
    const profileOwnershipFinding =
      agentOwnership.findings.find(
        (f) => f.resource === 'HOTSPOT_SERVER_PROFILE' && f.name === targetResolution.profileName,
      ) ?? null;
    const serverOwnershipMap: Record<string, (typeof agentOwnership.findings)[number]> = {};
    for (const finding of agentOwnership.findings) {
      if (finding.resource === 'HOTSPOT_SERVER') serverOwnershipMap[finding.name] = finding;
    }

    const reconciliationPlan = planHotspotReconciliation({
      resolution: targetResolution,
      profileOwnership: profileOwnershipFinding,
      serverOwnership: serverOwnershipMap,
      desiredHtmlDirectory: stagingDir,
      htmlDirectoryApproved: payload.htmlDirectoryConfirmed === true,
      // APPROVAL BINDING: the queued payload carries the API's own session
      // identity (publishContext) plus the operator's bound approval. The
      // approval only counts while both still match the freshly resolved
      // target — any drift cancels it instead of reusing a stale consent.
      publishContext: payload.publishContext ?? {
        routerIdentity: this.config.host ?? '',
        tenantId: 'agent-paired-device',
        deviceId: 'agent-paired-device',
      },
      approvalBinding: payload.htmlDirectoryApproval ?? null,
    });

    if (reconciliationPlan.action === 'BLOCK_UNSAFE') {
      throw new Error(`[hotspot-reconciliation:${reconciliationPlan.reason}] ${reconciliationPlan.message}`);
    }
    if (reconciliationPlan.action === 'REQUIRE_USER_SELECTION') {
      const selectionError: any = new Error(
        `[hotspot-reconciliation:TARGET_SELECTION_REQUIRED] ${reconciliationPlan.message} ` +
          `(candidates: ${reconciliationPlan.candidates
            .map((c) => `${c.server}/${c.profile}/${c.interface || '-'}:${c.ownership}`)
            .join(', ') || 'none'})`,
      );
      // Structured payload for the caller (the command executor attaches it
      // to the FAILED result so the admin UI can render the dialog with the
      // authoritative approvalBinding instead of parsing the message text).
      selectionError.reconciliationPlan = reconciliationPlan;
      throw selectionError;
    }

    // 4. Upload Files to Staging (Lossless Binary Support)
    const written: string[] = [];
    const expectedSizes = new Map<string, number>();
    for (const file of payload.files) {
      const cleanName = (file.name ?? '')
        .replace(/^\/+/, '')
        .trim();
      if (!cleanName || cleanName.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(cleanName)) {
        throw new Error(`Invalid file name: "${file.name}". Must be safe relative path.`);
      }

      const filePath = `${stagingDir}/${cleanName}`;

      let contentsWord: string | Buffer;
      let expectedBytes: number;
      if (file.encoding === 'base64') {
        const binBuf = Buffer.from(file.content ?? '', 'base64');
        contentsWord = Buffer.concat([Buffer.from('=contents='), binBuf]);
        expectedBytes = binBuf.length;
      } else {
        contentsWord = `=contents=${file.content ?? ''}`;
        expectedBytes = Buffer.byteLength(file.content ?? '', 'utf8');
      }
      expectedSizes.set(cleanName, expectedBytes);

      // Check if file exists on router
      const checkRes = await this.executeCommand(['/file/print', `?name=${filePath}`]);
      const existing = checkRes.find((r) => r.type === '!re');

      if (existing && existing.attributes['.id']) {
        const setRes = await this.executeCommand([
          '/file/set',
          `=.id=${existing.attributes['.id']}`,
          contentsWord,
        ]);
        const trap = setRes.find((r) => r.type === '!trap');
        if (trap) {
          throw new Error(`[upload] Failed to update router file "${filePath}": ${trap.attributes['message'] ?? 'unknown error'}`);
        }
      } else {
        const addRes = await this.executeCommand([
          '/file/add',
          `=name=${filePath}`,
          contentsWord,
        ]);
        const trap = addRes.find((r) => r.type === '!trap');
        if (trap) {
          throw new Error(`[upload] Failed to create router file "${filePath}": ${trap.attributes['message'] ?? 'unknown error'}`);
        }
      }

      written.push(cleanName);
    }

    // 5. Verify Written Files in Staging — fail-closed (P1): the file MUST
    // exist at its FULL path inside the staging directory (never a basename
    // fallback, so a root file with the same name can never satisfy the check),
    // RouterOS MUST return a `size` attribute (missing size = failed
    // verification, not a pass), and the reported size MUST equal the exact
    // UTF-8 byte length that was sent.
    const verified: string[] = [];
    let loginHtmlVerifiedBytes: number | undefined;
    const postVerifyRes = await this.executeCommand(['/file/print']);
    const postRecords = postVerifyRes.filter((r) => r.type === '!re');
    const postFileMap = new Map<string, { size: number; hasSizeAttr: boolean }>();
    for (const rec of postRecords) {
      const fName = rec.attributes['name'] ?? '';
      postFileMap.set(fName, {
        size: parseInt(rec.attributes['size'] ?? '0', 10),
        hasSizeAttr: rec.attributes['size'] !== undefined,
      });
    }
    const postFileNames = Array.from(postFileMap.keys());

    for (const w of written) {
      const targetPath = `${stagingDir}/${w}`;
      const entry = postFileMap.get(targetPath);
      if (!entry) {
        throw new Error(
          `[size-verification] File "${w}" was NOT found at its full target path "${targetPath}" after upload (a file with the same basename elsewhere does not count). Profile switch aborted.`,
        );
      }
      if (!entry.hasSizeAttr) {
        throw new Error(
          `[size-verification] RouterOS returned no size attribute for "${targetPath}" — verification failed closed (existence alone is not proof of content integrity). Profile switch aborted.`,
        );
      }
      const expected = expectedSizes.get(w) ?? 0;
      if (entry.size !== expected) {
        throw new Error(
          `[size-verification] File "${w}" was written with a mismatched size on the router: ${entry.size} bytes found, ${expected} bytes expected. Profile switch aborted to protect the login page.`,
        );
      }
      if (w.toLowerCase().endsWith('login.html')) {
        loginHtmlVerifiedBytes = entry.size;
      }
      verified.push(w);
    }

    if (verified.length < written.length) {
      throw new Error(
        `[size-verification] Staging verification incomplete: ${verified.length}/${written.length} files verified. Profile update aborted.`,
      );
    }

    // 5b. CONTENT read-back (integrity beyond byte size). Byte size can match
    // while the payload differs; when RouterOS inlines `contents` for a text
    // file we compare it and fail closed on any difference. When the attribute
    // is unavailable the stage is reported NOT_TESTED with an explicit reason —
    // size-only verification is never dressed up as a content check.
    let filesVerifiedByContent: PublishVerificationStage = {
      status: 'NOT_TESTED',
      detail: 'Content was not read back: RouterOS did not return the `contents` attribute for the uploaded text files over this connection (byte-size verification only).',
    };
    {
      const normalizeEol = (s: string) => s.replace(/\r\n/g, '\n');
      let contentCompared = 0;
      for (const file of payload.files) {
        if (file.encoding === 'base64') continue;
        const cleanName = (file.name ?? '').replace(/^\/+/, '').trim();
        if (!cleanName) continue;
        const fullStagingPath = `${stagingDir}/${cleanName}`;
        let recs: CommandResponse[];
        try {
          const contentRes = await this.executeCommand(['/file/print', `?name=${fullStagingPath}`]);
          recs = contentRes.filter((r) => r.type === '!re');
        } catch {
          continue; // read failure → stage stays NOT_TESTED (never a fake pass)
        }
        const contents = recs[0]?.attributes?.['contents'];
        if (!recs[0] || contents === undefined) continue;
        contentCompared += 1;
        const expected = file.content ?? '';
        if (contents !== expected && normalizeEol(contents) !== normalizeEol(expected)) {
          throw new Error(
            `[content-verification] The content read back from the router for "${fullStagingPath}" does not match the content that was sent (sizes match) — publish refused (fail-closed). Profile switch aborted.`,
          );
        }
      }
      filesVerifiedByContent =
        contentCompared > 0
          ? {
              status: 'PASS',
              detail: `Content re-read from the router matched for ${contentCompared} text file(s).`,
            }
          : {
              status: 'NOT_TESTED',
              detail: 'RouterOS returned no `contents` attribute for any file over this connection; content was NOT verified (byte size only).',
            };
    }

    // 6. Atomic Profile Update with read-back verification and a VERIFIED
    // rollback on failure (P0): after the switch we re-read BOTH html-directory
    // and html-directory-override and confirm the directory Hotspot will
    // actually serve from. On any failure we restore the original value, READ
    // IT BACK, and compare — a rollback is never "successful" merely because
    // the set command was sent, and a restore failure is never hidden.
    let profileUpdated: string | undefined;
    let profileSwitchVerified = false;
    let profileUpdatedHtmlDirectory: string | undefined;
    if (targetProfileId && originalProfileName) {
      try {
        const profRes = await this.executeCommand([
          '/ip/hotspot/profile/set',
          `=.id=${targetProfileId}`,
          `=html-directory=${stagingDir}`,
        ]);
        const trap = profRes.find((r) => r.type === '!trap');
        if (trap) {
          throw new Error(trap.attributes['message'] ?? 'Profile set error');
        }

        // Read-after-write: re-read the profile and confirm both values.
        const verifyRes = await this.executeCommand(['/ip/hotspot/profile/print']);
        const verifyRec = verifyRes
          .filter((r) => r.type === '!re')
          .find((r) => r.attributes['.id'] === targetProfileId);
        const readBack = verifyRec?.attributes['html-directory'];
        const readBackOverride = (verifyRec?.attributes['html-directory-override'] ?? '').trim();
        const overrideActiveNow =
          readBackOverride.length > 0 &&
          postFileNames.some((n) => n === readBackOverride || n.startsWith(`${readBackOverride}/`));
        const servedDirectory = overrideActiveNow ? readBackOverride : readBack;
        if (readBack !== stagingDir || servedDirectory !== stagingDir) {
          throw new Error(
            `read-back mismatch: html-directory="${readBack ?? 'unavailable'}", html-directory-override="${readBackOverride || 'empty'}", effective served directory="${servedDirectory ?? 'unavailable'}" instead of "${stagingDir}"`,
          );
        }

        profileUpdated = originalProfileName;
        profileSwitchVerified = true;
        profileUpdatedHtmlDirectory = readBack;
      } catch (switchErr) {
        let rollbackAttempted = false;
        let rollbackVerified = false;
        let rollbackReadBack: string | undefined;
        let rollbackError: string | undefined;
        if (originalHtmlDirectory) {
          rollbackAttempted = true;
          try {
            const restoreRes = await this.executeCommand([
              '/ip/hotspot/profile/set',
              `=.id=${targetProfileId}`,
              `=html-directory=${originalHtmlDirectory}`,
            ]);
            const restoreTrap = restoreRes.find((r) => r.type === '!trap');
            if (restoreTrap) {
              throw new Error(restoreTrap.attributes['message'] ?? 'Profile set error on rollback');
            }
            const rbRes = await this.executeCommand(['/ip/hotspot/profile/print']);
            const rbRec = rbRes
              .filter((r) => r.type === '!re')
              .find((r) => r.attributes['.id'] === targetProfileId);
            rollbackReadBack = rbRec?.attributes['html-directory'];
            rollbackVerified = rollbackReadBack === originalHtmlDirectory;
            if (!rollbackVerified) {
              rollbackError = `read-back after restore returned "${rollbackReadBack ?? 'unavailable'}" instead of the original "${originalHtmlDirectory}"`;
            }
          } catch (restoreErr) {
            rollbackVerified = false;
            rollbackError = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          }
        }
        const rollbackMessage = !rollbackAttempted
          ? 'No original value was available to restore.'
          : rollbackVerified
            ? `Original directory "${originalHtmlDirectory}" was restored and VERIFIED by a read-back.`
            : `WARNING: the original directory "${originalHtmlDirectory}" could NOT be verified as restored (${rollbackError ?? 'read-back did not match'}) — the router may still be on an unexpected html-directory (rollbackVerified=false).`;
        throw new Error(
          `[profile-switch] Failed to activate profile "${originalProfileName}" on staging: ${switchErr}. ${rollbackMessage}`,
        );
      }
    }

    // 7-1. READ-ONLY NETWORK PRECONDITIONS. Everything that decides whether a
    // client device can SEE the page (addresses, interfaces, bridge ports,
    // DHCP, DNS) used to be never read during a publish. Read-only, isolated
    // per command, never fails the publish: an unreadable slice is NOT_TESTED,
    // a proven breakage is FAIL, and neither may be reported as success.
    let networkPreconditions: PublishVerificationStage;
    try {
      const collected = await readNetworkPreconditionReads(
        async (command) => {
          const res = await this.executeCommand(command);
          const rows = Array.isArray(res) ? res : [res];
          const trap = rows.find((r) => r.type === '!trap');
          if (trap) throw new Error(trap.attributes?.message ?? 'RouterOS trap');
          return rows.filter((r) => r.type === '!re').map((r) => r.attributes ?? {});
        },
        { hotspotServers: hsRecs, profile: targetResolution.profile as Record<string, string> },
      );
      const evaluation = evaluateNetworkPreconditions(collected.reads, {
        serverInterface: resolvedServerInterface,
        clientInterface: payload.clientInterface?.trim() || null,
      });
      networkPreconditions = networkPreconditionStage(evaluation);
    } catch (netErr) {
      networkPreconditions = notTestedStage(
        `Network precondition reads failed: ${netErr instanceof Error ? netErr.message : String(netErr)}`,
      );
    }

    // 7-2. HTTP probe — THREE independent facts (direct serving, captive
    // redirect, login form rendering). Never fails the publish; only labels
    // the stages.
    let pageServedOverHttp: PublishVerificationStage;
    let captiveRedirect: PublishVerificationStage;
    let loginPageRendered: PublishVerificationStage;
    try {
      const probeRes = await this.pageProbe.probe({
        host: this.config.host,
        hotspotAddress: targetResolution.profile['hotspot-address'] ?? null,
        dnsName: targetResolution.profile['dns-name'] ?? null,
      });
      const evidence = (probeRes as { evidence?: CaptiveProbeEvidence }).evidence;
      if (evidence && evidence.pageServedOverHttp) {
        pageServedOverHttp = {
          status: evidence.pageServedOverHttp.status,
          detail: `${evidence.pageServedOverHttp.detail} [${probeRes.url}]`,
        };
        captiveRedirect = evidence.captiveRedirect;
        loginPageRendered = evidence.loginPageRendered;
      } else {
        // Legacy probe contract (older injected doubles): only the
        // direct-serving label exists, so the two independent stages stay
        // honestly NOT_TESTED instead of inheriting a pass.
        pageServedOverHttp = { status: probeRes.status, detail: `${probeRes.detail} [${probeRes.url}]` };
        captiveRedirect = notTestedStage(
          'The injected probe returns no interception evidence (legacy contract) — captive redirect was NOT tested.',
        );
        loginPageRendered = notTestedStage(
          'The injected probe returns no rendering evidence (legacy contract) — login form rendering was NOT tested.',
        );
      }
    } catch (probeErr) {
      const reason = `Page probe could not run: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`;
      pageServedOverHttp = notTestedStage(reason);
      captiveRedirect = notTestedStage(reason);
      loginPageRendered = notTestedStage(reason);
    }

    // Staged verification: every stage independent, never a blanket success.
    const verification: HotspotPublishVerification = {
      filesUploaded: {
        status: 'PASS',
        detail: `Uploaded ${written.length} file(s) into ${stagingDir}/.`,
      },
      filesVerifiedBySize: {
        status: 'PASS',
        detail: `Verified ${verified.length}/${written.length} file(s) at their full staging path by exact byte size.`,
      },
      filesVerifiedByContent,
      profileBoundToServer: {
        status: 'PASS',
        detail: `Profile "${originalProfileName}" is bound to an enabled Hotspot server${resolvedServerName ? ` (${resolvedServerName})` : ''}${resolvedServerInterface ? ` on interface "${resolvedServerInterface}"` : ''}.`,
      },
      htmlDirectorySwitch: profileSwitchVerified
        ? {
            status: 'PASS',
            detail: `Read-after-write confirmed html-directory="${stagingDir}" is the directory Hotspot serves.`,
          }
        : notTestedStage('html-directory was not switched.'),
      networkPreconditions,
      pageServedOverHttp,
      captiveRedirect,
      loginPageRendered,
      authentication: notTestedStage('No real credential round-trip was performed (no field test from this run).'),
    };

    const fullyOperational = isPortalFullyOperational(verification);
    const publishOutcome = derivePublishOutcome(verification, 'COMPLETED');
    const pageStateText =
      pageServedOverHttp.status === 'PASS'
        ? 'PASS (login page served over HTTP)'
        : pageServedOverHttp.status === 'FAIL'
          ? `FAIL — ${pageServedOverHttp.detail ?? 'page not served'}`
          : 'NOT TESTED';
    const redirectStateText =
      captiveRedirect.status === 'PASS'
        ? 'PASS (unauthenticated requests are intercepted and redirected to the portal)'
        : captiveRedirect.status === 'FAIL'
          ? `FAIL — ${captiveRedirect.detail ?? 'no interception'}`
          : 'NOT TESTED';
    const renderedStateText =
      loginPageRendered.status === 'PASS'
        ? 'PASS (login form rendered)'
        : loginPageRendered.status === 'FAIL'
          ? `FAIL — ${loginPageRendered.detail ?? 'form not rendered'}`
          : 'NOT TESTED';
    const networkStateText =
      networkPreconditions.status === 'PASS'
        ? 'PASS (network prerequisites proven)'
        : networkPreconditions.status === 'FAIL'
          ? `FAIL — ${networkPreconditions.detail?.split('\n')[0] ?? 'network prerequisites not proven'}`
          : 'NOT PROVEN';
    const contentPhrase = filesVerifiedByContent.status === 'PASS' ? ' + content re-read matched' : '';
    const resolutionNote =
      profileResolution === 'requested'
        ? 'explicitly requested profile'
        : 'profile discovered via the enabled server binding';

    return {
      published: true,
      directory: targetDir,
      stagingDirectory: stagingDir,
      filesWritten: written,
      filesVerified: verified,
      profileUpdated,
      profileSwitchVerified,
      profileUpdatedHtmlDirectory,
      profileResolution,
      serverInterface: resolvedServerInterface,
      serverAmbiguous: resolvedServerAmbiguous,
      resolutionNotes,
      verification,
      publishOutcome,
      publishOutcomeLabel: publishOutcomeLabel(publishOutcome),
      loginHtmlExpectedBytes,
      loginHtmlVerifiedBytes,
      originalProfileName,
      originalHtmlDirectory,
      originalHtmlDirectoryOverride,
      rollbackSupported: Boolean(originalProfileName && originalHtmlDirectory),
      // No rollback was needed on the success path (nothing to restore).
      rollbackAttempted: false,
      // Only meaningful when rollbackAttempted is true; never claimed without
      // a post-restore read-back.
      rollbackVerified: false,
      message: `Uploaded ${written.length} captive portal file(s) to ${stagingDir}/ and verified them by byte size (${verified.length}/${written.length})${contentPhrase}. Target resolved by unified rules: ${resolutionNote} → profile "${profileUpdated ?? originalProfileName}"${resolvedServerName ? ` via server "${resolvedServerName}"` : ''}${resolvedServerInterface ? ` on interface "${resolvedServerInterface}"` : ''}${resolvedServerAmbiguous ? ' (several servers share this profile — none was picked arbitrarily)' : ''}; read-after-write confirmed the effective served directory is "${stagingDir}" (previous directory "${originalHtmlDirectory ?? 'hotspot'}" kept for rollback). Page served over HTTP: ${pageStateText}; captive redirect: ${redirectStateText}; login form rendered: ${renderedStateText}; network prerequisites: ${networkStateText}; authentication: NOT TESTED.${fullyOperational ? ' All verification stages proven — the portal is operational.' : ` This result is "${publishOutcomeLabel(publishOutcome)}" and does NOT mean the portal is working end-to-end — see the verification object.`}`,
    };
  }

  async disconnect(): Promise<void> {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // Ignore destroy error
      }
      this.socket = null;
    }
    this.connected = false;
  }
}
