/** Canonical lowercase native Taproot script (OP_1, push 32, x-only key). */
export function isP2trScriptHex(value: unknown): value is string {
  return typeof value === 'string' && /^5120[0-9a-f]{64}$/.test(value);
}

/** Canonical lowercase SEC compressed public key encoding. */
export function isCompressedPubkeyHex(value: unknown): value is string {
  return typeof value === 'string' && /^0[23][0-9a-f]{64}$/.test(value);
}
