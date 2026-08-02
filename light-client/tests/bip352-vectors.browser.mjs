// Task 78: official BIP352 receive vectors through real browser secp256k1/WASM.
// WALLET_BROWSER_TARGETS=chromium,firefox,webkit,mobile-chromium,mobile-webkit
// WALLET_BROWSER_EXECUTABLE overrides the binary for a single target only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build, preview } from 'vite';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium, firefox, webkit, devices } from 'playwright';

const browserTypes = { chromium, firefox, webkit };
const targets = (process.env.WALLET_BROWSER_TARGETS ?? 'chromium')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const allowedTargets = new Set(['chromium', 'firefox', 'webkit', 'mobile-chromium', 'mobile-webkit']);
for (const target of targets) {
  if (!allowedTargets.has(target)) throw new Error(`Unsupported browser target: ${target}`);
}
if (process.env.WALLET_BROWSER_EXECUTABLE && targets.length !== 1) {
  throw new Error('WALLET_BROWSER_EXECUTABLE requires a single browser target');
}
const includeNative = process.env.WALLET_NATIVE_BIP352 === '1';
const mainnetSized = process.env.WALLET_MAINNET_SIZED === '1';
if (mainnetSized && !includeNative) throw new Error('WALLET_MAINNET_SIZED requires WALLET_NATIVE_BIP352=1');
// Fail before launching Vite or a browser if the actual native build is missing.
const nativeAssets = includeNative
  ? Object.fromEntries(
      await Promise.all(
        ['scanner.mjs', 'scanner.wasm'].map(async (name) => {
          const bytes = await readFile(new URL(`../public/native-bip352/${name}`, import.meta.url)).catch((error) => {
            throw new Error(`Missing native asset ${name}; run make install-wasm first`, { cause: error });
          });
          if (!bytes.length) throw new Error(`Empty native asset: ${name}`);
          if (name === 'scanner.wasm' && !WebAssembly.validate(bytes)) throw new Error('Invalid scanner.wasm');
          return [name, createHash('sha256').update(bytes).digest('hex')];
        }),
      ),
    )
  : undefined;
const port = Number(process.env.WALLET_BROWSER_PORT ?? 5198);
const origin = `http://127.0.0.1:${port}`;
const fixture = '/tests/receive-workers.html';
const outDir = await mkdtemp(join(tmpdir(), 'receive-worker-browser-'));
let production;
const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let serverLog = '';
server.stdout.on('data', (x) => {
  serverLog += x;
});
server.stderr.on('data', (x) => {
  serverLog += x;
});
const results = [];
try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    try {
      ready = (await fetch(origin + fixture)).ok;
    } catch {
      /* server startup */
    }
    if (server.exitCode != null) break;
    if (!ready) await pause(100);
  }
  if (!ready) throw new Error('Test server unavailable: ' + serverLog);
  // Build with the application's actual configuration, not a mock worker or a
  // separate bundler configuration. Do not overwrite the deployed dist folder.
  await build({
    build: { outDir, emptyOutDir: true, rollupOptions: { input: resolve('tests/receive-workers.html') } },
  });
  production = await preview({ build: { outDir }, preview: { host: '127.0.0.1', port: port + 1, strictPort: true } });
  const modes = [
    { mode: 'development', url: origin + fixture },
    { mode: 'production', url: `http://127.0.0.1:${port + 1}${fixture}` },
  ];
  for (const target of targets) {
    const isMobile = target.startsWith('mobile-');
    const engine = isMobile ? target.slice('mobile-'.length) : target;
    const browserType = browserTypes[engine];
    let browser;
    try {
      browser = await browserType.launch({
        headless: true,
        ...(process.env.WALLET_BROWSER_EXECUTABLE ? { executablePath: process.env.WALLET_BROWSER_EXECUTABLE } : {}),
        ...(engine === 'chromium' ? { args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] } : {}),
      });
      // Emulation validates viewport/touch behavior, not real-device performance or iOS Safari.
      const context = await browser.newContext(isMobile ? devices[engine === 'webkit' ? 'iPhone 13' : 'Pixel 7'] : {});
      for (const { mode, url } of modes) {
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(String(error)));
        try {
          await page.goto(url);
          await page.waitForFunction(() => typeof globalThis.runReceiveWorkerBenchmark === 'function');
          const result = await page.evaluate(() => globalThis.runReceiveVectors());
          const userAgent = await page.evaluate(() => navigator.userAgent);
          assert.equal(result.total, 27, `Unexpected vector count for ${target}/${mode}`);
          assert.deepEqual(result.failures, [], `BIP352 failures for ${target}/${mode}`);
          const nativeVectors = includeNative ? await page.evaluate(() => globalThis.runNativeReceiveVectors()) : null;
          if (nativeVectors) {
            assert.equal(nativeVectors.total, 27, 'Unexpected native vector count');
            assert.equal(nativeVectors.passed, 27, 'Native vector parity incomplete');
          }
          const receiveWorkers = await page.evaluate(
            (native) => globalThis.runReceiveWorkerBenchmark(native),
            includeNative,
          );
          const mainnetBenchmark = mainnetSized
            ? await page.evaluate(() => globalThis.runMainnetSizedReceiveBenchmark())
            : null;
          results.push({
            target,
            mode,
            status: 'passed',
            userAgent,
            vectors: result.total,
            ms: Math.round(result.ms),
            nativeVectors,
            receiveWorkers,
            mainnetBenchmark,
          });
        } catch (error) {
          results.push({ target, mode, status: 'failed', error: String(error), pageErrors: errors });
        } finally {
          await page.close();
        }
      }
      await context.close();
    } catch (error) {
      results.push({ target, status: 'failed', error: String(error) });
    } finally {
      await browser?.close();
    }
  }
  console.log(JSON.stringify({ nativeAssets, results }, null, 2));
  if (results.some((result) => result.status !== 'passed')) process.exitCode = 1;
} finally {
  server.kill();
  if (production) {
    production.httpServer.closeAllConnections();
    await new Promise((resolve) => production.httpServer.close(resolve));
  }
  await rm(outDir, { recursive: true, force: true });
}
