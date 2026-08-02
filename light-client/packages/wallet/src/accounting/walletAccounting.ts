import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { assertVerifiedBlock, type VerifiedBlock } from 'sp-light-client-core/scanning';
import { bytesToHex } from '@bitcoindata/common';
import { matchBlockSpentTids } from 'sp-light-client-core/encoding';
import type {
  WalletAccountingState,
  WalletAccountingResult,
  WalletOutputState,
  WalletSpendableUtxo,
  WalletTransaction,
} from './types.js';

export const WALLET_CONFIRMATIONS = 3;

export function isOpenSpendableUtxo(utxo: WalletSpendableUtxo): boolean {
  return utxo.confirmed && !utxo.reservedByTxid;
}

export function deriveOpenUtxoBalance(utxos: WalletSpendableUtxo[]): number {
  return utxos.filter(isOpenSpendableUtxo).reduce((sum, utxo) => sum + utxo.valueSat, 0);
}

const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;
const labelId = (output: WalletOutputState) =>
  output.silentPayment?.label == null ? 0 : output.silentPayment.label + 1;

/** Rebuild scanner UTXOs from verified observations. Imported/demo entries stay separate. */
export function reconcileWalletAccounting<S extends WalletAccountingState>(state: S): WalletAccountingResult<S> {
  const wallet: S['wallet'] = state.wallet;
  const height = state.walletAccountingHead?.height;
  const coverageCurrent =
    !state.reorgPending &&
    height != null &&
    (state.local.lastHeight ?? height) <= height &&
    (!state.tip || (state.tip.height === height && state.tip.block_hash === state.walletAccountingHead!.hash));
  const shared = new Map(state.recovery?.reservations);
  const old = new Map(state.spendableUtxos.map((utxo) => [outpoint(utxo.txid, utxo.vout), utxo]));
  const owned = state.walletOutputs.filter((output) => output.silentPayment && output.confirmedOutput);
  const ownedIds = new Set(owned.map((output) => outpoint(output.confirmedOutput!.txid, output.confirmedOutput!.vout)));
  const spendableUtxos: WalletSpendableUtxo[] = state.spendableUtxos
    .filter((utxo) => utxo.source !== 'scanner' && !ownedIds.has(outpoint(utxo.txid, utxo.vout)))
    .map((utxo) => ({
      ...utxo,
      confirmed: state.reorgPending && utxo.source !== 'demo' ? false : utxo.confirmed,
      reservedByTxid:
        utxo.reservedByTxid ?? (utxo.source !== 'demo' ? shared.get(outpoint(utxo.txid, utxo.vout)) : undefined),
    }));
  for (const output of owned) {
    const creation = output.confirmedOutput!;
    const confirmations = height == null ? 0 : Math.max(0, height - creation.creationHeight + 1);
    if (
      !coverageCurrent ||
      output.status !== 'tracked' ||
      output.verifiedThroughHeight !== height ||
      confirmations < (state.minimumConfirmations ?? 1) ||
      (creation.coinbase && confirmations < 100)
    )
      continue;
    const id = outpoint(creation.txid, creation.vout);
    spendableUtxos.push({
      id,
      txid: creation.txid,
      vout: creation.vout,
      valueSat: creation.valueSat,
      scriptPubKey: creation.scriptPubKey,
      confirmed: true,
      labelId: labelId(output),
      source: 'scanner',
      tid: creation.tid,
      creationHeight: creation.creationHeight,
      creationBlockHash: creation.creationBlockHash,
      coinbase: creation.coinbase,
      confirmations,
      silentPayment: output.silentPayment,
      reservedByTxid: output.reservedByTxid ?? old.get(id)?.reservedByTxid ?? shared.get(id),
    });
  }
  let balanceSat = 0;
  for (const utxo of spendableUtxos)
    if (isOpenSpendableUtxo(utxo)) {
      balanceSat += utxo.valueSat;
      if (!Number.isSafeInteger(balanceSat) || utxo.valueSat < 0) throw new Error('invalid wallet balance');
    }
  const transactions = state.transactions.map((tx) =>
    tx.source === 'scanner' && tx.blockHeight != null && height != null
      ? { ...tx, confirmations: Math.max(0, height - tx.blockHeight + 1) }
      : tx,
  );
  return { ...state, spendableUtxos, transactions, wallet: { ...wallet, balanceSat } };
}

