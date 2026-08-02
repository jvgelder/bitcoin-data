import { describe, expect, it } from 'vitest';
import {
  computeEcdhShare,
  deriveOutputScriptsForScanKey,
  sumEcdhShares,
  sumPrivateKeys,
} from '@silent-payments/wallet/spending';
import { computeInputHash, serializeOutpoint } from 'sp-light-client-core/crypto';
import { generateDleqProof, verifyDleqProof } from '@silent-payments/wallet/spending';
import { pointFromCompressed, sumPoints } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { bip375Vector } from '../fixtures/bip375Vectors';

const singleInput = bip375Vector('can finalize: one P2PKH input single-signer').supplementary; // one P2PKH input, one SP output
const globalShare = bip375Vector('can finalize: two inputs single-signer using global ECDH share').supplementary; // two inputs, global ECDH share

describe('BIP-352 sending math (BIP-375 share form)', () => {
  it('serializes outpoints in consensus byte order', () => {
    const bytes = serializeOutpoint({ txid: 'ff'.repeat(31) + '01', vout: 2 });
    expect(bytes.length).toBe(36);
    expect(bytes[0]).toBe(0x01); // little-endian txid
    expect(bytes[32]).toBe(0x02); // little-endian vout
  });

  it('reproduces the per-input ECDH share from the upstream single-input case', () => {
    const input = singleInput.inputs[0];
    const proof = singleInput.sp_proofs![0];
    const share = computeEcdhShare(hexToBytes(input.private_key!), hexToBytes(proof.scan_key));
    expect(bytesToHex(share)).toBe(proof.ecdh_share);
  });

  it('reproduces the global ECDH share from summed private keys (upstream global-share case)', () => {
    const proof = globalShare.sp_proofs!.find((entry) => entry.input_index == null)!;
    const summedSecret = sumPrivateKeys(globalShare.inputs.map((input) => hexToBytes(input.private_key!)));
    const share = computeEcdhShare(summedSecret, hexToBytes(proof.scan_key));
    expect(bytesToHex(share)).toBe(proof.ecdh_share);
  });

  it('summed per-input shares equal the global share for the same inputs', () => {
    const scanKey = globalShare.sp_proofs![0].scan_key;
    const perInput = globalShare.inputs.map((input) =>
      computeEcdhShare(hexToBytes(input.private_key!), hexToBytes(scanKey)),
    );
    const global = globalShare.sp_proofs!.find((entry) => entry.input_index == null)!;
    expect(bytesToHex(sumEcdhShares(perInput))).toBe(global.ecdh_share);
  });

  it('derives the expected output script for the upstream single-input case', () => {
    const input = singleInput.inputs[0];
    const proof = singleInput.sp_proofs![0];
    const output = singleInput.outputs.find((entry) => entry.sp_v0_info)!;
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

  it('generates a signer-side DLEQ proof using explicit auxiliary entropy', () => {
    const input = singleInput.inputs[0];
    const proof = singleInput.sp_proofs![0];
    const generated = generateDleqProof({
      secret: hexToBytes(input.private_key!),
      basePoint: hexToBytes(proof.scan_key),
      auxRand: new Uint8Array(32).fill(7),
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
    const summed = sumPoints(globalShare.inputs.map((input) => pointFromCompressed(hexToBytes(input.public_key!))));
    const outpoints = globalShare.inputs.map((input) => ({ txid: input.prevout_txid, vout: input.prevout_index }));
    const forward = computeInputHash(outpoints, summed);
    const reversed = computeInputHash([...outpoints].reverse(), summed);
    expect(forward).toBe(reversed);
  });
});
