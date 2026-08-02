import { RangeDecodeSession } from './rangeDecodeSession';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Worker as Thread } from 'node:worker_threads';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { createDirectRangeDecoder, ExactBodyReader, withStreamDeadline } from 'sp-light-client/client';
import { decodeBudgetedMessages, RangeDecodeBudget } from 'sp-light-client/codec';
import { readStreamedRange } from 'sp-light-client/client';
import { parseBinaryRangeFrame } from 'sp-light-client/codec';
const RANGE_HEADER_BYTES = 8;
const FIRST_PAYLOAD = 12;
import { decodeLightBlock } from 'sp-light-client/codec';
import { LIGHT_RANGE_BYTES, RANGE_MESSAGES, REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';
import type { RangeHeaders } from 'sp-light-client/types';

const base = new URL('../../../tests/fixtures/', import.meta.url);
const cases = ['shared-v1', 'pruning-safety'].flatMap((kind) => {
  const oracle = JSON.parse(readFileSync(new URL(`${kind}/expectations.json`, base), 'utf8')) as {
    cases: { name: string; blocks: { height: number }[] }[];
  };
  return oracle.cases.map((c) => ({
    name: `${kind}-${c.name}`,
    file: `${kind}/${c.name}.range`,
    request: { start: c.blocks[0].height },
  }));
});
function parseFixture(bytes: Uint8Array) {
  const frame = parseBinaryRangeFrame(bytes);
  const last = decodeLightBlock(frame.messages[frame.messages.length - 1]);
  return { frame, tipHeight: last.height, tipHash: last.block_hash };
}
const fixture = () =>
  new Uint8Array(readFileSync(new URL('../../../tests/fixtures/light-block.capnp', import.meta.url)));
const headers = (context: { tipHeight: number; tipHash: string; frame: { messages: Uint8Array[] } }, start: number) =>
  ({
    start,
    end: start + context.frame.messages.length - 1,
    tipHeight: context.tipHeight,
    tipHash: context.tipHash,
  }) as RangeHeaders;
function streamed(bytes: Uint8Array, size: number) {
  let position = 0;
  const cancel = vi.fn();
  let pulls = 0;
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          if (position === bytes.length) {
            controller.close();
            return;
          }
          const end = Math.min(bytes.length, position + size);
          controller.enqueue(bytes.slice(position, end));
          position = end;
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
  );
  return {
    response,
    cancel,
    get pulls() {
      return pulls;
    },
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

for (const size of [1, 3, 55, 64, 4096])
  it(`streamed range corpus equals buffered semantic oracle with ${size}-byte chunks`, async () => {
    // Every wire fixture is exercised once; boundary chunk sizes use representative
    // multi-record, full-key, cut-through, fingerprint and before-spend cases.
    const selected =
      size === 64
        ? cases
        : cases.filter((c) =>
            [
              'pruning-safety-later-spend-combined-fingerprints',
              'pruning-safety-same-block-baseline-full-keys',
              'pruning-safety-owned-collision-combined-full-keys',
              'shared-v1-baseline-before-spends',
            ].includes(c.name),
          );
    expect(selected).toHaveLength(size === 64 ? cases.length : 4);
    for (const c of selected) {
      const bytes = new Uint8Array(readFileSync(new URL(c.file, base)));
      const parsed = parseFixture(bytes);
      const expected = parsed.frame.messages.map(decodeLightBlock);
      expect(
        await withStreamDeadline((signal) =>
          readStreamedRange(
            streamed(bytes, size).response,
            c.request,
            headers(parsed, c.request.start),
            signal,
            (count, active) => new RangeDecodeSession(count, active),
          ),
        ),
      ).toEqual(expected);
    }
  }, 20_000);

it('does not read another field while a decoder ACK is outstanding and transfers exact owned storage', async () => {
  const c = cases.find((c) => c.name === 'shared-v1-baseline-fingerprints')!,
    bytes = new Uint8Array(readFileSync(new URL(c.file, base)));
  const parsed = parseFixture(bytes);
  let worker: AckWorker;
  let acknowledged = false;
  class AckWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror = null;
    onmessageerror = null;
    terminate = vi.fn();
    received?: { kind: string; sequence: number; buffer: ArrayBuffer };
    constructor() {
      worker = this;
    }
    postMessage(data: { kind: string; sequence: number; buffer: ArrayBuffer }, transfer: ArrayBuffer[]) {
      this.received = structuredClone(data, { transfer });
      expect(transfer.every((b) => b.byteLength === 0)).toBe(true);
      if (data.kind === 'finish')
        queueMicrotask(() => this.onmessage?.({ data: { kind: 'finished', sequence: data.sequence } }));
      else if (acknowledged) {
        const received = this.received;
        queueMicrotask(() =>
          this.onmessage?.({
            data: {
              kind: 'decoded',
              sequence: data.sequence,
              block: decodeLightBlock(new Uint8Array(received.buffer)),
            },
          }),
        );
      }
    }
  }
  vi.stubGlobal('Worker', AckWorker);
  const length = new DataView(bytes.buffer).getUint32(RANGE_HEADER_BYTES, true);
  let position = 0;
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (position === bytes.length) {
            controller.close();
            return;
          }
          if (position >= FIRST_PAYLOAD + length) expect(acknowledged).toBe(true);
          const end = position === 0 ? FIRST_PAYLOAD + length : bytes.length;
          controller.enqueue(bytes.slice(position, end));
          position = end;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const pending = withStreamDeadline((signal) =>
    readStreamedRange(
      response,
      c.request,
      headers(parsed, c.request.start),
      signal,
      (count, active) => new RangeDecodeSession(count, active),
    ),
  );
  await vi.waitFor(() => expect(worker!.received?.kind).toBe('decode'));
  expect(position).toBe(FIRST_PAYLOAD + length);
  acknowledged = true;
  const received = worker!.received!;
  worker!.onmessage!({
    data: { kind: 'decoded', sequence: 0, block: decodeLightBlock(new Uint8Array(received.buffer)) },
  });
  await expect(pending).resolves.toHaveLength(parsed.frame.messages.length);
  expect(worker!.terminate).toHaveBeenCalledOnce();
});

it('rejects truncated prefixes and payloads without returning a staged page', async () => {
  const c = cases.find((c) => c.name === 'shared-v1-baseline-fingerprints')!,
    bytes = new Uint8Array(readFileSync(new URL(c.file, base)));
  const parsed = parseFixture(bytes);
  const length = new DataView(bytes.buffer).getUint32(RANGE_HEADER_BYTES, true);
  for (const end of [
    0,
    1,
    RANGE_HEADER_BYTES - 1,
    RANGE_HEADER_BYTES,
    FIRST_PAYLOAD - 1,
    FIRST_PAYLOAD,
    FIRST_PAYLOAD + length - 1,
    bytes.length - 1,
  ]) {
    await expect(
      withStreamDeadline((signal) =>
        readStreamedRange(
          streamed(bytes.slice(0, end), 7).response,
          c.request,
          headers(parsed, c.request.start),
          signal,
          (count, active) => new RangeDecodeSession(count, active),
        ),
      ),
    ).rejects.toThrow();
  }
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  await expect(
    withStreamDeadline((signal) =>
      readStreamedRange(
        streamed(extra, 13).response,
        c.request,
        headers(parsed, c.request.start),
        signal,
        (count, active) => new RangeDecodeSession(count, active),
      ),
    ),
  ).rejects.toThrow('trailing');
});

for (const field of ['magic', 'count', 'payload-length'] as const)
  it(`rejects malformed streamed ${field}`, async () => {
    const c = cases.find((c) => c.name === 'shared-v1-baseline-fingerprints')!,
      bytes = new Uint8Array(readFileSync(new URL(c.file, base)));
    const parsed = parseFixture(bytes),
      view = new DataView(bytes.buffer);
    if (field === 'magic') bytes[0] ^= 1;
    if (field === 'count') view.setUint32(4, RANGE_MESSAGES + 1, true);
    if (field === 'payload-length') view.setUint32(RANGE_HEADER_BYTES, 0xffffffff, true);
    await expect(
      withStreamDeadline((signal) =>
        readStreamedRange(
          streamed(bytes, 19).response,
          c.request,
          headers(parsed, c.request.start),
          signal,
          (count, active) => new RangeDecodeSession(count, active),
        ),
      ),
    ).rejects.toThrow();
  });

it('cancels a stalled body promptly even when its cancel promise never settles', async () => {
  const controller = new AbortController(),
    cancel = vi.fn(() => new Promise<void>(() => {}));
  const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
  const reader = new ExactBodyReader(response, 100, controller.signal);
  const pending = reader.exact(4);
  controller.abort(new Error('stop read'));
  await expect(pending).rejects.toThrow('stop read');
  reader.close();
  expect(cancel).toHaveBeenCalled();
  expect(response.body!.locked).toBe(false);
});

it('uses one deadline across early work and later body reads', async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const pending = withStreamDeadline(async (signal) => {
    await new Promise((resolve) => setTimeout(resolve, 40_000));
    const reader = new ExactBodyReader(new Response(new ReadableStream<Uint8Array>({ cancel })), 100, signal);
    try {
      return await reader.exact(4);
    } finally {
      reader.close();
    }
  });
  const checked = expect(pending).rejects.toThrow('range processing timeout');
  await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
  await checked;
  expect(cancel).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds actual bytes, advertised length and exact field allocation before copying', async () => {
  const signal = new AbortController().signal;
  for (const length of ['x', '101']) {
    const response = new Response(new Uint8Array([1]), { headers: { 'content-length': length } });
    expect(() => new ExactBodyReader(response, 100, signal)).toThrow('byte limit');
  }
  const reader = new ExactBodyReader(streamed(new Uint8Array(101), 101).response, 100, signal);
  await expect(reader.exact(1)).rejects.toThrow('byte limit');
  reader.close();
  const short = new ExactBodyReader(
    new Response(new Uint8Array([1]), { headers: { 'content-length': '2' } }),
    100,
    signal,
  );
  await short.exact(1);
  await expect(short.eof()).rejects.toThrow('content-length');
  short.close();
  const before = streamed(new Uint8Array(1), 1),
    bounded = new ExactBodyReader(before.response, 10, signal);
  await expect(bounded.exact(11)).rejects.toThrow('field byte limit');
  expect(before.pulls).toBe(0);
  bounded.close();
});

