import 'fake-indexeddb/auto';
import { writeFileSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import { PerformanceObserver } from 'node:perf_hooks';
import { cpus, platform, arch, totalmem } from 'node:os';
import { fixtures, coreScenarios, presets, pause, type Preset } from './workloads';
import { measure, summarize, type Measurement } from './metrics';

async function run() {
  if (!process.env.WALLET_BENCH_OUTPUT) throw new Error('Run through bench/run-node.mjs');
  const preset = (process.env.WALLET_BENCH_PRESET ?? 'smoke') as Preset,
    repeats = Number(process.env.WALLET_BENCH_REPEATS ?? 3);
  if (!(preset in presets) || !Number.isInteger(repeats) || repeats < 1 || repeats > 10)
    throw new Error('Invalid benchmark arguments');
  const values = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => values.set(k, v),
      removeItem: (k: string) => values.delete(k),
    },
  });
  const gc: { startMs: number; durationMs: number }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) gc.push({ startMs: e.startTime, durationMs: e.duration });
  });
  observer.observe({ entryTypes: ['gc'] });
  const rows: Measurement[] = [];
  const readMemory = () => {
    const heap = getHeapStatistics();
    let rss: number | null = null;
    try {
      rss = process.memoryUsage().rss;
    } catch {
      /* empty */
    }
    return { heapUsed: heap.used_heap_size, heapLimit: heap.heap_size_limit, rss };
  };
  try {
    const preparationStart = performance.now(),
      data = await fixtures(preset),
      scenarios = await coreScenarios(data),
      preparationMs = performance.now() - preparationStart;
    const start = performance.now();
    for (const scenario of scenarios)
      for (let i = 0; i < repeats; i++) {
        (globalThis as typeof globalThis & { gc?: () => void }).gc?.();
        const row = await measure(scenario, i, readMemory, new AbortController().signal);
        rows.push(row);
        process.stdout.write(
          `BENCH ${scenario.name} ${i + 1}/${repeats}: ${row.durationMs.toFixed(1)} ms${row.error ? ' FAILED ' + row.error : ''}\n`,
        );
      }
    const end = performance.now();
    await pause();
    observer.disconnect();
    const report = {
      format: 1,
      runId: process.env.WALLET_BENCH_RUN_ID,
      kind: 'node-synthetic-wallet-benchmark',
      createdAt: new Date().toISOString(),
      preset,
      parameters: presets[preset],
      repeats,
      preparationMs,
      runtime: {
        node: process.version,
        requestedOldSpaceMiB: Number(process.env.WALLET_BENCH_HEAP),
        requestedSemiSpaceMiB: 4,
        execArgv: process.execArgv,
        platform: platform(),
        arch: arch(),
        cpu: cpus()[0]?.model ?? null,
        hardwareThreads: cpus().length || null,
        hostTotalMemoryBytes: totalmem(),
        heapLimitBytes: getHeapStatistics().heap_size_limit,
        gcExposed: typeof (globalThis as { gc?: unknown }).gc === 'function',
      },
      storage: 'fake-indexeddb: asynchronous API/validation/serialization only; no browser disk/quota latency',
      limitations: [
        'Synthetic fixtures, not observed mainnet distribution or a full consensus-valid chain',
        'Node timing/GC/RSS are not browser/mobile results',
        'Heap limit caps V8 old space, not total process memory',
        '10ms memory samples are lower bounds on peaks; heap deltas are not allocation counts; RSS is null if OS inspection is unavailable',
        'No browser worker/UI, actual browser storage quota or GC allocation trace measured',
        'Regtest bootstrap does not represent mainnet contextual difficulty/history workload',
        'Task 50 IndexedDB API is exercised with fake-indexeddb; no physical browser before/after comparison; 51–53 remain open',
      ],
      rows,
      summary: summarize(rows),
      gcDuringMeasuredWork: gc.filter((e) =>
        rows.some((r) => e.startMs >= r.startMs && e.startMs <= r.startMs + r.durationMs),
      ),
      gcBetweenTrials: gc.filter(
        (e) =>
          e.startMs >= start &&
          e.startMs <= end &&
          !rows.some((r) => e.startMs >= r.startMs && e.startMs <= r.startMs + r.durationMs),
      ),
      unmeasured: [
        'mobile hardware',
        'browser GC allocation trace',
        'production app render frequency',
        'worker retained heap',
        'mainnet header corpus',
        '50–53 before/after comparisons',
      ],
    };
    writeFileSync(process.env.WALLET_BENCH_OUTPUT, JSON.stringify(report, null, 2) + '\n');
    if (rows.some((r) => r.error)) process.exitCode = 1;
  } finally {
    observer.disconnect();
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}
await run();
