import { bytesToHex } from '@bitcoindata/common';
import { parsePsbtEnvelope, type PsbtEnvelope, type PsbtInput } from './psbtBinary.js';

import {
  PSBT_GLOBAL_SP_DLEQ,
  PSBT_GLOBAL_SP_ECDH_SHARE,
  PSBT_IN_SP_DLEQ,
  PSBT_IN_SP_ECDH_SHARE,
  PSBT_OUT_SP_V0_INFO,
  PSBT_OUT_SP_V0_LABEL,
} from './psbtFields.js';

export interface Bip375PsbtSummary {
  psbtVersion: number;
  inputCount?: number;
  outputCount?: number;
  globalEcdhShares: number;
  globalDleqProofs: number;
  inputEcdhShares: number;
  inputDleqProofs: number;
  silentPaymentOutputs: number;
  silentPaymentLabels: number;
  warnings: string[];
}

export function inspectBip375Psbt(input: PsbtInput): Bip375PsbtSummary {
  return summarizeBip375Envelope(parsePsbtEnvelope(input));
}

export function summarizeBip375Envelope(envelope: PsbtEnvelope): Bip375PsbtSummary {
  const warnings: string[] = [...envelope.issues];
  const globalEcdhShares = envelope.globalMap.entries.filter(
    (entry) => entry.keyType === PSBT_GLOBAL_SP_ECDH_SHARE,
  ).length;
  const globalDleqProofs = envelope.globalMap.entries.filter((entry) => entry.keyType === PSBT_GLOBAL_SP_DLEQ).length;
  let inputEcdhShares = 0;
  let inputDleqProofs = 0;
  let silentPaymentOutputs = 0;
  let silentPaymentLabels = 0;

  for (const map of envelope.inputMaps) {
    inputEcdhShares += map.entries.filter((entry) => entry.keyType === PSBT_IN_SP_ECDH_SHARE).length;
    inputDleqProofs += map.entries.filter((entry) => entry.keyType === PSBT_IN_SP_DLEQ).length;
  }

  for (const [index, map] of envelope.outputMaps.entries()) {
    const spInfoEntries = map.entries.filter((entry) => entry.keyType === PSBT_OUT_SP_V0_INFO);
    silentPaymentOutputs += spInfoEntries.length;
    for (const entry of spInfoEntries) {
      if (entry.keyData.length !== 0) {
        warnings.push(`Output ${index} PSBT_OUT_SP_V0_INFO must not carry key data.`);
      }
      if (entry.value.length !== 66) {
        warnings.push(
          `Silent Payment output info should contain 33-byte scan and 33-byte spend keys; saw ${entry.value.length} bytes.`,
        );
      }
    }
    const labelEntries = map.entries.filter((entry) => entry.keyType === PSBT_OUT_SP_V0_LABEL);
    silentPaymentLabels += labelEntries.length;
    for (const entry of labelEntries) {
      if (entry.keyData.length !== 0 || entry.value.length !== 4) {
        warnings.push(`Output ${index} PSBT_OUT_SP_V0_LABEL must have no key data and a 4-byte little-endian value.`);
      }
    }
  }

  for (const entry of envelope.globalMap.entries) {
    if (entry.keyType !== PSBT_GLOBAL_SP_ECDH_SHARE && entry.keyType !== PSBT_GLOBAL_SP_DLEQ) continue;
    if (entry.keyData.length !== 33) {
      warnings.push(
        `Global Silent Payment field 0x${entry.keyType.toString(16)} key data must be a 33-byte scan key; saw ${entry.keyData.length} bytes.`,
      );
    }
    if (
      (entry.keyType === PSBT_GLOBAL_SP_ECDH_SHARE && entry.value.length !== 33) ||
      (entry.keyType === PSBT_GLOBAL_SP_DLEQ && entry.value.length !== 64)
    ) {
      warnings.push(
        `Malformed global Silent Payment field 0x${entry.keyType.toString(16)} for scan key ${bytesToHex(entry.keyData)}.`,
      );
    }
  }
  for (const [index, map] of envelope.inputMaps.entries()) {
    for (const entry of map.entries) {
      if (entry.keyType !== PSBT_IN_SP_ECDH_SHARE && entry.keyType !== PSBT_IN_SP_DLEQ) continue;
      if (entry.keyData.length !== 33) {
        warnings.push(
          `Input ${index} Silent Payment field 0x${entry.keyType.toString(16)} key data must be a 33-byte scan key.`,
        );
      }
      if (
        (entry.keyType === PSBT_IN_SP_ECDH_SHARE && entry.value.length !== 33) ||
        (entry.keyType === PSBT_IN_SP_DLEQ && entry.value.length !== 64)
      ) {
        warnings.push(`Malformed input ${index} Silent Payment field 0x${entry.keyType.toString(16)}.`);
      }
    }
  }

  if (
    !envelope.isV2 &&
    (globalEcdhShares || globalDleqProofs || inputEcdhShares || inputDleqProofs || silentPaymentOutputs)
  ) {
    warnings.push('BIP375 Silent Payment fields are only valid for PSBTv2.');
  }
  if (
    envelope.globalMap.duplicateKeys.length ||
    envelope.inputMaps.some((map) => map.duplicateKeys.length) ||
    envelope.outputMaps.some((map) => map.duplicateKeys.length)
  ) {
    warnings.push('Duplicate PSBT keys were detected.');
  }

  return {
    psbtVersion: envelope.version,
    inputCount: envelope.inputCount,
    outputCount: envelope.outputCount,
    globalEcdhShares,
    globalDleqProofs,
    inputEcdhShares,
    inputDleqProofs,
    silentPaymentOutputs,
    silentPaymentLabels,
    warnings,
  };
}
