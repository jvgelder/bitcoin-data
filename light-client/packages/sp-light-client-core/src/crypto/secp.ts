import * as ecc from 'tiny-secp256k1';
import { bytesToHex, concatBytes, hexToBytes } from '@bitcoindata/common';

const G = hexToBytes('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');

/**
 * secp256k1 point backed by libsecp256k1 (tiny-secp256k1's WASM build).
 * Mirrors the subset of noble's `Point` API this codebase uses, including its
 * scalar rules: `multiply` requires 1 <= s < n; `multiplyUnsafe` accepts 0.
 * Internally a 33-byte compressed encoding, or `null` for infinity.
 */
export class Point {
  static readonly ZERO = new Point(null);
  static readonly BASE = new Point(G);

  private constructor(private readonly compressed: Uint8Array | null) {}

  /** Parse a 33- or 65-byte SEC1 encoding; throws on anything not on the curve. */
  static fromBytes(bytes: Uint8Array): Point {
    if ((bytes.length !== 33 && bytes.length !== 65) || !ecc.isPoint(bytes)) throw new Error('invalid secp256k1 point');
    return new Point(bytes.length === 33 ? bytes.slice() : ecc.pointCompress(bytes, true));
  }

  is0(): boolean {
    return this.compressed === null;
  }

  toBytes(isCompressed = true): Uint8Array {
    if (!this.compressed) throw new Error('cannot encode the point at infinity');
    return isCompressed ? this.compressed.slice() : ecc.pointCompress(this.compressed, false);
  }

  toHex(isCompressed = true): string {
    return bytesToHex(this.toBytes(isCompressed));
  }

  equals(other: Point): boolean {
    if (!this.compressed || !other.compressed) return this.compressed === other.compressed;
    return bytesToHex(this.compressed) === bytesToHex(other.compressed);
  }

  add(other: Point): Point {
    if (!this.compressed) return other;
    if (!other.compressed) return this;
    return new Point(ecc.pointAdd(this.compressed, other.compressed, true));
  }

  negate(): Point {
    if (!this.compressed) return this;
    const flipped = this.compressed.slice();
    flipped[0] ^= 0x01; // 0x02 <-> 0x03
    return new Point(flipped);
  }

  subtract(other: Point): Point {
    return this.add(other.negate());
  }

  /** s·P for 1 <= s < n (secret or public scalars; libsecp256k1 is constant time). */
  multiply(scalar: bigint): Point {
    if (scalar <= 0n || scalar >= SECP256K1_ORDER) throw new Error('invalid scalar: out of range');
    if (!this.compressed) throw new Error('cannot multiply the point at infinity');
    return this.multiplyBytes(scalarToBytes32(scalar));
  }

  /** Strict scalar bytes; no BigInt conversion in the receive hot path. */
  multiplyBytes(scalar: Uint8Array): Point {
    if (!ecc.isPrivate(scalar)) throw new Error('invalid scalar: out of range');
    if (!this.compressed) throw new Error('cannot multiply the point at infinity');
    return new Point(
      this === Point.BASE ? ecc.pointFromScalar(scalar, true) : ecc.pointMultiply(this.compressed, scalar, true),
    );
  }

  /** Like `multiply`, but 0 (and infinity) yield infinity. Public data only by convention. */
  multiplyUnsafe(scalar: bigint): Point {
    if (scalar < 0n || scalar >= SECP256K1_ORDER) throw new Error('invalid scalar: out of range');
    if (scalar === 0n || !this.compressed) return Point.ZERO;
    return this.multiply(scalar);
  }
}

export const SECP256K1_ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

/** BIP-340/341 NUMS point x-coordinate: lift_x(H) has no known discrete log. */
export const NUMS_H_X_HEX = '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';

/** Parses and validates a 33-byte compressed public key; throws on invalid points. */
export function pointFromCompressed(bytes: Uint8Array): Point {
  if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) {
    throw new Error('Expected a 33-byte compressed public key.');
  }
  return Point.fromBytes(bytes);
}

/** Multiply a compressed scan point using validated libsecp256k1 operations.
 * tiny-secp256k1 validates both the point and scalar before multiplying. */
export function multiplyCompressedPoint(point: Uint8Array, scalar: Uint8Array): Uint8Array {
  if (point.length !== 33 || (point[0] !== 2 && point[0] !== 3))
    throw new Error('Expected a 33-byte compressed public key.');
  const result = ecc.pointMultiply(point, scalar, true);
  if (!result) throw new Error('shared secret is infinity');
  return result;
}

/** Lifts a 32-byte x-only key to the even-Y point, as BIP-340/352 require. */
export function liftXOnlyEven(xOnly: Uint8Array): Point {
  if (xOnly.length !== 32) throw new Error('Expected a 32-byte x-only public key.');
  return Point.fromBytes(concatBytes(new Uint8Array([0x02]), xOnly));
}

export function sumPoints(points: Point[]): Point {
  if (points.length === 0) throw new Error('Cannot sum an empty set of points.');
  let sum = points[0];
  for (let i = 1; i < points.length; i += 1) sum = sum.add(points[i]);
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

/** Validated scalar and point predicates for wallet key import. */
export const isPrivateKey = (key: Uint8Array): boolean => ecc.isPrivate(key);
export const isPublicKey = (key: Uint8Array): boolean => ecc.isPoint(key);
export const schnorrSign = (hash: Uint8Array, key: Uint8Array, auxiliary?: Uint8Array): Uint8Array =>
  ecc.signSchnorr(hash, key, auxiliary);
export const schnorrVerify = (hash: Uint8Array, key: Uint8Array, signature: Uint8Array): boolean =>
  ecc.verifySchnorr(hash, key, signature);
