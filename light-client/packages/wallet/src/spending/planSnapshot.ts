import type { UnsignedPsbtPlan } from './psbt.js';
import type { WalletSpendableUtxo } from '../accounting/types.js';

/** Own public intent across async callbacks; never clone a host's private fields. */
export function snapshotSigningPlan(plan: UnsignedPsbtPlan, coins = plan.selectedUtxos): UnsignedPsbtPlan {
  const selectedUtxos: WalletSpendableUtxo[] = coins.map((c) => ({
    id: c.id,
    txid: c.txid,
    vout: c.vout,
    valueSat: c.valueSat,
    scriptPubKey: c.scriptPubKey,
    confirmed: c.confirmed,
    labelId: c.labelId,
    address: c.address,
    source: c.source,
    reservedByTxid: c.reservedByTxid,
    tid: c.tid,
    creationHeight: c.creationHeight,
    creationBlockHash: c.creationBlockHash,
    coinbase: c.coinbase,
    confirmations: c.confirmations,
    silentPayment: c.silentPayment && { ...c.silentPayment },
  }));
  return {
    network: plan.network,
    psbtBase64: plan.psbtBase64,
    selectedUtxos,
    expectedOutputs: plan.expectedOutputs.map((o) => ({ ...o })),
    feeSat: plan.feeSat,
    psbtVersion: plan.psbtVersion,
    containsSilentPaymentOutputs: plan.containsSilentPaymentOutputs,
    changeSat: plan.changeSat,
    replacement: plan.replacement && { ...plan.replacement },
  };
}
