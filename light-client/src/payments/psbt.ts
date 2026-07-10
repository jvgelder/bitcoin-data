import '../crypto/initBitcoinJs';
import * as bitcoin from 'bitcoinjs-lib';
import { inspectBip375Psbt } from './bip375';
import { validateBip375Psbt } from './bip375Validation';
import { isPsbtText, psbtToBase64, psbtToBytes } from './psbtBinary';
import { bytesToHex, hexToBytes } from '../utils/bytes';
import type { PendingPaymentRequest, WalletSpendableUtxo } from '../state/types';

/**
 * Conservative dust threshold. 546 sat is the p2pkh bound; p2wpkh (294) and
 * p2tr (330) are lower, so this never under-estimates dust.
 */
const DUST_LIMIT_SAT = 546;

export interface ExpectedTxOutput {
  address?: string;
  amountSat: number;
  scriptPubKey: string;
}

export interface UnsignedPsbtPlan {
  psbtBase64: string;
  expectedOutputs: ExpectedTxOutput[];
  selectedUtxos: WalletSpendableUtxo[];
  feeSat: number;
  psbtVersion: 0 | 2;
  containsSilentPaymentOutputs: boolean;
  changeSat: number;
}

interface CreatePsbtArgs {
  /** One or more recipients; every payment must carry an amount. */
  payments: PendingPaymentRequest[];
  utxos: WalletSpendableUtxo[];
  changeAddress?: string;
  feeRateSatVb: number;
  networkName?: string;
}

export function createUnsignedPsbtPlan(args: CreatePsbtArgs): UnsignedPsbtPlan {
  if (args.payments.length === 0) throw new Error('Add at least one recipient before creating a PSBT.');
  for (const [index, payment] of args.payments.entries()) {
    if (payment.amountSat == null || payment.amountSat <= 0) {
      throw new Error(`Recipient ${index + 1} (${payment.address.slice(0, 16)}…) must have an amount before creating a PSBT.`);
    }
    if (isSilentPaymentAddress(payment.address)) {
      throw new Error(
        'Sending to Silent Payment addresses requires BIP375 PSBTv2 output construction and DLEQ/share validation. The parser/validator scaffolding is present, but transaction construction is not enabled until confirmed input metadata and a BIP375-capable signer path are wired.',
      );
    }
  }
  if (args.utxos.length === 0) {
    throw new Error('No confirmed spendable UTXOs are available yet. Sync/import confirmed UTXOs before creating PSBTs.');
  }

  const network = bitcoinNetwork(args.networkName);
  // Validate every recipient address for the active network up front.
  for (const payment of args.payments) bitcoin.address.toOutputScript(payment.address, network);
  const amountSat = args.payments.reduce((total, payment) => total + (payment.amountSat as number), 0);
  const recipientOutputCount = args.payments.length;
  const selected: WalletSpendableUtxo[] = [];
  let inputTotal = 0;
  let feeSat = 0;
  let changeSat = 0;

  for (const utxo of [...args.utxos].sort((a, b) => a.valueSat - b.valueSat)) {
    selected.push(utxo);
    inputTotal += utxo.valueSat;
    feeSat = estimateFeeSat(selected.length, recipientOutputCount + (args.changeAddress ? 1 : 0), args.feeRateSatVb);
    changeSat = inputTotal - amountSat - feeSat;
    if (changeSat >= 0) break;
  }

  if (changeSat < 0) throw new Error('Insufficient confirmed balance for amount plus estimated fee.');
  if (changeSat > DUST_LIMIT_SAT && !args.changeAddress) {
    throw new Error('A change address is required. The scanner/import layer must provide the wallet change output before this client can safely build a transaction.');
  }

  const includeChangeOutput = changeSat > DUST_LIMIT_SAT && Boolean(args.changeAddress);
  if (!includeChangeOutput) {
    // Sub-dust change cannot be an output; fold it into the fee so the fee we
    // report matches the transaction that is actually built.
    feeSat = inputTotal - amountSat;
    changeSat = 0;
  }

  const psbt = new bitcoin.Psbt({ network });
  for (const utxo of selected) {
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      witnessUtxo: {
        script: hexToBytes(utxo.scriptPubKey),
        value: BigInt(utxo.valueSat),
      },
    });
  }
  for (const payment of args.payments) {
    psbt.addOutput({ address: payment.address, value: BigInt(payment.amountSat as number) });
  }
  if (includeChangeOutput && args.changeAddress) psbt.addOutput({ address: args.changeAddress, value: BigInt(changeSat) });

  return {
    psbtBase64: psbt.toBase64(),
    expectedOutputs: psbt.txOutputs.map((output) => ({
      address: safeAddressFromOutputScript(output.script, network),
      amountSat: Number(output.value),
      scriptPubKey: bytesToHex(output.script),
    })),
    selectedUtxos: selected,
    feeSat,
    psbtVersion: 0,
    containsSilentPaymentOutputs: false,
    changeSat: Math.max(0, changeSat),
  };
}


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

