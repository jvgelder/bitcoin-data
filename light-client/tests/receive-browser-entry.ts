import { runReceiveVectors } from './bip352-vectors.browser-entry';
import {
  runMainnetSizedReceiveBenchmark,
  runNativeReceiveVectors,
  runReceiveWorkerBenchmark,
} from './receive-workers.browser-entry';

// Both the Vite development server and the production fixture bundle execute
// the same real worker entry point and the pinned browser WASM dependency.
Object.assign(globalThis, {
  runReceiveVectors,
  runNativeReceiveVectors,
  runReceiveWorkerBenchmark,
  runMainnetSizedReceiveBenchmark,
});
