/** PSBT validity and role-specific rule checks. */
import { crypto as bcrypto, Transaction } from 'bitcoinjs-lib';
import { bytesEqual } from '@bitcoindata/common';
import { HASH20_BYTES } from 'sp-light-client-core/encoding';
import { sha256 } from 'sp-light-client-core/hash';
import { parsePsbtEnvelope, type PsbtEnvelope, type PsbtInput } from './psbtBinary.js';
import {
  I64_BYTES,
  PSBT_GLOBAL_TX_VERSION,
  PSBT_GLOBAL_UNSIGNED_TX,
  PSBT_IN_NON_WITNESS_UTXO,
  PSBT_IN_REDEEM_SCRIPT,
  PSBT_IN_SIGHASH_TYPE,
  PSBT_IN_SP_TWEAK,
  PSBT_IN_TAP_KEY_SIG,
  PSBT_IN_WITNESS_SCRIPT,
  PSBT_IN_WITNESS_UTXO,
  PSBT_OUT_AMOUNT,
  PSBT_OUT_SCRIPT,
  PSBT_OUT_SP_V0_INFO,
} from './psbtFields.js';
import {
  keyless,
  has,
  u32,
  signatureSighashes,
  isWitnessProgram,
  isP2sh,
  isP2wsh,
  previousOutpoints,
  spentScript,
  determineLockTime,
  type Outpoint,
} from './psbtRuleContext.js';
import type { PsbtRuleId, PsbtRuleViolation } from './psbtRuleTypes.js';

// ─── Signer rules ───────────────────────────────────────────────────────────

/** S01: the non-witness UTXO hashes to the previous txid and has the spent output. */
function nonWitnessUtxoMatches(full: Uint8Array, outpoint: Outpoint | undefined): boolean {
  if (!outpoint) return false;
  try {
    const tx = Transaction.fromBuffer(full);
    return bytesEqual(tx.getHash(), outpoint.hash) && outpoint.index < tx.outs.length;
  } catch {
    return false;
  }
}

/** S01–S04: UTXO and script commitments a Signer checks before signing. */
export function checkSignerRules(envelope: PsbtEnvelope): PsbtRuleViolation[] {
  const violations: PsbtRuleViolation[] = [];
  const outpoints = previousOutpoints(envelope);
  for (const [i, map] of envelope.inputMaps.entries()) {
    const push = (rule: PsbtRuleId, message: string) => violations.push({ rule, message, input: i });
    const outpoint = outpoints[i];
    const full = keyless(map, PSBT_IN_NON_WITNESS_UTXO);
    if (full && !nonWitnessUtxoMatches(full, outpoint)) {
      push('S01', 'PSBT_IN_NON_WITNESS_UTXO must hash to the previous txid and contain the spent output index.');
    }
    const redeem = keyless(map, PSBT_IN_REDEEM_SCRIPT);
    const witnessUtxo = keyless(map, PSBT_IN_WITNESS_UTXO);
    const script = spentScript(map, outpoint);
    if (witnessUtxo) {
      const witnessOk =
        script != null && (isWitnessProgram(script) || (isP2sh(script) && redeem != null && isWitnessProgram(redeem)));
      if (!witnessOk)
        push('S02', 'PSBT_IN_WITNESS_UTXO must pay to a witness program, or to P2SH of a redeemScript that is one.');
    }
    if (
      redeem &&
      script &&
      !(isP2sh(script) && bytesEqual(bcrypto.hash160(redeem), script.subarray(2, 2 + HASH20_BYTES)))
    ) {
      push('S03', 'PSBT_IN_REDEEM_SCRIPT must hash to the spent P2SH scriptPubKey.');
    }
    const witnessScript = keyless(map, PSBT_IN_WITNESS_SCRIPT);
    if (witnessScript) {
      const program =
        script && isP2wsh(script) ? script : redeem && script && isP2sh(script) && isP2wsh(redeem) ? redeem : undefined;
      if (!program || !bytesEqual(sha256(witnessScript), program.subarray(2))) {
        push('S04', 'PSBT_IN_WITNESS_SCRIPT must hash to the P2WSH program of the spent output or its redeemScript.');
      }
    }
  }
  return violations;
}

// ─── Input Finalizer rules ──────────────────────────────────────────────────