it('yields for empty-chunk floods so cancellation timers can run', async () => {
  const controller = new AbortController();
  const reader = new ExactBodyReader(
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(0));
        },
      }),
    ),
    100,
    controller.signal,
  );
  const timer = setTimeout(() => controller.abort(new Error('empty flood stopped')), 0);
  try {
    await expect(reader.exact(1)).rejects.toThrow('empty flood stopped');
  } finally {
    clearTimeout(timer);
    reader.close();
  }
});

function heavyItems() {
  const message = new Message(),
    root = message.initRoot(LightBlock);
  root._initBlockHash(32);
  root._initPreviousBlockHash(32);
  root.p2trOutputCount = 65535;
  root.spentTidCount = 65535;
  const spent = root._initSpentTids(8192).toUint8Array();
  spent.fill(255);
  spent[8191] = 254;
  return new Uint8Array(message.toPackedArrayBuffer());
}

it('accepts more than the former item cap across incremental fallback calls and rejects incomplete finish', async () => {
  const session = new RangeDecodeSession(4, new AbortController().signal);
  for (let i = 0; i < 4; i++) expect((await session.decode(heavyItems())).spent_count).toBe(65535);
  await session.finish();
  const incomplete = new RangeDecodeSession(2, new AbortController().signal);
  await incomplete.decode(fixture());
  await expect(incomplete.finish()).rejects.toThrow('incomplete');
  await expect(incomplete.decode(fixture())).rejects.toThrow('closed');
});

