import { Transaction } from 'bitcoinjs-lib';
import type { WalletSpendableUtxo } from '../accounting/types.js';
import type { UnsignedPsbtPlan } from './psbt.js';
import { acceptCompletedBip375 } from './bip375Plan.js';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
export type SchnorrVerifier = (hash: Uint8Array, publicKey: Uint8Array, signature: Uint8Array) => boolean;
const MAX_MONEY = 2_100_000_000_000_000;
const id = (u: Pick<WalletSpendableUtxo, 'txid' | 'vout'>) => `${u.txid}:${u.vout}`;
function money(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_MONEY;
}

export function validatePlannedTransaction(
  tx: Transaction,
  plan: UnsignedPsbtPlan,
  coins: WalletSpendableUtxo[],
): void {
  if (
    tx.version !== 2 ||
    tx.locktime !== 0 ||
    tx.ins.length !== coins.length ||
    tx.outs.length !== plan.expectedOutputs.length ||
    tx.weight() > 400_000
  )
    throw new Error('Signing transaction structure changed');
  const byId = new Map(coins.map((c) => [id(c), c]));
  const seen = new Set<string>();
  for (const input of tx.ins) {
    const point = `${bytesToHex(input.hash.slice().reverse())}:${input.index}`;
    if (!byId.has(point) || seen.has(point) || input.sequence !== 0xfffffffd || input.script.length)
      throw new Error('Signing transaction input changed');
    seen.add(point);
  }
  tx.outs.forEach((output, i) => {
    const expected = plan.expectedOutputs[i];
    if (
      !money(expected.amountSat) ||
      Number(output.value) !== expected.amountSat ||
      bytesToHex(output.script) !== expected.scriptPubKey
    )
      throw new Error('Signing transaction output changed');
  });
  const input = coins.reduce((sum, c) => sum + c.valueSat, 0),
    output = tx.outs.reduce((sum, o) => sum + Number(o.value), 0);
  if (!money(input) || !money(output) || input - output !== plan.feeSat)
    throw new Error('Signing transaction fee changed');
}

export function verifyPlannedSignedTransaction(
  raw: string,
  plan: UnsignedPsbtPlan,
  coins: WalletSpendableUtxo[],
  verifySchnorr: SchnorrVerifier,
): Transaction {
  if (!/^(?:[0-9a-f]{2}){10,100000}$/.test(raw)) throw new Error('Invalid signed transaction bytes');
  if (plan.psbtVersion === 2) acceptCompletedBip375(plan.psbtBase64, plan);
  const tx = Transaction.fromHex(raw);
  if (tx.toHex() !== raw) throw new Error('Noncanonical signed transaction');
  validatePlannedTransaction(tx, plan, coins);
  const map = new Map(coins.map((c) => [id(c), c]));
  const ordered = tx.ins.map((i) => map.get(`${bytesToHex(i.hash.slice().reverse())}:${i.index}`)!);
  const scripts = ordered.map((c) => hexToBytes(c.scriptPubKey)),
    amounts = ordered.map((c) => BigInt(c.valueSat));
  tx.ins.forEach((input, i) => {
    const all = plan.psbtVersion === 2,
      sig = input.witness[0];
    if (
      input.witness.length !== 1 ||
      sig.length !== (all ? 65 : 64) ||
      (all && sig[64] !== 1) ||
      !verifySchnorr(
        tx.hashForWitnessV1(i, scripts, amounts, all ? Transaction.SIGHASH_ALL : Transaction.SIGHASH_DEFAULT),
        scripts[i].subarray(2),
        sig.subarray(0, 64),
      )
    )
      throw new Error('Invalid key-path Schnorr signature');
  });
  return tx;
}
