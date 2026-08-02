import { errorMessage, bytesToHex, bytesEqual } from '@bitcoindata/common';
/** BIP-375 input eligibility and field validation. */
import { crypto as bcrypto } from 'bitcoinjs-lib';
import {
  PSBT_IN_BIP32_DERIVATION,
  PSBT_IN_NON_WITNESS_UTXO,
  PSBT_IN_OUTPUT_INDEX,
  PSBT_IN_PARTIAL_SIG,
  PSBT_IN_PREVIOUS_TXID,
  PSBT_IN_REDEEM_SCRIPT,
  PSBT_IN_SIGHASH_TYPE,
  PSBT_IN_SP_DLEQ,
  PSBT_IN_SP_ECDH_SHARE,
  PSBT_IN_TAP_INTERNAL_KEY,
  PSBT_IN_TAP_KEY_SIG,
  PSBT_IN_WITNESS_UTXO,
  SIGHASH_ALL,
} from './psbtFields.js';
import { parseWitnessUtxoScript, readTransactionOutputs, readUint32LE, type PsbtMapSummary } from './psbtBinary.js';
import type { Outpoint } from 'sp-light-client-core/crypto';
import type { Point } from 'sp-light-client-core/crypto';
import { NUMS_H_X_HEX, liftXOnlyEven, pointFromCompressed } from 'sp-light-client-core/crypto';

type InputScriptType = 'p2tr' | 'p2wpkh' | 'p2pkh' | 'p2sh-p2wpkh' | 'ineligible';

export interface ClassifiedInput {
  index: number;
  outpoint?: Outpoint;
  scriptType: InputScriptType;
  eligible: boolean;
  segwitVersionAboveOne: boolean;
  /** Resolved compressed public key for eligible inputs, when determinable. */
  publicKey?: Point;
  shares: Map<string, Uint8Array>;
  dleqs: Map<string, Uint8Array>;
}

export function entriesOfType(map: PsbtMapSummary, keyType: number) {
  return map.entries.filter((entry) => entry.keyType === keyType);
}

export function firstValue(map: PsbtMapSummary, keyType: number): Uint8Array | undefined {
  return entriesOfType(map, keyType)[0]?.value;
}

function scriptType(script: Uint8Array): InputScriptType | 'p2sh' | 'segwit>1' {
  if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) return 'p2tr';
  if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return 'p2wpkh';
  if (
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 0x14 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    return 'p2pkh';
  }
  if (script.length === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87) return 'p2sh';
  if (
    script.length >= 4 &&
    script[0] >= 0x52 &&
    script[0] <= 0x60 &&
    script[1] >= 0x02 &&
    script[1] <= 0x28 &&
    script.length === script[1] + 2
  ) {
    return 'segwit>1';
  }
  return 'ineligible';
}

/** Candidate pubkeys for hash160 matching: BIP32 derivations, then partial sigs. */
function candidatePublicKeys(map: PsbtMapSummary): Uint8Array[] {
  const derivations = entriesOfType(map, PSBT_IN_BIP32_DERIVATION)
    .map((entry) => entry.keyData)
    .filter((keyData) => keyData.length === 33);
  const partialSigKeys = entriesOfType(map, PSBT_IN_PARTIAL_SIG)
    .map((entry) => entry.keyData)
    .filter((keyData) => keyData.length === 33);
  return [...derivations, ...partialSigKeys];
}

function matchPubkeyToHash160(candidates: Uint8Array[], hash: Uint8Array): Uint8Array | undefined {
  return candidates.find((candidate) => bytesEqual(bcrypto.hash160(candidate), hash));
}

export function classifyInput(index: number, map: PsbtMapSummary, errors: string[]): ClassifiedInput {
  const input: ClassifiedInput = {
    index,
    scriptType: 'ineligible',
    eligible: false,
    segwitVersionAboveOne: false,
    shares: new Map(),
    dleqs: new Map(),
  };

  const txidValue = firstValue(map, PSBT_IN_PREVIOUS_TXID);
  const voutValue = firstValue(map, PSBT_IN_OUTPUT_INDEX);
  if (txidValue?.length === 32 && voutValue?.length === 4) {
    input.outpoint = {
      txid: bytesToHex(Uint8Array.from(txidValue).reverse()),
      vout: readUint32LE(voutValue, 0),
    };
  }

  for (const entry of entriesOfType(map, PSBT_IN_SP_ECDH_SHARE)) {
    if (entry.keyData.length === 33 && entry.value.length === 33)
      input.shares.set(bytesToHex(entry.keyData), entry.value);
  }
  for (const entry of entriesOfType(map, PSBT_IN_SP_DLEQ)) {
    if (entry.keyData.length === 33 && entry.value.length === 64)
      input.dleqs.set(bytesToHex(entry.keyData), entry.value);
  }

  const prevoutScript = resolvePrevoutScript(index, map, input.outpoint, errors);
  if (!prevoutScript) return input;

  const type = scriptType(prevoutScript);
  if (type === 'segwit>1') {
    input.segwitVersionAboveOne = true;
    return input;
  }

  if (type === 'p2tr') return classifyTaprootInput(input, map, prevoutScript, errors);

  if (type === 'p2wpkh' || type === 'p2pkh' || type === 'p2sh')
    return classifyKeyHashInput(input, map, type, prevoutScript, errors);
  return input;
}

