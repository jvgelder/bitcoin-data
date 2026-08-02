import { verifiedWalletCheckpoint } from '../sync/headerVerificationState';
import { appendClientEvent } from './eventState';
import type { LightClientState } from './types';
import type { WalletPersistence } from '../storage/walletPersistence';
import type { Ref, SyncContext, UpdateState } from './operationContext';

export function createStateUpdater({
  stateRef,
  publish,
  restoringRef,
  persistenceReadyRef,
  persistenceRef,
  observedCommitRef,
  mountedRef,
  persistenceFailedRef,
}: Pick<SyncContext, 'stateRef'> & {
  publish: (next: LightClientState) => void;
  restoringRef: Ref<boolean>;
  persistenceReadyRef: Ref<boolean>;
  persistenceRef: Ref<WalletPersistence | undefined>;
  observedCommitRef: Ref<Promise<boolean> | undefined>;
  mountedRef: Ref<boolean>;
  persistenceFailedRef: Ref<boolean>;
}): UpdateState {
  return (updater, persist = true) => {
    // Publish the in-memory commit before the next asynchronous page starts.
    let next = updater(stateRef.current);
    if (!persist && (!mountedRef.current || next === stateRef.current)) return Promise.resolve(false);
    if (persist && next.archiveIdentity) next = { ...next, headerCheckpoint: verifiedWalletCheckpoint(next) };
    publish(next);
    if (!persist || restoringRef.current || !persistenceReadyRef.current) return Promise.resolve(false);
    const scope = next.progressScope;
    const commit = persistenceRef.current!.save(next);
    if (observedCommitRef.current !== commit) {
      observedCommitRef.current = commit;
      void commit.then((saved) => {
        if (!mountedRef.current || (saved && stateRef.current.progressScope !== scope)) return;
        if (!saved && !persistenceFailedRef.current) {
          const warning = appendClientEvent(
            stateRef.current,
            'warning',
            `Wallet changes remain in memory: ${persistenceRef.current!.error ?? 'save failed'}. Sending is blocked until a saved commit succeeds.`,
          );
          publish(warning);
        }
        persistenceFailedRef.current = !saved;
      });
    }
    return commit;
  };
}
