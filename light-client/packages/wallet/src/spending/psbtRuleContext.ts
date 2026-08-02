/** Shared parsed context for PSBT validity rules. */
import { Transaction } from 'bitcoinjs-lib';
import {
  parseWitnessUtxoScript,
  readTransactionOutputs,
  readUint32LE,
  type PsbtEnvelope,
  type PsbtMapSummary,
} from './psbtBinary.js';
import {
  HASH32_BYTES,
  MAX_WITNESS_PROGRAM_BYTES,
  MIN_WITNESS_PROGRAM_BYTES,
  OP_0,
  OP_1,
  OP_16,
  OP_EQUAL,
  OP_HASH160,
  P2SH_SCRIPT_BYTES,
  P2TR_SCRIPT_BYTES,
  P2WSH_SCRIPT_BYTES,
  PUSH_20,
  PUSH_32,
} from 'sp-light-client-core/encoding';
import {
  PSBT_GLOBAL_FALLBACK_LOCKTIME,
  PSBT_GLOBAL_UNSIGNED_TX,
  PSBT_IN_FINAL_SCRIPTSIG,
  PSBT_IN_FINAL_SCRIPTWITNESS,
  PSBT_IN_NON_WITNESS_UTXO,
  PSBT_IN_OUTPUT_INDEX,
  PSBT_IN_PARTIAL_SIG,
  PSBT_IN_PREVIOUS_TXID,
  PSBT_IN_REQUIRED_HEIGHT_LOCKTIME,
  PSBT_IN_REQUIRED_TIME_LOCKTIME,
  PSBT_IN_TAP_KEY_SIG,
  PSBT_IN_TAP_SCRIPT_SIG,
  PSBT_IN_WITNESS_UTXO,
  SCHNORR_SIGNATURE_BYTES,
  SIGHASH_ANYONECANPAY,
  SIGHASH_DEFAULT,
  U32_BYTES,
} from './psbtFields.js';

// ─── Field access ───────────────────────────────────────────────────────────

export function entries(map: PsbtMapSummary, type: number) {
  return map.entries.filter((entry) => entry.keyType === type);
}
/** Value of a keyless field, if present. */
export function keyless(map: PsbtMapSummary, type: number): Uint8Array | undefined {
  return map.entries.find((entry) => entry.keyType === type && entry.keyData.length === 0)?.value;
}
export function has(map: PsbtMapSummary, type: number): boolean {
  return map.entries.some((entry) => entry.keyType === type);
}
export function u32(value: Uint8Array | undefined): number | undefined {
  return value?.length === U32_BYTES ? readUint32LE(value, 0) : undefined;
}

/** Sighash type of each signature an input carries (partial, taproot key path and script path). */
export function signatureSighashes(map: PsbtMapSummary): number[] {
  const result: number[] = [];
  for (const sig of entries(map, PSBT_IN_PARTIAL_SIG))
    if (sig.value.length) result.push(sig.value[sig.value.length - 1]);
  for (const type of [PSBT_IN_TAP_KEY_SIG, PSBT_IN_TAP_SCRIPT_SIG]) {
    for (const sig of entries(map, type)) {
      result.push(sig.value.length === SCHNORR_SIGNATURE_BYTES ? SIGHASH_DEFAULT : sig.value[sig.value.length - 1]);
    }
  }
  return result;
}
export const baseSighash = (sighash: number) => sighash & ~SIGHASH_ANYONECANPAY;
export const isFinalized = (map: PsbtMapSummary) =>
  has(map, PSBT_IN_FINAL_SCRIPTSIG) || has(map, PSBT_IN_FINAL_SCRIPTWITNESS);
export const carriesSignature = (map: PsbtMapSummary) =>
  [PSBT_IN_PARTIAL_SIG, PSBT_IN_TAP_KEY_SIG, PSBT_IN_TAP_SCRIPT_SIG].some((type) => has(map, type)) || isFinalized(map);

// ─── Script shapes ──────────────────────────────────────────────────────────

