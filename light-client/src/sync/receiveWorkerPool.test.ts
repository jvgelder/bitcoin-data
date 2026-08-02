import { describe, expect, it, vi } from 'vitest';
import { emptyReceiveProbeProfile } from 'sp-light-client-core/scanning';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { ReceiveWorkerCache } from './receiveWorkerCache';
import { ReceiveWorkerPool, receiveWorkerCount } from './receiveWorkerPool';
import type { ReceiveWorkerRequest, ReceiveWorkerResponse } from './receiveWorkerProtocol';

const keys = { privateScanKey: '01'.repeat(32), spendPublicKey: '02' + '11'.repeat(32) };
const block = (height: number): DecodedLightBlock => ({
  height,
  block_hash: height.toString(16).padStart(64, '0'),
  previous_block_hash: (height - 1).toString(16).padStart(64, '0'),
  first_tid: 0,
  p2tr_output_count: 0,
  tweaks: { outputCounts: new Uint16Array(), compressedPoints: new Uint8Array() },
  truncated_output_hashes: new Uint8Array(),
  truncated_output_hash_bytes: 0,
  spent_count: 0,
  spent_id_bytes: 0,
  spent_ids: new Uint8Array(),
});
class FakeWorker {
  onmessage?: (event: { data: ReceiveWorkerResponse }) => void;
  onerror?: (event: Pick<ErrorEvent, 'message' | 'filename' | 'lineno' | 'colno'>) => void;
  onmessageerror?: () => void;
  terminated = false;
  requests: ReceiveWorkerRequest[] = [];
  postMessage(request: ReceiveWorkerRequest) {
    this.requests.push(request);
    if (request.kind === 'init') queueMicrotask(() => this.onmessage?.({ data: { kind: 'ready' } }));
  }
  finish() {
    const request = this.requests.at(-1)!;
    if (request.kind !== 'probe') throw new Error('missing test job');
    this.onmessage?.({
      data: {
        kind: 'result',
        id: request.id,
        plan: { groups: [], candidateCount: request.block.height },
        profile: { ...emptyReceiveProbeProfile(), tweaks: 1 },
      },
    });
  }
  terminate() {
    this.terminated = true;
  }
}
function setup(count = 2) {
  const workers: FakeWorker[] = [];
  const controller = new AbortController();
  const pool = new ReceiveWorkerPool(keys, [0], controller.signal, count, () => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  return { pool, workers, controller };
}

describe('receive worker pool', () => {
  it('uses a bounded hardware-aware worker count', () => {
    expect([undefined, 1, 2, 4, 16].map(receiveWorkerCount)).toEqual([2, 1, 1, 3, 4]);
  });
  it('keeps bounded jobs, consumes out-of-order results in block order and reuses workers', async () => {
    const { pool, workers } = setup();
    try {
      await pool.ready();
      const blocks = [block(1), block(2), block(3)];
      const profile = emptyReceiveProbeProfile();
      const probe = pool.prepare(blocks, profile);
      expect(workers.map((w) => w.requests.length)).toEqual([2, 2]);
      await expect(probe.probe(blocks[1])).rejects.toThrow('order');
      const first = probe.probe(blocks[0]);
      workers[1].finish();
      await Promise.resolve();
      // The fast worker receives another job before the first block completes.
      expect(workers.map((w) => w.requests.length)).toEqual([2, 3]);
      workers[0].finish();
      expect((await first).candidateCount).toBe(1);
      expect(workers.map((w) => w.requests.length)).toEqual([2, 3]);
      expect((await probe.probe(blocks[1])).candidateCount).toBe(2);
      workers[1].finish();
      expect((await probe.probe(blocks[2])).candidateCount).toBe(3);
      expect(profile.tweaks).toBe(3);
      const next = block(4);
      const nextProbe = pool.prepare([next], profile);
      workers[0].finish();
      expect((await nextProbe.probe(next)).candidateCount).toBe(4);
      expect(workers.every((w) => w.requests.filter((r) => r.kind === 'init').length === 1)).toBe(true);
    } finally {
      pool.close();
    }
    expect(workers.every((w) => w.terminated)).toBe(true);
  });
  it('bounds out-of-order work and drops unused spent streams without modifying the page', async () => {
    const { pool, workers } = setup();
    try {
      await pool.ready();
      const blocks = Array.from({ length: 40 }, (_, i) => ({
        ...block(i + 1),
        spent_ids: Uint8Array.of(0xab, 0xcd),
        spent_count: 1,
        spent_id_bytes: 2,
      }));
      const probe = pool.prepare(blocks, emptyReceiveProbeProfile());
      const initial = workers[0].requests.at(-1)!;
      expect(initial.kind === 'probe' && initial.block.spent_ids).toEqual(new Uint8Array());
      expect(blocks[0].spent_ids).toEqual(Uint8Array.of(0xab, 0xcd));
      for (let i = 1; i < 32; i++) {
        workers[1].finish();
        await Promise.resolve();
      }
      expect(workers[1].requests.filter((request) => request.kind === 'probe')).toHaveLength(31);
      workers[0].finish();
      expect((await probe.probe(blocks[0])).candidateCount).toBe(1);
      expect(workers[0].requests.length + workers[1].requests.length).toBe(35);
    } finally {
      pool.close();
    }
  });
  it('terminates all workers and rejects pending jobs on stop', async () => {
    const { pool, workers, controller } = setup();
    await pool.ready();
    const blocks = [block(1), block(2)];
    const probe = pool.prepare(blocks, emptyReceiveProbeProfile());
    const pending = probe.probe(blocks[0]);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(workers.every((w) => w.terminated)).toBe(true);
  });
  it('rejects worker initialization failure without leaving timers or workers', async () => {
    const { pool, workers } = setup();
    workers[0].onerror?.({ message: 'WASM module failed', filename: '/assets/receive.js', lineno: 12, colno: 3 });
    await expect(pool.ready()).rejects.toThrow('receive worker 1: WASM module failed (/assets/receive.js:12:3)');
    expect(workers.every((w) => w.terminated)).toBe(true);
  });
  it('preserves an initialization error reported by the worker module', async () => {
    const { pool, workers } = setup();
    workers[1].onmessage?.({ data: { kind: 'error', message: 'receive worker load scanner module: failed to fetch' } });
    await expect(pool.ready()).rejects.toThrow('receive worker 2: receive worker load scanner module: failed to fetch');
    expect(workers.every((w) => w.terminated)).toBe(true);
  });
  it('closes the pool on an unreadable worker message', async () => {
    const { pool, workers } = setup();
    workers[0].onmessageerror?.();
    await expect(pool.ready()).rejects.toThrow('receive worker 1: message could not be decoded');
    expect(workers.every((w) => w.terminated)).toBe(true);
  });
});

describe('engine receive worker cache', () => {
  it('reuses completed leases, invalidates on key/label changes, abort and idle timeout', async () => {
    vi.useFakeTimers();
    const workers: FakeWorker[] = [];
    const cache = new ReceiveWorkerCache(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    try {
      const firstSignal = new AbortController();
      const first = cache.acquire(keys, [0], firstSignal.signal, 1, 'native');
      await first.pool.ready();
      const b = block(1);
      const result = first.pool.prepare([b], emptyReceiveProbeProfile()).probe(b);
      workers[0].finish();
      await result;
      first.release(true);
      firstSignal.abort(); // Old sessions cannot abort the idle or next pool.
      const secondSignal = new AbortController();
      const second = cache.acquire(keys, [0], secondSignal.signal, 1, 'native');
      expect(second.pool).toBe(first.pool);
      expect(workers).toHaveLength(1);
      second.release(true);
      const third = cache.acquire(keys, [0, 1], new AbortController().signal, 1, 'native');
      await third.pool.ready();
      expect(workers[0].terminated).toBe(true);
      third.release(true);
      const fourthSignal = new AbortController();
      const fourth = cache.acquire({ ...keys }, [0, 1], fourthSignal.signal, 1, 'native');
      await fourth.pool.ready();
      expect(workers[1].terminated).toBe(true);
      fourthSignal.abort();
      fourth.release(true);
      expect(workers[2].terminated).toBe(true);
      const fifth = cache.acquire(keys, [0], new AbortController().signal, 1, 'reference');
      await fifth.pool.ready();
      fifth.release(true);
      vi.advanceTimersByTime(120_000);
      expect(workers[3].terminated).toBe(true);
    } finally {
      cache.close();
      vi.useRealTimers();
    }
  });

  it('never retains a failed lease or an unfinished page', async () => {
    const workers: FakeWorker[] = [];
    const cache = new ReceiveWorkerCache(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    try {
      const first = cache.acquire(keys, [0], new AbortController().signal, 1, 'reference');
      await first.pool.ready();
      first.release(false);
      expect(workers[0].terminated).toBe(true);
      const second = cache.acquire(keys, [0], new AbortController().signal, 1, 'reference');
      await second.pool.ready();
      second.pool.prepare([block(1)], emptyReceiveProbeProfile());
      second.release(true);
      expect(workers[1].terminated).toBe(true);
    } finally {
      cache.close();
    }
  });
});
