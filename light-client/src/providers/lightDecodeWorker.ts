import { prepareDecodeTransfer, restoreDecodeTransfer } from 'sp-light-client/codec';
import { assertNotAborted } from '@bitcoindata/common';
import { decodeBudgetedMessages } from 'sp-light-client/codec';
import { REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

/** Borrowed views and every caller alias remain attached and unchanged. */
export function decodeLightMessages(
  messages: readonly Uint8Array[],
  signal?: AbortSignal,
): Promise<DecodedLightBlock[]> {
  return decode(messages, false, signal);
}
/** Caller relinquishes every alias of fully covered backing stores, including on failure. */
export function decodeOwnedLightMessages(
  messages: readonly Uint8Array[],
  signal?: AbortSignal,
): Promise<DecodedLightBlock[]> {
  return decode(messages, true, signal);
}

async function decode(
  messages: readonly Uint8Array[],
  consume: boolean,
  signal?: AbortSignal,
): Promise<DecodedLightBlock[]> {
  assertNotAborted(signal);
  const transfer = prepareDecodeTransfer(messages, consume);
  const count = transfer.ranges.length;
  if (typeof window === 'undefined' && typeof Worker === 'undefined') {
    const received = structuredClone(transfer, { transfer: transfer.buffers });
    return decodeBudgetedMessages(restoreDecodeTransfer(received), signal);
  }
  if (typeof Worker === 'undefined') throw new Error('this browser requires Web Worker support');
  const worker = new Worker(new URL('./lightDecode.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<DecodedLightBlock[]>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown, blocks?: DecodedLightBlock[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        if (error !== undefined) reject(error);
        else resolve(blocks!);
      };
      const abort = () => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('decode processing timeout')), REQUEST_TIMEOUT_MS);
      signal?.addEventListener('abort', abort, { once: true });
      worker.onmessage = (event: MessageEvent<unknown>) => {
        const data: Partial<Record<'error' | 'blocks', unknown>> =
          event.data && typeof event.data === 'object' ? event.data : {};
        if (data.error) finish(new Error(typeof data.error === 'string' ? data.error : 'decoder worker failed'));
        else if (!Array.isArray(data.blocks) || data.blocks.length !== count)
          finish(new Error('invalid decoder result'));
        else finish(undefined, data.blocks as DecodedLightBlock[]);
      };
      worker.onerror = () => finish(new Error('decoder worker failed'));
      worker.onmessageerror = () => finish(new Error('decoder worker message failed'));
      try {
        assertNotAborted(signal);
        worker.postMessage(transfer, transfer.buffers);
      } catch (error) {
        finish(error);
      }
    });
  } finally {
    worker.terminate();
  }
}
