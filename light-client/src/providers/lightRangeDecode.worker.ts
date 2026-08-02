import { errorMessage } from '@bitcoindata/common';
import { RANGE_MESSAGES } from 'sp-light-client/resources';
import { assertOwnedLightBlock, RangeDecodeBudget } from 'sp-light-client/codec/decode';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (value: unknown, transfer?: Transferable[]) => void;
};
const budget = new RangeDecodeBudget();
let sequence = 0;
let count: number | undefined;
scope.onmessage = (event) => {
  try {
    const data: Partial<Record<'kind' | 'count' | 'sequence' | 'buffer', unknown>> =
      event.data && typeof event.data === 'object' ? event.data : {};
    if (
      typeof data.count !== 'number' ||
      !Number.isInteger(data.count) ||
      data.count < 1 ||
      data.count > RANGE_MESSAGES ||
      data.sequence !== sequence ||
      (count !== undefined && data.count !== count)
    )
      throw new Error('invalid range decoder sequence/count');
    count = data.count;
    if (data.kind === 'finish') {
      if (sequence !== count) throw new Error('incomplete range decoder');
      scope.onmessage = null;
      scope.postMessage({ kind: 'finished', sequence });
    } else if (data.kind === 'decode') {
      if (sequence >= count || !(data.buffer instanceof ArrayBuffer)) throw new Error('invalid range decoder input');
      const bytes = new Uint8Array(data.buffer);
      assertOwnedLightBlock(bytes);
      const block = budget.decode(bytes);
      scope.postMessage({ kind: 'decoded', sequence: sequence++, block }, [
        block.tweaks.outputCounts.buffer,
        block.tweaks.compressedPoints.buffer,
        block.truncated_output_hashes.buffer,
        block.spent_ids.buffer,
        ...(block.full_output_keys ? [block.full_output_keys.buffer] : []),
      ]);
    } else throw new Error('invalid range decoder request');
  } catch (error) {
    scope.onmessage = null;
    scope.postMessage({ kind: 'error', error: errorMessage(error) });
  }
};
