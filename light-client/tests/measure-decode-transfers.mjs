import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { prepareDecodeTransfer, restoreDecodeTransfer } from 'sp-light-client/codec';

const sample = new Uint8Array(readFileSync(new URL('../../tests/fixtures/light-block.capnp', import.meta.url)));
const rows = [];
function observe(name, messages, consume) {
  const original = messages.map((b) => b.slice());
  const stores = new Set(messages.map((b) => b.buffer));
  const transfer = prepareDecodeTransfer(messages, consume);
  const row = {
    name,
    messages: messages.length,
    consuming: consume,
    oldTransferCopyBytes: messages.reduce((n, b) => n + b.byteLength, 0),
    oldTransferBufferAllocations: messages.length,
    newTransferCopyBytes: transfer.buffers.filter((b) => !stores.has(b)).reduce((n, b) => n + b.byteLength, 0),
    newTransferBufferAllocations: transfer.buffers.filter((b) => !stores.has(b)).length,
    uniqueTransferredStores: transfer.buffers.length,
    transferredBytes: transfer.buffers.reduce((n, b) => n + b.byteLength, 0),
  };
  const received = structuredClone(transfer, { transfer: transfer.buffers });
  const restored = restoreDecodeTransfer(received);
  restored.forEach((b, i) => assert.deepEqual(b, original[i]));
  row.detachedInputStores = [...stores].filter((b) => b.byteLength === 0).length;
  rows.push(row);
}
observe('borrowed standalone', [sample.slice()], false);
observe('consumed standalone', [sample.slice()], true);
const frame = new Uint8Array(16 * 1024 * 1024).fill(99),
  views = [];
for (let i = 0; i < 1000; i++) {
  const at = 20 + i * (sample.length + 12);
  frame.set(sample, at);
  views.push(frame.subarray(at, at + sample.length));
}
observe('1000 borrowed views in a 16 MiB range', views, false);
assert.equal(frame.byteLength, 16 * 1024 * 1024);
const alias = sample.slice();
observe('three overlapping borrowed aliases', [alias, alias.subarray(1), alias], false);
const owned = sample.slice();
observe('three consumed identical aliases', [owned, owned, owned], true);
const report = {
  task: 51,
  kind: 'deterministic transfer-stage byte/allocation accounting',
  runtime: process.version,
  rows,
  limits: [
    'Only transfer-stage ArrayBuffer allocations/copies are counted; decoder-internal copies, JS metadata, browser GC/IPC/RSS and physical speed are not measured',
    'The prior bytes.slice path already copied individual message views, not the entire range per message',
    'Structured clone transfers run in Node; native browser-worker execution remains pending',
  ],
};
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
