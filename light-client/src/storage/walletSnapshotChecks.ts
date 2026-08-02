import { isHash32Hex, isArray, isNonNegativeInteger as int } from '@bitcoindata/common';
import { MAX_ROWS } from './walletSnapshotTypes';

export { int };
export const text = (s: unknown): s is string => typeof s === 'string' && s.length <= 4096;
export const optionalInt = (n: unknown): n is number | null | undefined => n == null || int(n);
export const optionalHash = (s: unknown) => s == null || isHash32Hex(s);
export { hasAllowedKeys as only } from '@bitcoindata/common';
export const rows = (v: unknown) => (isArray(v) && v.length <= MAX_ROWS ? v : undefined);
export const pair = (p: unknown) => {
  if (!isArray(p) || p.length !== 2) return false;
  const [op, hash] = p;
  return typeof op === 'string' && /^[0-9a-f]{64}:\d+$/.test(op) && isHash32Hex(hash);
};
export { matchesPattern as hex } from '@bitcoindata/common';
export const oneOf = (v: unknown, options: string[]) => typeof v === 'string' && options.includes(v);
