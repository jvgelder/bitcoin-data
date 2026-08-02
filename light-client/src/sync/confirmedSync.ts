import { errorMessage, isAbortError } from '@bitcoindata/common';
import { progressScope } from '../storage/persistence';
import { failConnectionOrSync, startSync } from './syncState';
import type { RunWithAbort, SyncContext } from '../wallet/operationContext';
import { runPinnedSync } from './pinnedSync';
import { retrySyncSnapshot } from './syncRetry';
import { appendClientEvent } from '../wallet/eventState';

export function createConfirmedSync(
  syncContext: SyncContext,
  runWithAbort: RunWithAbort,
  connect: () => Promise<void>,
) {
  const { stateRef, updateState } = syncContext;
  const runConfirmedSync = async (start: number, end?: number) => {
    await runWithAbort(async (signal) => {
      const initial = stateRef.current;
      const progressStart =
        end === undefined
          ? Math.min(start, Math.max(initial.settings.startHeight, initial.archiveIdentity?.startHeight ?? 0))
          : start;
      void updateState(
        (current) => ({
          ...current,
          syncProgress: {
            startHeight: progressStart,
            appliedHeight: end === undefined ? current.local.lastHeight : undefined,
          },
        }),
        false,
      );
      await retrySyncSnapshot(
        start,
        signal,
        (next) => runPinnedSync(syncContext, next, end, signal, start),
        () => {
          const current = stateRef.current;
          if (current.connectionRevision !== initial.connectionRevision) throw new Error('sync context changed');
          return current.local === initial.local ? undefined : current.local.lastHeight;
        },
        () => {
          void updateState((current) =>
            appendClientEvent(current, 'info', 'Archive tip changed; refreshing snapshot and resuming sync'),
          );
        },
      );
    });
  };

  const syncRange = async (start: number, count: number) => {
    if (['syncing', 'connecting'].includes(stateRef.current.status)) return;
    void updateState(startSync);
    try {
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        !Number.isSafeInteger(start + count - 1)
      )
        throw new Error('invalid sync range');
      await runConfirmedSync(start, start + count - 1);
    } catch (error) {
      if (isAbortError(error)) return;
      void updateState((current) => failConnectionOrSync(current, errorMessage(error)));
    }
  };

  const syncToTip = async () => {
    if (['syncing', 'connecting'].includes(stateRef.current.status)) return;
    const initial = stateRef.current;
    if (
      !initial.archiveIdentity ||
      initial.progressScope !== progressScope(initial.archiveIdentity, initial.walletKey)
    ) {
      await connect();
      if (stateRef.current.status !== 'idle' || !stateRef.current.archiveIdentity) return;
    }
    void updateState(startSync);
    try {
      const current = stateRef.current;
      const start = (current.local.lastHeight ?? current.settings.startHeight - 1) + 1;
      await runConfirmedSync(start);
    } catch (error) {
      if (isAbortError(error)) return;
      void updateState((current) => failConnectionOrSync(current, errorMessage(error)));
    }
  };

  return { syncRange, syncToTip };
}