function resolvePrevoutScript(
  index: number,
  map: PsbtMapSummary,
  outpoint: ClassifiedInput['outpoint'],
  errors: string[],
): Uint8Array | undefined {
  // Resolve the prevout script from witness or non-witness UTXO data.
  let prevoutScript: Uint8Array | undefined;
  const witnessUtxo = firstValue(map, PSBT_IN_WITNESS_UTXO);
  const nonWitnessUtxo = firstValue(map, PSBT_IN_NON_WITNESS_UTXO);
  try {
    if (witnessUtxo) {
      prevoutScript = parseWitnessUtxoScript(witnessUtxo);
    } else if (nonWitnessUtxo && outpoint) {
      const outputs = readTransactionOutputs(nonWitnessUtxo);
      prevoutScript = (outputs[outpoint.vout] as (typeof outputs)[number] | undefined)?.script;
      if (!prevoutScript) errors.push(`Input ${index}: non-witness UTXO does not contain output ${outpoint.vout}.`);
    }
  } catch (error) {
    errors.push(`Input ${index}: unable to parse UTXO data: ${errorMessage(error)}`);
  }
  return prevoutScript;
}

function classifyTaprootInput(
  input: ClassifiedInput,
  map: PsbtMapSummary,
  prevoutScript: Uint8Array,
  errors: string[],
): ClassifiedInput {
  const xOnly = prevoutScript.slice(2);
  const tapInternalKey = firstValue(map, PSBT_IN_TAP_INTERNAL_KEY);
  const isNums =
    bytesToHex(xOnly) === NUMS_H_X_HEX ||
    (tapInternalKey?.length === 32 && bytesToHex(tapInternalKey) === NUMS_H_X_HEX);
  if (isNums) {
    // BIP-352: a taproot key that is the NUMS point has no key path and is
    // excluded from silent payment derivation.
    input.scriptType = 'ineligible';
    return input;
  }
  input.scriptType = 'p2tr';
  input.eligible = true;
  try {
    input.publicKey = liftXOnlyEven(xOnly);
  } catch {
    errors.push(`Input ${input.index}: taproot output key is not a valid curve point.`);
  }
  return input;
}

function classifyKeyHashInput(
  input: ClassifiedInput,
  map: PsbtMapSummary,
  type: 'p2wpkh' | 'p2pkh' | 'p2sh',
  prevoutScript: Uint8Array,
  errors: string[],
): ClassifiedInput {
  let hash: Uint8Array | undefined;
  if (type === 'p2wpkh') hash = prevoutScript.slice(2, 22);
  if (type === 'p2pkh') hash = prevoutScript.slice(3, 23);
  if (type === 'p2sh') {
    const redeem = firstValue(map, PSBT_IN_REDEEM_SCRIPT);
    const nested = redeem ? scriptType(redeem) : undefined;
    if (!redeem || nested !== 'p2wpkh' || !bytesEqual(bcrypto.hash160(redeem), prevoutScript.slice(2, 22))) {
      // Plain p2sh (e.g. multisig) is not an eligible silent payment input.
      return input;
    }
    hash = redeem.slice(2, 22);
  }
  input.scriptType = type === 'p2sh' ? 'p2sh-p2wpkh' : type;
  input.eligible = true;

  const candidates = candidatePublicKeys(map);
  const matched = hash ? matchPubkeyToHash160(candidates, hash) : undefined;
  if (matched) {
    try {
      input.publicKey = pointFromCompressed(matched);
    } catch {
      errors.push(`Input ${input.index}: matched public key is not a valid curve point.`);
    }
  } else if (candidates.length > 0) {
    errors.push(
      `Input ${input.index}: no PSBT_IN_BIP32_DERIVATION public key matches the prevout script (${input.scriptType}).`,
    );
  }
  return input;
}

export function checkSighashTypes(index: number, map: PsbtMapSummary, errors: string[]): void {
  const sighash = firstValue(map, PSBT_IN_SIGHASH_TYPE);
  if (sighash && (sighash.length !== 4 || readUint32LE(sighash, 0) !== SIGHASH_ALL)) {
    errors.push(`Input ${index}: sighash type must be SIGHASH_ALL when silent payment outputs are present.`);
  }
  for (const sig of entriesOfType(map, PSBT_IN_PARTIAL_SIG)) {
    if (sig.value.length > 0 && sig.value[sig.value.length - 1] !== SIGHASH_ALL) {
      errors.push(`Input ${index}: ECDSA signature does not use SIGHASH_ALL.`);
    }
  }
  for (const sig of entriesOfType(map, PSBT_IN_TAP_KEY_SIG)) {
    if (sig.value.length !== 65 || sig.value[64] !== SIGHASH_ALL) {
      errors.push(`Input ${index}: taproot signature does not use SIGHASH_ALL.`);
    }
    // BIP375 requires explicit ALL when no sighash field was supplied, too.
  }
}
