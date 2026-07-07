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
  SECP256K1_ORDER as N,
  bytesToScalar,
  mod,
  multiplyPublic,
  pointFromCompressed,
  secretToScalar,
  sumPoints,
  taggedHash,
} from '../crypto/secp';
import { bytesToHex, concatBytes, hexToBytes } from '../utils/bytes';

export interface Outpoint {
  /** Transaction id in display (big-endian hex) form. */
  txid: string;
  vout: number;
}

/** 36-byte consensus serialization: little-endian txid || little-endian vout. */
export function serializeOutpoint(outpoint: Outpoint): Uint8Array {
  const txid = hexToBytes(outpoint.txid);
  if (txid.length !== 32) throw new Error('Outpoint txid must be 32 bytes.');
  if (!Number.isInteger(outpoint.vout) || outpoint.vout < 0 || outpoint.vout > 0xffffffff) {
    throw new Error('Outpoint vout must be a uint32.');
  }
  const bytes = new Uint8Array(36);
  bytes.set(txid.reverse(), 0);
  new DataView(bytes.buffer).setUint32(32, outpoint.vout, true);
  return bytes;
}

function lexicographicallySmallest(outpoints: Uint8Array[]): Uint8Array {
  let smallest = outpoints[0];
  for (const candidate of outpoints.slice(1)) {
    for (let i = 0; i < 36; i += 1) {
      if (candidate[i] < smallest[i]) {
        smallest = candidate;
        break;
      }
      if (candidate[i] > smallest[i]) break;
    }
  }
  return smallest;
}

/**
 * input_hash = hash_BIP0352/Inputs(outpoint_L || A_sum) reduced mod n.
 * `outpoints` must cover ALL transaction inputs (eligible or not), while
 * `summedEligiblePublicKeys` is the sum over eligible inputs only.
 */
export function computeInputHash(outpoints: Outpoint[], summedEligiblePublicKeys: Point): bigint {
  if (outpoints.length === 0) throw new Error('At least one outpoint is required for the input hash.');
  const smallest = lexicographicallySmallest(outpoints.map(serializeOutpoint));
  const hash = taggedHash('BIP0352/Inputs', smallest, summedEligiblePublicKeys.toBytes(true));
  const scalar = mod(bytesToScalar(hash), N);
  if (scalar === 0n) throw new Error('BIP-352 input hash reduced to zero.');
  return scalar;
}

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
  const bytes = new Uint8Array(32);
  let remaining = sum;
  for (let i = 31; i >= 0; i -= 1) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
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
  const sharePoint = pointFromCompressed(ecdhShare);
  const ecdh = multiplyPublic(sharePoint, inputHash);
  if (ecdh === null) throw new Error('ECDH computation produced the point at infinity.');

  const ordered = [...codes].sort((left, right) => {
    const a = bytesToHex(concatBytes(left.scanKey, left.spendKey));
    const b = bytesToHex(concatBytes(right.scanKey, right.spendKey));
    if (a !== b) return a < b ? -1 : 1;
    return left.outputIndex - right.outputIndex;
  });

  return ordered.map((code, k) => {
    const ser32 = new Uint8Array(4);
    new DataView(ser32.buffer).setUint32(0, k, false);
    const tweak = mod(bytesToScalar(taggedHash('BIP0352/SharedSecret', ecdh.toBytes(true), ser32)), N);
    if (tweak === 0n) throw new Error('BIP-352 shared secret tweak reduced to zero.');
    const outputKey = pointFromCompressed(code.spendKey).add(Point.BASE.multiply(tweak));
    if (outputKey.is0()) throw new Error('Derived silent payment output key is the point at infinity.');
    const xOnly = outputKey.toBytes(true).slice(1);
    return { outputIndex: code.outputIndex, k, scriptHex: `5120${bytesToHex(xOnly)}` };
  });
}
