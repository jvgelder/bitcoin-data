import { describe, expect, it } from 'vitest';
import {
  computeEcdhShare,
  computeInputHash,
  deriveOutputScriptsForScanKey,
  serializeOutpoint,
  sumEcdhShares,
  sumPrivateKeys,
} from './silentPayments';
import { generateDleqProof, verifyDleqProof } from '../crypto/dleq';
import { Point, pointFromCompressed, sumPoints } from '../crypto/secp';
import { bytesToHex, hexToBytes } from '../utils/bytes';
import { bip375Vectors as vectors } from '../fixtures/bip375Vectors';

const V0 = vectors.valid[0].supplementary; // one P2PKH input, one SP output
const V1 = vectors.valid[1].supplementary; // two inputs, global ECDH share

describe('BIP-352 sending math (BIP-375 share form)', () => {
  it('serializes outpoints in consensus byte order', () => {
    const bytes = serializeOutpoint({ txid: 'ff'.repeat(31) + '01', vout: 2 });
    expect(bytes.length).toBe(36);
    expect(bytes[0]).toBe(0x01); // little-endian txid
    expect(bytes[32]).toBe(0x02); // little-endian vout
  });

  it('reproduces the per-input ECDH share from vector 0', () => {
    const input = V0.inputs[0];
    const proof = V0.sp_proofs![0];
    const share = computeEcdhShare(hexToBytes(input.private_key!), hexToBytes(proof.scan_key));
    expect(bytesToHex(share)).toBe(proof.ecdh_share);
  });

  it('reproduces the global ECDH share from summed private keys (vector 1)', () => {
    const proof = V1.sp_proofs!.find((entry) => entry.input_index == null)!;
    const summedSecret = sumPrivateKeys(V1.inputs.map((input) => hexToBytes(input.private_key!)));
    const share = computeEcdhShare(summedSecret, hexToBytes(proof.scan_key));
    expect(bytesToHex(share)).toBe(proof.ecdh_share);
  });

  it('summed per-input shares equal the global share for the same inputs', () => {
    const scanKey = V1.sp_proofs![0].scan_key;
    const perInput = V1.inputs.map((input) => computeEcdhShare(hexToBytes(input.private_key!), hexToBytes(scanKey)));
    const global = V1.sp_proofs!.find((entry) => entry.input_index == null)!;
    expect(bytesToHex(sumEcdhShares(perInput))).toBe(global.ecdh_share);
  });

  it('derives the expected output script for vector 0', () => {
    const input = V0.inputs[0];
    const proof = V0.sp_proofs![0];
    const output = V0.outputs.find((entry) => entry.sp_v0_info)!;
    const inputHash = computeInputHash(
      [{ txid: input.prevout_txid, vout: input.prevout_index }],
      pointFromCompressed(hexToBytes(input.public_key!)),
    );
    const derived = deriveOutputScriptsForScanKey(hexToBytes(proof.ecdh_share), inputHash, [
      {
        outputIndex: output.output_index,
        scanKey: hexToBytes(output.sp_v0_info!.slice(0, 66)),
        spendKey: hexToBytes(output.sp_v0_info!.slice(66)),
      },
    ]);
    expect(derived).toHaveLength(1);
    expect(derived[0].scriptHex).toBe(output.script);
  });

  it('assigns k by lexicographic code order, tie-broken by output index', () => {
    const spendA = Point.BASE.multiply(5n).toBytes(true);
    const spendB = Point.BASE.multiply(6n).toBytes(true);
    const scan = Point.BASE.multiply(7n).toBytes(true);
    const share = Point.BASE.multiply(8n).toBytes(true);
    const [lower, higher] = [spendA, spendB].sort((a, b) => (bytesToHex(a) < bytesToHex(b) ? -1 : 1));
    const derived = deriveOutputScriptsForScanKey(share, 3n, [
      { outputIndex: 0, scanKey: scan, spendKey: higher },
      { outputIndex: 1, scanKey: scan, spendKey: lower },
    ]);
    // The lexicographically-lower code must receive k=0 despite its later index.
    expect(derived.find((entry) => entry.outputIndex === 1)?.k).toBe(0);
    expect(derived.find((entry) => entry.outputIndex === 0)?.k).toBe(1);
  });

  it('generates a fresh signer-side DLEQ proof that verifies against the vector keys', () => {
    const input = V0.inputs[0];
    const proof = V0.sp_proofs![0];
    const generated = generateDleqProof({
      secret: hexToBytes(input.private_key!),
      basePoint: hexToBytes(proof.scan_key),
    });
    expect(
      verifyDleqProof({
        publicKey: hexToBytes(input.public_key!),
        basePoint: hexToBytes(proof.scan_key),
        ecdhResult: hexToBytes(proof.ecdh_share),
        proof: generated,
      }),
    ).toBe(true);
  });

  it('input hash uses the lexicographically-smallest outpoint over all inputs', () => {
    const summed = sumPoints(V1.inputs.map((input) => pointFromCompressed(hexToBytes(input.public_key!))));
    const outpoints = V1.inputs.map((input) => ({ txid: input.prevout_txid, vout: input.prevout_index }));
    const forward = computeInputHash(outpoints, summed);
    const reversed = computeInputHash([...outpoints].reverse(), summed);
    expect(forward).toBe(reversed);
  });
});
