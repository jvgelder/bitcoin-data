import type { SpentnessPage } from '../types.js';
import { SPENTNESS_PAGE_BYTES } from '../resources/index.js';

/** Validate the exact byte count and canonical zero padding. */
export function validateSpentnessBits(bits: Uint8Array, count: number): void {
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > SPENTNESS_PAGE_BYTES * 8 ||
    bits.length !== Math.ceil(count / 8)
  )
    throw new Error('invalid spentness bitmap length');
  const tail = count % 8;
  if (tail !== 0 && (bits[bits.length - 1] & ((1 << (8 - tail)) - 1)) !== 0)
    throw new Error('invalid spentness bitmap padding');
}

/** Undefined means the tID is not covered by this page. Never a spend proof. */
export function claimedSpent(page: SpentnessPage, tid: number): boolean | undefined {
  const offset = tid - page.start;
  if (!Number.isSafeInteger(tid) || offset < 0 || offset >= page.bitCount) return undefined;
  return (page.bits[Math.floor(offset / 8)] & (1 << (7 - (offset % 8)))) !== 0;
}
