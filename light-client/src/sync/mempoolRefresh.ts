import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { assertNotAborted, errorMessage, isAbortError } from '@bitcoindata/common';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { LightBlockClientError, ProviderSelectionError } from 'sp-light-client/client';
import type { LightClientState } from '../wallet/types';
import { walletLabelIdToBip352Label } from 'sp-light-client-core/crypto';
import { appendClientEvent } from '../wallet/eventState';
import { prepareMempoolRefresh } from './pendingMempool';
import { samePendingInputs } from './pendingWallet';
import { type Ref, type RunWithAbort, type SyncContext } from '../wallet/operationContext';

export function canRefreshMempool(
  state: Pick<
    LightClientState,
    'archiveIdentity' | 'walletKey' | 'demo' | 'reorgPending' | 'tip' | 'local' | 'headerCheckpoint'
  >,
): boolean {
  return (
    !!state.archiveIdentity &&
    !!state.walletKey &&
    !state.demo.enabled &&
    !state.reorgPending &&
    state.tip != null &&
    state.local.lastHeight === state.tip.height &&
    state.local.lastBlockHash === state.tip.block_hash &&
    state.headerCheckpoint?.hash === state.tip.block_hash
  );
}

export function mempoolNotice(error: unknown): NonNullable<LightClientState['mempoolNotice']> {
  const failures = error instanceof ProviderSelectionError ? error.failures : [{ phase: 'request', error }];
  const onlyStatus = (status: number) =>
    failures.length > 0 &&
    failures.every(
      (failure) =>
        failure.phase === 'request' &&
        failure.error instanceof LightBlockClientError &&
        failure.error.status === status,
    );
  if (onlyStatus(404))
    return { kind: 'unsupported', message: 'Pending transactions are not supported by the configured light servers.' };
  if (onlyStatus(503)) return { kind: 'unavailable', message: 'Pending transaction template temporarily unavailable.' };
  return { kind: 'error', message: `Pending transaction refresh failed: ${errorMessage(error)}` };
}

export async function refreshMempool({
  stateRef,
  abortRef,
  runWithAbort,
  withLightServerFallback,
  updateState,
}: Pick<SyncContext, 'stateRef' | 'withLightServerFallback' | 'updateState'> & {
  abortRef: Ref<AbortController | null>;
  runWithAbort: RunWithAbort;
}) {
  if (abortRef.current || ['syncing', 'connecting'].includes(stateRef.current.status)) return;
  const before = stateRef.current;
  if (!canRefreshMempool(before)) return;
  try {
    await runWithAbort(async (signal) => {
      const initial = stateRef.current;
      if (!initial.archiveIdentity || !initial.walletKey || initial.demo.enabled || initial.reorgPending)
        throw new Error('Connect a real wallet before refreshing pending transactions');
      const scanner = await ReceiveScanner.create(
        initial.walletKey,
        CLIENT_SCAN_POLICY,
        initial.labels.filter((label) => label.id > 1).map((label) => walletLabelIdToBip352Label(label.id)),
        signal,
      );
      const prepared = await withLightServerFallback(
        (api, provider) => prepareMempoolRefresh(initial, `${provider.id}:${provider.url}`, scanner, api, signal),
        signal,
      );
      assertNotAborted(signal);
      if (!samePendingInputs(stateRef.current, initial))
        throw new Error('Wallet changed during mempool refresh; retry');
      void updateState((latest) => ({
        ...latest,
        mempoolLifecycle: prepared.mempoolLifecycle,
        unconfirmedMempool: prepared.unconfirmedMempool,
        mempoolTemplate: prepared.mempoolTemplate,
        mempoolSource: prepared.mempoolSource,
        mempoolNotice: undefined,
      }));
    });
  } catch (error) {
    if (isAbortError(error) || !samePendingInputs(stateRef.current, before)) return;
    const notice = mempoolNotice(error);
    void updateState(
      (latest) =>
        latest.mempoolNotice?.message === notice.message
          ? latest
          : { ...appendClientEvent(latest, 'warning', notice.message), mempoolNotice: notice },
      false,
    );
  }
}