function verifyWalletCreations(
  owned: WalletOutputState[],
  light: DecodedLightBlock,
  block: VerifiedBlock['block'],
  txids: readonly string[],
): void {
  const creations = new Map(
    owned
      .filter((output) => output.confirmedOutput!.creationHeight === light.height)
      .map((output) => [outpoint(output.confirmedOutput!.txid, output.confirmedOutput!.vout), output]),
  );
  let ordinal = 0;
  for (const [index, tx] of block.transactions!.entries())
    for (let vout = 0; vout < tx.outs.length; vout += 1) {
      const actual = tx.outs[vout];
      const p2tr = actual.script.length === 34 && actual.script[0] === 0x51 && actual.script[1] === 0x20;
      const tid = p2tr ? light.first_tid + ordinal++ : undefined;
      const output = creations.get(outpoint(txids[index], vout));
      if (!output) continue;
      const claim = output.confirmedOutput!;
      if (
        claim.creationBlockHash !== light.block_hash ||
        claim.tid !== tid ||
        claim.valueSat !== Number(actual.value) ||
        claim.scriptPubKey !== bytesToHex(actual.script) ||
        claim.coinbase !== tx.isCoinbase()
      )
        throw new Error('wallet creation disagrees with verified full block');
      creations.delete(outpoint(txids[index], vout));
    }
  if (creations.size) throw new Error('wallet creation missing from verified full block');
}

/** Creations must pass exact block/script verification before registration.
 * Contiguous spent-ID streams advance coverage; full bodies verify hits. observedAt is supplied by the host
 * so identical inputs replay identically; no state is mutated on failure. */
