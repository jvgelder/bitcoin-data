import { RangeDecodeBudget, decodeBudgetedMessages } from '../codec/decodeBudget.js';
import { assertOwnedLightBlock } from '../codec/decodeTransfer.js';
import { assertNotAborted } from '@bitcoindata/common';
import { RANGE_MESSAGES } from '../resources/index.js';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

/** One range-scoped decoder; owned message storage may be consumed on failure too. */
export interface RangeDecoder {
  decode: (bytes: Uint8Array) => Promise<DecodedLightBlock>;
  finish: () => Promise<void>;
  close: () => void;
}
export interface BlockDecoder {
  decode: (messages: Uint8Array[], signal?: AbortSignal) => Promise<DecodedLightBlock[]>;
  createRangeSession: (count: number, signal: AbortSignal) => RangeDecoder;
}

/** Direct host adapter; no worker/window detection or network selection. */
export function createDirectRangeDecoder(count: number, signal: AbortSignal): RangeDecoder {
  assertNotAborted(signal);
  if (!Number.isInteger(count) || count < 1 || count > RANGE_MESSAGES) throw new Error('invalid decode message count');
  const budget = new RangeDecodeBudget();
  let sequence = 0;
  let closed = false;
  return {
    // Synchronous work; failures are reported as rejections like async decoders.
    decode(bytes) {
      try {
        assertNotAborted(signal);
        if (closed || sequence >= count) throw new Error('range decoder closed or complete');
        assertOwnedLightBlock(bytes);
        const block = budget.decode(bytes);
        sequence++;
        return Promise.resolve(block);
      } catch (error) {
        closed = true;
        return Promise.reject(error);
      }
    },
    finish() {
      try {
        assertNotAborted(signal);
        if (closed || sequence !== count) throw new Error('incomplete range decoder');
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      } finally {
        closed = true;
      }
    },
    close() {
      closed = true;
    },
  };
}
export const directDecoder: BlockDecoder = {
  decode: decodeBudgetedMessages,
  createRangeSession: createDirectRangeDecoder,
};
