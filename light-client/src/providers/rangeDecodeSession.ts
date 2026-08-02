import type { RangeDecoder } from 'sp-light-client/client';
import { assertOwnedLightBlock, RangeDecodeBudget } from 'sp-light-client/codec';
import { RANGE_MESSAGES, REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';
import { assertNotAborted } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

/** One disposable worker per range; one owned payload may await an ACK. */
export class RangeDecodeSession implements RangeDecoder {
  private readonly worker?: Worker;
  private readonly budget = new RangeDecodeBudget();
  private sequence = 0;
  private busy = false;
  private closed = false;
  private pending?: (error: unknown) => void;
  private readonly abort: () => void;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly count: number,
    private readonly signal: AbortSignal,
  ) {
    assertNotAborted(signal);
    if (!Number.isInteger(count) || count < 1 || count > RANGE_MESSAGES)
      throw new Error('invalid decode message count');
    if (typeof Worker !== 'undefined') {
      this.worker = new Worker(new URL('./lightRangeDecode.worker.ts', import.meta.url), { type: 'module' });
    } else if (typeof window !== 'undefined') throw new Error('this browser requires Web Worker support');
    this.abort = () => this.close(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', this.abort, { once: true });
    this.timer = setTimeout(() => this.close(new Error('decode processing timeout')), REQUEST_TIMEOUT_MS);
    if (signal.aborted) this.abort();
  }

  private exchange(kind: 'decode' | 'finish', buffer?: ArrayBuffer): Promise<DecodedLightBlock | undefined> {
    assertNotAborted(this.signal);
    if (this.closed || this.busy) throw new Error('range decoder closed or busy');
    this.busy = true;
    const sequence = this.sequence;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error?: unknown, block?: DecodedLightBlock) => {
        if (settled) return;
        settled = true;
        this.pending = undefined;
        this.busy = false;
        if (this.worker) {
          this.worker.onmessage = null;
          this.worker.onerror = null;
          this.worker.onmessageerror = null;
        }
        if (error !== undefined) reject(error);
        else resolve(block);
      };
      this.pending = (error) => settle(error);
      if (!this.worker) {
        try {
          const received = buffer ? structuredClone(buffer, { transfer: [buffer] }) : undefined;
          settle(undefined, received ? this.budget.decode(new Uint8Array(received)) : undefined);
        } catch (error) {
          settle(error);
        }
        return;
      }
      this.worker.onmessage = (event: MessageEvent<unknown>) => {
        const data = messageFields(event.data);
        if (data.kind === 'error' && typeof data.error === 'string') {
          settle(new Error(data.error));
          return;
        }
        const block = data.block;
        if (
          data.kind !== (kind === 'decode' ? 'decoded' : 'finished') ||
          data.sequence !== sequence ||
          (kind === 'decode' &&
            (!block ||
              typeof block !== 'object' ||
              Array.isArray(block) ||
              !Number.isInteger((block as { height?: unknown }).height)))
        ) {
          settle(new Error('invalid range decoder ACK'));
          return;
        }
        settle(undefined, block as DecodedLightBlock | undefined);
      };
      this.worker.onerror = () => settle(new Error('decoder worker failed'));
      this.worker.onmessageerror = () => settle(new Error('decoder worker message failed'));
      try {
        assertNotAborted(this.signal);
        this.worker.postMessage({ kind, sequence, count: this.count, buffer }, buffer ? [buffer] : []);
      } catch (error) {
        settle(error);
      }
    });
  }

  async decode(bytes: Uint8Array): Promise<DecodedLightBlock> {
    try {
      if (this.sequence >= this.count) throw new Error('range decoder complete');
      assertOwnedLightBlock(bytes);
      const block = await this.exchange('decode', bytes.buffer);
      assertNotAborted(this.signal);
      this.sequence++;
      return block!;
    } catch (error) {
      this.close(error);
      throw error;
    }
  }

  async finish(): Promise<void> {
    try {
      if (this.sequence !== this.count) throw new Error('incomplete range decoder');
      await this.exchange('finish');
      assertNotAborted(this.signal);
    } finally {
      this.close();
    }
  }

  close(error: unknown = new Error('range decoder closed')): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.abort);
    this.worker?.terminate();
    this.pending?.(error);
  }
}

/** Untrusted worker message as optional unknown fields. */
function messageFields(value: unknown): Partial<Record<'kind' | 'error' | 'sequence' | 'block', unknown>> {
  return value && typeof value === 'object' ? value : {};
}
