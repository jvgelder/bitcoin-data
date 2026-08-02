import { expect, it } from 'vitest';
import { errorMessage, isBoundedInteger, isHash32Hex, isHex } from '@bitcoindata/common';

it('keeps canonical lowercase hash and safe integer boundaries', () => {
  expect(isHash32Hex('ab'.repeat(32))).toBe(true);
  expect(isHash32Hex('AB'.repeat(32))).toBe(false);
  expect(isHash32Hex(null)).toBe(false);
  expect(isHex('AB')).toBe(true);
  expect(isHex('')).toBe(false);
  expect(isBoundedInteger(42, 42)).toBe(true);
  expect(isBoundedInteger('42', 42)).toBe(false);
  expect(isBoundedInteger(43, 42)).toBe(false);
  expect(isBoundedInteger(-1, 42)).toBe(false);
  expect(errorMessage(new Error('failed'))).toBe('failed');
  expect(errorMessage('failed')).toBe('failed');
});
