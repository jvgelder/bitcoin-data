import { Point } from '@noble/secp256k1';
import { crypto as bcrypto } from 'bitcoinjs-lib';
import { bytesToHex, concatBytes } from '../utils/bytes';

export { Point };

export const SECP256K1_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

/** BIP-340/341 NUMS point x-coordinate: lift_x(H) has no known discrete log. */
export const NUMS_H_X_HEX = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';

/** sha256(sha256(tag) || sha256(tag) || data...), the BIP-340 tagged hash. */
export function taggedHash(tag: string, ...data: Uint8Array[]): Uint8Array {
  const tagHash = bcrypto.sha256(new TextEncoder().encode(tag));
  return bcrypto.sha256(concatBytes(tagHash, tagHash, ...data));
}

/** Parses and validates a 33-byte compressed public key; throws on invalid points. */
export function pointFromCompressed(bytes: Uint8Array): Point {
  if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) {
    throw new Error('Expected a 33-byte compressed public key.');
  }
  return Point.fromBytes(bytes);
}

/** Lifts a 32-byte x-only key to the even-Y point, as BIP-340/352 require. */
export function liftXOnlyEven(xOnly: Uint8Array): Point {
  if (xOnly.length !== 32) throw new Error('Expected a 32-byte x-only public key.');
  return Point.fromBytes(concatBytes(new Uint8Array([0x02]), xOnly));
}

export function sumPoints(points: Point[]): Point {
  if (points.length === 0) throw new Error('Cannot sum an empty set of points.');
  let sum = points[0];
  for (const point of points.slice(1)) sum = sum.add(point);
  if (sum.is0()) throw new Error('Point summation produced the point at infinity.');
  return sum;
}

export function bytesToScalar(bytes: Uint8Array): bigint {
  return BigInt(`0x${bytesToHex(bytes)}`);
}

export function scalarToBytes32(value: bigint): Uint8Array<ArrayBuffer> {
  if (value < 0n || value >= 1n << 256n) throw new Error('Scalar out of 32-byte range.');
  const bytes = new Uint8Array(32);
  let remaining = value;
  for (let i = 31; i >= 0; i -= 1) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

export function mod(value: bigint, modulus: bigint = SECP256K1_ORDER): bigint {
  const result = value % modulus;
  return result >= 0n ? result : result + modulus;
}

/** Validates a private key scalar is in [1, n). */
export function secretToScalar(secret: Uint8Array, context: string): bigint {
  if (secret.length !== 32) throw new Error(`${context}: secret must be 32 bytes.`);
  const scalar = bytesToScalar(secret);
  if (scalar === 0n || scalar >= SECP256K1_ORDER) {
    throw new Error(`${context}: secret is not a valid secp256k1 scalar.`);
  }
  return scalar;
}

/** R = s·P computed on public data. Accepts 0 (returns infinity as null). */
export function multiplyPublic(point: Point, scalar: bigint): Point | null {
  const reduced = mod(scalar);
  if (reduced === 0n) return null;
  const result = point.multiplyUnsafe(reduced);
  return result.is0() ? null : result;
}
