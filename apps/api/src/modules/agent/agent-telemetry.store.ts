export interface AgentTelemetrySample {
  seq: number;
  cpuLoad: number;
  sampledAtMs: number;
  uptime?: string;
  freeMemory?: number;
  totalMemory?: number;
  freeHdd?: number;
  totalHdd?: number;
  boardName?: string;
  version?: string;
}

export interface AgentTelemetryRecord extends AgentTelemetrySample {
  deviceId: string;
  tenantId: string;
  agentId: string;
  receivedAtMs: number;
}

/**
 * Thread-safe in-memory store for high-frequency CPU telemetry pushed by local Agents.
 * Enforces monotonic (seq, sampledAtMs) ordering so stale or duplicate samples
 * never overwrite newer readings.
 */
export class AgentTelemetryStore {
  private static readonly records = new Map<string, AgentTelemetryRecord>();
  private static readonly activeAgents = new Map<string, { agentId: string; tenantId: string; lastSeenAtMs: number }>();

  static markAgentActive(deviceId: string, tenantId: string, agentId: string, nowMs = Date.now()): void {
    this.activeAgents.set(deviceId, { agentId, tenantId, lastSeenAtMs: nowMs });
  }

  static hasActiveAgent(deviceId: string, maxAgeMs = 60_000, nowMs = Date.now()): boolean {
    const entry = this.activeAgents.get(deviceId);
    if (!entry) return false;
    return nowMs - entry.lastSeenAtMs <= maxAgeMs;
  }

  static ingestBatch(
    deviceId: string,
    tenantId: string,
    agentId: string,
    samples: AgentTelemetrySample[],
    nowMs = Date.now(),
  ): AgentTelemetryRecord | null {
    this.markAgentActive(deviceId, tenantId, agentId, nowMs);
    if (!Array.isArray(samples) || samples.length === 0) {
      return this.records.get(deviceId) ?? null;
    }

    let current = this.records.get(deviceId) ?? null;
    for (const sample of samples) {
      if (
        typeof sample.seq !== 'number' ||
        typeof sample.cpuLoad !== 'number' ||
        typeof sample.sampledAtMs !== 'number' ||
        Number.isNaN(sample.cpuLoad)
      ) {
        continue;
      }

      // Reject stale or duplicate samples
      if (current) {
        if (sample.seq < current.seq) continue;
        if (sample.seq === current.seq && sample.sampledAtMs <= current.sampledAtMs) continue;
      }

      current = {
        ...sample,
        deviceId,
        tenantId,
        agentId,
        receivedAtMs: nowMs,
      };
    }

    if (current) {
      this.records.set(deviceId, current);
    }
    return current;
  }

  static getLatest(deviceId: string): AgentTelemetryRecord | null {
    return this.records.get(deviceId) ?? null;
  }

  static clear(deviceId?: string): void {
    if (deviceId) {
      this.records.delete(deviceId);
      this.activeAgents.delete(deviceId);
    } else {
      this.records.clear();
      this.activeAgents.clear();
    }
  }
}
