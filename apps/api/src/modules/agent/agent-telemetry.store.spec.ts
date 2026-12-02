import { AgentTelemetryStore } from './agent-telemetry.store';

describe('AgentTelemetryStore', () => {
  beforeEach(() => {
    AgentTelemetryStore.clear();
  });

  it('ingests monotonic samples and rejects stale or duplicate seq', () => {
    const latest1 = AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 1, cpuLoad: 12, sampledAtMs: 1000 },
      { seq: 2, cpuLoad: 15, sampledAtMs: 2000 },
    ], 2500);

    expect(latest1?.seq).toBe(2);
    expect(latest1?.cpuLoad).toBe(15);

    // Stale seq=1 and duplicate seq=2 should be ignored
    const latest2 = AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 1, cpuLoad: 99, sampledAtMs: 3000 },
      { seq: 2, cpuLoad: 88, sampledAtMs: 2000 },
    ], 3500);

    expect(latest2?.seq).toBe(2);
    expect(latest2?.cpuLoad).toBe(15);
    expect(AgentTelemetryStore.hasActiveAgent('dev-1', 60_000, 3500)).toBe(true);
  });

  it('marks agent inactive after maxAgeMs expires', () => {
    AgentTelemetryStore.markAgentActive('dev-2', 'ten-1', 'agent-2', 1000);
    expect(AgentTelemetryStore.hasActiveAgent('dev-2', 60_000, 30_000)).toBe(true);
    expect(AgentTelemetryStore.hasActiveAgent('dev-2', 60_000, 70_000)).toBe(false);
  });
});