export function signPsbtLocallyOrThrow(_plan: UnsignedPsbtPlan): string {
  throw new Error(
    'Local automatic signing is not wired yet. Silent Payment spends need confirmed UTXO signing metadata from the scanner/import layer. Use the PSBT flow with a hardware/offline signer for now.',
  );
}

export interface SignedPsbtExpectation {
  expectedOutputs: ExpectedTxOutput[];
  selectedUtxos: WalletSpendableUtxo[];
}

export function verifySignedPsbtOutputs(
  scanned: string,
  expectation: SignedPsbtExpectation,
  networkName?: string,
): { rawTxHex: string; txid: string; outputCount: number; feeSat: number; psbtInspection?: string } {
  const network = bitcoinNetwork(networkName);
  const trimmed = scanned.trim();
  if (!trimmed) throw new Error('Signed PSBT scan was empty.');

  if (!isPsbtText(trimmed)) {
    throw new Error('Expected a signed PSBT in base64 or PSBT hex. Raw transaction hex is not accepted in this step.');
  }

  const inspection = safeInspectBip375(trimmed);
  const psbt = bitcoin.Psbt.fromBase64(psbtToBase64(trimmed), { network });

  // A signer that adds or substitutes inputs could spend other wallet UTXOs
  // and silently inflate the fee, so the input set must match exactly.
  assertInputsMatch(psbt, expectation.selectedUtxos);
  assertOutputsMatch(
    psbt.txOutputs.map((output) => ({ amountSat: Number(output.value), scriptPubKey: bytesToHex(output.script) })),
    expectation.expectedOutputs,
  );

  // Hardware/offline signers usually return partial signatures rather than a
  // finalized PSBT; finalize before extraction.
  finalizeIfNeeded(psbt);
  const tx = psbt.extractTransaction();

  const inputTotal = expectation.selectedUtxos.reduce((sum, utxo) => sum + utxo.valueSat, 0);
  const outputTotal = tx.outs.reduce((sum, output) => sum + Number(output.value), 0);
  const feeSat = inputTotal - outputTotal;
  if (feeSat <= 0) throw new Error('Signed transaction fee is not positive. Refusing to broadcast.');

  return { rawTxHex: tx.toHex(), txid: tx.getId(), outputCount: tx.outs.length, feeSat, psbtInspection: inspection };
}

function assertInputsMatch(psbt: bitcoin.Psbt, selectedUtxos: WalletSpendableUtxo[]): void {
  const expected = new Set(selectedUtxos.map((utxo) => `${utxo.txid.toLowerCase()}:${utxo.vout}`));
  const actual = psbt.txInputs.map((input) => {
    const txid = bytesToHex(Uint8Array.from(input.hash).reverse());
    return `${txid}:${input.index}`;
  });
  if (actual.length !== expected.size) {
    throw new Error(`Signed transaction input count changed. Expected ${expected.size}, got ${actual.length}. Refusing to broadcast.`);
  }
  const seen = new Set<string>();
  for (const outpoint of actual) {
    if (!expected.has(outpoint)) {
      throw new Error(`Signed transaction spends an unexpected input ${outpoint}. Refusing to broadcast.`);
    }
    if (seen.has(outpoint)) {
      throw new Error(`Signed transaction spends input ${outpoint} twice. Refusing to broadcast.`);
    }
    seen.add(outpoint);
  }
}

