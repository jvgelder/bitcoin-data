import { isP2trScriptHex } from 'sp-light-client-core/encoding';
import { isHash32Hex, assertNotAborted } from '@bitcoindata/common';
import { signKeyPathPlan, deriveSigningSecret } from '@silent-payments/wallet/spending';
import { verifyPlannedSignedTransaction } from '@silent-payments/wallet/spending';
import { progressScope } from '../../storage/persistence';
import '../crypto/initBitcoinJs';
import type { Transaction } from 'bitcoinjs-lib';
import { schnorrSign, schnorrVerify } from 'sp-light-client-core/crypto';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import type { LightClientState } from '../types';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { currentPendingSpentIds } from '../walletAccountingState';

const MAX_MONEY = 2_100_000_000_000_000;
const id = (u: Pick<WalletSpendableUtxo, 'txid' | 'vout'>) => `${u.txid}:${u.vout}`;
function money(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_MONEY;
}

/** A signing plan must still refer to verified, mature and unreserved wallet coins. */
export function validateSigningCoins(
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  reservation?: string,
): WalletSpendableUtxo[] {
  const head = state.walletAccountingHead;
  if (
    plan.network !== state.network ||
    state.demo.enabled ||
    state.reorgPending ||
    !head ||
    !state.tip ||
    state.archiveIdentity?.network !== state.network ||
    state.progressScope !== progressScope(state.archiveIdentity, state.walletKey) ||
    state.tip.height !== head.height ||
    state.tip.block_hash !== head.hash ||
    state.local.lastHeight !== head.height ||
    state.local.lastBlockHash !== head.hash ||
    state.headerCheckpoint?.height !== head.height ||
    state.headerCheckpoint.hash !== head.hash
  )
    throw new Error('Finish a verified wallet sync before signing');
  if (
    !plan.selectedUtxos.length ||
    plan.selectedUtxos.length > 100 ||
    !plan.expectedOutputs.length ||
    plan.expectedOutputs.length > 100 ||
    !money(plan.feeSat) ||
    plan.feeSat === 0
  )
    throw new Error('Invalid signing plan bounds');
  const selected = new Set<string>();
  const pendingSpends = currentPendingSpentIds(state, Date.now() / 1000);
  return plan.selectedUtxos.map((claim) => {
    const key = id(claim);
    if (selected.has(key)) throw new Error('Duplicate signing outpoint');
    selected.add(key);
    const coin = state.spendableUtxos.find((u) => id(u) === key);
    const output = state.walletOutputs.find((o) => o.confirmedOutput && id(o.confirmedOutput) === key);
    const creation = output?.confirmedOutput;
    if (
      !coin ||
      !creation ||
      !coin.confirmed ||
      coin.source !== 'scanner' ||
      !coin.silentPayment ||
      !output.silentPayment ||
      output.status !== 'tracked' ||
      output.verifiedThroughHeight !== head.height ||
      !money(coin.valueSat) ||
      coin.valueSat === 0 ||
      !Number.isInteger(coin.vout) ||
      coin.vout < 0 ||
      coin.vout > 65535 ||
      !isHash32Hex(coin.txid) ||
      !isP2trScriptHex(coin.scriptPubKey) ||
      (coin.reservedByTxid && coin.reservedByTxid !== reservation) ||
      (output.reservedByTxid && output.reservedByTxid !== reservation) ||
      state.recovery?.reservations.some(([point, txid]) => point === key && txid !== reservation) ||
      creation.coinbase ||
      coin.coinbase ||
      head.height - creation.creationHeight + 1 < (state.minimumConfirmations ?? 1) ||
      creation.valueSat !== coin.valueSat ||
      creation.scriptPubKey !== coin.scriptPubKey ||
      creation.tid !== coin.tid ||
      creation.creationHeight !== coin.creationHeight ||
      creation.creationBlockHash !== coin.creationBlockHash ||
      claim.creationHeight !== coin.creationHeight ||
      claim.creationBlockHash !== coin.creationBlockHash ||
      claim.valueSat !== coin.valueSat ||
      claim.scriptPubKey !== coin.scriptPubKey ||
      claim.tid !== coin.tid ||
      JSON.stringify(claim.silentPayment) !== JSON.stringify(coin.silentPayment) ||
      JSON.stringify(output.silentPayment) !== JSON.stringify(coin.silentPayment)
    )
      throw new Error('Signing coin is stale, reserved or lacks verified ownership');
    if (!reservation && pendingSpends.has(coin.tid))
      throw new Error('Signing coin has a fresh pending-spend hint; refresh pending transactions');
    return coin;
  });
}

export function verifyLocalSignedTransaction(
  raw: string,
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  reservation?: string,
): Transaction {
  return verifyPlannedSignedTransaction(raw, plan, validateSigningCoins(plan, state, reservation), schnorrVerify);
}

export async function signPsbtLocallyOrThrow(
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  signal?: AbortSignal,
  reservation?: string,
): Promise<string> {
  assertNotAborted(signal);
  const coins = validateSigningCoins(plan, state, reservation),
    byId = new Map(coins.map((c) => [id(c), c]));
  const raw = await signKeyPathPlan(
    plan,
    coins,
    {
      verifySchnorr: schnorrVerify,
      sign(hash, prevout) {
        const coin = byId.get(id(prevout));
        if (!coin) throw new Error('Signing coin changed');
        const secret = deriveSigningSecret(coin, state.walletKey),
          auxiliary = new Uint8Array(32);
        try {
          globalThis.crypto.getRandomValues(auxiliary);
          return schnorrSign(hash, secret, auxiliary);
        } finally {
          secret.fill(0);
          auxiliary.fill(0);
        }
      },
    },
    signal,
  );
  assertNotAborted(signal);
  verifyLocalSignedTransaction(raw, plan, state, reservation);
  return raw;
}

/** Record intent and reserve only selected exact outpoints before any network broadcast. */
export function reserveSignedSend(
  state: LightClientState,
  plan: UnsignedPsbtPlan,
  record: WalletTransaction,
): LightClientState {
  if (!record.rawTxHex || record.demo || record.direction !== 'sent') throw new Error('Invalid signed send intent');
  const tx = verifyLocalSignedTransaction(record.rawTxHex, plan, state, record.txid);
  if (tx.getId() !== record.txid || record.feeSat !== plan.feeSat)
    throw new Error('Signed send identity or fee changed');
  const selected = new Set(plan.selectedUtxos.map(id));
  return reconcileWalletAccounting({
    ...state,
    transactions: [
      { ...record, confirmations: 0, source: undefined, blockHeight: undefined, blockHash: undefined },
      ...state.transactions.filter((t) => t.txid !== record.txid),
    ],
    spendableUtxos: state.spendableUtxos.map((c) => (selected.has(id(c)) ? { ...c, reservedByTxid: record.txid } : c)),
    walletOutputs: state.walletOutputs.map((o) =>
      o.confirmedOutput && selected.has(id(o.confirmedOutput)) ? { ...o, reservedByTxid: record.txid } : o,
    ),
  });
}
