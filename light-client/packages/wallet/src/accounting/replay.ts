import type { WalletAccountingState, WalletAccountingResult } from './types.js';
import { reconcileWalletAccounting } from './walletAccounting.js';
import type { WorkCounter } from '@bitcoindata/common';
const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;

/** Retain reservations by exact outpoint, never by fork-dependent tID. */
export function collectReservations(state: WalletAccountingState, budget: WorkCounter): ReadonlyMap<string, string> {
  budget.consume(
    state.spendableUtxos.length +
      state.walletOutputs.length +
      (state.recovery?.reservations.length ?? 0) +
      (state.reorgPending?.reservations.length ?? 0),
  );
  const result = new Map<string, string>([
    ...(state.recovery?.reservations ?? []),
    ...(state.reorgPending?.reservations ?? []),
  ]);
  for (const utxo of state.spendableUtxos)
    if (utxo.reservedByTxid) result.set(outpoint(utxo.txid, utxo.vout), utxo.reservedByTxid);
  for (const output of state.walletOutputs)
    if (output.confirmedOutput && output.reservedByTxid)
      result.set(outpoint(output.confirmedOutput.txid, output.confirmedOutput.vout), output.reservedByTxid);
  return result;
}
export function restoreReservations<S extends WalletAccountingState>(
  state: S,
  reservations: ReadonlyMap<string, string>,
): WalletAccountingResult<S> {
  return reconcileWalletAccounting({
    ...state,
    walletOutputs: state.walletOutputs.map((output) => {
      const creation = output.confirmedOutput;
      const reservation = creation && reservations.get(outpoint(creation.txid, creation.vout));
      return reservation ? { ...output, reservedByTxid: reservation } : output;
    }),
  });
}
export interface AccountingReplayBoundary {
  startHeight: number;
  ancestor: number;
  /** Host supplies hashes from its verified selected header chain. */
  hashAt: (height: number) => string;
}

/** Pure rollback projection. Host resets cursors/ephemeral state and replays atomically. */
export function rewindWalletAccounting(
  state: WalletAccountingState,
  context: AccountingReplayBoundary,
  budget: WorkCounter,
): Pick<WalletAccountingState, 'walletOutputs' | 'transactions' | 'spendableUtxos'> {
  if (
    !Number.isInteger(context.startHeight) ||
    context.startHeight < 0 ||
    !Number.isInteger(context.ancestor) ||
    context.ancestor < 0
  )
    throw new Error('invalid wallet replay boundary');
  budget.consume(state.walletOutputs.length + state.transactions.length + state.spendableUtxos.length);
  const walletOutputs = state.walletOutputs
    .filter((output) => {
      const creation = output.confirmedOutput;
      return (
        creation &&
        creation.creationHeight >= context.startHeight &&
        creation.creationHeight <= context.ancestor &&
        context.hashAt(creation.creationHeight) === creation.creationBlockHash
      );
    })
    .map((output) => ({
      ...output,
      status: 'tracked' as const,
      confirmedSpendingBlock: undefined,
      verifiedThroughHeight: undefined,
      spendSignalHeight: undefined,
      lastSeenSpentIdHeight: undefined,
    }));
  const transactions = state.transactions.flatMap((tx) => {
    // Scanner-only rows are recreated; locally authored raw transactions survive as uncertain pending sends.
    if (tx.source === 'scanner' && !tx.rawTxHex) return [];
    if (tx.demo) return [tx];
    return [
      {
        ...tx,
        source: undefined,
        confirmations: 0,
        blockHeight: undefined,
        blockHash: undefined,
        confirmedConflict: undefined,
        walletInputSat: undefined,
        walletOutputSat: undefined,
        amountIncludesFee: undefined,
      },
    ];
  });
  return {
    walletOutputs,
    transactions,
    spendableUtxos: state.spendableUtxos
      .filter((u) => u.source !== 'scanner')
      .map((u) => (u.source === 'demo' ? u : { ...u, confirmed: false })),
  };
}
