import { assertNotAborted } from '@bitcoindata/common';
import { REQUEST_TIMEOUT_MS } from '../resources/index.js';

/** Observe cancellation even when an underlying implementation ignores abort. */
export async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void pending.catch(() => {});
    assertNotAborted(signal);
  }
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pending, stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** One deadline across headers, all reads, decoder ACKs and final validation. */
export async function withStreamDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  assertNotAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('range processing timeout')), REQUEST_TIMEOUT_MS);
  try {
    const result = await abortable(run(controller.signal), controller.signal);
    assertNotAborted(controller.signal);
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // Also cleans up ongoing work if the callback fails before consuming its body.
    controller.abort(new Error('range request closed'));
  }
}

/** Retains one incoming chunk and one exact field; never accumulates a body. */
export class ExactBodyReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private offset = 0;
  private received = 0;
  private waitMs = 0;

  get metrics() {
    return { bytes: this.received, readWaitMs: this.waitMs };
  }
  private consumed = 0;
  private chunks = 0;
  private ended = false;
  private closed = false;
  private readonly advertised: number | undefined;
  private readonly abort: () => void;

  constructor(
    response: Response,
    private readonly limit: number,
    private readonly signal: AbortSignal,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid body limit');
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > limit)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('response byte limit exceeded');
    }
    this.advertised = length === null ? undefined : Number(length);
    if (!response.body) throw new Error('missing response body');
    this.reader = response.body.getReader();
    this.abort = () => {
      void this.reader.cancel(signal.reason).catch(() => {});
    };
    signal.addEventListener('abort', this.abort, { once: true });
    if (signal.aborted) this.abort();
  }

  private async next(): Promise<boolean> {
    assertNotAborted(this.signal);
    if (this.ended) return false;
    while (true) {
      const started = performance.now();
      const result = await abortable(this.reader.read(), this.signal);
      this.waitMs += performance.now() - started;
      assertNotAborted(this.signal);
      if (result.done) {
        this.ended = true;
        if (this.advertised !== undefined && this.received !== this.advertised)
          throw new Error('response content-length mismatch');
        return false;
      }
      const bytes = result.value;
      if (!(bytes instanceof Uint8Array) || bytes.length > this.limit - this.received)
        throw new Error('response byte limit exceeded');
      this.received += bytes.length;
      if (this.advertised !== undefined && this.received > this.advertised)
        throw new Error('response content-length mismatch');
      // Empty/tiny hostile chunks must still let abort timers run.
      if (++this.chunks % 128 === 0) {
        await abortable(new Promise<void>((resolve) => setTimeout(resolve, 0)), this.signal);
      }
      if (!bytes.length) continue;
      // Never pin an unrelated large backing store supplied by a stream adapter.
      this.chunk = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
      this.offset = 0;
      return true;
    }
  }

  async exact(length: number): Promise<Uint8Array<ArrayBuffer>> {
    assertNotAborted(this.signal);
    if (this.closed || !Number.isSafeInteger(length) || length < 0 || length > this.limit - this.consumed)
      throw new Error('stream field byte limit exceeded');
    const result = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      if (this.offset === this.chunk.length) {
        this.chunk = new Uint8Array(0);
        if (!(await this.next())) throw new Error('truncated range field');
      }
      const n = Math.min(length - written, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + n), written);
      this.offset += n;
      written += n;
    }
    this.consumed += length;
    if (this.offset === this.chunk.length) {
      this.chunk = new Uint8Array(0);
      this.offset = 0;
    }
    return result;
  }

  async u32(): Promise<number> {
    return new DataView((await this.exact(4)).buffer).getUint32(0, true);
  }

  async eof(): Promise<void> {
    assertNotAborted(this.signal);
    if (this.offset < this.chunk.length || (await this.next())) throw new Error('trailing spentness range bytes');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener('abort', this.abort);
    this.chunk = new Uint8Array(0);
    if (!this.ended) void this.reader.cancel().catch(() => {});
    this.reader.releaseLock();
  }
}
