import { describe, expect, it } from 'vitest';
import { mempoolFingerprint } from 'sp-light-client-core/scanning';
import { isCompressedPubkeyHex, isP2trScriptHex } from 'sp-light-client-core/encoding';

describe('canonical Bitcoin hex encodings', () => {
  it('rejects uppercase candidate scripts at the mempool fingerprint boundary', () => {
    expect(() => mempoolFingerprint('01'.repeat(32), '5120' + 'AB'.repeat(32))).toThrow('lowercase hex');
  });

  it('accepts lowercase encodings and rejects uppercase or malformed values', () => {
    for (const [validate, prefix] of [
      [isP2trScriptHex, '5120'],
      [isCompressedPubkeyHex, '02'],
    ] as const) {
      expect(validate(prefix + 'ab'.repeat(32))).toBe(true);
      expect(validate(prefix + 'AB'.repeat(32))).toBe(false);
      expect(validate(prefix + 'ab'.repeat(31))).toBe(false);
      expect(validate(null)).toBe(false);
    }
    expect(isCompressedPubkeyHex('03' + 'ab'.repeat(32))).toBe(true);
    expect(isCompressedPubkeyHex('04' + 'ab'.repeat(32))).toBe(false);
  });
});