it('uses the same server-sized page count limit in the direct decoder and worker', () => {
  const signal = new AbortController().signal;
  const direct = createDirectRangeDecoder(2001, signal);
  direct.close();
  expect(() => createDirectRangeDecoder(RANGE_MESSAGES + 1, signal)).toThrow('message count');
});

it('keeps expansion and message-count budgets across preflights', async () => {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(4, (16 * 1024 * 1024 - 8) / 8, true);
  let tag = 0;
  const values: number[] = [];
  for (let i = 0; i < 8; i++)
    if (header[i]) {
      tag |= 1 << i;
      values.push(header[i]);
    }
  const packed = [tag, ...values];
  let words = (16 * 1024 * 1024 - 8) / 8;
  while (words) {
    const run = Math.min(words, 256);
    packed.push(0, run - 1);
    words -= run;
  }
  const budget = new RangeDecodeBudget();
  for (let i = 0; i < 4; i++) budget.preflight(new Uint8Array(packed));
  expect(() => budget.preflight(new Uint8Array(packed))).toThrow('range expansion');
  // The count is bounded by bytes (two hashes per block), not a fixed block count.
  expect(RANGE_MESSAGES).toBe(LIGHT_RANGE_BYTES / 64);
  await expect(decodeBudgetedMessages(Array(RANGE_MESSAGES + 1).fill(fixture()))).rejects.toThrow('message count');
});

