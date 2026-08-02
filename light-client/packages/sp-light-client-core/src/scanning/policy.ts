import type { ScanWorkBudget, WorkCounter } from '@bitcoindata/common';

/** The host supplies resource policies. Consensus and protocol constraints are independent of this interface. */
export interface ScanPolicy {
  readonly maxLabels: number;
  readonly previousTransactions: number;
  readonly previousBytes: number;
  readonly auditParentLookups: number;
  readonly auditParentBytes: number;
  readonly auditTimeoutMs: number;
  readonly mempoolMaxOutputs: number;
  readonly mempoolMaxSpends: number;
  readonly mempoolMaxAgeSeconds: number;
  readonly mempoolScanSeconds: number;
  readonly probeYieldMs: number;
  readonly labelYieldInterval: number;
  createProcessingBudget: () => WorkCounter;
  createScannerBudget: (signal?: AbortSignal, parent?: WorkCounter) => ScanWorkBudget;
  createCounter: (limit: number, message: string) => WorkCounter;
}
