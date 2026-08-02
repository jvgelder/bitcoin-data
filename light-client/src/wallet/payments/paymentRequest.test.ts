import { describe, expect, it } from 'vitest';
import { buildBitcoinUri, parseBitcoinUri, satsToBtcString } from './paymentRequest';

const VECTOR_ADDRESS =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv';

describe('BIP-21/72 payment request parsing', () => {
  it('rejects unknown required parameters and BIP-72 requests', () => {
    expect(() => parseBitcoinUri('bitcoin:1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2?req-foo=1')).toThrow(/req-/);
    expect(() => parseBitcoinUri('bitcoin:1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2?r=https%3A%2F%2Fx.test')).toThrow(
      /BIP-72/,
    );
  });

  it('parses amounts and splits the query at the first question mark', () => {
    const parsed = parseBitcoinUri('bitcoin:1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2?amount=0.001&label=a?b');
    expect(parsed.amountSat).toBe(100_000);
    expect(parsed.label).toBe('a?b');
    expect(() => parseBitcoinUri('bitcoin:1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2?amount=22000000')).toThrow(/supply/);
  });

  it('formats satoshi amounts as BIP-21 BTC decimals', () => {
    expect(satsToBtcString(100_000)).toBe('0.001');
    expect(satsToBtcString(150_000_000)).toBe('1.5');
    expect(satsToBtcString(2_100_000_000_000_000)).toBe('21000000');
    expect(() => satsToBtcString(0)).toThrow(/positive/);
    expect(() => satsToBtcString(2_100_000_000_000_001)).toThrow(/supply/);
    expect(() => satsToBtcString(1.5)).toThrow(/integer/);
  });

  it('builds BIP-21 URIs that round-trip through the parser', () => {
    const uri = buildBitcoinUri({
      address: VECTOR_ADDRESS,
      amountSat: 123_456,
      label: 'Coffee & cake',
      message: 'Invoice #42?',
    });
    expect(uri.startsWith(`bitcoin:${VECTOR_ADDRESS}?amount=0.00123456&`)).toBe(true);
    const parsed = parseBitcoinUri(uri);
    expect(parsed.address).toBe(VECTOR_ADDRESS);
    expect(parsed.amountSat).toBe(123_456);
    expect(parsed.label).toBe('Coffee & cake');
    expect(parsed.message).toBe('Invoice #42?');
    expect(parsed.detectedType).toBe('silent-payment');
  });

  it('builds bare URIs without parameters and rejects invalid inputs', () => {
    expect(buildBitcoinUri({ address: VECTOR_ADDRESS })).toBe(`bitcoin:${VECTOR_ADDRESS}`);
    expect(buildBitcoinUri({ address: VECTOR_ADDRESS, label: '   ' })).toBe(`bitcoin:${VECTOR_ADDRESS}`);
    expect(() => buildBitcoinUri({ address: 'sp1garbage' })).toThrow(/not valid|recognized/);
    expect(() => buildBitcoinUri({ address: VECTOR_ADDRESS, amountSat: -1 })).toThrow(/positive/);
  });
});
