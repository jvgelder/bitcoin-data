import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright';

const port = Number(process.env.WALLET_BROWSER_PORT ?? 5199);
const origin = `http://127.0.0.1:${port}`;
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
let browser;
const checks = [];
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await fetch(origin + '/tests/wallet-database.html')).ok) {
        ready = true;
        break;
      }
    } catch {
      /* server startup */
    }
    if (server.exitCode != null) break;
    await pause(100);
  }
  if (!ready) throw new Error('Test server unavailable: ' + serverLog);
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.WALLET_BROWSER_EXECUTABLE || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const context = await browser.newContext();
  const a = await context.newPage(),
    b = await context.newPage();
  for (const page of [a, b]) {
    await page.goto(origin + '/tests/wallet-database.html');
    await page.waitForFunction(() => typeof globalThis.walletDatabaseFixture?.dbApi.readWalletRecord === 'function');
  }
  const measurements = await a.evaluate(async () => {
    const d = globalThis.walletDatabaseFixture.dbApi,
      raw = 'x'.repeat(d.MAX_WALLET_RECORD_CHARS),
      begin = performance.now();
    await d.writeWalletRecord('max-record', 0, raw);
    const written = performance.now();
    const read = await d.readWalletRecord('max-record');
    if (read.raw !== raw || read.revision !== 1) throw new Error('Maximum record changed');
    return {
      chars: raw.length,
      chunks: d.MAX_WALLET_CHUNKS,
      writeMs: written - begin,
      readMs: performance.now() - written,
    };
  });
  checks.push('maximum 4,000,000-character record / 62 chunks round trip');
  const contenders = await Promise.all(
    [a, b].map((page) =>
      page.evaluate(async () => {
        try {
          await globalThis.walletDatabaseFixture.dbApi.writeWalletRecord('tab-race', 0, 'winner');
          return true;
        } catch {
          return false;
        }
      }),
    ),
  );
  assert.equal(contenders.filter(Boolean).length, 1);
  checks.push('two real tabs: exactly one compare-and-swap writer wins');
  await a.evaluate(async () => {
    const d = globalThis.walletDatabaseFixture.dbApi;
    await d.writeWalletRecord('abort', 0, 'old');
    const put = IDBObjectStore.prototype.put;
    let count = 0,
      rejected = false;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (++count === 2) this.transaction.abort();
      return request;
    };
    try {
      await d.writeWalletRecord('abort', 1, 'new'.repeat(d.WALLET_CHUNK_CHARS));
    } catch {
      rejected = true;
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    const record = await d.readWalletRecord('abort');
    if (!rejected || record.raw !== 'old' || record.revision !== 1)
      throw new Error('Abort did not retain complete old record');
  });
  checks.push('native abort after partial puts rolls back all data and head');
  await a.evaluate(async () => {
    const { dbApi: d, WalletPersistence, initialLightClientState, progressScope } = globalThis.walletDatabaseFixture;
    const archive = { network: 'regtest', startHeight: 0, startBlockHash: 'aa'.repeat(32), firstTid: 0 };
    const scope = progressScope(archive),
      owner = new WalletPersistence();
    const state = { ...initialLightClientState, network: 'regtest', archiveIdentity: archive, progressScope: scope };
    await owner.load(scope);
    if (!(await owner.save(state))) throw new Error(owner.error);
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () {
      throw new DOMException('simulated quota', 'QuotaExceededError');
    };
    if (await owner.clear(scope)) throw new Error('Quota reset unexpectedly succeeded');
    let refused = false;
    try {
      await owner.load(scope);
    } catch {
      refused = true;
    }
    IDBObjectStore.prototype.put = put;
    if (!refused || !(await owner.clear(scope)) || (await owner.load(scope)) !== undefined)
      throw new Error('Reset retry barrier failed');
    const tombstone = await d.readWalletRecord(scope);
    if (tombstone.revision !== 2 || tombstone.raw !== undefined) throw new Error('Reset did not retain revision');
    window.savedScope = scope;
  });
  checks.push('quota-error reset barrier, explicit retry and revision tombstone');
  const scope = await a.evaluate(() => window.savedScope);
  await a.reload();
  await a.waitForFunction(() => typeof globalThis.walletDatabaseFixture?.dbApi.readWalletRecord === 'function');
  assert.deepEqual(await a.evaluate((scope) => globalThis.walletDatabaseFixture.dbApi.readWalletRecord(scope), scope), {
    revision: 2,
  });
  checks.push('reload observes committed reset and never restores deleted cursor');
  await a.evaluate(async () => {
    const fixture = globalThis.walletDatabaseFixture.walletProvider;
    await fixture.mount();
    await fixture.checkSelector();
    await fixture.failedReconnect();
    await fixture.reset();
  });
  checks.push(
    'mounted React restore, unchanged selector skips event update, failed reconnect preserves newer tab state, reset commits',
  );
  const workerChecks = await a.evaluate(() => globalThis.walletDatabaseFixture.runWorkerContracts());
  checks.push(...workerChecks);
  const report = {
    tasks: [50, 51],
    browser: browser.version(),
    userAgent: await a.evaluate(() => navigator.userAgent),
    checks,
    measurements,
    limits: [
      'Local headless Chromium; no mobile/Safari/Firefox or physical power-loss/quota-fill acceptance',
      'Synthetic native API measurements; no representative before/after workload or heap/GC guarantee',
    ],
  };
  const output = process.env.WALLET_BROWSER_REPORT;
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error('Wallet browser checks completed:', checks);
  console.error('Vite server log:', serverLog);
  throw error;
} finally {
  await browser?.close();
  server.kill();
}
