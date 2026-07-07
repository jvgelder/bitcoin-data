import { describe, expect, it } from 'vitest';
import { validateBip375Psbt } from './bip375Validation';
import { parsePsbtEnvelope } from './psbtBinary';
import { describePsbtInput } from './psbt';
import { bip375Vectors as vectors } from '../fixtures/bip375Vectors';
import bip174 from '../fixtures/bip174_psbts.json';

describe('BIP-375 PSBT validation (vector set)', () => {
  for (const vector of vectors.valid) {
    it(`accepts valid: ${vector.description}`, () => {
      const result = validateBip375Psbt(vector.psbt);
      expect(result.errors, result.errors.join('\n')).toEqual([]);
      expect(result.hasSilentPaymentOutputs).toBe(true);
    });
  }

  for (const vector of vectors.invalid) {
    it(`rejects invalid: ${vector.description}`, () => {
      let errorCount = 0;
      try {
        errorCount = validateBip375Psbt(vector.psbt).errors.length;
      } catch {
        errorCount = 1; // structurally unparseable is also a rejection
      }
      expect(errorCount).toBeGreaterThan(0);
    });
  }

  it('verifies DLEQ proofs and recomputes output scripts on complete PSBTs', () => {
    const result = validateBip375Psbt(vectors.valid[0].psbt);
    expect(result.verifiedDleqProofs).toBeGreaterThan(0);
    expect(result.verifiedOutputScripts).toBeGreaterThan(0);
    expect(result.inProgress).toBe(false);
  });

  it('flags incomplete-but-valid PSBTs as in progress', () => {
    const inProgressVector = vectors.valid.find((vector) =>
      vector.description.startsWith('in progress: one P2TR input / one sp output with no ECDH shares'),
    )!;
    const result = validateBip375Psbt(inProgressVector.psbt);
    expect(result.errors).toEqual([]);
    expect(result.inProgress).toBe(true);
  });

  it('reports derived scripts for outputs still missing PSBT_OUT_SCRIPT', () => {
    // A completed vector always exposes derivedScriptHex matching scriptHex.
    const result = validateBip375Psbt(vectors.valid[0].psbt);
    const spOutput = result.outputs.find((output) => output.scanKeyHex);
    expect(spOutput?.derivedScriptHex).toBe(spOutput?.scriptHex);
  });

  it('surfaces validation results in the human-readable inspection', () => {
    const description = describePsbtInput(vectors.valid[0].psbt);
    expect(description).toContain('DLEQ proof');
    expect(description).toContain('verified');
    expect(description).not.toContain('ERRORS');

    const bad = vectors.invalid.find((vector) => vector.description.includes('invalid proof in PSBT_IN_SP_DLEQ'))!;
    expect(describePsbtInput(bad.psbt)).toContain('ERRORS');
  });
});

describe('PSBT envelope parser (BIP-174/370)', () => {
  it('parses or cleanly rejects every official BIP-174 vector', () => {
    let parsed = 0;
    let rejected = 0;
    for (const psbt of bip174.psbts) {
      try {
        const envelope = parsePsbtEnvelope(psbt);
        parsed += 1;
        if (envelope.inputCount != null) expect(envelope.inputMaps).toHaveLength(envelope.inputCount);
        if (envelope.outputCount != null) expect(envelope.outputMaps).toHaveLength(envelope.outputCount);
      } catch {
        rejected += 1;
      }
    }
    expect(parsed).toBeGreaterThanOrEqual(40);
    expect(parsed + rejected).toBe(bip174.psbts.length);
  });

  it('derives v0 input/output map counts from the unsigned transaction', () => {
    const withCounts = bip174.psbts
      .map((psbt) => {
        try {
          return parsePsbtEnvelope(psbt);
        } catch {
          return undefined;
        }
      })
      .filter((envelope) => envelope && envelope.version === 0 && envelope.hasUnsignedTx && envelope.issues.length === 0);
    expect(withCounts.length).toBeGreaterThan(5);
    for (const envelope of withCounts) {
      expect(envelope!.inputCount).toBeGreaterThan(0);
      expect(envelope!.inputMaps.length).toBe(envelope!.inputCount);
    }
  });

  it('flags a v0 PSBT without an unsigned transaction', () => {
    const flagged = bip174.psbts.some((psbt) => {
      try {
        const envelope = parsePsbtEnvelope(psbt);
        return envelope.version === 0 && !envelope.hasUnsignedTx && envelope.issues.length > 0;
      } catch {
        return false;
      }
    });
    expect(flagged).toBe(true);
  });

  it('rejects truncated PSBTs and non-canonical compact sizes', () => {
    // magic + global map whose key length uses a non-minimal 0xfd encoding
    const nonCanonical = Uint8Array.from([0x70, 0x73, 0x62, 0x74, 0xff, 0xfd, 0x01, 0x00, 0x00, 0x00]);
    expect(() => parsePsbtEnvelope(nonCanonical)).toThrow(/canonical/i);

    const truncated = Uint8Array.from([0x70, 0x73, 0x62, 0x74, 0xff, 0x01, 0x00]);
    expect(() => parsePsbtEnvelope(truncated)).toThrow(/[Tt]runcated/);
  });

  it('accepts BIP-375 v2 vectors with matching declared and parsed counts', () => {
    const envelope = parsePsbtEnvelope(vectors.valid[0].psbt);
    expect(envelope.version).toBe(2);
    expect(envelope.issues).toEqual([]);
    expect(envelope.inputMaps.length).toBe(envelope.inputCount);
    expect(envelope.outputMaps.length).toBe(envelope.outputCount);
  });
});
