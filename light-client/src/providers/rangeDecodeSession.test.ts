import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { RangeDecodeSession } from './rangeDecodeSession';
import { decodeLightBlock } from 'sp-light-client/codec';
import { RANGE_MESSAGES, REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';

const bytes = () => new Uint8Array(readFileSync(new URL('../../../tests/fixtures/light-block.capnp', import.meta.url)));
interface Request {
  kind: string;
  sequence: number;
  buffer?: ArrayBuffer;
}
let mode: string, workers: MockWorker[], onConstruct: (() => void) | undefined;
class MockWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminate = vi.fn();
  received?: Request;
  constructor() {
    workers.push(this);
    onConstruct?.();
  }
  postMessage(data: Request, transfer: ArrayBuffer[]) {
    if (mode === 'throw') throw new Error('post failed');
    this.received = structuredClone(data, { transfer });
    const received = this.received;
    if (mode === 'wait') return;
    queueMicrotask(() => {
      if (mode === 'error') this.onerror?.();
      else if (mode === 'messageerror') this.onmessageerror?.();
      else
        this.onmessage?.({
          data:
            mode === 'primitive'
              ? { kind: 'decoded', sequence: data.sequence, block: 42 }
              : {
                  kind: data.kind === 'finish' ? 'finished' : 'decoded',
                  sequence: data.sequence + (mode === 'sequence' ? 1 : 0),
                  block: received.buffer ? decodeLightBlock(new Uint8Array(received.buffer)) : undefined,
                },
        });
    });
  }
}
beforeEach(() => {
  mode = 'ok';
  workers = [];
  onConstruct = undefined;
  vi.stubGlobal('Worker', MockWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reuses one range worker, waits for each ACK, consumes each exact payload and terminates at finish', async () => {
  const session = new RangeDecodeSession(2, new AbortController().signal);
  for (let i = 0; i < 2; i++) {
    const input = bytes();
    await session.decode(input);
    expect(input.byteLength).toBe(0);
  }
  await session.finish();
  expect(workers).toHaveLength(1);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers[0].onmessage).toBeNull();
  await expect(session.decode(bytes())).rejects.toThrow();
});
for (const failure of ['throw', 'error', 'messageerror', 'primitive', 'sequence'])
  it(`fails closed and disposes on ${failure}`, async () => {
    mode = failure;
    const session = new RangeDecodeSession(1, new AbortController().signal);
    await expect(session.decode(bytes())).rejects.toThrow();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers[0].onmessage).toBeNull();
    await expect(session.finish()).rejects.toThrow();
  });
it('rejects simultaneous submissions and disposes the outstanding one', async () => {
  mode = 'wait';
  const session = new RangeDecodeSession(2, new AbortController().signal);
  const first = expect(session.decode(bytes())).rejects.toThrow('busy');
  await expect(session.decode(bytes())).rejects.toThrow('busy');
  await first;
  expect(workers[0].terminate).toHaveBeenCalledOnce();
});
it('handles pre-abort and constructor/post races without consuming input', async () => {
  const first = new AbortController();
  first.abort();
  expect(() => new RangeDecodeSession(1, first.signal)).toThrow();
  expect(workers).toHaveLength(0);
  const race = new AbortController();
  onConstruct = () => race.abort();
  const session = new RangeDecodeSession(1, race.signal),
    input = bytes();
  await expect(session.decode(input)).rejects.toThrow();
  expect(input.byteLength).toBeGreaterThan(0);
  expect(workers[0].received).toBeUndefined();
  expect(workers[0].terminate).toHaveBeenCalledOnce();
});
it('cancels outstanding work immediately and ignores a late ACK', async () => {
  mode = 'wait';
  const controller = new AbortController(),
    session = new RangeDecodeSession(1, controller.signal);
  const pending = session.decode(bytes()),
    late = workers[0].onmessage!;
  controller.abort(new Error('cancelled'));
  late({ data: { kind: 'decoded', sequence: 0, block: { height: 42 } } });
  await expect(pending).rejects.toThrow('cancelled');
  expect(workers[0].terminate).toHaveBeenCalledOnce();
});
it('terminates an idle range worker on cancellation between records', async () => {
  const controller = new AbortController(),
    session = new RangeDecodeSession(2, controller.signal);
  await session.decode(bytes());
  controller.abort();
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  await expect(session.decode(bytes())).rejects.toThrow();
});
it('bounds stalled ACKs with one session timer and removes that timer on disposal', async () => {
  vi.useFakeTimers();
  mode = 'wait';
  const session = new RangeDecodeSession(1, new AbortController().signal);
  const pending = expect(session.decode(bytes())).rejects.toThrow('timeout');
  await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
  await pending;
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('rejects unsupported browsers and partial, shared, resizable, empty or detached inputs', async () => {
  for (const input of [
    new Uint8Array(0),
    new Uint8Array(new SharedArrayBuffer(8)),
    bytes().subarray(1),
    new Uint8Array(Reflect.construct(ArrayBuffer, [8, { maxByteLength: 16 }]) as ArrayBuffer),
  ]) {
    const session = new RangeDecodeSession(1, new AbortController().signal);
    await expect(session.decode(input)).rejects.toThrow('exact owned');
  }
  const detached = bytes();
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  const session = new RangeDecodeSession(1, new AbortController().signal);
  await expect(session.decode(detached)).rejects.toThrow();
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal('window', {});
  expect(() => new RangeDecodeSession(1, new AbortController().signal)).toThrow('Worker support');
});
it('rejects invalid range counts without constructing a worker', () => {
  for (const n of [0, RANGE_MESSAGES + 1, NaN, -1, 1.5])
    expect(() => new RangeDecodeSession(n, new AbortController().signal)).toThrow('message count');
  expect(workers).toHaveLength(0);
});
