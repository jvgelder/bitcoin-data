import { deriveOpenUtxoBalance, reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import type { LightClientState } from './types';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import { addEvent } from './eventState';

export function addWalletTransaction(state: LightClientState, transaction: WalletTransaction): LightClientState {
  const transactions = [transaction, ...state.transactions.filter((tx) => tx.id !== transaction.id)];
  return {
    ...state,
    transactions,
    wallet: { ...state.wallet, balanceSat: deriveOpenUtxoBalance(state.spendableUtxos) },
    events: addEvent(state.events, 'success', `Recorded transaction ${transaction.txid}`),
  };
}

export function setSpendableUtxos(state: LightClientState, spendableUtxos: WalletSpendableUtxo[]): LightClientState {
  const supplied = new Map(spendableUtxos.map((utxo) => [`${utxo.txid}:${utxo.vout}`, utxo]));
  return reconcileWalletAccounting<LightClientState>({
    ...state,
    walletOutputs: state.walletOutputs.map((output) => {
      if (!output.confirmedOutput || !output.silentPayment) return output;
      const reservation = supplied.get(`${output.confirmedOutput.txid}:${output.confirmedOutput.vout}`);
      return reservation ? { ...output, reservedByTxid: reservation.reservedByTxid } : output;
    }),
    spendableUtxos,
    wallet: { ...state.wallet, balanceSat: deriveOpenUtxoBalance(spendableUtxos) },
  });
}

/** Fresh template hints may defer selection but never change confirmed accounting or reservations. */
export function currentPendingSpentIds(
  state: Pick<LightClientState, 'mempoolTemplate' | 'reorgPending' | 'tip' | 'headerCheckpoint'>,
  now: number,
): Set<number> {
  const snapshot = state.mempoolTemplate;
  return new Set(
    snapshot &&
    !state.reorgPending &&
    snapshot.expiresAt > now &&
    snapshot.rpcTipHash === state.tip?.block_hash &&
    snapshot.rpcTipHash === state.headerCheckpoint?.hash
      ? snapshot.pendingSpentIds
      : [],
  );
}
