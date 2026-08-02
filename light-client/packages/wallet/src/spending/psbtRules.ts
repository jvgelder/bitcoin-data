/**
 * PSBT validity rules from the PSBT Validity Specification that the parser and
 * BIP-375 validator did not already enforce. Each violation carries the spec's
 * rule ID as its code.
 *
 * - Validity rules (I03, I04, T01–T04, P15, R01–R04) hold for every valid PSBT.
 * - Signer rules (S01–S04), Input Finalizer rules (N01, N02) and Combiner rules
 *   (C01–C03) are checks those roles make on a PSBT that is already valid.
 */

import { bytesEqual } from '@bitcoindata/common';
import { Point, pointFromCompressed, secretToScalar } from 'sp-light-client-core/crypto';
import { readUint32LE, type PsbtEnvelope } from './psbtBinary.js';
import { COMPRESSED_PUBKEY_BYTES } from 'sp-light-client-core/encoding';
import {
  LOCKTIME_THRESHOLD,
  PSBT_GLOBAL_TX_MODIFIABLE,
  PSBT_IN_REQUIRED_HEIGHT_LOCKTIME,
  PSBT_IN_REQUIRED_TIME_LOCKTIME,
  PSBT_IN_SP_SPEND_BIP32_DERIVATION,
  PSBT_IN_SP_TWEAK,
  PSBT_IN_WITNESS_UTXO,
  PSBT_OUT_SCRIPT,
  PSBT_OUT_SP_V0_INFO,
  SIGHASH_ANYONECANPAY,
  SIGHASH_NONE,
  SIGHASH_SINGLE,
  TX_MODIFIABLE_HAS_SIGHASH_SINGLE,
  TX_MODIFIABLE_INPUTS,
  TX_MODIFIABLE_OUTPUTS,
  U32_BYTES,
} from './psbtFields.js';
import {
  entries,
  keyless,
  has,
  signatureSighashes,
  baseSighash,
  isFinalized,
  carriesSignature,
  isP2tr,
  previousOutpoints,
  spentScript,
  determineLockTime,
} from './psbtRuleContext.js';
export { checkSignerRules, checkFinalizerRules, psbtUniqueId, checkCombinerRules } from './psbtRoleRules.js';
import type { PsbtRuleId, PsbtRuleViolation } from './psbtRuleTypes.js';
export { formatPsbtViolation, assertPsbtRules, type PsbtRuleId, type PsbtRuleViolation } from './psbtRuleTypes.js';

// ─── Validity rules ─────────────────────────────────────────────────────────

