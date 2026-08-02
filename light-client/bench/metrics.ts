import { pause, type Scenario, type Counts } from './workloads';
export interface Memory {
  heapUsed: number;
  heapLimit: number | null;
  rss: number | null;
}
export interface Measurement {
  scenario: string;
  iteration: number;
  startMs: number;
  durationMs: number;
  counts: Counts;
  memoryBefore: Memory | null;
  memoryAfter: Memory | null;
  sampledPeakHeap: number | null;
  timerLagMaxMs: number;
  timerSamples: number;
  error?: string;
}
export function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1 || values.some((n) => !Number.isFinite(n) || n < 0))
    throw new Error('Invalid metric samples');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}
export async function measure(
  scenario: Scenario,
  iteration: number,
  memory: () => Memory | null,
  signal: AbortSignal,
): Promise<Measurement> {
  signal.throwIfAborted();
  await pause();
  const before = memory(),
    start = performance.now();
  let last = start,
    peak = before?.heapUsed ?? null,
    maxLag = 0,
    samples = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, Math.max(0, now - last - 10));
    last = now;
    samples++;
    const m = memory();
    if (m) peak = Math.max(peak ?? 0, m.heapUsed);
  }, 10);
  let counts: Counts = {},
    error: string | undefined,
    finishedAt: number;
  try {
    counts = await scenario.run(signal);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    if (signal.aborted) throw e;
  } finally {
    finishedAt = performance.now();
    await pause();
    clearInterval(timer);
  }
  const durationMs = finishedAt - start,
    after = memory();
  if (after) peak = Math.max(peak ?? 0, after.heapUsed);
  return {
    scenario: scenario.name,
    iteration,
    startMs: start,
    durationMs,
    counts,
    memoryBefore: before,
    memoryAfter: after,
    sampledPeakHeap: peak,
    timerLagMaxMs: maxLag,
    timerSamples: samples,
    ...(error ? { error } : {}),
  };
}
export function summarize(rows: Measurement[]) {
  return [...new Set(rows.map((r) => r.scenario))].map((scenario) => {
    const group = rows.filter((r) => r.scenario === scenario),
      ok = group.filter((r) => !r.error);
    return {
      scenario,
      samples: group.length,
      failures: group.filter((r) => r.error).map((r) => r.error),
      p50Ms: percentile(
        ok.map((r) => r.durationMs),
        0.5,
      ),
      p95Ms: percentile(
        ok.map((r) => r.durationMs),
        0.95,
      ),
      maxSampledHeapBytes: percentile(
        ok.flatMap((r) => (r.sampledPeakHeap == null ? [] : [r.sampledPeakHeap])),
        1,
      ),
      maxTimerLagMs: percentile(
        ok.map((r) => r.timerLagMaxMs),
        1,
      ),
    };
  });
}
