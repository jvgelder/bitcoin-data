import { assertNotAborted, type WorkCounter } from '@bitcoindata/common';
import type { ScanPolicy } from 'sp-light-client-core/scanning';

// A test-owned counter, independent of production client limits and scheduling.
export class TestCounter implements WorkCounter {
  consumed = 0;

  constructor(
    private readonly limit = Number.MAX_SAFE_INTEGER,
    private readonly message = 'page work budget',
  ) {}

  consume(count: number): void {
    if (count > this.limit - this.consumed) throw new Error(this.message);
    this.consumed += count;
  }
}

export const TEST_SCAN_POLICY: ScanPolicy = {
  maxLabels: 256,
  previousTransactions: 256,
  previousBytes: 32 * 1024 * 1024,
  auditParentLookups: 256,
  auditParentBytes: 32 * 1024 * 1024,
  auditTimeoutMs: 60_000,
  mempoolMaxOutputs: 10_000,
  mempoolMaxSpends: 10_000,
  mempoolMaxAgeSeconds: 120,
  mempoolScanSeconds: 60,
  probeYieldMs: 8,
  labelYieldInterval: 16,
  createProcessingBudget: () => new TestCounter(),
  createCounter: (limit, message) => new TestCounter(limit, message),
  createScannerBudget(signal, parent) {
    let consumed = 0;
    const consume = (count: number) => {
      assertNotAborted(signal);
      parent?.consume(count);
      consumed += count;
    };
    return {
      get consumed() {
        return consumed;
      },
      consume,
      step(count = 1) {
        consume(count);
        return Promise.resolve();
      },
    };
  },
};
