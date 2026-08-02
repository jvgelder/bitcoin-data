import { Point, pointFromCompressed, secretToScalar } from './secp.js';
import { computeInputHash, type Outpoint } from './inputHash.js';
import { taggedHash } from './hash.js';

export const BIP352_K_MAX = 2323;

export function ser32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

/** Shared-secret hash bytes; callers must reject zero/out-of-range scalars before use. */
export function bip352SharedSecretTweak(shared: Uint8Array, k: number, counter = new Uint8Array(4)): Uint8Array {
  if (!Number.isInteger(k) || k < 0 || k >= BIP352_K_MAX) throw new Error('invalid BIP352 counter');
  if (counter.byteLength !== 4) throw new Error('invalid BIP352 counter buffer');
  new DataView(counter.buffer, counter.byteOffset, counter.byteLength).setUint32(0, k, false);
  return taggedHash('BIP0352/SharedSecret', shared, counter);
}

/** BIP352 hash outputs must be valid scalars; never reduce a hash modulo n. */
export function bip352LabelTweak(scanSecret: Uint8Array, label: number): bigint {
  secretToScalar(scanSecret, 'scan key');
  if (!Number.isInteger(label) || label < 0 || label > 0xffff_ffff) throw new Error('invalid BIP352 label');
  return secretToScalar(taggedHash('BIP0352/Label', scanSecret, ser32(label)), 'label tweak');
}

/** Internal accumulator: intermediate infinity is valid, final infinity is ineligible. */
export class Bip352InputKeySum {
  private sum = Point.ZERO;

  add(publicKey: Point): void {
    this.sum = this.sum.add(publicKey);
  }

  calculate(outpoints: Outpoint[]): Uint8Array | null {
    if (this.sum.is0()) return null;
    return this.sum.multiply(computeInputHash(outpoints, this.sum)).toBytes(true);
  }
}

/** All outpoints participate in the hash; only eligible keys contribute to the sum. */
export function calculateScanPoint(
  outpoints: Outpoint[],
  eligiblePublicKeys: readonly Uint8Array[],
): Uint8Array | null {
  const keys = new Bip352InputKeySum();
  for (const publicKey of eligiblePublicKeys) keys.add(pointFromCompressed(publicKey));
  return keys.calculate(outpoints);
}
