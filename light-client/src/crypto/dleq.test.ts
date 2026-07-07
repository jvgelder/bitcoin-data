import { describe, expect, it } from 'vitest';
import { generateDleqProof, verifyDleqProof } from './dleq';
import { Point, SECP256K1_ORDER, pointFromCompressed, scalarToBytes32, sumPoints } from './secp';
import { hexToBytes } from '../utils/bytes';
import { bip375Vectors as vectors } from '../fixtures/bip375Vectors';

const SECRET = hexToBytes('7e31eeeb1aa2597b6d63b357541461d75ddae76b7603d24619f5ebed9e88ec31');
const SCAN_KEY = hexToBytes('027a487fc19fb769877b8742d6ea18118f3c4e72b1ea8c6de602a7ad4a41dbe068');
const AUX = new Uint8Array(32).fill(7);

function publicKeyOf(secret: Uint8Array): Uint8Array {
  return Point.BASE.multiply(BigInt(`0x${Buffer.from(secret).toString('hex')}`)).toBytes(true);
}

describe('BIP-374 DLEQ proofs', () => {
  it('generates a proof that verifies (no message)', () => {
    const proof = generateDleqProof({ secret: SECRET, basePoint: SCAN_KEY, auxRand: AUX });
    expect(proof.length).toBe(64);
    const ecdhResult = pointFromCompressed(SCAN_KEY)
      .multiply(BigInt(`0x${Buffer.from(SECRET).toString('hex')}`))
      .toBytes(true);
    expect(
      verifyDleqProof({ publicKey: publicKeyOf(SECRET), basePoint: SCAN_KEY, ecdhResult, proof }),
    ).toBe(true);
  });

  it('binds the optional 32-byte message', () => {
    const message = new Uint8Array(32).fill(0xab);
    const proof = generateDleqProof({ secret: SECRET, basePoint: SCAN_KEY, auxRand: AUX, message });
    const ecdhResult = pointFromCompressed(SCAN_KEY)
      .multiply(BigInt(`0x${Buffer.from(SECRET).toString('hex')}`))
      .toBytes(true);
    const args = { publicKey: publicKeyOf(SECRET), basePoint: SCAN_KEY, ecdhResult, proof };
    expect(verifyDleqProof({ ...args, message })).toBe(true);
    expect(verifyDleqProof(args)).toBe(false);
    expect(verifyDleqProof({ ...args, message: new Uint8Array(32) })).toBe(false);
  });

  it('rejects tampered proofs, wrong results, and malformed scalars', () => {
    const proof = generateDleqProof({ secret: SECRET, basePoint: SCAN_KEY, auxRand: AUX });
    const ecdhResult = pointFromCompressed(SCAN_KEY)
      .multiply(BigInt(`0x${Buffer.from(SECRET).toString('hex')}`))
      .toBytes(true);
    const args = { publicKey: publicKeyOf(SECRET), basePoint: SCAN_KEY, ecdhResult, proof };

    const flipped = Uint8Array.from(proof);
    flipped[10] ^= 0x01;
    expect(verifyDleqProof({ ...args, proof: flipped })).toBe(false);

    const wrongResult = pointFromCompressed(SCAN_KEY).multiply(2n).toBytes(true);
    expect(verifyDleqProof({ ...args, ecdhResult: wrongResult })).toBe(false);

    // s >= n must be rejected outright.
    const sTooBig = Uint8Array.from(proof);
    sTooBig.set(scalarToBytes32(SECP256K1_ORDER), 32);
    expect(verifyDleqProof({ ...args, proof: sTooBig })).toBe(false);

    expect(verifyDleqProof({ ...args, proof: proof.slice(0, 63) })).toBe(false);
    expect(verifyDleqProof({ ...args, publicKey: new Uint8Array(33) })).toBe(false);
  });

  it('rejects invalid secrets and auxRand', () => {
    expect(() => generateDleqProof({ secret: new Uint8Array(32), basePoint: SCAN_KEY })).toThrow();
    expect(() => generateDleqProof({ secret: SECRET, basePoint: SCAN_KEY, auxRand: new Uint8Array(31) })).toThrow();
    expect(() => generateDleqProof({ secret: SECRET, basePoint: new Uint8Array(33) })).toThrow();
  });

  it('verifies every DLEQ proof in the BIP-375 vector set', () => {
    let verified = 0;
    for (const vector of vectors.valid) {
      const inputs = new Map(vector.supplementary.inputs.map((input) => [input.input_index, input]));
      for (const proof of vector.supplementary.sp_proofs ?? []) {
        const basePoint = hexToBytes(proof.scan_key);
        const ecdhResult = hexToBytes(proof.ecdh_share);
        const proofBytes = hexToBytes(proof.dleq_proof);
        let publicKey: Uint8Array;
        if (proof.input_index != null) {
          publicKey = hexToBytes(inputs.get(proof.input_index)!.public_key!);
        } else {
          // Global share: A is the sum of all eligible input public keys.
          const points = vector.supplementary.inputs
            .filter((input) => input.public_key && !isNumsTaprootInput(input))
            .map((input) => pointFromCompressed(hexToBytes(input.public_key!)));
          publicKey = sumPoints(points).toBytes(true);
        }
        expect(
          verifyDleqProof({ publicKey, basePoint, ecdhResult, proof: proofBytes }),
          `${vector.description} (input ${proof.input_index ?? 'global'})`,
        ).toBe(true);
        verified += 1;
      }
    }
    expect(verified).toBeGreaterThanOrEqual(50);
  });
});

const NUMS_SCRIPT_SUFFIX = '512050929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0';

function isNumsTaprootInput(input: { witness_utxo?: string }): boolean {
  return Boolean(input.witness_utxo && input.witness_utxo.endsWith(NUMS_SCRIPT_SUFFIX));
}
