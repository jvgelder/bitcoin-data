import { CLIENT_REORG_DEPTH, ProcessingBudget } from 'sp-light-client/resources';
import { restoreWalletHeaders } from './headerVerificationState';

import { collectReservations, restoreReservations } from '@silent-payments/wallet/accounting';
import type { LightClientState, LocalSyncState } from '../wallet/types';

/** Only cursor statistics and tID anchor need extra storage. Exact owned creation
 * and spending records already contain the data needed to reverse a branch. */
export interface WalletUndo {
  head: NonNullable<LightClientState['walletAccountingHead']>;
  local: Omit<LocalSyncState, 'recentBlocks'>;
}

export function rememberWalletBoundary(state: LightClientState): WalletUndo[] {
  const head = state.walletAccountingHead;
  if (!head || state.local.lastHeight !== head.height || state.local.lastBlockHash !== head.hash) return [];
  const local = {
    lastHeight: state.local.lastHeight,
    lastBlockHash: state.local.lastBlockHash,
    totalBlocks: state.local.totalBlocks,
    totalCandidateOutputs: state.local.totalCandidateOutputs,
    totalTweaks: state.local.totalTweaks,
    totalSpentIds: state.local.totalSpentIds,
    totalPayloadBytes: state.local.totalPayloadBytes,
  };
  return [...(state.walletUndo ?? []), { head: { ...head }, local }].slice(-CLIENT_REORG_DEPTH);
}

/** Undo wallet observations using their exact creation/spend heights. No scan
 * key or creation-block fetch is needed for an older output whose spend was orphaned. */
export function rollbackWalletTail(
  state: LightClientState,
  ancestor: number,
  hash: string,
): LightClientState | undefined {
  const boundary = state.walletUndo?.find((entry) => entry.head.height === ancestor && entry.head.hash === hash);
  if (!boundary) return undefined;
  const chain = restoreWalletHeaders(state);
  if (chain && (ancestor < chain.startHeight || ancestor >= chain.height || chain.hashAt(ancestor) !== hash))
    return undefined;
  const reservations = collectReservations(state, new ProcessingBudget());
  const walletOutputs = state.walletOutputs.flatMap((output) => {
    const creation = output.confirmedOutput;
    if ((creation && creation.creationHeight > ancestor) || (!creation && output.uid >= boundary.head.nextTid))
      return [];
    const spend = output.confirmedSpendingBlock;
    const confirmedSpendingBlock = spend && spend.height <= ancestor ? spend : undefined;
    const spendSignalHeight =
      output.spendSignalHeight != null && output.spendSignalHeight <= ancestor ? output.spendSignalHeight : undefined;
    const lastSeenSpentIdHeight =
      output.lastSeenSpentIdHeight != null && output.lastSeenSpentIdHeight <= ancestor
        ? output.lastSeenSpentIdHeight
        : spendSignalHeight;
    return [
      {
        ...output,
        confirmedSpendingBlock,
        spendSignalHeight,
        lastSeenSpentIdHeight,
        status: confirmedSpendingBlock
          ? ('confirmed-spent' as const)
          : spendSignalHeight != null
            ? ('spend-signal' as const)
            : ('tracked' as const),
        verifiedThroughHeight:
          output.verifiedThroughHeight == null ? undefined : Math.min(output.verifiedThroughHeight, ancestor),
      },
    ];
  });
  const transactions = state.transactions.flatMap((tx) => {
    if (tx.demo) return [tx];
    if (tx.blockHeight != null && tx.blockHeight > ancestor) {
      if (!tx.rawTxHex) return [];
      return [
        {
          ...tx,
          blockHeight: undefined,
          blockHash: undefined,
          source: undefined,
          confirmations: 0,
          confirmedConflict: undefined,
          walletInputSat: undefined,
          walletOutputSat: undefined,
          amountIncludesFee: undefined,
        },
      ];
    }
    if (tx.confirmedConflict && tx.confirmedConflict.height > ancestor)
      return [{ ...tx, source: undefined, confirmedConflict: undefined, confirmations: 0 }];
    return [tx];
  });
  return restoreReservations(
    {
      ...state,
      walletOutputs,
      transactions,
      walletAccountingHead: boundary.head,
      local: { ...boundary.local, recentBlocks: state.local.recentBlocks.filter((block) => block.height <= ancestor) },
      wallet: { ...state.wallet, lastOnlineHeight: ancestor, lastOnlineAt: undefined },
      headerVerification: chain?.forkAt(ancestor).snapshot(),
      walletUndo: state.walletUndo?.filter((entry) => entry.head.height < ancestor),
      reorgPending: undefined,
      mempoolTemplate: undefined,
      unconfirmedMempool: undefined,
      mempoolLifecycle: undefined,
    },
    reservations,
  );
}
