import { expect, it } from 'vitest';
import { prepareDecodeTransfer, restoreDecodeTransfer } from 'sp-light-client/codec';
import { LIGHT_BLOCK_BYTES, LIGHT_RANGE_BYTES, RANGE_MESSAGES } from 'sp-light-client/resources';

it('compacts subarrays, strips unused backing bytes, preserves borrowed aliases and order', () => {
  const frame = new Uint8Array(1000).fill(99);
  frame.set([1, 2, 3], 100);
  frame.set([4, 5], 900);
  const inputs = [frame.subarray(900, 902), frame.subarray(100, 103)];
  const transfer = prepareDecodeTransfer(inputs);
  expect(transfer.buffers.map((b) => b.byteLength)).toEqual([5]);
  const received = structuredClone(transfer, { transfer: transfer.buffers });
  expect(restoreDecodeTransfer(received).map((b) => [...b])).toEqual([
    [4, 5],
    [1, 2, 3],
  ]);
  expect(frame.byteLength).toBe(1000);
  expect(frame[0]).toBe(99);
});
it('deduplicates identical and overlapping views, and isolates a borrowed snapshot from later mutation', () => {
  const source = new Uint8Array([0, 1, 2, 3, 4, 5]);
  const views = [source.subarray(1, 4), source.subarray(2, 5), source.subarray(1, 4)];
  const transfer = prepareDecodeTransfer(views);
  expect(transfer.buffers.map((b) => b.byteLength)).toEqual([4]);
  source.fill(9);
  expect(restoreDecodeTransfer(transfer).map((b) => [...b])).toEqual([
    [1, 2, 3],
    [2, 3, 4],
    [1, 2, 3],
  ]);
});
it('transfers each consumed fully covered buffer once and detaches all its aliases', () => {
  const source = new Uint8Array([1, 2, 3, 4]);
  const alias = source.subarray(1, 3);
  const transfer = prepareDecodeTransfer([source.subarray(0, 2), source.subarray(2), source], true);
  expect(transfer.buffers).toEqual([source.buffer]);
  const received = structuredClone(transfer, { transfer: transfer.buffers });
  expect(source.byteLength).toBe(0);
  expect(alias.byteLength).toBe(0);
  expect(restoreDecodeTransfer(received).map((b) => [...b])).toEqual([
    [1, 2],
    [3, 4],
    [1, 2, 3, 4],
  ]);
});
it('mixes direct consuming transfers with one compact partial-store arena without detaching partial stores', () => {
  const owned = new Uint8Array([1, 2]),
    partial = new Uint8Array([8, 3, 4, 8]);
  const transfer = prepareDecodeTransfer([partial.subarray(1, 3), owned, owned], true);
  expect(transfer.buffers.map((b) => b.byteLength)).toEqual([2, 2]);
  const received = structuredClone(transfer, { transfer: transfer.buffers });
  expect(owned.byteLength).toBe(0);
  expect(partial.byteLength).toBe(4);
  expect(restoreDecodeTransfer(received).map((b) => [...b])).toEqual([
    [3, 4],
    [1, 2],
    [1, 2],
  ]);
});
it('rejects empty/detached, non-byte, shared and resizable stores without detaching other inputs', () => {
  const valid = new Uint8Array([1]),
    detached = new Uint8Array([2]);
  structuredClone(detached, { transfer: [detached.buffer] });
  for (const bad of [
    new Uint8Array(),
    detached,
    new Uint16Array([1]),
    new DataView(new ArrayBuffer(1)),
    new Uint8Array(new SharedArrayBuffer(1)),
    new Uint8Array(
      new (ArrayBuffer as unknown as new (size: number, options: { maxByteLength: number }) => ArrayBuffer)(1, {
        maxByteLength: 2,
      }),
    ),
  ]) {
    expect(() => prepareDecodeTransfer([valid, bad as Uint8Array], true)).toThrow();
    expect(valid.byteLength).toBe(1);
  }
});
it('checks logical budgets even for aliased messages and unique backing-byte budgets at the receiver', () => {
  expect(() => prepareDecodeTransfer([])).toThrow('count');
  const block = new Uint8Array(LIGHT_BLOCK_BYTES);
  expect(() => prepareDecodeTransfer(Array(RANGE_MESSAGES + 1).fill(new Uint8Array([1])))).toThrow('count');
  expect(() => prepareDecodeTransfer([new Uint8Array(LIGHT_BLOCK_BYTES + 1)])).toThrow('budget');
  expect(() => prepareDecodeTransfer(Array(5).fill(block))).toThrow('budget');
  expect(() =>
    restoreDecodeTransfer({
      buffers: [block.buffer],
      ranges: Array(5).fill({ buffer: 0, offset: 0, length: block.length }),
    }),
  ).toThrow('budget');
  expect(() =>
    restoreDecodeTransfer({
      buffers: [new ArrayBuffer(LIGHT_RANGE_BYTES + 1)],
      ranges: [{ buffer: 0, offset: 0, length: 1 }],
    }),
  ).toThrow('budget');
});
it('rejects invalid worker descriptors, duplicate stores, unused bytes and unreferenced buffers', () => {
  const buffer = new ArrayBuffer(4);
  for (const value of [
    { buffers: [buffer], ranges: [{ buffer: 0, offset: 1, length: 3 }] },
    { buffers: [buffer, buffer], ranges: [{ buffer: 0, offset: 0, length: 4 }] },
    { buffers: [buffer, new ArrayBuffer(1)], ranges: [{ buffer: 0, offset: 0, length: 4 }] },
    { buffers: [buffer], ranges: [{ buffer: 0, offset: NaN, length: 4 }] },
    { buffers: [buffer], ranges: [{ buffer: 1, offset: 0, length: 4 }] },
    { buffers: [buffer], ranges: [{ buffer: 0, offset: 0, length: 5 }] },
    { buffers: [buffer], ranges: [{ buffer: 0, offset: 0, length: 4, extra: 1 }] },
  ])
    expect(() => restoreDecodeTransfer(value)).toThrow();
});
