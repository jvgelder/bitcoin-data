import { describe, expect, it } from 'vitest';
import { bip352SharedSecretTweak, calculateScanPoint, Point } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';

const outpoints = [
  { txid: 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16', vout: 0 },
  { txid: 'a1075db55d416d3ca199f55b6084e2115b9345e16c5cf302fc80e9d5fbf5d48d', vout: 0 },
];

describe('public BIP352 scan-point API', () => {
  it('matches the official two-input receive vector, independent of ordering', () => {
    const keys = [
      hexToBytes('025a1e61f898173040e20616d43e9f496fba90338a39faa1ed98fcbaeee4dd9be5'),
      hexToBytes('03bd85685d03d111699b15d046319febe77f8de5286e9e512703cdee1bf3be3792'),
    ];
    const expected = '024ac253c216532e961988e2a8ce266a447c894c781e52ef6cee902361db960004';
    expect(bytesToHex(calculateScanPoint(outpoints, keys)!)).toBe(expected);
    expect(bytesToHex(calculateScanPoint([...outpoints].reverse(), [...keys].reverse())!)).toBe(expected);
  });

  it('returns null for an empty or infinity sum and permits intermediate infinity', () => {
    const positive = Point.BASE.toBytes(true);
    const negative = Point.BASE.negate().toBytes(true);
    expect(calculateScanPoint(outpoints, [])).toBeNull();
    expect(calculateScanPoint(outpoints, [positive, negative])).toBeNull();
    expect(calculateScanPoint(outpoints, [positive, negative, positive])).toEqual(
      calculateScanPoint(outpoints, [positive]),
    );
  });
});

describe('BIP352 shared-secret tweak', () => {
  it('hashes the compressed shared point and big-endian counter, including the final valid counter', () => {
    const shared = hexToBytes('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
    const scratch = new Uint8Array(4);
    expect(bytesToHex(bip352SharedSecretTweak(shared, 0, scratch))).toBe(
      '78d7ed6dee3ec99235e60856715eda4a5833e54517a49b69bbd1411aaacd0e6e',
    );
    expect(bytesToHex(bip352SharedSecretTweak(shared, 2322, scratch))).toBe(
      '34490f47cefe578956413fba1b144889db809a23f186e2c75fff597c589ee6cd',
    );
    expect(() => bip352SharedSecretTweak(shared, -1)).toThrow('counter');
    expect(() => bip352SharedSecretTweak(shared, 2323)).toThrow('counter');
    expect(() => bip352SharedSecretTweak(shared, 0, new Uint8Array(5))).toThrow('counter buffer');
  });
});
