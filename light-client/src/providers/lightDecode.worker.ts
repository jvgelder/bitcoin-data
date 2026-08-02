import { errorMessage } from '@bitcoindata/common';
import { decodeBudgetedMessages } from 'sp-light-client/codec/decode';
import { restoreDecodeTransfer, type DecodeTransfer } from 'sp-light-client/codec/decode';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<DecodeTransfer>) => void) | null;
  postMessage: (value: unknown, transfer?: Transferable[]) => void;
};
async function decodeBatch(transfer: DecodeTransfer): Promise<void> {
  try {
    const blocks = await decodeBudgetedMessages(restoreDecodeTransfer(transfer));
    scope.postMessage(
      { blocks },
      blocks.flatMap((block) => [
        block.tweaks.outputCounts.buffer,
        block.tweaks.compressedPoints.buffer,
        block.truncated_output_hashes.buffer,
        block.spent_ids.buffer,
        ...(block.full_output_keys ? [block.full_output_keys.buffer] : []),
      ]),
    );
  } catch (error) {
    scope.postMessage({ error: errorMessage(error) });
  }
}
scope.onmessage = (event) => {
  // One batch per disposable worker. No concurrent or reusable worker state.
  scope.onmessage = null;
  void decodeBatch(event.data);
};
