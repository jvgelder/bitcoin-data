import { assertNotAborted, errorMessage, isAbortError } from '@bitcoindata/common';
import { prepareServerHeaderView } from './providerHeaderView';
import { verifyRecoveryBoundary } from './recoveryPlan';
import { markReorgPending, sameReplayInputs } from './reorg';
import { progressScope } from '../storage/persistence';
import { needsHeaderReplay, verificationAnchor } from './headerVerificationState';
import { type WalletPersistence, restoreWalletSnapshot, verifyRestoredHeaders } from '../storage/walletPersistence';
import {
  connectSucceeded,
  failConnectionOrSync,
  resetLocalSync as resetLocalSyncState,
  startConnecting,
} from './syncState';
import { enabledProviders, selectProvider as selectProviderState } from '../settings/providerState';
import type { Ref, RunWithAbort, SyncContext } from '../wallet/operationContext';

export function createConnect({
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
}: Pick<SyncContext, 'stateRef' | 'headersRef' | 'updateState' | 'withLightServerFallback'> & {
  persistenceRef: Ref<WalletPersistence | undefined>;
  restoringRef: Ref<boolean>;
  persistenceReadyRef: Ref<boolean>;
  seenTxIdsRef: Ref<Set<string> | null>;
  seenPendingRef: Ref<Set<string> | null>;
  runWithAbort: RunWithAbort;
}) {
  const connect = async () => {
    persistenceReadyRef.current = false;
    restoringRef.current = true;
    void updateState(startConnecting);
    try {
      await runWithAbort(async (signal) => {
        const initial = stateRef.current;
        const selected = await withLightServerFallback(
          async (api, provider, context) => {
            const scope = progressScope(context.archive, initial.walletKey);
            const snapshot = await persistenceRef.current!.load(scope);
            assertNotAborted(signal);
            const restored = snapshot?.local;
            const excluded = initial.providers.lightServers.filter((p) => p.enabled).map((p) => p.url);
            const heights = [
              snapshot?.local.lastHeight,
              snapshot?.headerCheckpoint?.height,
              snapshot?.recovery?.birthday?.height ?? initial.recovery?.birthday?.height,
            ];
            const providers = enabledProviders(
              initial.providers.blockProviders,
              initial.providers.activeBlockProviderId,
            );
            if (providers.length === 0) throw new Error('Enable an independent Bitcoin provider');
            const matched = providers[0];
            const verifiedHeaders = await prepareServerHeaderView(
              context.archive,
              context.tip,
              api,
              providers,
              excluded,
              heights,
              signal,
              verificationAnchor({
                network: context.archive.network,
                trustedAnchor: snapshot ? snapshot.trustedAnchor : initial.trustedAnchor,
                appSettings: initial.appSettings,
              }),
            );
            const checkpointChanged = snapshot
              ? verifyRestoredHeaders(verifiedHeaders, context.archive, {
                  local: snapshot.local,
                  headerCheckpoint: undefined,
                })
              : false;
            verifyRecoveryBoundary(
              {
                ...initial,
                archiveIdentity: context.archive,
                trustedAnchor: snapshot ? snapshot.trustedAnchor : initial.trustedAnchor,
                recovery: snapshot?.recovery ?? initial.recovery,
              },
              verifiedHeaders,
            );
            return {
              ...context,
              provider,
              restored,
              snapshot,
              verifiedHeaders,
              checkpointChanged,
              blockProvider: matched,
            };
          },
          signal,
          { checkpoint: {} },
        );
        assertNotAborted(signal);
        if (!sameReplayInputs(stateRef.current, initial)) throw new Error('wallet changed during restore; retry');
        headersRef.current = selected.verifiedHeaders;
        if (selected.snapshot) {
          // Restored history was already known; never notify about it.
          const restored = selected.snapshot.transactions.map((tx) => tx.txid);
          const confirmed = selected.snapshot.transactions
            .filter((tx) => tx.blockHeight != null && (tx.confirmations ?? 0) >= (initial.minimumConfirmations ?? 1))
            .map((tx) => tx.txid);
          seenTxIdsRef.current = new Set([...(seenTxIdsRef.current ?? []), ...confirmed]);
          seenPendingRef.current = new Set([...(seenPendingRef.current ?? []), ...restored]);
        }
        restoringRef.current = false;
        persistenceReadyRef.current = true;
        void updateState((current) => {
          if (!sameReplayInputs(current, initial)) return current;
          let restoredState = selected.snapshot
            ? restoreWalletSnapshot(current, selected.archive, selected.snapshot)
            : current.progressScope
              ? resetLocalSyncState(current)
              : current;
          if (!verificationAnchor(restoredState))
            restoredState = { ...restoredState, headerVerification: undefined, headerCheckpoint: undefined };
          if (selected.checkpointChanged || needsHeaderReplay(restoredState))
            restoredState = markReorgPending(restoredState, 0, selected.tip);
          return {
            ...connectSucceeded(
              selectProviderState(
                selectProviderState(restoredState, 'lightServers', selected.provider.id),
                'blockProviders',
                selected.blockProvider.id,
              ),
              selected.health,
              selected.manifest,
              selected.tip,
              selected.archive,
              selected.restored,
            ),
            providerWarnings: selected.verifiedHeaders.warnings,
          };
        });
      });
    } catch (error) {
      restoringRef.current = false;
      if (isAbortError(error)) return;
      void updateState((current) => failConnectionOrSync(current, errorMessage(error)));
    } finally {
      restoringRef.current = false;
    }
  };

  return connect;
}
