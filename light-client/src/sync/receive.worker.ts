import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { createNativeBackend } from './nativeBip352';
import type { ReceiveScanner, ReceiveBatchBackend } from 'sp-light-client-core/scanning';
import type { ReceiveWorkerRequest, ReceiveWorkerResponse } from './receiveWorkerProtocol';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ReceiveWorkerRequest>) => void) | null;
  postMessage: (message: ReceiveWorkerResponse) => void;
};
let scanner: ReceiveScanner | undefined;
let receive: typeof import('sp-light-client-core/scanning') | undefined;
let initializing = false;
let batchBackend: ReceiveBatchBackend | undefined;

async function handle(data: ReceiveWorkerRequest): Promise<void> {
  let phase = 'probe';
  try {
    if (data.kind === 'init') {
      phase = 'initialize';
      if (initializing || scanner) throw new Error('receive worker already initialized');
      initializing = true;
      try {
        // Install the message handler before loading the WASM dependency graph.
        // A rejected module import must reach the pool, not just the console.
        phase = 'load scanner module';
        receive = await import('sp-light-client-core/scanning');
        phase = 'initialize scanner';
        scanner = new receive.ReceiveScanner(data.keys, CLIENT_SCAN_POLICY, data.labels);
        if (data.backend === 'native') {
          phase = 'initialize native scanner';
          batchBackend = await createNativeBackend(scanner, data.keys);
        }
        scope.postMessage({ kind: 'ready' });
      } finally {
        initializing = false;
      }
      return;
    }
    if (!scanner || !receive) throw new Error('receive worker not initialized');
    const profile = receive.emptyReceiveProbeProfile();
    const plan = await scanner.probe(data.block, undefined, undefined, { profile, yieldToHost: false, batchBackend });
    scope.postMessage({ kind: 'result', id: data.id, plan, profile });
  } catch (error) {
    try {
      batchBackend?.destroy();
    } catch {
      // A trapped WASM instance may no longer be callable. The pool terminates it.
    }
    batchBackend = undefined;
    // Do not echo request data or secrets in diagnostics.
    const message = error instanceof Error ? error.message : 'unknown error';
    scope.postMessage({ kind: 'error', message: `receive worker ${phase}: ${message}` });
  }
}

scope.onmessage = ({ data }) => {
  void handle(data);
};
