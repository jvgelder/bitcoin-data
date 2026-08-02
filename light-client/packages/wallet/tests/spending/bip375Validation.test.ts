import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import provenance from '../fixtures/bip375-provenance.json';
import { describe, expect, it } from 'vitest';
import { validateBip375Psbt } from '@silent-payments/wallet/spending';
import {
  parsePsbtEnvelope,
  serializeBip375,
  PSBT_IN_PARTIAL_SIG,
  PSBT_OUT_SCRIPT,
  PSBT_OUT_SP_V0_INFO,
} from '@silent-payments/wallet/spending';
import { describePsbtInput } from '@silent-payments/wallet/spending';
import { bip375Vectors as vectors, bip375Vector } from '../fixtures/bip375Vectors';
import bip174 from '../fixtures/bip174_psbts.json';
const complete = bip375Vector('can finalize: one P2PKH input single-signer');

describe('BIP-375 PSBT validation (vector set)', () => {
  for (const vector of vectors.valid) {
    it(`accepts valid: ${vector.description}`, () => {
      const result = validateBip375Psbt(vector.psbt);
      if (vector.checks) {
        expect(vector.checks).toEqual(['input_eligibility']);
        expect(result.inputEligibilityErrors).toEqual([]);
        // The isolated OP_2 fixture need not pass share coverage or output derivation.
        expect(result.errors.length).toBeGreaterThan(0);
      } else expect(result.errors, result.errors.join('\n')).toEqual([]);
      expect(result.hasSilentPaymentOutputs).toBe(true);
    });
  }

  for (const vector of vectors.invalid) {
    it(`rejects invalid: ${vector.description}`, () => {
      let result: ReturnType<typeof validateBip375Psbt> | undefined;
      try {
        result = validateBip375Psbt(vector.psbt);
      } catch {
        /* malformed envelope rejects */
      }
      if (vector.checks) {
        expect(vector.checks).toEqual(['input_eligibility']);
        expect(result).toBeDefined();
        expect(result!.inputEligibilityErrors.length).toBeGreaterThan(0);
      }
      const errorCount = result ? result.errors.length : 1;
      expect(errorCount).toBeGreaterThan(0);
    });
  }

  it('verifies DLEQ proofs and recomputes output scripts on complete PSBTs', () => {
    const result = validateBip375Psbt(complete.psbt);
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

  it('reports the derived script for a completed silent payment output', () => {
    const result = validateBip375Psbt(complete.psbt);
    const spOutput = result.outputs.find((output) => output.scanKeyHex);
    expect(spOutput?.scriptHex).toMatch(/^5120[0-9a-f]{64}$/);
    expect(spOutput?.derivedScriptHex).toBe(spOutput?.scriptHex);
  });

  it('reports the derived script when the output script is absent', () => {
    const envelope = parsePsbtEnvelope(complete.psbt);
    const output = envelope.outputMaps.find((map) =>
      map.entries.some((entry) => entry.keyType === PSBT_OUT_SP_V0_INFO),
    )!;
    const original = output.entries.find((entry) => entry.keyType === PSBT_OUT_SCRIPT)!;
    expect(original.value).toHaveLength(34);
    output.entries = output.entries.filter((entry) => entry.keyType !== PSBT_OUT_SCRIPT);
    for (const map of envelope.inputMaps)
      map.entries = map.entries.filter((entry) => entry.keyType !== PSBT_IN_PARTIAL_SIG);
    const result = validateBip375Psbt(serializeBip375(envelope));
    const spOutput = result.outputs.find((entry) => entry.scanKeyHex);
    expect(result.errors).toEqual([]);
    expect(spOutput?.scriptHex).toBeUndefined();
    expect(spOutput?.derivedScriptHex).toBe(Buffer.from(original.value).toString('hex'));
    expect(result.inProgress).toBe(true);
  });

  it('surfaces validation results in the human-readable inspection', () => {
    const description = describePsbtInput(complete.psbt);
    expect(description).toContain('DLEQ proof');
    expect(description).toContain('verified');
    expect(description).not.toContain('ERRORS');

    const bad = vectors.invalid.find((vector) => vector.description.includes('invalid proof in PSBT_IN_SP_DLEQ'))!;
    expect(describePsbtInput(bad.psbt)).toContain('ERRORS');
  });
});

describe('PSBT envelope parser (BIP-174/370)', () => {
  it('smoke-tests the parser against the BIP-174 corpus and checks parsed map counts', () => {
    let parsed = 0;
    let rejected = 0;
    for (const psbt of bip174.psbts) {
      let envelope: ReturnType<typeof parsePsbtEnvelope>;
      try {
        envelope = parsePsbtEnvelope(psbt);
      } catch {
        rejected += 1;
        continue;
      }
      parsed += 1;
      if (envelope.inputCount != null && envelope.outputCount != null) {
        expect(envelope.inputMaps).toHaveLength(envelope.inputCount);
        expect(envelope.outputMaps).toHaveLength(envelope.outputCount);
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
      .filter((envelope) => envelope?.version === 0 && envelope.hasUnsignedTx && envelope.issues.length === 0);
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
    const envelope = parsePsbtEnvelope(complete.psbt);
    expect(envelope.version).toBe(2);
    expect(envelope.issues).toEqual([]);
    expect(envelope.inputMaps.length).toBe(envelope.inputCount);
    expect(envelope.outputMaps.length).toBe(envelope.outputCount);
  });
});

it('uses the exact licensed, revision-pinned upstream BIP375 corpus', () => {
  const bytes = readFileSync(new URL('../fixtures/bip375_vectors.json', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(provenance.sha256);
  expect(provenance.revision).toMatch(/^[0-9a-f]{40}$/);
  expect(vectors.version).toBe(provenance.version);
  expect(vectors.valid.length).toBe(provenance.valid_cases);
  expect(vectors.invalid.length).toBe(provenance.invalid_cases);
  expect(readFileSync(new URL('../fixtures/BIP375-LICENSE.txt', import.meta.url), 'utf8')).toContain(
    'Copyright (c) 2026 Ron',
  );
});