function finalizeIfNeeded(psbt: bitcoin.Psbt): void {
  const allFinalized = psbt.data.inputs.every((input) => input.finalScriptSig || input.finalScriptWitness);
  if (allFinalized) return;
  try {
    psbt.finalizeAllInputs();
  } catch (error) {
    throw new Error(
      `Unable to finalize the signed PSBT (missing or invalid signatures): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function describePsbtInput(input: string): string {
  const bytes = psbtToBytes(input);
  const summary = inspectBip375Psbt(bytes);
  const parts = [
    `PSBTv${summary.psbtVersion}`,
    summary.inputCount == null ? undefined : `${summary.inputCount} input${summary.inputCount === 1 ? '' : 's'}`,
    summary.outputCount == null ? undefined : `${summary.outputCount} output${summary.outputCount === 1 ? '' : 's'}`,
    summary.silentPaymentOutputs ? `${summary.silentPaymentOutputs} Silent Payment output${summary.silentPaymentOutputs === 1 ? '' : 's'}` : undefined,
    summary.globalDleqProofs || summary.inputDleqProofs
      ? `${summary.globalDleqProofs + summary.inputDleqProofs} DLEQ proof${summary.globalDleqProofs + summary.inputDleqProofs === 1 ? '' : 's'}`
      : undefined,
  ].filter(Boolean);
  let text = parts.join(' · ');
  if (summary.silentPaymentOutputs > 0) {
    // Run the full BIP-375 validation (DLEQ verification + deterministic
    // output-script recomputation) whenever silent payment outputs exist.
    const validation = validateBip375Psbt(bytes);
    if (validation.verifiedDleqProofs > 0) text += ` · ${validation.verifiedDleqProofs} DLEQ proof${validation.verifiedDleqProofs === 1 ? '' : 's'} verified`;
    if (validation.verifiedOutputScripts > 0) text += ` · ${validation.verifiedOutputScripts} SP output script${validation.verifiedOutputScripts === 1 ? '' : 's'} verified`;
    if (validation.inProgress) text += ' · SP derivation in progress (shares/scripts incomplete)';
    if (validation.errors.length) text += ` · ERRORS: ${validation.errors.join(' ')}`;
    if (validation.warnings.length) text += ` · warnings: ${validation.warnings.join(' ')}`;
    return text;
  }
  return text + (summary.warnings.length ? ` · warnings: ${summary.warnings.join(' ')}` : '');
}


function safeInspectBip375(input: string): string | undefined {
  try {
    return describePsbtInput(input);
  } catch {
    return undefined;
  }
}

function isSilentPaymentAddress(address: string): boolean {
  return /^(sp|tsp)1/i.test(address.trim());
}

function assertOutputsMatch(actual: ExpectedTxOutput[], expected: ExpectedTxOutput[]): void {
  if (actual.length !== expected.length) {
    throw new Error(`Signed transaction output count changed. Expected ${expected.length}, got ${actual.length}.`);
  }
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    if (a.amountSat !== e.amountSat || a.scriptPubKey.toLowerCase() !== e.scriptPubKey.toLowerCase()) {
      throw new Error(`Signed transaction output ${i + 1} changed. Refusing to broadcast.`);
    }
  }
}

function estimateFeeSat(inputCount: number, outputCount: number, feeRateSatVb: number): number {
  const vbytes = 10 + inputCount * 68 + outputCount * 43;
  return Math.max(1, Math.ceil(vbytes * Math.max(1, feeRateSatVb)));
}

function bitcoinNetwork(networkName?: string): bitcoin.Network {
  if (networkName === 'testnet' || networkName === 'signet') return bitcoin.networks.testnet;
  if (networkName === 'regtest') return bitcoin.networks.regtest;
  return bitcoin.networks.bitcoin;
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
  if (currentValue - extraFeeSat < DUST_LIMIT_SAT) throw new Error('Fee increase would reduce the change output below dust.');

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

function safeAddressFromOutputScript(script: Uint8Array, network: bitcoin.Network): string | undefined {
  try {
    return bitcoin.address.fromOutputScript(script, network);
  } catch {
    return undefined;
  }
}
