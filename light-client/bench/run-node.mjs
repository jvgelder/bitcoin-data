import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const [preset = 'smoke', heap = '128', output = 'bench/results/local-node.json', repeats = '3'] = process.argv.slice(2);
if (
  !['smoke', 'wallet', 'stress'].includes(preset) ||
  !/^\d+$/.test(heap) ||
  Number(heap) < 64 ||
  Number(heap) > 2048 ||
  !/^\d+$/.test(repeats) ||
  Number(repeats) < 1 ||
  Number(repeats) > 10
)
  throw new Error('Usage: node bench/run-node.mjs [smoke|wallet|stress] [64..2048 MiB] [output.json] [1..10 repeats]');
const cwd = fileURLToPath(new URL('../', import.meta.url)),
  reportPath = resolve(cwd, output),
  runId = randomUUID();
mkdirSync(dirname(reportPath), { recursive: true });
// No shell interpolation; heap flag is applied directly to the measured process.
const result = spawnSync(
  process.execPath,
  [
    `--max-old-space-size=${heap}`,
    '--max-semi-space-size=4',
    '--expose-gc',
    '--import',
    './bench/register.mjs',
    'bench/node-run.ts',
  ],
  {
    cwd,
    stdio: 'inherit',
    env: {
      ...process.env,
      WALLET_BENCH_PRESET: preset,
      WALLET_BENCH_OUTPUT: reportPath,
      WALLET_BENCH_RUN_ID: runId,
      WALLET_BENCH_HEAP: heap,
      WALLET_BENCH_REPEATS: repeats,
    },
  },
);
let current = false;
try {
  current = JSON.parse(readFileSync(reportPath, 'utf8')).runId === runId;
} catch {
  /* empty */
}
if (!current)
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        format: 1,
        kind: 'failed-node-benchmark',
        runId,
        preset,
        requestedOldSpaceMiB: Number(heap),
        exitStatus: result.status,
        signal: result.signal,
        error: result.error?.message ?? 'Child did not produce a complete report',
      },
      null,
      2,
    ) + '\n',
  );
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
