import { isP2trScriptHex } from 'sp-light-client-core/encoding';
import { Transaction } from 'bitcoinjs-lib';
import type { WalletSpendableUtxo } from '../accounting/types.js';
import type { UnsignedPsbtPlan } from './psbt.js';
import { createFrozenScriptPlan, bip375Transaction } from './bip375Plan.js';
import { Point, liftXOnlyEven, sumPoints, secretToScalar } from 'sp-light-client-core/crypto';
import { bip352LabelTweak, bip352SharedSecretTweak } from 'sp-light-client-core/crypto';
import { computeInputHash } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
const DUST_LIMIT_SAT = 546,
  MAX_MONEY = 2_100_000_000_000_000;
const outpoint = (c: Pick<WalletSpendableUtxo, 'txid' | 'vout'>) => `${c.txid}:${c.vout}`;
const inputs = (tx: Transaction) => tx.ins.map((i) => `${bytesToHex(i.hash.slice().reverse())}:${i.index}`);
const money = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_MONEY;
export interface ChangeScanKeys {
  privateScanKey: string;
  spendPublicKey: string;
  scanPublicKey?: string;
}

export function readReplacementTransaction(raw: string): Transaction {
  if (!/^(?:[0-9a-f]{2}){10,100000}$/.test(raw)) throw new Error('Invalid replacement source bytes');
  const tx = Transaction.fromHex(raw);
  if (tx.toHex() !== raw) throw new Error('Noncanonical replacement source');
  return tx;
}
export function readSignedReplacementSource(raw: string): Transaction {
  const tx = readReplacementTransaction(raw);
  if (tx.ins.some((i) => i.witness.length !== 1 || i.witness[0].length !== 65 || i.witness[0][64] !== 1))
    throw new Error('Replacement source must use the current signed ALL key-path profile');
  return tx;
}
/** A change-output index is advisory until label-0 ownership is derived from the exact input set. */
export function verifySilentPaymentChange(
  tx: Transaction,
  coins: WalletSpendableUtxo[],
  index: number,
  wallet: ChangeScanKeys | undefined,
): void {
  if (tx.outs.length > 100 || coins.length > 100) throw new Error('Invalid change verification bounds');
  if (
    !wallet ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= tx.outs.length ||
    !isP2trScriptHex(bytesToHex(tx.outs[index].script))
  )
    throw new Error('Missing verified Silent Payment change');
  const scan = hexToBytes(wallet.privateScanKey),
    scalar = secretToScalar(scan, 'change scan key');
  if (bytesToHex(Point.BASE.multiply(scalar).toBytes(true)) !== wallet.scanPublicKey)
    throw new Error('Change scan keys disagree');
  const sum = sumPoints(coins.map((c) => liftXOnlyEven(hexToBytes(c.scriptPubKey).subarray(2))));
  const shared = sum.multiply(computeInputHash(coins, sum)).multiply(scalar).toBytes(true);
  const change = Point.fromBytes(hexToBytes(wallet.spendPublicKey)).add(Point.BASE.multiply(bip352LabelTweak(scan, 0)));
  const count = tx.outs.filter((o) => o.script.length === 34 && o.script[0] === 0x51 && o.script[1] === 0x20).length;
  for (let k = 0; k < count; k++) {
    const tweak = secretToScalar(bip352SharedSecretTweak(shared, k), 'change tweak');
    const key = change.add(Point.BASE.multiply(tweak));
    if (!key.is0() && `5120${bytesToHex(key.toBytes(true).subarray(1))}` === bytesToHex(tx.outs[index].script)) return;
  }
  throw new Error('Selected change output is not wallet label-0 change');
}

