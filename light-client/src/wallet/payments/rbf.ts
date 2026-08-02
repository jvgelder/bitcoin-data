import {
  readReplacementTransaction,
  readSignedReplacementSource,
  verifySilentPaymentChange,
  validateChangeOnlyReplacement,
  createChangeOnlyReplacement,
} from '@silent-payments/wallet/spending';
import type { Transaction } from 'bitcoinjs-lib';
import { ProcessingBudget } from 'sp-light-client/resources';
import { assertNotAborted, bytesToHex } from '@bitcoindata/common';
import type { LightClientState } from '../types';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import { createFrozenScriptPlan, bip375Transaction, acceptCompletedBip375 } from '@silent-payments/wallet/spending';
import {
  signPsbtLocallyOrThrow,
  verifyLocalSignedTransaction,
  reserveSignedSend,
  validateSigningCoins,
} from './localSigning';

const MAX_MONEY = 2_100_000_000_000_000;
const outpoint = (c: Pick<WalletSpendableUtxo, 'txid' | 'vout'>) => `${c.txid}:${c.vout}`;
const inputs = (tx: Transaction) => tx.ins.map((i) => `${bytesToHex(i.hash.slice().reverse())}:${i.index}`);
const money = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_MONEY;

function selectedCoins(tx: Transaction, state: LightClientState): WalletSpendableUtxo[] {
  const coins = new Map(state.spendableUtxos.map((c) => [outpoint(c), c]));
  return inputs(tx).map((id) => {
    const c = coins.get(id);
    if (!c) throw new Error('Original inputs are no longer spendable');
    return c;
  });
}

/** Reject observed competing spends/descendants; unknown network policy remains a node decision. */
function checkKnownConflicts(state: LightClientState, tx: Transaction, originalTxid: string, retryTxid?: string): void {
  const budget = new ProcessingBudget(100_000);
  budget.consume(state.transactions.length + Object.keys(state.mempoolLifecycle?.tracked ?? {}).length);
  const originalInputs = inputs(tx),
    points = new Set(originalInputs),
    family = new Set([originalTxid]);
  if (retryTxid) family.add(retryTxid);
  const rows: { txid: string; inputs: string[] }[] = [];
  const savedIds = new Set<string>();
  for (const row of state.transactions) {
    if (row.demo || !row.rawTxHex || row.blockHeight != null) continue;
    budget.consume(Math.ceil(row.rawTxHex.length / 64));
    const raw = readReplacementTransaction(row.rawTxHex),
      ids = inputs(raw);
    budget.consume(ids.length);
    if (raw.getId() !== row.txid) throw new Error('Saved replacement identity changed');
    rows.push({ txid: row.txid, inputs: ids });
    savedIds.add(row.txid);
    if (ids.length === originalInputs.length && ids.every((id, i) => id === originalInputs[i])) family.add(row.txid);
  }
  for (const row of Object.values(state.mempoolLifecycle?.tracked ?? {})) {
    budget.consume(row.inputs.length);
    rows.push(row);
    if (
      row.inputs.length === originalInputs.length &&
      row.inputs.every((id, i) => id === originalInputs[i]) &&
      savedIds.has(row.txid)
    )
      family.add(row.txid);
  }
  for (const row of rows) {
    budget.consume(row.inputs.length);
    if (row.inputs.some((id) => family.has(id.slice(0, 64))))
      throw new Error('Known descendants prevent this change-only fee bump');
    if (!family.has(row.txid) && row.inputs.some((id) => points.has(id)))
      throw new Error('Known competing spend prevents this fee bump');
  }
  const observed = state.mempoolLifecycle?.tracked[originalTxid];
  if (observed?.confirmation || (observed?.conflictingTxid && observed.conflictingTxid !== retryTxid))
    throw new Error('Original transaction is confirmed or has an observed conflict');
}