it('keeps the packed-byte budget across independently valid incremental messages', () => {
  const message = new Message(),
    root = message.initRoot(LightBlock);
  root._initBlockHash(32);
  root._initPreviousBlockHash(32);
  const padding = message.getSegment(0).allocate(2 * 1024 * 1024);
  new Uint8Array(padding.segment.buffer, padding.byteOffset, 2 * 1024 * 1024).fill(1);
  const bytes = new Uint8Array(message.toPackedArrayBuffer()),
    budget = new RangeDecodeBudget();
  expect(decodeLightBlock(bytes).tweaks.outputCounts).toHaveLength(0);
  const fits = Math.floor(LIGHT_RANGE_BYTES / bytes.length);
  for (let i = 0; i < fits; i++) budget.preflight(bytes);
  expect(() => budget.preflight(bytes)).toThrow('range packed byte');
});

it('keeps the whole-body byte ceiling during incremental prefix consumption', async () => {
  const signal = new AbortController().signal;
  let chunks = 0;
  const reader = new ExactBodyReader(
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            chunks++;
            c.enqueue(new Uint8Array(1024 * 1024));
          },
        },
        { highWaterMark: 0 },
      ),
    ),
    LIGHT_RANGE_BYTES,
    signal,
  );
  for (let i = 0; i < 16; i++) await reader.exact(1024 * 1024);
  await expect(reader.eof()).rejects.toThrow('byte limit');
  reader.close();
  expect(chunks).toBe(17);
});

it('executes the actual range worker in an isolated thread and retains its budget between ACKs', async () => {
  const threads: Thread[] = [];
  class IsolatedWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror = null;
    thread: Thread;
    constructor(url: URL) {
      this.thread = new Thread(new URL('../../tests/light-decode.node-worker.mjs', import.meta.url), {
        execArgv: ['--import', new URL('../../bench/register.mjs', import.meta.url).href],
        workerData: { entry: url.href },
      });
      threads.push(this.thread);
      this.thread.on('message', (data) => this.onmessage?.({ data }));
      this.thread.on('error', () => this.onerror?.());
    }
    postMessage(value: unknown, transfer: ArrayBuffer[]) {
      this.thread.postMessage(value, transfer);
    }
    terminate() {
      void this.thread.terminate();
    }
  }
  vi.stubGlobal('Worker', IsolatedWorker);
  try {
    const session = new RangeDecodeSession(2, new AbortController().signal);
    const input = fixture();
    const expected = decodeLightBlock(input);
    expect(await session.decode(input)).toEqual(expected);
    expect(input.byteLength).toBe(0);
    expect(await session.decode(fixture())).toEqual(expected);
    await session.finish();
    const limited = new RangeDecodeSession(4, new AbortController().signal);
    for (let i = 0; i < 4; i++) expect((await limited.decode(heavyItems())).spent_count).toBe(65535);
    await limited.finish();
    const aborted = new AbortController(),
      active = new RangeDecodeSession(1, aborted.signal);
    const pending = active.decode(fixture());
    aborted.abort(new Error('stop worker'));
    await expect(pending).rejects.toThrow('stop worker');
  } finally {
    await Promise.all(threads.map((t) => t.terminate()));
  }
}, 15_000);