/** Fee/shape rules only. Live original intent, ownership, reservations and conflicts are host gates. */
export function validateChangeOnlyReplacement(
  plan: UnsignedPsbtPlan,
  original: Transaction,
  coins: WalletSpendableUtxo[],
): void {
  const context = plan.replacement;
  if (
    !context ||
    !Number.isFinite(context.incrementalRelayFeeSatVb) ||
    context.incrementalRelayFeeSatVb < 0.1 ||
    context.incrementalRelayFeeSatVb > 10000
  )
    throw new Error('Invalid replacement fee policy');
  if (
    !Number.isInteger(context.changeOutputIndex) ||
    context.changeOutputIndex < 0 ||
    context.changeOutputIndex >= original.outs.length ||
    original.getId() !== context.originalTxid ||
    original.toHex() !== context.originalRawTxHex
  )
    throw new Error('Original send identity or change metadata changed');
  const originalPlan = createFrozenScriptPlan(original, coins, plan.network);
  if (
    plan.psbtVersion !== 2 ||
    plan.containsSilentPaymentOutputs ||
    plan.expectedOutputs.some((o) => o.silentPaymentInfo || o.silentPaymentLabel != null)
  )
    throw new Error('Replacement must preserve existing scripts');
  const tx = bip375Transaction(plan);
  const originalIds = inputs(original),
    replacementIds = inputs(tx);
  if (
    tx.ins.length !== original.ins.length ||
    replacementIds.some((id, i) => id !== originalIds[i]) ||
    tx.outs.length !== original.outs.length ||
    plan.selectedUtxos.some((c, i) => outpoint(c) !== outpoint(coins[i]))
  )
    throw new Error('Replacement inputs or output count changed');
  tx.outs.forEach((o, i) => {
    if (
      bytesToHex(o.script) !== bytesToHex(original.outs[i].script) ||
      (i !== context.changeOutputIndex && o.value !== original.outs[i].value)
    )
      throw new Error('Replacement recipient or script changed');
  });
  const change = Number(tx.outs[context.changeOutputIndex].value),
    delta = original.outs[context.changeOutputIndex].value - tx.outs[context.changeOutputIndex].value;
  if (
    !money(change) ||
    change < DUST_LIMIT_SAT ||
    delta <= 0n ||
    !money(plan.feeSat) ||
    plan.feeSat !== originalPlan.feeSat + Number(delta) ||
    plan.changeSat !== change
  )
    throw new Error('Insufficient change or invalid replacement fee');
  tx.ins.forEach((_, i) => tx.setWitness(i, [new Uint8Array(65)]));
  const vsize = tx.virtualSize(),
    minimum = Math.ceil(vsize * context.incrementalRelayFeeSatVb);
  if (
    !Number.isSafeInteger(minimum) ||
    Number(delta) < minimum ||
    BigInt(plan.feeSat) * BigInt(original.virtualSize()) <= BigInt(originalPlan.feeSat) * BigInt(vsize)
  )
    throw new Error(`Replacement needs at least ${minimum} additional sats and a higher fee rate`);
}

export function createChangeOnlyReplacement(
  originalRawTxHex: string,
  coins: WalletSpendableUtxo[],
  index: number,
  extraFeeSat: number,
  network: string,
  incrementalRelayFeeSatVb = 1,
): UnsignedPsbtPlan {
  if (!money(extraFeeSat) || extraFeeSat === 0) throw new Error('Enter a positive whole-satoshi fee increase');
  const tx = readSignedReplacementSource(originalRawTxHex),
    originalTxid = tx.getId();
  if (!Number.isInteger(index) || index < 0 || index >= tx.outs.length || tx.outs[index].value < BigInt(extraFeeSat))
    throw new Error('Insufficient change for the fee increase');
  tx.outs[index].value -= BigInt(extraFeeSat);
  tx.ins.forEach((_, i) => tx.setWitness(i, []));
  const plan = createFrozenScriptPlan(tx, coins, network);
  plan.changeSat = Number(tx.outs[index].value);
  plan.replacement = { originalTxid, originalRawTxHex, changeOutputIndex: index, incrementalRelayFeeSatVb };
  validateChangeOnlyReplacement(plan, readSignedReplacementSource(originalRawTxHex), coins);
  return plan;
}
