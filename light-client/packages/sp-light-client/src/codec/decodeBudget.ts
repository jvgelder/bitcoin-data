import { decodeLightBlock, validatePackedMessage } from './lightBlockBinary.js';
import { LIGHT_RANGE_BYTES, RANGE_EXPANSION_BYTES, RANGE_MESSAGES } from '../resources/index.js';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { assertNotAborted } from '@bitcoindata/common';

/** One instance for an entire range, including incremental worker messages. */
export class RangeDecodeBudget {
  private count = 0;
  private packed = 0;
  private expanded = 0;

  preflight(bytes: Uint8Array): void {
    if (++this.count > RANGE_MESSAGES) throw new Error('invalid decode message count');
    this.packed += bytes.length;
    if (this.packed > LIGHT_RANGE_BYTES) throw new Error('range packed byte budget exceeded');
    this.expanded += validatePackedMessage(bytes);
    if (this.expanded > RANGE_EXPANSION_BYTES)
      throw new Error('range expansion budget exceeded; use a server with smaller response pages');
  }

  decodePreflighted(bytes: Uint8Array): DecodedLightBlock {
    return decodeLightBlock(bytes);
  }

  decode(bytes: Uint8Array): DecodedLightBlock {
    this.preflight(bytes);
    return this.decodePreflighted(bytes);
  }
}

/** Applies aggregate budgets before allocating decoded messages. */
export async function decodeBudgetedMessages(
  messages: Uint8Array[],
  signal?: AbortSignal,
): Promise<DecodedLightBlock[]> {
  if (!messages.length || messages.length > RANGE_MESSAGES) throw new Error('invalid decode message count');
  const budget = new RangeDecodeBudget();
  for (const bytes of messages) {
    assertNotAborted(signal);
    budget.preflight(bytes);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  const blocks: DecodedLightBlock[] = [];
  for (const bytes of messages) {
    assertNotAborted(signal);
    blocks.push(budget.decodePreflighted(bytes));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assertNotAborted(signal);
  return blocks;
}