/** I03, I04, T01–T04, P15 and R01–R04 for a parsed PSBT. */
export function checkPsbtValidityRules(envelope: PsbtEnvelope): PsbtRuleViolation[] {
  const violations: PsbtRuleViolation[] = [];
  const push = (rule: PsbtRuleId, message: string, input?: number, output?: number) =>
    violations.push({ rule, message, input, output });

  if (envelope.isV2) {
    for (const [i, map] of envelope.inputMaps.entries()) {
      const time = keyless(map, PSBT_IN_REQUIRED_TIME_LOCKTIME),
        height = keyless(map, PSBT_IN_REQUIRED_HEIGHT_LOCKTIME);
      if (time && time.length !== U32_BYTES) push('I01', 'PSBT_IN_REQUIRED_TIME_LOCKTIME must be a 4-byte value.', i);
      else if (time && readUint32LE(time, 0) < LOCKTIME_THRESHOLD)
        push('I03', `required time-based lock time must be at least ${LOCKTIME_THRESHOLD}.`, i);
      if (height && height.length !== U32_BYTES)
        push('I01', 'PSBT_IN_REQUIRED_HEIGHT_LOCKTIME must be a 4-byte value.', i);
      else if (height) {
        const value = readUint32LE(height, 0);
        if (value === 0 || value >= LOCKTIME_THRESHOLD)
          push('I04', `required height-based lock time must be greater than 0 and less than ${LOCKTIME_THRESHOLD}.`, i);
      }
    }
    if (!determineLockTime(envelope))
      push('T01', 'inputs require both a time-based and a height-based lock time; the lock time cannot be determined.');

    const modifiable = keyless(envelope.globalMap, PSBT_GLOBAL_TX_MODIFIABLE);
    const flags = modifiable?.length === 1 ? modifiable[0] : 0;
    const sighashes = envelope.inputMaps.flatMap(signatureSighashes);
    if (sighashes.some((s) => !(s & SIGHASH_ANYONECANPAY)) && flags & TX_MODIFIABLE_INPUTS) {
      push(
        'T02',
        'a signature lacks SIGHASH_ANYONECANPAY, so PSBT_GLOBAL_TX_MODIFIABLE must clear the Inputs Modifiable flag.',
      );
    }
    if (sighashes.some((s) => baseSighash(s) !== SIGHASH_NONE) && flags & TX_MODIFIABLE_OUTPUTS) {
      push(
        'T03',
        'a signature does not use SIGHASH_NONE, so PSBT_GLOBAL_TX_MODIFIABLE must clear the Outputs Modifiable flag.',
      );
    }
    if (
      modifiable &&
      sighashes.some((s) => baseSighash(s) === SIGHASH_SINGLE) &&
      !(flags & TX_MODIFIABLE_HAS_SIGHASH_SINGLE)
    ) {
      push(
        'T04',
        'a signature uses SIGHASH_SINGLE, so PSBT_GLOBAL_TX_MODIFIABLE must set the Has SIGHASH_SINGLE flag.',
      );
    }
  }

  // P15 (BIP-375): no signatures until every output has its script.
  const hasSpOutputs = envelope.outputMaps.some((map) => has(map, PSBT_OUT_SP_V0_INFO));
  const missingScript = envelope.outputMaps.findIndex((map) => !keyless(map, PSBT_OUT_SCRIPT));
  if (hasSpOutputs && missingScript >= 0) {
    for (const [i, map] of envelope.inputMaps.entries()) {
      if (carriesSignature(map))
        push('P15', `carries a signature while output ${missingScript} lacks PSBT_OUT_SCRIPT.`, i);
    }
  }

  // R01–R04 (BIP-376): spending silent payment outputs.
  const outpoints = previousOutpoints(envelope);
  for (const [i, map] of envelope.inputMaps.entries()) {
    const tweak = keyless(map, PSBT_IN_SP_TWEAK);
    const spendKeys = entries(map, PSBT_IN_SP_SPEND_BIP32_DERIVATION);
    if (isFinalized(map) && (tweak || spendKeys.length))
      push('R01', 'a finalized input must not keep PSBT_IN_SP_TWEAK or PSBT_IN_SP_SPEND_BIP32_DERIVATION.', i);
    if (spendKeys.length && !tweak) push('R02', 'PSBT_IN_SP_SPEND_BIP32_DERIVATION requires PSBT_IN_SP_TWEAK.', i);
    if (!tweak) continue;
    const witness = keyless(map, PSBT_IN_WITNESS_UTXO);
    const script = witness ? spentScript(map, outpoints[i]) : undefined;
    if (!script || !isP2tr(script)) {
      push('R03', 'PSBT_IN_SP_TWEAK requires a PSBT_IN_WITNESS_UTXO with a P2TR scriptPubKey.', i);
      continue;
    }
    let tweakPoint: Point | undefined;
    try {
      tweakPoint = Point.BASE.multiply(secretToScalar(tweak, 'PSBT_IN_SP_TWEAK'));
    } catch {
      /* reported below */
    }
    const outputKey = script.subarray(2);
    for (const entry of spendKeys) {
      if (!tweakedKeyMatches(entry.keyData, tweakPoint, outputKey))
        push('R04', 'spend key plus tweak·G does not match the spent P2TR output key.', i);
    }
  }
  return violations;
}

/** R04: spend key + tweak·G has the x-coordinate of the spent P2TR output key. */
function tweakedKeyMatches(spendKey: Uint8Array, tweakPoint: Point | undefined, outputKey: Uint8Array): boolean {
  if (!tweakPoint || spendKey.length !== COMPRESSED_PUBKEY_BYTES) return false;
  try {
    return bytesEqual(pointFromCompressed(spendKey).add(tweakPoint).toBytes(true).subarray(1), outputKey);
  } catch {
    return false;
  }
}
