import type { ScanPolicy } from 'sp-light-client-core/scanning';
import type { WorkCounter } from '@bitcoindata/common';
import { CountedBudget } from './workBudget.js';
import {
  MAX_RECEIVE_LABELS,
  RECEIVE_PREVIOUS_TRANSACTIONS,
  RECEIVE_PREVIOUS_BYTES,
  AUDIT_PARENT_LOOKUPS,
  AUDIT_PARENT_BYTES,
  WALLET_BLOCK_TIMEOUT_MS,
  MEMPOOL_MAX_OUTPUTS,
  MEMPOOL_MAX_SPENDS,
  MEMPOOL_MAX_AGE_SECONDS,
  MEMPOOL_SCAN_SECONDS,
  RECEIVE_PROBE_YIELD_MS,
  RECEIVE_LABEL_YIELD_INTERVAL,
  ProcessingBudget,
  ScannerWorkBudget,
} from './limits.js';

/** Default resource policy for the browser wallet and HTTP client. Each call creates fresh counters. */
export const CLIENT_SCAN_POLICY: ScanPolicy = Object.freeze({
  maxLabels: MAX_RECEIVE_LABELS,
  previousTransactions: RECEIVE_PREVIOUS_TRANSACTIONS,
  previousBytes: RECEIVE_PREVIOUS_BYTES,
  auditParentLookups: AUDIT_PARENT_LOOKUPS,
  auditParentBytes: AUDIT_PARENT_BYTES,
  auditTimeoutMs: WALLET_BLOCK_TIMEOUT_MS,
  mempoolMaxOutputs: MEMPOOL_MAX_OUTPUTS,
  mempoolMaxSpends: MEMPOOL_MAX_SPENDS,
  mempoolMaxAgeSeconds: MEMPOOL_MAX_AGE_SECONDS,
  mempoolScanSeconds: MEMPOOL_SCAN_SECONDS,
  probeYieldMs: RECEIVE_PROBE_YIELD_MS,
  labelYieldInterval: RECEIVE_LABEL_YIELD_INTERVAL,
  createProcessingBudget: () => new ProcessingBudget(),
  createScannerBudget: (signal?: AbortSignal, parent?: WorkCounter) => new ScannerWorkBudget(signal, parent),
  createCounter: (limit: number, message: string) => new CountedBudget(limit, { message }),
});
