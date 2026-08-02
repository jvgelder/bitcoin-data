import { decodeLightMessages, decodeOwnedLightMessages } from '../src/providers/lightDecodeWorker';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { decodeLightBlock } from 'sp-light-client/codec';
import { RangeDecodeSession } from '../src/providers/rangeDecodeSession';

export function workerContractFixture(): Uint8Array {
  const message = new Message();
  const block = message.initRoot(LightBlock);
  block.height = 42;
  block.firstTid = 0;
  block.p2trOutputCount = 0;
  block.spentTidCount = 0;
  block._initBlockHash(32);
  block._initPreviousBlockHash(32);
  return new Uint8Array(message.toPackedArrayBuffer());
}
const equal = (a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('Worker decode mismatch');
};
export async function runWorkerContracts(): Promise<string[]> {
  const NativeWorker = globalThis.Worker;
  let created = 0,
    terminated = 0;
  const workers: Worker[] = [];
  class ObservedWorker extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      created++;
      workers.push(this);
    }
    override terminate() {
      terminated++;
      super.terminate();
    }
  }
  globalThis.Worker = ObservedWorker;
  try {
    const bytes = workerContractFixture(),
      expected = decodeLightBlock(bytes);
    const parent = new Uint8Array(bytes.length + 20);
    parent.set(bytes, 7);
    const view = parent.subarray(7, 7 + bytes.length),
      bitmap = parent.subarray(parent.length - 1);
    equal(await decodeLightMessages([view, view]), [expected, expected]);
    if (parent.length !== bytes.length + 20 || bitmap.length !== 1) throw new Error('Borrowed aliases detached');
    const owned = bytes.slice(),
      alias = owned.subarray(0, 1);
    const consuming = decodeOwnedLightMessages([owned, owned]);
    if (owned.byteLength !== 0 || alias.byteLength !== 0) throw new Error('Owned aliases were not transferred');
    equal(await consuming, [expected, expected]);
    let malformed = false;
    try {
      await decodeLightMessages([new Uint8Array([0])]);
    } catch {
      malformed = true;
    }
    if (!malformed) throw new Error('Malformed packed data was accepted');
    const controller = new AbortController(),
      pending = decodeLightMessages([bytes], controller.signal);
    controller.abort();
    let aborted = false;
    try {
      await pending;
    } catch {
      aborted = true;
    }
    if (!aborted) throw new Error('Abort did not reject');
    if (created !== 4 || terminated !== 4) throw new Error('Worker disposal/isolation failed');
    const range = new RangeDecodeSession(2, new AbortController().signal);
    const first = bytes.slice(),
      firstAlias = first.subarray(0, 1);
    const firstResult = range.decode(first);
    if (first.byteLength || firstAlias.byteLength) throw new Error('Range owned aliases were not transferred');
    equal(await firstResult, expected);
    equal(await range.decode(bytes.slice()), expected);
    await range.finish();
    const malformedRange = new RangeDecodeSession(1, new AbortController().signal);
    let rejected = false;
    try {
      await malformedRange.decode(new Uint8Array([0]));
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error('Range accepted malformed input');
    const rangeAbort = new AbortController(),
      cancelledRange = new RangeDecodeSession(1, rangeAbort.signal);
    const cancelledResult = cancelledRange.decode(bytes.slice());
    rangeAbort.abort();
    rejected = false;
    try {
      await cancelledResult;
    } catch {
      rejected = true;
    }
    // Number() re-widens counters TypeScript narrowed to 4 above; workers mutate them.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion
    if (!rejected || Number(created) !== 7 || Number(terminated) !== 7) throw new Error('Range worker disposal failed');
    return [
      'native module worker: borrowed range/bitmap aliases preserved',
      'native module worker: owned aliases detached with deduplicated transfers',
      'native module worker: malformed input/abort rejected and all four workers disposed',
      'native range worker: exact owned transfers, sequential ACKs, finish and error/abort disposal',
    ];
  } finally {
    globalThis.Worker = NativeWorker;
    // A failing contract must not leak a worker into later trials.
    for (const worker of workers) NativeWorker.prototype.terminate.call(worker);
  }
}
