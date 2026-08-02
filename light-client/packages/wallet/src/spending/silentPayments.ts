/**
 * BIP-352 silent payment sending math, in the ECDH-share form used by
 * BIP-375 PSBTs: the share C = a·B_scan is provided (globally or as the sum
 * of per-input shares) and the input hash is applied when computing scripts.
 *
 * Validated against the BIP-352 test vectors and the BIP-375 vector set from
 * https://github.com/macgyver13/bip375-test-generator/.
 */
import {
  Point,
  bip352SharedSecretTweak,
  SECP256K1_ORDER as N,
  mod,
  multiplyPublic,
  pointFromCompressed,
  secretToScalar,
  scalarToBytes32,
  sumPoints,
} from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';

/** Signer side: C = a·B_scan for one private key (BIP-375 per-input share). */
export function computeEcdhShare(privateKey: Uint8Array, scanKey: Uint8Array): Uint8Array {
  const a = secretToScalar(privateKey, 'ECDH share private key');
  const share = pointFromCompressed(scanKey).multiply(a);
  return share.toBytes(true);
}

/** Signer side: sum private keys of eligible inputs mod n (for a global share). */
export function sumPrivateKeys(privateKeys: Uint8Array[]): Uint8Array {
  if (privateKeys.length === 0) throw new Error('At least one private key is required.');
  let sum = 0n;
  for (const key of privateKeys) sum = mod(sum + secretToScalar(key, 'input private key'), N);
  if (sum === 0n) throw new Error('Summed private keys reduced to zero.');
  return scalarToBytes32(sum);
}

/** Sums per-input ECDH shares (compressed points) into one share for a scan key. */
export function sumEcdhShares(shares: Uint8Array[]): Uint8Array {
  return sumPoints(shares.map((share) => pointFromCompressed(share))).toBytes(true);
}

export interface SilentPaymentOutputCode {
  /** Position of the output in the transaction. */
  outputIndex: number;
  /** 33-byte compressed scan key from PSBT_OUT_SP_V0_INFO. */
  scanKey: Uint8Array;
  /** 33-byte compressed spend key from PSBT_OUT_SP_V0_INFO. */
  spendKey: Uint8Array;
}

export interface DerivedSilentPaymentOutput {
  outputIndex: number;
  /** The BIP-352 k value assigned to this output. */
  k: number;
  /** Hex of the derived P2TR output script (5120 || x-only key). */
  scriptHex: string;
}

/**
 * Computes the output scripts for every silent payment code sharing one scan
 * key, per BIP-375: ecdh = input_hash·C, t_k = hash_BIP0352/SharedSecret(
 * ser(ecdh) || ser32(k)), P_k = B_spend + t_k·G. The k values are assigned by
 * sorting the codes lexicographically (equal codes tie-break by output index).
 */
export function deriveOutputScriptsForScanKey(
  ecdhShare: Uint8Array,
  inputHash: bigint,
  codes: SilentPaymentOutputCode[],
): DerivedSilentPaymentOutput[] {
  if (codes.length === 0) return [];
  if (codes.length > 2323) throw new Error('BIP-352 scan-key group exceeds K_max');
  const sharePoint = pointFromCompressed(ecdhShare);
  const ecdh = multiplyPublic(sharePoint, inputHash);
  if (ecdh === null) throw new Error('ECDH computation produced the point at infinity.');

  // Adapted from Caravan's groupSilentPaymentOutputs comparator (MIT).
  // Compare bytes directly instead of allocating concatenations and hex strings
  // for every comparison. Keep scan-key ordering for this public API as well.
  const ordered = [...codes].sort(
    (left, right) =>
      compareKeys(left.scanKey, right.scanKey) ||
      compareKeys(left.spendKey, right.spendKey) ||
      left.outputIndex - right.outputIndex,
  );

  const shared = ecdh.toBytes(true);
  return ordered.map((code, k) => {
    const tweak = secretToScalar(bip352SharedSecretTweak(shared, k), 'BIP-352 shared secret tweak');
    const outputKey = pointFromCompressed(code.spendKey).add(Point.BASE.multiply(tweak));
    if (outputKey.is0()) throw new Error('Derived silent payment output key is the point at infinity.');
    const xOnly = outputKey.toBytes(true).slice(1);
    return { outputIndex: code.outputIndex, k, scriptHex: `5120${bytesToHex(xOnly)}` };
  });
}

function compareKeys(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}