export function isWitnessProgram(script: Uint8Array): boolean {
  const version = script[0];
  const push = script[1];
  return (
    script.length >= 2 &&
    (version === OP_0 || (version >= OP_1 && version <= OP_16)) &&
    push >= MIN_WITNESS_PROGRAM_BYTES &&
    push <= MAX_WITNESS_PROGRAM_BYTES &&
    script.length === push + 2
  );
}
export function isP2sh(script: Uint8Array): boolean {
  return (
    script.length === P2SH_SCRIPT_BYTES &&
    script[0] === OP_HASH160 &&
    script[1] === PUSH_20 &&
    script[P2SH_SCRIPT_BYTES - 1] === OP_EQUAL
  );
}
export function isP2wsh(script: Uint8Array): boolean {
  return script.length === P2WSH_SCRIPT_BYTES && script[0] === OP_0 && script[1] === PUSH_32;
}
export function isP2tr(script: Uint8Array): boolean {
  return script.length === P2TR_SCRIPT_BYTES && script[0] === OP_1 && script[1] === PUSH_32;
}

// ─── Transaction context ────────────────────────────────────────────────────

export interface Outpoint {
  hash: Uint8Array;
  index: number;
}

/** Previous outpoints in input order: PSBT_IN_PREVIOUS_TXID/OUTPUT_INDEX (v2) or the unsigned transaction (v0). */
export function previousOutpoints(envelope: PsbtEnvelope): (Outpoint | undefined)[] {
  if (!envelope.isV2) {
    const unsigned = keyless(envelope.globalMap, PSBT_GLOBAL_UNSIGNED_TX);
    try {
      const tx = unsigned ? Transaction.fromBuffer(unsigned) : undefined;
      return envelope.inputMaps.map((_, i) =>
        tx?.ins[i] ? { hash: tx.ins[i].hash, index: tx.ins[i].index } : undefined,
      );
    } catch {
      return envelope.inputMaps.map(() => undefined);
    }
  }
  return envelope.inputMaps.map((map) => {
    const hash = keyless(map, PSBT_IN_PREVIOUS_TXID),
      index = u32(keyless(map, PSBT_IN_OUTPUT_INDEX));
    return hash?.length === HASH32_BYTES && index != null ? { hash, index } : undefined;
  });
}

/** scriptPubKey of the output an input spends, from PSBT_IN_WITNESS_UTXO, else PSBT_IN_NON_WITNESS_UTXO. */
export function spentScript(map: PsbtMapSummary, outpoint: Outpoint | undefined): Uint8Array | undefined {
  try {
    const witness = keyless(map, PSBT_IN_WITNESS_UTXO);
    if (witness) return parseWitnessUtxoScript(witness);
    const full = keyless(map, PSBT_IN_NON_WITNESS_UTXO);
    if (full && outpoint) return readTransactionOutputs(full)[outpoint.index]?.script;
  } catch {
    return undefined;
  }
  return undefined;
}

type LockTimeType = 'height' | 'time';

/** BIP-370 lock time determination; undefined when the inputs' requirements share no type (T01). */
export function determineLockTime(envelope: PsbtEnvelope): { type?: LockTimeType; value: number } | undefined {
  const required = envelope.inputMaps
    .map((map) => ({
      time: u32(keyless(map, PSBT_IN_REQUIRED_TIME_LOCKTIME)),
      height: u32(keyless(map, PSBT_IN_REQUIRED_HEIGHT_LOCKTIME)),
    }))
    .filter((r) => r.time != null || r.height != null);
  if (!required.length) return { value: u32(keyless(envelope.globalMap, PSBT_GLOBAL_FALLBACK_LOCKTIME)) ?? 0 };
  // Prefer height when every requiring input supports both.
  if (required.every((r) => r.height != null))
    return { type: 'height', value: Math.max(...required.map((r) => r.height!)) };
  if (required.every((r) => r.time != null)) return { type: 'time', value: Math.max(...required.map((r) => r.time!)) };
  return undefined;
}
