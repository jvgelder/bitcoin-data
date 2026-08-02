// Test transport only. Execute the exact production worker handler in another VM.
import { parentPort, workerData } from 'node:worker_threads';
globalThis.self = globalThis;
globalThis.postMessage = (value, transfer) => parentPort.postMessage(value, transfer);
await import(workerData.entry);
parentPort.on('message', (data) => globalThis.onmessage?.({ data }));
