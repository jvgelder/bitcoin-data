import type { ReceiveScanner, ReceiveBatchBackend, ReceiveKeys } from 'sp-light-client-core/scanning';
import { hexToBytes } from '@bitcoindata/common';
import { NativeScanner, type ScanModule } from '@bitcoindata/bip352-wasm';

export async function createNativeBackend(scanner: ReceiveScanner, keys: ReceiveKeys): Promise<ReceiveBatchBackend> {
  // Public assets are built explicitly with make install-wasm. Same-origin only.
  const url = new URL(`${import.meta.env.BASE_URL}native-bip352/scanner.mjs`, globalThis.location.origin);
  if (url.origin !== globalThis.location.origin) throw new Error('native scanner must be same-origin');
  let module: { default: () => Promise<ScanModule> };
  try {
    module = (await import(/* @vite-ignore */ url.href)) as { default: () => Promise<ScanModule> };
  } catch (cause) {
    throw new Error(
      `Cannot load native scanner module at ${url.href}; build the WASM assets with podman compose run --rm wasm`,
      { cause },
    );
  }
  let wasm: ScanModule;
  try {
    wasm = await module.default();
  } catch (cause) {
    throw new Error('Cannot initialize native scanner WASM; verify scanner.wasm is served alongside scanner.mjs', {
      cause,
    });
  }
  const scanKey = hexToBytes(keys.privateScanKey);
  try {
    // Bound the number of candidate points even for wallets with many labels.
    const capacity = Math.max(1, Math.min(128, Math.floor(4096 / scanner.labelCount)));
    return scanner.createBatchBackend((labels) => new NativeScanner(wasm, scanKey, labels, capacity));
  } finally {
    scanKey.fill(0);
  }
}