export function applyConfirmedWalletBlock<S extends WalletAccountingState>(
  state: S,
  light: DecodedLightBlock,
  verified: VerifiedBlock | undefined,
  observedAt: string,
  matchedSpentTids?: ReadonlySet<number>,
): WalletAccountingResult<S> {
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error('invalid accounting observation time');
  const head = state.walletAccountingHead;
  if (
    head &&
    (light.height !== head.height + 1 || light.previous_block_hash !== head.hash || light.first_tid !== head.nextTid)
  ) {
    throw new Error('wallet accounting chain or tID continuity mismatch; rescan required');
  }
  if (
    !Number.isInteger(light.first_tid) ||
    light.first_tid < 0 ||
    !Number.isInteger(light.p2tr_output_count) ||
    light.p2tr_output_count < 0 ||
    light.first_tid + light.p2tr_output_count > 0xffff_ffff
  )
    throw new Error('invalid wallet tID anchor');
  if (verified) assertVerifiedBlock(light, verified);
  const block = verified?.block;
  const txids = verified?.txids ?? [];
  const signals =
    matchedSpentTids ??
    matchBlockSpentTids(
      light,
      state.walletOutputs.map((output) => output.uid),
    );
  const owned = state.walletOutputs.filter((output) => output.silentPayment && output.confirmedOutput);
  const tracked = state.walletOutputs.filter((output) => output.confirmedOutput);
  const byOutpoint = new Map(
    tracked.map((output) => [outpoint(output.confirmedOutput!.txid, output.confirmedOutput!.vout), output]),
  );
  if (byOutpoint.size !== tracked.length) throw new Error('wallet outpoint has multiple canonical identities');
  const spending = new Map<number, string>();
  let transactions = state.transactions;
  if (block) {
    const byTransaction = new Map<string, WalletOutputState[]>();
    verifyWalletCreations(owned, light, block, txids);
    for (const output of owned)
      if (output.confirmedOutput!.creationHeight === light.height) {
        const id = output.confirmedOutput!.txid;
        byTransaction.set(id, [...(byTransaction.get(id) ?? []), output]);
      }
    for (const [index, tx] of block.transactions!.entries()) {
      const txid = txids[index];
      const allInputs = tx.isCoinbase()
        ? []
        : tx.ins.flatMap((input) => {
            const output = byOutpoint.get(outpoint(bytesToHex(input.hash.slice().reverse()), input.index));
            return output ? [output] : [];
          });
      const inputs = allInputs.filter((output) => output.silentPayment);
      const outputs = byTransaction.get(txid) ?? [];
      for (const input of allInputs) {
        if (input.confirmedOutput!.creationHeight > light.height) throw new Error('wallet spend precedes creation');
        if (input.confirmedOutput!.coinbase && light.height - input.confirmedOutput!.creationHeight < 100)
          throw new Error('immature wallet coinbase spend');
        if (
          input.confirmedSpendingBlock &&
          (input.confirmedSpendingBlock.hash !== light.block_hash || input.confirmedSpendingBlock.txid !== txid)
        ) {
          throw new Error('wallet outpoint already spent in another block; rescan required');
        }
        spending.set(input.uid, txid);
      }
      if (!inputs.length && !outputs.length) continue;
      const inputSat = inputs.reduce((sum, output) => sum + output.confirmedOutput!.valueSat, 0);
      const outputSat = outputs.reduce((sum, output) => sum + output.confirmedOutput!.valueSat, 0);
      if (!Number.isSafeInteger(inputSat) || !Number.isSafeInteger(outputSat))
        throw new Error('wallet transaction amount exceeds safe integer range');
      const totalOutputSat = tx.outs.reduce((sum, output) => sum + Number(output.value), 0);
      const allInputsOwned = !tx.isCoinbase() && inputs.length === tx.ins.length;
      const feeSat = allInputsOwned ? inputSat - totalOutputSat : undefined;
      if (feeSat != null && feeSat < 0)
        throw new Error('verified wallet input amounts conflict with transaction outputs');
      const previous = transactions.find((entry) => entry.txid === txid && !entry.demo);
      const debitSat = inputSat - outputSat - (feeSat ?? 0);
      const sent = inputs.length > 0 && debitSat >= 0;
      const record: WalletTransaction = {
        ...previous,
        id: previous?.id ?? `confirmed:${txid}`,
        txid,
        direction: sent ? 'sent' : 'received',
        amountSat: inputs.length ? Math.abs(debitSat) : outputSat,
        feeSat,
        labelId: labelId(sent ? inputs[0] : outputs[0]),
        source: 'scanner',
        confirmedConflict: undefined,
        blockHeight: light.height,
        blockHash: light.block_hash,
        dateTime: previous?.rawTxHex ? previous.dateTime : new Date(block.timestamp * 1000).toISOString(),
        confirmations: 1,
        walletInputSat: inputSat,
        walletOutputSat: outputSat,
        amountIncludesFee: sent && !allInputsOwned,
        note:
          previous?.rawTxHex && previous.note
            ? previous.note
            : inputs.length && !allInputsOwned
              ? 'Wallet net amount; total fee is unknown because other inputs are not wallet-owned.'
              : previous?.note,
      };
      transactions = [record, ...transactions.filter((entry) => entry.demo || entry.txid !== txid)];
    }
  }
  const walletOutputs = state.walletOutputs.map((output) => {
    const creation = output.confirmedOutput;
    const txid = spending.get(output.uid);
    if (txid)
      return {
        ...output,
        status: 'confirmed-spent' as const,
        confirmedSpendingBlock: { height: light.height, hash: light.block_hash, txid },
      };
    if (output.status === 'confirmed-spent') return output;
    if (signals.has(output.uid)) {
      if (block && creation && creation.creationHeight <= light.height)
        throw new Error('light spent signal disagrees with verified full block');
      return {
        ...output,
        status: 'spend-signal' as const,
        spendSignalHeight: output.spendSignalHeight ?? light.height,
        lastSeenSpentIdHeight: light.height,
      };
    }
    // Trust the archive's complete spent-ID stream after exact creation verification.
    // An unresolved earlier spend signal or missing creation body remains unavailable.
    const covered =
      creation &&
      output.silentPayment &&
      output.status === 'tracked' &&
      ((block && creation.creationHeight === light.height) || output.verifiedThroughHeight === light.height - 1);
    return covered ? { ...output, verifiedThroughHeight: light.height } : output;
  });
  return reconcileWalletAccounting<S>({
    ...state,
    walletOutputs,
    transactions,
    wallet: { ...state.wallet, lastOnlineHeight: light.height, lastOnlineAt: observedAt },
    walletAccountingHead: {
      height: light.height,
      hash: light.block_hash,
      nextTid: light.first_tid + light.p2tr_output_count,
    },
  });
}
