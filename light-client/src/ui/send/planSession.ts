import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import type { LightClientState } from '../../wallet/types';

export interface SignedPlanTransaction {
  rawTxHex: string;
  txid: string;
}

/** A durable signed intent can survive reservation-only state changes, but never
 * a new wallet/chain scope or a change to the user's payment inputs. */
export function hasRetainedIntent(
  state: Pick<LightClientState, 'reorgPending' | 'transactions' | 'spendableUtxos'>,
  plan: Pick<UnsignedPsbtPlan, 'selectedUtxos' | 'replacement'>,
  signed: SignedPlanTransaction,
): boolean {
  return (
    !state.reorgPending &&
    state.transactions.some(
      (tx) =>
        tx.txid === signed.txid &&
        tx.rawTxHex === signed.rawTxHex &&
        (!plan.replacement || tx.replacesTxid === plan.replacement.originalTxid),
    ) &&
    plan.selectedUtxos.every((coin) =>
      state.spendableUtxos.some(
        (u) =>
          u.txid === coin.txid &&
          u.vout === coin.vout &&
          u.reservedByTxid === signed.txid &&
          u.creationBlockHash === coin.creationBlockHash,
      ),
    )
  );
}
