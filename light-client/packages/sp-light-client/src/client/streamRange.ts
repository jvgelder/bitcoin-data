import { ExactBodyReader, abortable } from './streamBody.js';
import { LIGHT_BLOCK_BYTES, LIGHT_RANGE_BYTES, RANGE_MESSAGES } from '../resources/index.js';
import { createDirectRangeDecoder, type RangeDecoder, type BlockDecoder } from './decoder.js';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { RangeHeaders, RangeRequest } from '../types.js';
import { assertNotAborted } from '@bitcoindata/common';

export interface StreamRangeTiming {
  bytes: number;
  readWaitMs: number;
  decodeMs: number;
}

/** Stages decoded records; no callback can publish partial wallet observations. */
export async function readStreamedRange(
  response: Response,
  request: RangeRequest,
  headers: RangeHeaders,
  signal: AbortSignal,
  createDecoder: BlockDecoder['createRangeSession'] = createDirectRangeDecoder,
  onTiming?: (timing: StreamRangeTiming) => void,
): Promise<DecodedLightBlock[]> {
  const reader = new ExactBodyReader(response, LIGHT_RANGE_BYTES, signal);
  let decoder: RangeDecoder | undefined;
  let decodeMs = 0;
  try {
    const prefix = await reader.exact(8);
    if (String.fromCharCode(...prefix.subarray(0, 4)) !== 'BDSR') throw new Error('invalid range magic');
    const count = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(4, true);
    if (count < 1 || count > RANGE_MESSAGES) throw new Error('invalid range count');
    if (headers.end < headers.start || count !== headers.end - headers.start + 1)
      throw new Error('range response header mismatch');
    const setupStarted = performance.now();
    decoder = createDecoder(count, signal);
    decodeMs += performance.now() - setupStarted;
    const blocks: DecodedLightBlock[] = [];
    for (let i = 0; i < count; i++) {
      const length = await reader.u32();
      if (!length || length > LIGHT_BLOCK_BYTES) throw new Error('invalid LightBlock length');
      // Await this ACK before reading any further record fields/payloads.
      const payload = await reader.exact(length);
      const decodeStarted = performance.now();
      const block = await abortable(decoder.decode(payload), signal);
      decodeMs += performance.now() - decodeStarted;
      if (block.height !== request.start + i) throw new Error('range response height mismatch');
      if (i && block.previous_block_hash !== blocks[i - 1].block_hash)
        throw new Error('range response hash continuity mismatch');
      blocks.push(block);
    }
    await reader.eof();
    const finishStarted = performance.now();
    await abortable(decoder.finish(), signal);
    decodeMs += performance.now() - finishStarted;
    assertNotAborted(signal);
    onTiming?.({ ...reader.metrics, decodeMs });
    return blocks;
  } finally {
    decoder?.close();
    reader.close();
  }
}
