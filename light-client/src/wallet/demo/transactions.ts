import * as bitcoin from 'bitcoinjs-lib';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import { hexToBytes } from '@bitcoindata/common';
const DUST_LIMIT_SAT = 546;

export function createUnsignedDemoRawTransaction(plan: UnsignedPsbtPlan): { rawTxHex: string; txid: string } {
  if (!plan.selectedUtxos.length) throw new Error('Demo send needs at least one selected UTXO.');
  const tx = new bitcoin.Transaction();
  tx.version = 2;
  for (const utxo of plan.selectedUtxos) {
    tx.addInput(hexToBytes(utxo.txid).reverse(), utxo.vout, 0xfffffffd);
  }
  for (const output of plan.expectedOutputs) {
    tx.addOutput(hexToBytes(output.scriptPubKey), BigInt(output.amountSat));
  }
  return { rawTxHex: tx.toHex(), txid: tx.getId() };
}

/**
 * Builds an UNSIGNED RBF replacement for the demo flow only. Reducing the
 * change output invalidates every existing signature (SIGHASH_ALL commits to
 * outputs) and this function drops witness data, so the result can never be
 * broadcast. Real RBF bumps must go back through the PSBT signing flow.
 */
export function createDemoRbfReplacementFromRawTx(
  rawTxHex: string,
  changeOutputIndex: number,
  extraFeeSat: number,
): { rawTxHex: string; txid: string; feeDeltaSat: number } {
  if (!Number.isSafeInteger(extraFeeSat) || extraFeeSat <= 0) throw new Error('Enter a positive fee increase in sats.');
  const original = bitcoin.Transaction.fromHex(rawTxHex.trim());
  if (changeOutputIndex < 0 || changeOutputIndex >= original.outs.length) {
    throw new Error('RBF change output index is missing or invalid.');
  }
  const changeOutput = original.outs[changeOutputIndex];
  const currentValue = Number(changeOutput.value);
  if (currentValue - extraFeeSat < DUST_LIMIT_SAT)
    throw new Error('Fee increase would reduce the change output below dust.');

  const replacement = new bitcoin.Transaction();
  replacement.version = Math.max(2, original.version);
  replacement.locktime = original.locktime;
  for (const input of original.ins) {
    replacement.addInput(input.hash, input.index, 0xfffffffd, input.script);
  }
  original.outs.forEach((output, index) => {
    const value = index === changeOutputIndex ? BigInt(currentValue - extraFeeSat) : output.value;
    replacement.addOutput(output.script, value);
  });
  return { rawTxHex: replacement.toHex(), txid: replacement.getId(), feeDeltaSat: extraFeeSat };
}