function originalContext(plan: UnsignedPsbtPlan, state: LightClientState, retryTxid?: string) {
  const context = plan.replacement;
  if (
    !context ||
    !Number.isFinite(context.incrementalRelayFeeSatVb) ||
    context.incrementalRelayFeeSatVb < 0.1 ||
    context.incrementalRelayFeeSatVb > 10000
  )
    throw new Error('Invalid replacement fee policy');
  const record = state.transactions.find((t) => t.txid === context.originalTxid);
  if (
    !record ||
    record.demo ||
    record.confirmedConflict ||
    record.direction !== 'sent' ||
    record.blockHeight != null ||
    (record.confirmations ?? 0) !== 0 ||
    record.rawTxHex !== context.originalRawTxHex ||
    record.rbfChangeOutputIndex !== context.changeOutputIndex ||
    (record.replacementAttemptTxid && record.replacementAttemptTxid !== retryTxid)
  )
    throw new Error('Original send is unavailable, confirmed, conflicted or already has a replacement intent');
  const original = readSignedReplacementSource(context.originalRawTxHex);
  if (original.getId() !== record.txid) throw new Error('Original send identity changed');
  const coins = selectedCoins(original, state);
  let reservation = record.txid;
  if (retryTxid && record.replacementAttemptTxid === retryTxid) {
    const retry = state.transactions.find((t) => t.txid === retryTxid);
    if (
      retry?.replacesTxid !== record.txid ||
      !retry.rawTxHex ||
      retry.demo ||
      retry.direction !== 'sent' ||
      retry.blockHeight != null ||
      (retry.confirmations ?? 0) !== 0 ||
      retry.feeSat !== plan.feeSat ||
      retry.rbfChangeOutputIndex !== context.changeOutputIndex ||
      retry.rbfIncrementalRelayFeeSatVb !== context.incrementalRelayFeeSatVb
    )
      throw new Error('Replacement retry intent changed');
    reservation = retryTxid;
  }
  // No reservation can be stolen from another intent or silently recovered from an unlocked row.
  if (
    coins.some((c) => c.reservedByTxid !== reservation) ||
    coins.some(
      (c) =>
        state.walletOutputs.find((o) => o.confirmedOutput && outpoint(o.confirmedOutput) === outpoint(c))
          ?.reservedByTxid !== reservation,
    )
  )
    throw new Error('Original reservation ownership changed');
  const originalPlan = createFrozenScriptPlan(original, coins, state.network);
  verifyLocalSignedTransaction(context.originalRawTxHex, originalPlan, state, reservation);
  if (!money(record.feeSat ?? -1) || record.feeSat !== originalPlan.feeSat)
    throw new Error('Original fee metadata changed');
  verifySilentPaymentChange(original, coins, context.changeOutputIndex, state.walletKey);
  checkKnownConflicts(state, original, record.txid, retryTxid);
  return { original, coins, reservation };
}

export function validateRbfPlan(plan: UnsignedPsbtPlan, state: LightClientState, retryTxid?: string): string {
  const { original, coins, reservation } = originalContext(plan, state, retryTxid);
  validateSigningCoins(plan, state, reservation);
  validateChangeOnlyReplacement(plan, original, coins);
  return reservation;
}

export function createRbfPlan(
  state: LightClientState,
  originalTxid: string,
  extraFeeSat: number,
  incrementalRelayFeeSatVb = 1,
): UnsignedPsbtPlan {
  const record = state.transactions.find((t) => t.txid === originalTxid);
  if (!record?.rawTxHex || record.rbfChangeOutputIndex == null)
    throw new Error('Original raw transaction and change metadata are required');
  const original = readSignedReplacementSource(record.rawTxHex),
    coins = selectedCoins(original, state);
  const plan = createChangeOnlyReplacement(
    record.rawTxHex,
    coins,
    record.rbfChangeOutputIndex,
    extraFeeSat,
    state.network,
    incrementalRelayFeeSatVb,
  );
  plan.replacement!.originalTxid = originalTxid;
  validateRbfPlan(plan, state);
  return plan;
}

export async function signRbfLocally(
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  signal?: AbortSignal,
): Promise<string> {
  assertNotAborted(signal);
  const reservation = validateRbfPlan(plan, state);
  const raw = await signPsbtLocallyOrThrow(plan, state, signal, reservation);
  assertNotAborted(signal);
  validateRbfPlan(plan, state);
  verifyRbfTransaction(raw, plan, state);
  return raw;
}
export function verifyRbfTransaction(
  raw: string,
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  retryTxid?: string,
): Transaction {
  const owner = validateRbfPlan(plan, state, retryTxid),
    tx = verifyLocalSignedTransaction(raw, plan, state, owner);
  if (tx.getId() === plan.replacement!.originalTxid) throw new Error('Replacement identity did not change');
  if (retryTxid && tx.getId() !== retryTxid) throw new Error('Replacement retry identity changed');
  return tx;
}
export function extractSignedRbf(
  text: string,
  plan: UnsignedPsbtPlan,
  state: LightClientState,
): { plan: UnsignedPsbtPlan; rawTxHex: string; txid: string } {
  const complete = acceptCompletedBip375(text, plan),
    tx = bip375Transaction(complete, true);
  verifyRbfTransaction(tx.toHex(), complete, state);
  return { plan: complete, rawTxHex: tx.toHex(), txid: tx.getId() };
}

