import { BitReader } from './bitReader.js';
import type { DecodedLightBlock } from '../types.js';

const MAX_SECTION_COUNT = 65_535;
const MAX_TID = 0xffff_ffff;

/** Validate or visit the canonical Elias-delta stream without expanding it.
 * Every intermediate is at most 2^33, safely representable as a JS number. */
export function visitSpentTids(
  bytes: Uint8Array,
  count: number,
  visit?: (tid: number) => void,
  endTid = MAX_TID + 1,
): void {
  if (!Number.isInteger(count) || count < 0 || count > MAX_SECTION_COUNT) throw new Error('invalid spent count');
  const reader = new BitReader(bytes);
  function readNumber(bits: number): number {
    let value = 0;
    for (let i = 0; i < bits; i++) value = value * 2 + reader.bit();
    return value;
  }
  let previous = -1;
  for (let i = 0; i < count; i++) {
    let zeros = 0;
    while (reader.bit() === 0) {
      zeros++;
      if (zeros > 5) throw new Error('spent tID length overflow');
    }
    const width = 2 ** zeros + readNumber(zeros);
    if (width > 33) throw new Error('spent tID value overflow');
    const tid = previous + 2 ** (width - 1) + readNumber(width - 1);
    if (tid > MAX_TID) throw new Error('spent tID overflow');
    if (tid >= endTid) throw new Error('spent tID exceeds block tID range');
    visit?.(tid);
    previous = tid;
  }
  reader.finish();
}

/** Explicit inspection/mempool decoding; confirmed ranges retain only the encoded stream. */
export function decodeSpentTids(bytes: Uint8Array, count: number): number[] {
  const result: number[] = [];
  visitSpentTids(bytes, count, (tid) => result.push(tid));
  return result;
}

/** Expand only the block being inspected, in fixed-width storage. */
export function blockSpentTids(light: DecodedLightBlock): Uint32Array {
  const bytes = light.spent_ids;
  // Validate before allocating even for caller-constructed blocks.
  if (!Number.isInteger(light.spent_count) || light.spent_count < 0 || light.spent_count > MAX_SECTION_COUNT)
    throw new Error('invalid spent count');
  const result = new Uint32Array(light.spent_count);
  let index = 0;
  visitSpentTids(
    bytes,
    light.spent_count,
    (tid) => {
      result[index++] = tid;
    },
    light.first_tid + light.p2tr_output_count,
  );
  return result;
}

/** Memory is proportional to the wallet's tracked IDs, not the block's spend count.
 * The transport has already validated the full stream, including empty-wallet pages. */
export function matchBlockSpentTids(light: DecodedLightBlock, tracked: Iterable<number>): Set<number> {
  const wanted = new Set(tracked);
  const matches = new Set<number>();
  if (wanted.size && light.spent_count) {
    visitSpentTids(
      light.spent_ids,
      light.spent_count,
      (tid) => {
        if (wanted.has(tid)) matches.add(tid);
      },
      light.first_tid + light.p2tr_output_count,
    );
  }
  return matches;
}
