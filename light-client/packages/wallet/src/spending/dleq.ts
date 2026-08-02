/**
 * BIP-374 Discrete Log Equality (DLEQ) proofs for secp256k1.
 *
 * A proof demonstrates that C = a·B for the same secret a used in A = a·G,
 * without revealing a. BIP-375 uses these so a Signer can prove its silent
 * payment ECDH shares were computed honestly.
 *
 * Verification adapted from Caravan PR #496 (MIT); see THIRD_PARTY.md in the wallet package.
 * Generation follows BIP-374; the host supplies auxiliary randomness.
 */
import {
  Point,
  SECP256K1_ORDER as N,
  bytesToScalar,
  mod,
  pointFromCompressed,
  scalarToBytes32,
  secretToScalar,
} from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { concatBytes } from '@bitcoindata/common';

const EMPTY = new Uint8Array(0);

export interface GenerateDleqProofArgs {
  /** The 32-byte secret a. */
  secret: Uint8Array;
  /** The 33-byte compressed base point B (e.g. a silent payment scan key). */
  basePoint: Uint8Array;
  /** Fresh 32-byte auxiliary randomness r supplied by the signer. */
  auxRand: Uint8Array;
  /** Optional 32-byte message m bound into the proof. */
  message?: Uint8Array;
}

export interface VerifyDleqProofArgs {
  /** The 33-byte compressed public key A = a·G. */
  publicKey: Uint8Array;
  /** The 33-byte compressed base point B. */
  basePoint: Uint8Array;
  /** The 33-byte compressed result C = a·B. */
  ecdhResult: Uint8Array;
  /** The 64-byte proof (e || s). */
  proof: Uint8Array;
  /** Optional 32-byte message m; must match the one used at generation. */
  message?: Uint8Array;
}

function normalizedMessage(message: Uint8Array | undefined): Uint8Array {
  if (message === undefined) return EMPTY;
  if (message.length !== 32) throw new Error('BIP-374 message must be 32 bytes when provided.');
  return message;
}

function challenge(A: Point, B: Point, C: Point, R1: Point, R2: Point, m: Uint8Array): Uint8Array {
  return taggedHash(
    'BIP0374/challenge',
    A.toBytes(true),
    B.toBytes(true),
    C.toBytes(true),
    Point.BASE.toBytes(true),
    R1.toBytes(true),
    R2.toBytes(true),
    m,
  );
}

/** GenerateProof(a, B, r, G, m) per BIP-374. Returns the 64-byte proof e || s. */
export function generateDleqProof(args: GenerateDleqProofArgs): Uint8Array {
  const a = secretToScalar(args.secret, 'BIP-374 secret');
  const B = pointFromCompressed(args.basePoint);
  const m = normalizedMessage(args.message);
  const auxRand = args.auxRand;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- public API: also guards untyped JavaScript callers
  if (auxRand?.length !== 32) throw new Error('BIP-374 auxRand must be 32 bytes.');

  const A = Point.BASE.multiply(a);
  const C = B.multiply(a);

  // t = bytes(32, a) XOR hash_BIP0374/aux(r)
  const auxHash = taggedHash('BIP0374/aux', auxRand);
  const t = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) t[i] = args.secret[i] ^ auxHash[i];

  const rand = taggedHash('BIP0374/nonce', concatBytes(t, A.toBytes(true), C.toBytes(true), m));
  const k = mod(bytesToScalar(rand), N);
  if (k === 0n) throw new Error('BIP-374 nonce reduced to zero; retry with fresh auxRand.');

  const R1 = Point.BASE.multiply(k);
  const R2 = B.multiply(k);

  const eBytes = challenge(A, B, C, R1, R2, m);
  const e = bytesToScalar(eBytes);
  const s = mod(k + mod(e, N) * a, N);
  const proof = concatBytes(eBytes, scalarToBytes32(s));

  // The spec mandates self-verification before returning the proof.
  if (!verifyDleqProofPoints(A, B, C, proof, m)) {
    throw new Error('Generated BIP-374 proof failed self-verification.');
  }
  return proof;
}

/** VerifyProof(A, B, C, proof, G, m) per BIP-374. */
export function verifyDleqProof(args: VerifyDleqProofArgs): boolean {
  try {
    const A = pointFromCompressed(args.publicKey);
    const B = pointFromCompressed(args.basePoint);
    const C = pointFromCompressed(args.ecdhResult);
    return verifyDleqProofPoints(A, B, C, args.proof, normalizedMessage(args.message));
  } catch {
    // A verifier answers false for malformed points, messages and proofs.
    return false;
  }
}

function verifyDleqProofPoints(A: Point, B: Point, C: Point, proof: Uint8Array, m: Uint8Array): boolean {
  if (proof.length !== 64) return false;
  const eBytes = proof.subarray(0, 32);
  const e = bytesToScalar(eBytes);
  const s = bytesToScalar(proof.subarray(32, 64));
  if (s >= N) return false;

  // Caravan's verification equations, adapted to our Noble API. Public
  // scalars may be zero: multiplyUnsafe returns ZERO, unlike multiply.
  const eReduced = mod(e, N);
  const R1 = Point.BASE.multiplyUnsafe(s).subtract(A.multiplyUnsafe(eReduced));
  const R2 = B.multiplyUnsafe(s).subtract(C.multiplyUnsafe(eReduced));
  if (R1.is0() || R2.is0()) return false;

  const expected = challenge(A, B, C, R1, R2, m);
  return expected.length === eBytes.length && expected.every((byte, index) => byte === eBytes[index]);
}