/** Rebuild a reviewable retry from public saved intent after proof-gated wallet restoration. */
export function restoreRbfPlan(state: LightClientState, replacementTxid: string): UnsignedPsbtPlan {
  const saved = state.transactions.find((t) => t.txid === replacementTxid),
    original = state.transactions.find((t) => t.txid === saved?.replacesTxid);
  if (
    !saved?.rawTxHex ||
    !original?.rawTxHex ||
    original.rbfChangeOutputIndex == null ||
    saved.rbfIncrementalRelayFeeSatVb == null ||
    saved.replacementAttemptTxid
  )
    throw new Error('Saved replacement retry metadata is unavailable');
  const tx = readSignedReplacementSource(saved.rawTxHex),
    coins = selectedCoins(tx, state),
    plan = createFrozenScriptPlan(tx, coins, state.network);
  if (
    !Number.isInteger(original.rbfChangeOutputIndex) ||
    original.rbfChangeOutputIndex < 0 ||
    original.rbfChangeOutputIndex >= tx.outs.length
  )
    throw new Error('Saved change index changed');
  plan.changeSat = Number(tx.outs[original.rbfChangeOutputIndex].value);
  plan.replacement = {
    originalTxid: original.txid,
    originalRawTxHex: original.rawTxHex,
    changeOutputIndex: original.rbfChangeOutputIndex,
    incrementalRelayFeeSatVb: saved.rbfIncrementalRelayFeeSatVb,
  };
  verifyRbfTransaction(saved.rawTxHex, plan, state, replacementTxid);
  return plan;
}

/** Reserve replacement intent durably before POST; neither link implies network acceptance. */
export function reserveRbfSend(
  state: LightClientState,
  plan: UnsignedPsbtPlan,
  record: WalletTransaction,
): LightClientState {
  if (!record.rawTxHex || record.demo || record.direction !== 'sent') throw new Error('Invalid replacement intent');
  const tx = verifyRbfTransaction(record.rawTxHex, plan, state, record.txid),
    original = state.transactions.find((t) => t.txid === plan.replacement!.originalTxid)!;
  if (
    tx.getId() !== record.txid ||
    record.feeSat !== plan.feeSat ||
    record.amountSat !== original.amountSat ||
    record.labelId !== original.labelId ||
    record.rbfChangeOutputIndex !== plan.replacement!.changeOutputIndex ||
    record.replacesTxid !== original.txid ||
    record.replacementAttemptTxid ||
    record.rbfIncrementalRelayFeeSatVb !== plan.replacement!.incrementalRelayFeeSatVb
  )
    throw new Error('Replacement record metadata changed');
  const saved = state.transactions.find((t) => t.txid === record.txid);
  if (saved && saved.rawTxHex !== record.rawTxHex) throw new Error('Replacement retry bytes changed');
  const selected = new Set(plan.selectedUtxos.map(outpoint));
  const next = {
    ...state,
    spendableUtxos: state.spendableUtxos.map((c) =>
      selected.has(outpoint(c)) ? { ...c, reservedByTxid: record.txid } : c,
    ),
    walletOutputs: state.walletOutputs.map((o) =>
      o.confirmedOutput && selected.has(outpoint(o.confirmedOutput)) ? { ...o, reservedByTxid: record.txid } : o,
    ),
    recovery: state.recovery && {
      ...state.recovery,
      reservations: state.recovery.reservations.map(
        ([id, owner]) => [id, selected.has(id) ? record.txid : owner] as [string, string],
      ),
    },
    transactions: state.transactions.map((t) =>
      t.txid === original.txid ? { ...t, replacementAttemptTxid: record.txid } : t,
    ),
  };
  return reserveSignedSend(
    next,
    { ...plan, replacement: undefined },
    { ...record, confirmations: 0, source: undefined, blockHeight: undefined, blockHash: undefined },
  );
}