/** N01, N02: checks before finalizing inputs. */
export function checkFinalizerRules(envelope: PsbtEnvelope): PsbtRuleViolation[] {
  const violations: PsbtRuleViolation[] = [];
  for (const [i, map] of envelope.inputMaps.entries()) {
    const sighashType = u32(keyless(map, PSBT_IN_SIGHASH_TYPE));
    if (sighashType != null && signatureSighashes(map).some((s) => s !== sighashType)) {
      violations.push({
        rule: 'N01',
        message: `every signature must use PSBT_IN_SIGHASH_TYPE ${sighashType}.`,
        input: i,
      });
    }
    if (keyless(map, PSBT_IN_SP_TWEAK) && !has(map, PSBT_IN_TAP_KEY_SIG)) {
      violations.push({ rule: 'N02', message: 'PSBT_IN_SP_TWEAK requires PSBT_IN_TAP_KEY_SIG.', input: i });
    }
  }
  return violations;
}

// ─── Combiner rules ─────────────────────────────────────────────────────────

/**
 * Unique identifier (hex txid): the unsigned transaction's txid for v0; for v2 the
 * BIP-370 identifier (sequence 0, determined lock time), with silent payment
 * outputs identified by PSBT_OUT_SP_V0_INFO in place of their script.
 */
export function psbtUniqueId(envelope: PsbtEnvelope): string | undefined {
  try {
    if (!envelope.isV2) {
      const unsigned = keyless(envelope.globalMap, PSBT_GLOBAL_UNSIGNED_TX);
      return unsigned ? Transaction.fromBuffer(unsigned).getId() : undefined;
    }
    const lockTime = determineLockTime(envelope),
      version = u32(keyless(envelope.globalMap, PSBT_GLOBAL_TX_VERSION));
    if (!lockTime || version == null) return undefined;
    const tx = new Transaction();
    tx.version = version;
    tx.locktime = lockTime.value;
    for (const outpoint of previousOutpoints(envelope)) {
      if (!outpoint) return undefined;
      tx.addInput(outpoint.hash, outpoint.index, 0);
    }
    for (const map of envelope.outputMaps) {
      const amount = keyless(map, PSBT_OUT_AMOUNT),
        script = keyless(map, PSBT_OUT_SP_V0_INFO) ?? keyless(map, PSBT_OUT_SCRIPT);
      if (amount?.length !== I64_BYTES || !script) return undefined;
      tx.addOutput(script, new DataView(amount.buffer, amount.byteOffset, I64_BYTES).getBigInt64(0, true));
    }
    return tx.getId();
  } catch {
    return undefined;
  }
}

/** C01–C03: a Combiner's result against the PSBTs it combined. */
export function checkCombinerRules(combinedInputs: readonly PsbtInput[], combined: PsbtInput): PsbtRuleViolation[] {
  const violations: PsbtRuleViolation[] = [];
  const sources = combinedInputs.map((input) => parsePsbtEnvelope(input));
  const result = parsePsbtEnvelope(combined);
  const id = psbtUniqueId(result);
  if (!id || sources.some((source) => psbtUniqueId(source) !== id)) {
    violations.push({ rule: 'C01', message: 'the combined PSBTs and the result must share one unique identifier.' });
    return violations;
  }
  const mapsOf = (e: PsbtEnvelope) => [e.globalMap, ...e.inputMaps, ...e.outputMaps];
  const describe = (index: number, e: PsbtEnvelope) =>
    index === 0
      ? 'global map'
      : index <= e.inputMaps.length
        ? `input map ${index - 1}`
        : `output map ${index - 1 - e.inputMaps.length}`;
  const keyOf = (keyType: number, keyData: Uint8Array) => `${keyType}:${Array.from(keyData).join(',')}`;
  const resultMaps = mapsOf(result);
  for (const source of sources) {
    for (const [m, map] of mapsOf(source).entries()) {
      const target = resultMaps.at(m);
      for (const entry of map.entries) {
        if (!target?.entries.some((e) => keyOf(e.keyType, e.keyData) === keyOf(entry.keyType, entry.keyData))) {
          violations.push({
            rule: 'C02',
            message: `the result is missing a key from the ${describe(m, source)} of a combined PSBT.`,
          });
        }
      }
    }
  }
  for (const [m, map] of resultMaps.entries()) {
    for (const entry of map.entries) {
      const fromSource = sources.some((source) =>
        mapsOf(source)
          .at(m)
          ?.entries.some(
            (e) =>
              keyOf(e.keyType, e.keyData) === keyOf(entry.keyType, entry.keyData) && bytesEqual(e.value, entry.value),
          ),
      );
      if (!fromSource)
        violations.push({
          rule: 'C03',
          message: `a key-value pair in the ${describe(m, result)} comes from no combined PSBT.`,
        });
    }
  }
  return violations;
}
