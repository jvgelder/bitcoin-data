import { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import {
  fixtures,
  coreScenarios,
  browserWorkerScenarios,
  ExperimentalWorker,
  pause,
  presets,
  type Preset,
} from './workloads';
import { measure, summarize, type Memory, type Measurement } from './metrics';
const runtime = performance as Performance & {
  memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
  measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
};
const memory = (): Memory | null =>
  runtime.memory
    ? { heapUsed: runtime.memory.usedJSHeapSize, heapLimit: runtime.memory.jsHeapSizeLimit, rss: null }
    : null;
let abort: AbortController | undefined;
const retainedMemory = async () => {
  try {
    return runtime.measureUserAgentSpecificMemory && globalThis.crossOriginIsolated
      ? (await runtime.measureUserAgentSpecificMemory()).bytes
      : null;
  } catch {
    return null;
  }
};
function RenderProbe({ tick }: { tick: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: 200 }, (_, i) => (
        <span key={i}>{tick + i} </span>
      ))}
      {Array.from({ length: 120 }, (_, i) => (
        <span key={`e${i}`}>{tick - i} </span>
      ))}
    </div>
  );
}
function App() {
  const [preset, setPreset] = useState<Preset>('smoke'),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState('Ready'),
    [result, setResult] = useState<string>('');
  async function run() {
    if (busy) return;
    setBusy(true);
    setResult('');
    abort = new AbortController();
    const signal = abort.signal,
      pool = new ExperimentalWorker(),
      rows: Measurement[] = [],
      longTasks: { startMs: number; durationMs: number }[] = [];
    let observer: PerformanceObserver | undefined;
    const supports = PerformanceObserver.supportedEntryTypes.includes('longtask');
    if (supports) {
      observer = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) longTasks.push({ startMs: e.startTime, durationMs: e.duration });
      });
      observer.observe({ entryTypes: ['longtask'] });
    }
    const start = performance.now();
    let root: ReturnType<typeof createRoot> | undefined, container: HTMLDivElement | undefined;
    try {
      setStatus('Preparing deterministic fixtures (excluded from phase timings)');
      const preparationStart = performance.now(),
        data = await fixtures(preset, signal),
        scenarios = await coreScenarios(data),
        preparationMs = performance.now() - preparationStart;
      for (const scenario of [...scenarios, ...browserWorkerScenarios(data, pool)])
        for (let i = 0; i < 3; i++) {
          setStatus(`${scenario.name} ${i + 1}/3`);
          await pause();
          rows.push(await measure(scenario, i, memory, signal));
        }
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      let commits = 0,
        actualRenderMs = 0;
      const probe = {
        name: 'react-200-summary-120-event-render-probe',
        async run(sig: AbortSignal) {
          for (let tick = 0; tick < 60; tick++) {
            sig.throwIfAborted();
            flushSync(() =>
              root!.render(
                <Profiler
                  id="probe"
                  onRender={(_, __, duration) => {
                    commits++;
                    actualRenderMs += duration;
                  }}
                >
                  <RenderProbe tick={tick} />
                </Profiler>,
              ),
            );
            await pause();
          }
          return { updates: 60, profilerCommits: commits, profilerActualRenderMs: actualRenderMs };
        },
      };
      rows.push(await measure(probe, 0, memory, signal));
      const retainedWithPool = await retainedMemory();
      pool.dispose();
      await pause();
      const afterTermination = await retainedMemory();
      let quota: unknown = null;
      try {
        quota = 'storage' in navigator ? await navigator.storage.estimate() : null;
      } catch {
        quota = null;
      }
      const end = performance.now();
      await pause();
      observer?.disconnect();
      const report = {
        format: 1,
        kind: 'browser-synthetic-wallet-benchmark',
        createdAt: new Date().toISOString(),
        preset,
        parameters: presets[preset],
        preparationMs,
        runtime: {
          userAgent: navigator.userAgent,
          hardwareThreads: navigator.hardwareConcurrency,
          deviceMemoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
          crossOriginIsolated: globalThis.crossOriginIsolated,
          heap: memory(),
          longTaskObserver: supports,
          quotaEstimate: quota,
        },
        rows,
        summary: summarize(rows),
        longTasks: longTasks.filter((e) => e.startMs >= start && e.startMs <= end),
        retainedMemoryBytes: { withPool: retainedWithPool, afterTermination },
        limitations: [
          'Synthetic sizes and regtest headers, not real mainnet workload or consensus-valid bodies',
          'Timer/heap samples do not measure GC allocations or exact peaks',
          'React probe is not the production dashboard; profiler callbacks may be disabled in production React builds',
          'Storage estimate is origin-wide, not a measured localStorage quota',
          'Worker heap retention is unmeasured when measureUserAgentSpecificMemory is unavailable',
          'Reused copy worker iteration 0 includes startup; following calls and owned-transfer comparison are warm',
          'Production worker copies source buffers; owned variant prepares exclusive buffers and verifies detachment',
          'No production pooling/transfer/storage/scanner optimization is applied',
          'Mobile/desktop results only describe the device on which this page was run',
        ],
      };
      setResult(JSON.stringify(report, null, 2));
      setStatus(rows.some((r) => r.error) ? 'Finished with failures: inspect the report' : 'Finished');
    } catch (error) {
      setStatus(signal.aborted ? 'Cancelled' : `Failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      observer?.disconnect();
      pool.dispose();
      root?.unmount();
      container?.remove();
      setBusy(false);
      abort = undefined;
    }
  }
  function download() {
    const blob = new Blob([result + '\n'], { type: 'application/json' }),
      url = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = url;
    a.download = `wallet-benchmark-${preset}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <main style={{ maxWidth: 960, margin: '24px auto', fontFamily: 'system-ui', padding: 20 }}>
      <h1>Synthetic wallet workloads</h1>
      <p>
        Run on a dedicated benchmark origin (default port 5187). Uses public fixture keys and local generated blocks; no
        wallet provider requests. Reports runtime limits without assuming a mobile heap size. Synthetic snapshots are
        cleaned up after their phase.
      </p>
      <select disabled={busy} value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
        {Object.keys(presets).map((p) => (
          <option key={p}>{p}</option>
        ))}
      </select>{' '}
      <button disabled={busy} onClick={() => void run()}>
        Run three trials
      </button>{' '}
      <button disabled={!busy} onClick={() => abort?.abort(new DOMException('Cancelled', 'AbortError'))}>
        Cancel
      </button>{' '}
      <button disabled={!result} onClick={download}>
        Download JSON
      </button>
      <p role="status">{status}</p>
      <textarea
        aria-label="Benchmark JSON"
        readOnly
        rows={28}
        value={result}
        style={{ width: '100%', fontFamily: 'monospace' }}
      />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
