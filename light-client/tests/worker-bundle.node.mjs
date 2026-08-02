import { blockSpentTids } from 'sp-light-client-core/encoding';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { prepareDecodeTransfer } from 'sp-light-client/codec';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';

const assets = new URL('../dist/assets/', import.meta.url);
// Test this build's referenced workers, rather than arbitrary old asset files.
const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
const script = html.match(/src="([^" ]+\.js)"/)?.[1];
assert.ok(script);
const bundle = readFileSync(new URL(`../dist/${script.replace(/^\//, '')}`, import.meta.url), 'utf8');
const name = bundle.match(/lightDecode\.worker-[a-zA-Z0-9_-]+\.js/)?.[0];
assert.ok(name, 'Build the application before testing its production worker bundle');
const entry = new URL(name, assets).href;
for (const mode of ['borrowed', 'consumed', 'malformed']) {
  const worker = new Worker(new URL('./light-decode.node-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { entry },
  });
  try {
    const bytes =
      mode === 'malformed'
        ? new Uint8Array([0])
        : new Uint8Array(readFileSync(new URL('../../tests/fixtures/light-block.capnp', import.meta.url)));
    const transfer = prepareDecodeTransfer([bytes, bytes], mode === 'consumed');
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Compiled worker deadline')), 5000);
      worker.once('message', (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      worker.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      worker.postMessage(transfer, transfer.buffers);
      assert.equal(bytes.byteLength === 0, mode === 'consumed');
    });
    if (mode === 'malformed') assert.equal(typeof result.error, 'string');
    else {
      assert.equal(result.error, undefined);
      assert.equal(result.blocks.length, 2);
      for (const block of result.blocks) {
        assert.equal(block.height, 42);
        assert.deepEqual(Array.from(blockSpentTids(block)), [0, 99, 102]);
      }
    }
    console.log('Compiled production worker passed: ' + mode);
  } finally {
    await worker.terminate();
  }
}

const rangeName = bundle.match(/lightRangeDecode\.worker-[a-zA-Z0-9_-]+\.js/)?.[0];
assert.ok(rangeName, 'Build the application range worker before testing it');
async function exchange(worker, data, transfer = []) {
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      worker.off('message', message);
      worker.off('error', failure);
      if (error) reject(error);
      else resolve(value);
    };
    const message = (value) => finish(undefined, value),
      failure = (error) => finish(error);
    const timer = setTimeout(() => finish(new Error('Compiled range worker deadline')), 5000);
    worker.once('message', message);
    worker.once('error', failure);
    try {
      worker.postMessage(data, transfer);
    } catch (error) {
      finish(error);
    }
  });
}
for (const mode of ['complete', 'incomplete', 'sequence', 'items']) {
  const worker = new Worker(new URL('./light-decode.node-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { entry: new URL(rangeName, assets).href },
  });
  try {
    const count = mode === 'items' ? 4 : 2;
    if (mode === 'sequence') {
      assert.equal((await exchange(worker, { kind: 'finish', sequence: 2, count })).kind, 'error');
    } else {
      const n = mode === 'incomplete' ? 1 : count;
      for (let sequence = 0; sequence < n; sequence++) {
        let bytes;
        if (mode === 'items') {
          const message = new Message(),
            root = message.initRoot(LightBlock);
          root._initBlockHash(32);
          root._initPreviousBlockHash(32);
          root.p2trOutputCount = 65535;
          root.spentTidCount = 65535;
          const bits = root._initSpentTids(8192).toUint8Array();
          bits.fill(255);
          bits[8191] = 254;
          bytes = new Uint8Array(message.toPackedArrayBuffer());
        } else bytes = new Uint8Array(readFileSync(new URL('../../tests/fixtures/light-block.capnp', import.meta.url)));
        const result = await exchange(worker, { kind: 'decode', sequence, count, buffer: bytes.buffer }, [
          bytes.buffer,
        ]);
        assert.equal(bytes.byteLength, 0);
        assert.equal(result.kind, 'decoded');
        assert.equal(result.sequence, sequence);
        if (mode === 'items') assert.equal(result.block.spent_count, 65535);
      }
      const result = await exchange(worker, { kind: 'finish', sequence: n, count });
      assert.equal(result.kind, mode === 'incomplete' ? 'error' : 'finished');
    }
    console.log('Compiled range worker passed: ' + mode);
  } finally {
    await worker.terminate();
  }
}
