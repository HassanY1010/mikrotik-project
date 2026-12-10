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

  it('out-of-order batch still yields the newest sample (seq 3 wins regardless of position in batch)', () => {
    const latest = AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 3, cpuLoad: 30, sampledAtMs: 3000 },
      { seq: 1, cpuLoad: 10, sampledAtMs: 1000 },
      { seq: 2, cpuLoad: 20, sampledAtMs: 2000 },
    ], 4000);

    expect(latest?.seq).toBe(3);
    expect(latest?.cpuLoad).toBe(30);
    expect(AgentTelemetryStore.getLatest('dev-1')?.seq).toBe(3);
    expect(AgentTelemetryStore.getLatest('dev-1')?.cpuLoad).toBe(30);
  });

  it('empty batch returns the current latest without clearing it', () => {
    AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 5, cpuLoad: 42, sampledAtMs: 5000 },
    ], 6000);

    const resultFromEmpty = AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [], 7000);

    expect(resultFromEmpty?.seq).toBe(5);
    expect(resultFromEmpty?.cpuLoad).toBe(42);

    const latest = AgentTelemetryStore.getLatest('dev-1');
    expect(latest?.seq).toBe(5);
    expect(latest?.cpuLoad).toBe(42);
  });

  it('Flutter always reads the newest sample: newer batch replaces, older batch never downgrades (cpuLoad)', () => {
    AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 4, cpuLoad: 18, sampledAtMs: 4000 },
    ], 5000);

    // Newer batch replaces the older latest
    const newer = AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 7, cpuLoad: 63, sampledAtMs: 7000 },
    ], 8000);
    expect(newer?.seq).toBe(7);
    expect(newer?.cpuLoad).toBe(63);
    expect(AgentTelemetryStore.getLatest('dev-1')?.seq).toBe(7);
    expect(AgentTelemetryStore.getLatest('dev-1')?.cpuLoad).toBe(63);

    // Older batch must never downgrade what Flutter reads
    AgentTelemetryStore.ingestBatch('dev-1', 'ten-1', 'agent-1', [
      { seq: 5, cpuLoad: 99, sampledAtMs: 5000 },
    ], 9000);
    const latest = AgentTelemetryStore.getLatest('dev-1');
    expect(latest?.seq).toBe(7);
    expect(latest?.cpuLoad).toBe(63);
  });
});
