import { describe, expect, it } from 'vitest';
import {
  decodeSilentPaymentAddress,
  isValidSilentPaymentAddress,
  silentPaymentAddressForLabel,
} from './silentPaymentAddress';
import { importWalletKeyMaterial } from './walletKeys';
import { decryptBackupText, encryptBackupText } from './backup';
import { buildBitcoinUri, parseBitcoinUri, satsToBtcString } from '../payments/paymentRequest';

// BIP-352 test vector: "Simple send: two inputs" receiving keys.
const SCAN_PRIV = '0f694e068028a717f8af6b9411f9a133dd3565258714cc226594b34db90c1f2c';
const SPEND_PRIV = '9d6ad855ce3417ef84e836892e5a56392bfba05fa5d97ccea30e266f540e08b3';
const VECTOR_ADDRESS =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv';

describe('BIP-352 silent payment addresses', () => {
  it('derives the official test vector address', async () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    await expect(silentPaymentAddressForLabel(keys, 1, 'bitcoin')).resolves.toBe(VECTOR_ADDRESS);
  });

  it('round-trips decode back to the wallet keys', () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    const decoded = decodeSilentPaymentAddress(VECTOR_ADDRESS);
    expect(decoded.scanPublicKey).toBe(keys.scanPublicKey);
    expect(decoded.spendPublicKey).toBe(keys.spendPublicKey);
  });

  it('labeled addresses differ from the base address and still validate', async () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    const labeled = await silentPaymentAddressForLabel(keys, 2, 'bitcoin');
    expect(labeled).not.toBe(VECTOR_ADDRESS);
    expect(isValidSilentPaymentAddress(labeled)).toBe(true);
  });

  it('rejects corrupted and garbage addresses', () => {
    const corrupted = `${VECTOR_ADDRESS.slice(0, -1)}${VECTOR_ADDRESS.endsWith('v') ? 'w' : 'v'}`;
    expect(isValidSilentPaymentAddress(corrupted)).toBe(false);
    expect(isValidSilentPaymentAddress('sp1garbage')).toBe(false);
    expect(() => decodeSilentPaymentAddress(VECTOR_ADDRESS, 'testnet')).toThrow(/network/);
  });

  it('rejects x-only public keys at import (parity ambiguity)', () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    expect(() =>
      importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, spendPublicKey: keys.spendPublicKey.slice(2) }),
    ).toThrow(/33-byte compressed/);
  });
});

describe('backup encryption', () => {
  it('round-trips, records the KDF cost, and rejects tampering', async () => {
    const encrypted = await encryptBackupText('secret keys here', 'hunter22');
    const parsed = JSON.parse(encrypted) as Record<string, unknown>;
    expect(parsed.iterations).toBe(600_000);
    await expect(decryptBackupText(parsed, 'hunter22')).resolves.toBe('secret keys here');
    await expect(decryptBackupText({ ...parsed, iterations: 1 }, 'hunter22')).rejects.toThrow(/range/);
    await expect(decryptBackupText(parsed, 'wrong')).rejects.toThrow(/passphrase|modified/);
  });
});

describe('BIP-21/72 payment request parsing', () => {
  it('rejects unknown required parameters and BIP-72 requests', () => {
    expect(() => parseBitcoinUri('bitcoin:1NS17iag9jJgTHD1VXjvLCEnZuQ3rJDE9L?req-foo=1')).toThrow(/req-/);
    expect(() => parseBitcoinUri('bitcoin:1NS17iag9jJgTHD1VXjvLCEnZuQ3rJDE9L?r=https%3A%2F%2Fx.test')).toThrow(/BIP-72/);
  });

  it('parses amounts and splits the query at the first question mark', () => {
    const parsed = parseBitcoinUri('bitcoin:1NS17iag9jJgTHD1VXjvLCEnZuQ3rJDE9L?amount=0.001&label=a?b');
    expect(parsed.amountSat).toBe(100_000);
    expect(parsed.label).toBe('a?b');
    expect(() => parseBitcoinUri('bitcoin:1NS17iag9jJgTHD1VXjvLCEnZuQ3rJDE9L?amount=22000000')).toThrow(/supply/);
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
