import { Psbt, Transaction } from 'bitcoinjs-lib';
import type { UnsignedPsbtPlan } from './psbt.js';
import type { WalletSpendableUtxo } from '../accounting/types.js';
import { bitcoinNetwork } from 'sp-light-client-core/network';
import { bytesToHex, hexToBytes, assertNotAborted, awaitAbortable } from '@bitcoindata/common';
import { bip375Transaction, checkedBip375Envelope } from './bip375Plan.js';
import {
  validatePlannedTransaction,
  verifyPlannedSignedTransaction,
  type SchnorrVerifier,
} from './verifyTransaction.js';
import { snapshotSigningPlan } from './planSnapshot.js';
import { parsePsbtEnvelope } from './psbtBinary.js';
import { assertPsbtRules, checkSignerRules } from './psbtRules.js';

export interface SigningPrevout {
  txid: string;
  vout: number;
  valueSat: number;
  scriptPubKey: string;
}
export interface KeyPathSigner {
  /** Return a 64-byte Schnorr signature. Host owns keys, entropy and cleanup. */
  sign: (hash: Uint8Array, coin: SigningPrevout, signal?: AbortSignal) => Uint8Array | Promise<Uint8Array>;
  verifySchnorr: SchnorrVerifier;
}
const id = (c: SigningPrevout) => `${c.txid}:${c.vout}`;
/** Sign an authorized snapshot. No authority, key lookup, persistence or relay is implicit. */
export async function signKeyPathPlan(
  intent: UnsignedPsbtPlan,
  suppliedCoins: WalletSpendableUtxo[],
  signer: KeyPathSigner,
  signal?: AbortSignal,
): Promise<string> {
  assertNotAborted(signal);
  if (
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- public API: also guards untyped JavaScript callers
    (intent.psbtVersion !== 0 && intent.psbtVersion !== 2) ||
    (intent.psbtVersion === 0 && intent.containsSilentPaymentOutputs) ||
    intent.psbtBase64.length > 700_000
  )
    throw new Error('Unsupported local PSBT plan');
  if (
    !suppliedCoins.length ||
    suppliedCoins.length > 100 ||
    !intent.expectedOutputs.length ||
    intent.expectedOutputs.length > 100 ||
    !Number.isSafeInteger(intent.feeSat) ||
    intent.feeSat <= 0 ||
    intent.feeSat > 2_100_000_000_000_000
  )
    throw new Error('Invalid signing plan bounds');
  const plan = snapshotSigningPlan(intent, suppliedCoins),
    coins = plan.selectedUtxos;
  assertPsbtRules(checkSignerRules(parsePsbtEnvelope(plan.psbtBase64)), 'Signer');
  const psbt =
    plan.psbtVersion === 0 ? Psbt.fromBase64(plan.psbtBase64, { network: bitcoinNetwork(plan.network) }) : undefined;
  const envelope = plan.psbtVersion === 2 ? checkedBip375Envelope(plan.psbtBase64, plan) : undefined;
  if (envelope?.inputMaps.some((m) => m.entries.some((e) => e.keyType === 0x13 || e.keyType === 0x08)))
    throw new Error('Local signer accepts unsigned key-path PSBTs only');
  if (
    psbt?.data.inputs.some(
      (i) =>
        i.tapLeafScript?.length ||
        i.tapMerkleRoot ||
        i.tapInternalKey ||
        i.sighashType ||
        i.finalScriptWitness ||
        i.finalScriptSig ||
        i.partialSig?.length ||
        i.tapKeySig ||
        i.tapScriptSig?.length,
    )
  )
    throw new Error('Local signer accepts unsigned key-path PSBTs only');
  const tx = psbt ? Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer()) : bip375Transaction(plan);
  validatePlannedTransaction(tx, plan, coins);
  const map = new Map(coins.map((c) => [id(c), c]));
  const ordered = tx.ins.map((i) => map.get(`${bytesToHex(i.hash.slice().reverse())}:${i.index}`)!);
  const scripts = ordered.map((c) => hexToBytes(c.scriptPubKey)),
    amounts = ordered.map((c) => BigInt(c.valueSat));
  for (let i = 0; i < ordered.length; i++) {
    assertNotAborted(signal);
    const witness = psbt?.data.inputs[i].witnessUtxo;
    if (psbt && (!witness || bytesToHex(witness.script) !== ordered[i].scriptPubKey || witness.value !== amounts[i]))
      throw new Error('PSBT prevout metadata changed');
    const coin = ordered[i],
      all = plan.psbtVersion === 2;
    const digest = tx.hashForWitnessV1(
      i,
      scripts,
      amounts,
      all ? Transaction.SIGHASH_ALL : Transaction.SIGHASH_DEFAULT,
    );
    const signature = await awaitAbortable(
      async () =>
        signer.sign(
          digest,
          { txid: coin.txid, vout: coin.vout, valueSat: coin.valueSat, scriptPubKey: coin.scriptPubKey },
          signal,
        ),
      signal,
    );
    if (!(signature instanceof Uint8Array) || signature.length !== 64)
      throw new Error('Invalid signer signature length');
    tx.setWitness(i, [all ? new Uint8Array([...signature, 1]) : new Uint8Array(signature)]);
    if (i % 8 === 7) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assertNotAborted(signal);
  verifyPlannedSignedTransaction(tx.toHex(), plan, coins, (hash, key, signature) =>
    signer.verifySchnorr(hash, key, signature),
  );
  return tx.toHex();
}
