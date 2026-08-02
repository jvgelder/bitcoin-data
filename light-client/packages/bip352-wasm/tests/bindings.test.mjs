import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeScanner } from '../.test-build/nativeScanner.js';

// ABI test double, not a cryptographic implementation. Deliberately grow the
// memory during native calls to catch stale HEAPU8 views.
function mock() {
  const memory = new WebAssembly.Memory({ initial: 1 });
  let next = 8;
  const allocated = new Map();
  const state = { prepares: 0, clears: 0, destroyed: 0, fail: false, failAllocationAt: 0, allocations: 0, count: 0 };
  const grow = () => memory.grow(1);
  const m = {
    get HEAPU8() { return new Uint8Array(memory.buffer); },
    _malloc(n) {
      if (++state.allocations === state.failAllocationAt) return 0;
      const p = next;
      next += Math.ceil(n / 8) * 8;
      while (next > memory.buffer.byteLength) grow();
      allocated.set(p, n);
      return p;
    },
    _free(p) {
      assert.ok(allocated.has(p));
      assert.ok(m.HEAPU8.subarray(p, p + allocated.get(p)).every((v) => v === 0));
      allocated.delete(p);
    },
    _sp_scan_create() { grow(); return 1; },
    _sp_scan_destroy() { state.destroyed++; },
    _sp_scan_clear() { state.clears++; state.count = 0; },
    _sp_scan_prepare(_ctx, _tweaks, count) {
      state.prepares++;
      state.count = state.fail ? 0 : count;
      grow();
      return +!state.fail;
    },
    _sp_scan_shared(_ctx, row, out) { grow(); m.HEAPU8.fill(row + 1, out, out + 33); return 1; },
    _sp_scan_derive(_ctx, rows, counters, count, keys) {
      const view = new DataView(memory.buffer);
      const pairs = Array.from({ length: count }, (_, i) => [view.getUint32(rows + 4*i, true), view.getUint32(counters + 4*i, true)]);
      grow();
      for (let i = 0; i < count; i++) {
        assert.ok(pairs[i][0] < state.count);
        m.HEAPU8.fill((pairs[i][0] + pairs[i][1]) & 255, keys + 66*i, keys + 66*(i+1));
      }
      return +!state.fail;
    },
    _sp_scan_match(_ctx, blockHash, keys, count, offsets, values, valuesCount, matches) {
      grow();
      const view = new DataView(memory.buffer);
      assert.equal(m.HEAPU8[blockHash], 42);
      assert.equal(view.getUint32(offsets + count * 4, true), valuesCount);
      let hits = 0;
      for (let i = 0; i < count; i++) {
        const fp = view.getUint32(values + 4 * view.getUint32(offsets + 4 * i, true), true);
        if (fp === 0) continue;
        const record = matches + 41 * hits++;
        view.setUint32(record, i * 2 + 1, true);
        view.setUint32(record + 4, fp, true);
        m.HEAPU8.copyWithin(record + 8, keys + 66 * i + 33, keys + 66 * (i + 1));
      }
      return state.fail ? 0 : hits + 1;
    },
    _sp_scan_tweak(_ctx, row, counter, out) { grow(); m.HEAPU8.fill((row + counter) & 255, out, out + 32); return +!state.fail; },
  };
  return { m, state, allocated };
}
const scan = new Uint8Array(32).fill(1);
const labels = new Uint8Array(66).fill(2);
const u32 = (...values) => new Uint32Array(values);

test('prepared rows, counter progression and memory growth', () => {
  const { m, state, allocated } = mock();
  const scanner = new NativeScanner(m, scan, labels, 4);
  try {
    scanner.prepare(new Uint8Array(99));
    const first = scanner.derive(u32(2, 0), u32(0, 0));
    assert.equal(first.length, 132);
    assert.ok(first.subarray(0, 66).every((v) => v === 2));
    assert.ok(first.subarray(66).every((v) => v === 0));
    assert.ok(scanner.derive(u32(2), u32(1)).every((v) => v === 3));
    assert.equal(state.prepares, 1);
    assert.ok(scanner.spendingScalar(2, 1).every((v) => v === 3));
    assert.equal(scanner.sharedSecret(2).length, 33);
    assert.ok(first.subarray(0, 66).every((v) => v === 2));
    assert.throws(() => scanner.derive(u32(3), u32(0)));
    assert.throws(() => scanner.spendingScalar(0, -1));
    assert.throws(() => scanner.derive(u32(0), u32()));
    state.fail = true;
    assert.throws(() => scanner.derive(u32(0), u32(0)));
    assert.throws(() => scanner.spendingScalar(0, 0));
    assert.throws(() => scanner.prepare(new Uint8Array(33)));
    assert.throws(() => scanner.derive(u32(0), u32(0)));
    state.fail = false;
    scanner.prepare(new Uint8Array(33));
    assert.throws(() => scanner.prepare(new Uint8Array(34)));
    assert.throws(() => scanner.sharedSecret(0));
    scanner.prepare(new Uint8Array(33));
    scanner.clear();
    assert.throws(() => scanner.sharedSecret(0));
  } finally { scanner.destroy(); }
  scanner.destroy();
  assert.equal(allocated.size, 0);
  assert.equal(state.destroyed, 1);
  assert.throws(() => scanner.prepare(new Uint8Array(33)));
});

test('partial initialization frees and wipes allocated buffers', () => {
  for (let failure = 1; failure <= 12; failure++) {
    const { m, state, allocated } = mock();
    state.failAllocationAt = failure;
    assert.throws(() => new NativeScanner(m, scan, labels, 4));
    assert.equal(allocated.size, 0);
    assert.equal(state.destroyed, failure > 3 ? 1 : 0);
  }
});


test('native match records survive memory growth and only matching keys are returned', () => {
  const { m, state, allocated } = mock();
  const scanner = new NativeScanner(m, scan, labels, 4);
  try {
    scanner.prepare(new Uint8Array(99));
    const blockHash = new Uint8Array(32).fill(42);
    const result = scanner.deriveMatches(u32(2, 0), u32(1, 0), blockHash, [u32(0xffffffff), u32(0)]);
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].index, 1);
    assert.equal(result.matches[0].fingerprint, 0xffffffff);
    assert.ok(result.matches[0].key.every((v) => v === 3));
    assert.equal(scanner.deriveMatches(u32(0), u32(0), blockHash, [u32(0)]).matches.length, 0);
    assert.throws(() => scanner.deriveMatches(u32(0), u32(0), blockHash, [new Uint32Array(9)]));
    state.fail = true;
    assert.throws(() => scanner.deriveMatches(u32(0), u32(0), blockHash, [u32(1)]));
  } finally { scanner.destroy(); }
  assert.equal(allocated.size, 0);
});
