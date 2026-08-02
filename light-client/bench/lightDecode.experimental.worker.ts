// Benchmark-only pooling candidate. Production workers accept exactly one batch.
import { decodeBudgetedMessages } from 'sp-light-client/codec';
import { restoreDecodeTransfer, type DecodeTransfer } from 'sp-light-client/codec';
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<DecodeTransfer>) => void;
  postMessage: (value: unknown) => void;
};
let busy = false;
async function decodeBatch(transfer: DecodeTransfer): Promise<void> {
  try {
    scope.postMessage({ blocks: await decodeBudgetedMessages(restoreDecodeTransfer(transfer)) });
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
  }
}
scope.onmessage = (event) => {
  if (busy) {
    scope.postMessage({ error: 'Benchmark worker is single-flight' });
    return;
  }
  busy = true;
  void decodeBatch(event.data);
};
