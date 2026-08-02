import type { WalletPersistence } from '../storage/walletPersistence';
import type { Ref, RunWithAbort, SyncContext, AuditCoverageState } from '../wallet/operationContext';
import { refreshMempool as refreshMempoolOperation } from './mempoolRefresh';
import { createAuditCoverage } from './auditCoverage';
import { createLightServerFallback } from './lightServerFallback';
import { createConnect } from './connectWallet';
import { createConfirmedSync } from './confirmedSync';

export type SyncOperationsContext = Omit<SyncContext, 'withLightServerFallback'> & {
  abortRef: Ref<AbortController | null>;
  persistenceRef: Ref<WalletPersistence | undefined>;
  restoringRef: Ref<boolean>;
  persistenceReadyRef: Ref<boolean>;
  seenTxIdsRef: Ref<Set<string> | null>;
  seenPendingRef: Ref<Set<string> | null>;
  auditCoverageRef: Ref<AuditCoverageState | undefined>;
  runWithAbort: RunWithAbort;
};

export function createSyncOperations({
  stateRef,
  receiveWorkers,
  abortRef,
  headersRef,
  persistenceRef,
  restoringRef,
  persistenceReadyRef,
  seenTxIdsRef,
  seenPendingRef,
  auditCoverageRef,
  updateState,
  runWithAbort,
}: SyncOperationsContext) {
  const withLightServerFallback = createLightServerFallback({ stateRef, updateState });
  const connect = createConnect({
    stateRef,
    headersRef,
    updateState,
    withLightServerFallback,
    persistenceRef,
    restoringRef,
    persistenceReadyRef,
    seenTxIdsRef,
    seenPendingRef,
    runWithAbort,
  });
  const { syncRange, syncToTip } = createConfirmedSync(
    { stateRef, headersRef, updateState, withLightServerFallback, receiveWorkers },
    runWithAbort,
    connect,
  );
  const refreshMempool = () =>
    refreshMempoolOperation({ stateRef, updateState, withLightServerFallback, abortRef, runWithAbort });
  const auditCoverage = createAuditCoverage({
    stateRef,
    headersRef,
    updateState,
    withLightServerFallback,
    abortRef,
    auditCoverageRef,
    runWithAbort,
  });
  return { connect, syncRange, syncToTip, auditCoverage, refreshMempool };
}
