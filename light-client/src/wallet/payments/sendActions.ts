import { broadcastTransactionWithFallback } from '../../providers/blockProviderApi';
import { enabledProviders } from '../../settings/providerState';
import { shortHash } from '../../utils/format';
import {
  createRbfPlan,
  extractSignedRbf,
  reserveRbfSend,
  restoreRbfPlan,
  signRbfLocally,
  verifyRbfTransaction,
} from './rbf';
import {
  acceptCompletedBip375,
  bip375Transaction,
  broadcastCommittedTransaction,
  createUnsignedPsbtPlan,
  verifySignedPsbtOutputs,
  type CreatePsbtArgs,
  type UnsignedPsbtPlan,
} from '@silent-payments/wallet/spending';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import { commitWalletIntent } from '../sendAdapter';
import { reserveSignedSend, signPsbtLocallyOrThrow, verifyLocalSignedTransaction } from './localSigning';
import { createWalletBip375Plan, prepareBip375Locally } from './bip375Wallet';
import { currentPendingSpentIds } from '../walletAccountingState';
import type { PendingPaymentRequest } from '../types';
import type { LightClientState } from '../types';
import type { Ref, UpdateState } from '../operationContext';

export function createSendActions(stateRef: Ref<LightClientState>, updateState: UpdateState, stopSync: () => void) {
  function reserve(reserveIntent: typeof reserveSignedSend, plan: UnsignedPsbtPlan, transaction: WalletTransaction) {
    stopSync();
    return commitWalletIntent(
      () => stateRef.current,
      updateState,
      (current) => reserveIntent(current, plan, transaction),
    );
  }
  function broadcast(plan: UnsignedPsbtPlan, record: WalletTransaction, replacement: boolean) {
    const current = stateRef.current;
    if (current.demo.enabled || current.reorgPending || !current.archiveIdentity || !current.tip || !record.rawTxHex)
      throw new Error('Connect and finish recovery before broadcasting');
    const providers = enabledProviders(current.providers.blockProviders, current.providers.activeBlockProviderId);
    const chain = { network: current.network, anchor: current.tip };
    return broadcastCommittedTransaction(record.rawTxHex, {
      commit: (txid, raw) => {
        if (txid !== record.txid || raw !== record.rawTxHex) throw new Error('Signed intent identity changed');
        return reserve(replacement ? reserveRbfSend : reserveSignedSend, plan, record);
      },
      broadcast: (raw, signal) => broadcastTransactionWithFallback(providers, raw, chain, signal),
    });
  }
  return {
    prepareSend: (args: CreatePsbtArgs<PendingPaymentRequest>) => {
      const current = stateRef.current;
      if (args.networkName !== current.network) throw new Error('Wallet network changed; rebuild the payment');
      const pending = currentPendingSpentIds(current, Date.now() / 1000);
      const available = { ...args, utxos: args.utxos.filter((coin) => coin.tid == null || !pending.has(coin.tid)) };
      return current.demo.enabled ? createUnsignedPsbtPlan(available) : createWalletBip375Plan(available, current);
    },
    signSend: async (plan: UnsignedPsbtPlan, signal: AbortSignal) => {
      const before = stateRef.current;
      const complete = plan.psbtVersion === 2 ? await prepareBip375Locally(plan, before, signal) : plan;
      signal.throwIfAborted();
      const rawTxHex = await signPsbtLocallyOrThrow(complete, before, signal);
      signal.throwIfAborted();
      const current = stateRef.current;
      if (current.walletKey !== before.walletKey || current.spendableUtxos !== before.spendableUtxos)
        throw new Error('Wallet changed during signing; rebuild the payment');
      const tx = verifyLocalSignedTransaction(rawTxHex, complete, current);
      return { plan: complete, signed: { rawTxHex, txid: tx.getId() } };
    },
    importSignedSend: (text: string, plan: UnsignedPsbtPlan) => {
      const current = stateRef.current;
      if (plan.psbtVersion === 2) {
        const complete = acceptCompletedBip375(text, plan);
        const tx = bip375Transaction(complete, true);
        verifyLocalSignedTransaction(tx.toHex(), complete, current);
        return { plan: complete, signed: { rawTxHex: tx.toHex(), txid: tx.getId() } };
      }
      const signed = verifySignedPsbtOutputs(
        text,
        { expectedOutputs: plan.expectedOutputs, selectedUtxos: plan.selectedUtxos },
        current.network,
      );
      verifyLocalSignedTransaction(signed.rawTxHex, plan, current);
      return { plan, signed: { rawTxHex: signed.rawTxHex, txid: signed.txid } };
    },
    prepareReplacement: (txid: string, extraFeeSat: number, relayRate: number) =>
      createRbfPlan(stateRef.current, txid, extraFeeSat, relayRate),
    signReplacement: async (plan: UnsignedPsbtPlan, signal: AbortSignal) => {
      const before = stateRef.current;
      const rawTxHex = await signRbfLocally(plan, before, signal);
      signal.throwIfAborted();
      const current = stateRef.current;
      if (current.walletKey !== before.walletKey || current.network !== before.network)
        throw new Error('Wallet changed during signing');
      const tx = verifyRbfTransaction(rawTxHex, plan, current);
      return { rawTxHex, txid: tx.getId() };
    },
    importSignedReplacement: (text: string, plan: UnsignedPsbtPlan) => extractSignedRbf(text, plan, stateRef.current),
    restoreReplacement: (txid: string) => restoreRbfPlan(stateRef.current, txid),
    broadcastSignedTransaction: (plan: UnsignedPsbtPlan, record: WalletTransaction) => broadcast(plan, record, false),
    broadcastSignedReplacement: (plan: UnsignedPsbtPlan, signed: { rawTxHex: string; txid: string }) => {
      const current = stateRef.current;
      const retry = current.transactions.some((tx) => tx.txid === signed.txid && tx.rawTxHex === signed.rawTxHex);
      verifyRbfTransaction(signed.rawTxHex, plan, current, retry ? signed.txid : undefined);
      const original = current.transactions.find((t) => t.txid === plan.replacement?.originalTxid);
      if (!original || !plan.replacement) throw new Error('Missing replacement original');
      const record: WalletTransaction = {
        ...original,
        id: signed.txid,
        txid: signed.txid,
        feeSat: plan.feeSat,
        rawTxHex: signed.rawTxHex,
        dateTime: new Date().toISOString(),
        confirmations: 0,
        source: undefined,
        blockHeight: undefined,
        blockHash: undefined,
        replacesTxid: original.txid,
        replacementAttemptTxid: undefined,
        rbfIncrementalRelayFeeSatVb: plan.replacement.incrementalRelayFeeSatVb,
        note: `Replacement intent for ${shortHash(original.txid)}. ${original.note ?? ''}`.trim(),
      };
      return broadcast(plan, record, true);
    },
    reserveSignedReplacement: async (plan: UnsignedPsbtPlan, transaction: WalletTransaction) =>
      reserve(reserveRbfSend, plan, transaction),
    reserveSignedTransaction: async (plan: UnsignedPsbtPlan, transaction: WalletTransaction) =>
      reserve(reserveSignedSend, plan, transaction),
  };
}
