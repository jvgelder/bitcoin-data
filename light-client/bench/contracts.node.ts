import { test } from 'node:test';
import type { DecodeTransfer } from 'sp-light-client/codec';
import assert from 'node:assert/strict';
import { presets, fixtures, coreScenarios, ExperimentalWorker } from './workloads';
import { percentile, measure, summarize } from './metrics';
import { decodeBudgetedMessages } from 'sp-light-client/codec';
test('fixture protocol semantics and actual stronger-branch replay', async () => {
  const data = await fixtures('smoke');
  assert.equal(data.headers.length, 257);
  const blocks = await decodeBudgetedMessages(data.packed);
  assert.equal(blocks.length, 8);
  assert.ok(blocks.every((b) => b.tweaks.outputCounts.length === 32));
  const scenarios = await coreScenarios(data),
    replay = scenarios.find((s) => s.name === 'stronger-branch-rollback-replay')!;
  assert.deepEqual(await replay.run(new AbortController().signal), { ancestor: 4, blocks: 9, outputs: 9 });
  assert.equal(presets.stress.blocks, 144);
});
test('measurement failures are not timing wins and percentile inputs remain immutable', async () => {
  const values = [9, 1, 5];
  assert.equal(percentile(values, 0.5), 5);
  assert.deepEqual(values, [9, 1, 5]);
  assert.equal(percentile([], 1), null);
  assert.throws(() => percentile([NaN], 0.5));
  const row = await measure(
    {
      name: 'bad',
      async run() {
        throw new Error('fixture failed');
      },
    },
    0,
    () => null,
    new AbortController().signal,
  );
  assert.equal(row.error, 'fixture failed');
  assert.equal(summarize([row])[0].p50Ms, null);
  assert.deepEqual(summarize([row])[0].failures, ['fixture failed']);
});
test('aborted fixtures and measurements stop before producing a result', async () => {
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(fixtures('smoke', abort.signal));
  await assert.rejects(
    measure(
      {
        name: 'unused',
        async run() {
          throw new Error('must not run');
        },
      },
      0,
      () => null,
      abort.signal,
    ),
  );
});
test('experimental worker enforces exclusive transfer buffers and terminates on timeout/abort before reuse', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  let created = 0,
    terminated = 0,
    respond = false;
  class FakeWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: unknown = null;
    onmessageerror: unknown = null;
    constructor() {
      created++;
    }
    terminate() {
      terminated++;
    }
    postMessage(envelope: DecodeTransfer, transfers: ArrayBuffer[]) {
      const received = structuredClone(envelope, { transfer: transfers });
      if (respond) queueMicrotask(() => this.onmessage?.({ data: { blocks: received.ranges.map(() => ({})) } }));
    }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
  const pool = new ExperimentalWorker();
  try {
    await assert.rejects(pool.decode([new Uint8Array(8).subarray(1)], new AbortController().signal, true), /exclusive/);
    assert.equal(terminated, 1);
    await assert.rejects(pool.decode([new Uint8Array(1)], new AbortController().signal, false, 5), /timeout/);
    assert.equal(terminated, 2);
    const abort = new AbortController(),
      pending = pool.decode([new Uint8Array(1)], abort.signal);
    await assert.rejects(pool.decode([new Uint8Array(1)], new AbortController().signal), /single-flight/);
    abort.abort();
    await assert.rejects(pending);
    assert.equal(terminated, 3);
    respond = true;
    const owned = new Uint8Array(8);
    assert.equal(await pool.decode([owned], new AbortController().signal, true), 1);
    assert.equal(owned.byteLength, 0);
    assert.equal(created, 4);
  } finally {
    pool.dispose();
    if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});
