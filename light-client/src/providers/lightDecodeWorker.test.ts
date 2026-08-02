import { workerContractFixture } from '../../tests/worker-transfer.fixture';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Worker as Thread } from 'node:worker_threads';
import { decodeLightMessages, decodeOwnedLightMessages } from './lightDecodeWorker';
import { restoreDecodeTransfer, type DecodeTransfer } from 'sp-light-client/codec';
import { decodeLightBlock } from 'sp-light-client/codec';
import { REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';
import { packTweakEntries } from 'sp-light-client-core/encoding';

const fixture = () =>
  new Uint8Array(readFileSync(new URL('../../../tests/fixtures/light-block.capnp', import.meta.url)));
let instances: MockWorker[];
let mode: 'ok' | 'wait' | 'error' | 'messageerror' | 'bad' | 'throw';
let duringConstructor: (() => void) | undefined;
class MockWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  received?: DecodeTransfer;
  terminated = 0;
  constructor() {
    instances.push(this);
    duringConstructor?.();
  }
  postMessage(value: DecodeTransfer, transfers: ArrayBuffer[]) {
    if (mode === 'throw') throw new Error('post failed');
    this.received = structuredClone(value, { transfer: transfers });
    if (mode === 'wait') return;
    queueMicrotask(() => {
      if (mode === 'error') this.onerror?.();
      else if (mode === 'messageerror') this.onmessageerror?.();
      else
        this.onmessage?.({
          data:
            mode === 'bad'
              ? { blocks: [] }
              : { blocks: restoreDecodeTransfer(this.received!).map((bytes) => decodeLightBlock(bytes)) },
        });
    });
  }
  terminate() {
    this.terminated++;
  }
}
beforeEach(() => {
  instances = [];
  mode = 'ok';
  duringConstructor = undefined;
  vi.stubGlobal('Worker', MockWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('copies borrowed packed subarrays once, preserves backing aliases and decodes the exact view', async () => {
  const bytes = fixture(),
    parent = new Uint8Array(bytes.length + 20);
  parent.set(bytes, 7);
  const view = parent.subarray(7, 7 + bytes.length);
  const blocks = await decodeLightMessages([view]);
  expect(blocks).toEqual([decodeLightBlock(bytes)]);
  expect(parent.byteLength).toBe(bytes.length + 20);
  expect(instances[0].received!.buffers.map((b) => b.byteLength)).toEqual([bytes.length]);
  expect(instances[0].terminated).toBe(1);
  expect(instances[0].onmessage).toBeNull();
});
it('consumes owned standalone buffers and deduplicates transfer entries without changing message count', async () => {
  const bytes = fixture(),
    expected = decodeLightBlock(bytes),
    alias = bytes.subarray(0, 1);
  const inputs = [bytes, bytes],
    pending = decodeOwnedLightMessages(inputs);
  inputs.push(new Uint8Array([0])); // Result count is captured before caller mutation.
  expect(bytes.byteLength).toBe(0);
  expect(alias.byteLength).toBe(0);
  expect(await pending).toEqual([expected, expected]);
  expect(instances[0].received!.buffers).toHaveLength(1);
});
for (const failure of ['error', 'messageerror', 'bad', 'throw'] as const)
  it(`terminates and removes handlers on ${failure}`, async () => {
    mode = failure;
    await expect(decodeLightMessages([fixture()])).rejects.toThrow();
    expect(instances[0].terminated).toBe(1);
    expect(instances[0].onerror).toBeNull();
    expect(instances[0].onmessageerror).toBeNull();
  });
it('rejects pre-abort without construction or consumption, and abort between construction/post without posting', async () => {
  const aborted = new AbortController();
  aborted.abort();
  const bytes = fixture();
  await expect(decodeOwnedLightMessages([bytes], aborted.signal)).rejects.toThrow();
  expect(instances).toHaveLength(0);
  expect(bytes.byteLength).toBeGreaterThan(0);
  const race = new AbortController();
  duringConstructor = () => race.abort();
  await expect(decodeOwnedLightMessages([bytes], race.signal)).rejects.toThrow();
  expect(instances[0].received).toBeUndefined();
  expect(instances[0].terminated).toBe(1);
});
it('terminates on in-flight abort and ignores late completion', async () => {
  mode = 'wait';
  const controller = new AbortController(),
    pending = decodeLightMessages([fixture()], controller.signal);
  const late = instances[0].onmessage!;
  controller.abort();
  late({ data: { blocks: [{}] } });
  await expect(pending).rejects.toThrow();
  expect(instances[0].terminated).toBe(1);
});
it('times out, removes its timer/handlers and always isolates the next batch', async () => {
  vi.useFakeTimers();
  mode = 'wait';
  const pending = expect(decodeLightMessages([fixture()])).rejects.toThrow('timeout');
  await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
  await pending;
  expect(instances[0].terminated).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  mode = 'ok';
  await decodeLightMessages([fixture()]);
  expect(instances).toHaveLength(2);
  expect(instances[1].terminated).toBe(1);
});
it('keeps non-browser borrowed/consuming ownership semantics and rejects unsupported browsers', async () => {
  vi.stubGlobal('Worker', undefined);
  const bytes = fixture(),
    expected = decodeLightBlock(bytes);
  expect(await decodeLightMessages([bytes])).toEqual([expected]);
  expect(bytes.byteLength).toBeGreaterThan(0);
  expect(await decodeOwnedLightMessages([bytes])).toEqual([expected]);
  expect(bytes.byteLength).toBe(0);
  vi.stubGlobal('window', {});
  await expect(decodeLightMessages([fixture()])).rejects.toThrow('Worker support');
});

it('runs the production entry in isolated Node threads with actual transfers, malformed decode and abort disposal', async () => {
  const threads: Thread[] = [];
  let terminated = 0;
  class IsolatedWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    private thread: Thread;
    constructor(url: URL) {
      this.thread = new Thread(new URL('../../tests/light-decode.node-worker.mjs', import.meta.url), {
        execArgv: ['--import', new URL('../../bench/register.mjs', import.meta.url).href],
        workerData: { entry: url.href },
      });
      threads.push(this.thread);
      this.thread.on('message', (data) => this.onmessage?.({ data }));
      this.thread.on('error', () => this.onerror?.());
    }
    postMessage(value: DecodeTransfer, transfers: ArrayBuffer[]) {
      this.thread.postMessage(value, transfers);
    }
    terminate() {
      terminated++;
      void this.thread.terminate();
    }
  }
  vi.stubGlobal('Worker', IsolatedWorker);
  try {
    const source = fixture(),
      owned = source.slice(),
      expected = decodeLightBlock(source);
    expect(await decodeLightMessages([source])).toEqual([expected]);
    expect(source.byteLength).toBeGreaterThan(0);
    expect(await decodeOwnedLightMessages([owned, owned])).toEqual([expected, expected]);
    expect(owned.byteLength).toBe(0);
    await expect(decodeLightMessages([new Uint8Array([0])])).rejects.toThrow();
    const abort = new AbortController(),
      pending = decodeLightMessages([source], abort.signal);
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(terminated).toBe(4);
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
}, 15_000);

it('validates the synthetic browser-worker fixture before CI execution', () => {
  expect(decodeLightBlock(workerContractFixture())).toMatchObject({
    height: 42,
    first_tid: 0,
    p2tr_output_count: 0,
    tweaks: packTweakEntries([]),
    spent_count: 0,
  });
});
