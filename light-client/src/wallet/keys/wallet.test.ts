import { describe, expect, it } from 'vitest';
import * as tinysecp from 'tiny-secp256k1';
import { bip352LabelTweak, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { testWallet } from '../../../tests/support/wallet';
import { decodeSilentPaymentAddress, isValidSilentPaymentAddress } from '@silent-payments/wallet/spending';
import { silentPaymentAddressForLabel } from 'sp-light-client-core/crypto';
import { importWalletKeyMaterial } from './walletKeys';

// BIP-352 test vector: "Simple send: two inputs" receiving keys.
const SCAN_PRIV = '0f694e068028a717f8af6b9411f9a133dd3565258714cc226594b34db90c1f2c';
const SPEND_PRIV = '9d6ad855ce3417ef84e836892e5a56392bfba05fa5d97ccea30e266f540e08b3';
const VECTOR_ADDRESS =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv';

describe('BIP-352 silent payment addresses', () => {
  it('derives the official test vector address', async () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    expect(silentPaymentAddressForLabel(keys, 1, 'mainnet')).toBe(VECTOR_ADDRESS);
  });

  it('normalizes uppercase imported keys before deriving the address', () => {
    const full = importWalletKeyMaterial({
      privateScanKey: SCAN_PRIV.toUpperCase(),
      privateSpendKey: SPEND_PRIV.toUpperCase(),
    });
    const watch = importWalletKeyMaterial({
      privateScanKey: SCAN_PRIV.toUpperCase(),
      spendPublicKey: full.spendPublicKey.toUpperCase(),
    });
    expect(full.privateScanKey).toBe(SCAN_PRIV);
    expect(full.privateSpendKey).toBe(SPEND_PRIV);
    expect(watch.spendPublicKey).toBe(full.spendPublicKey);
    expect(silentPaymentAddressForLabel(full, 1, 'mainnet')).toBe(VECTOR_ADDRESS);
    expect(silentPaymentAddressForLabel(watch, 1, 'mainnet')).toBe(VECTOR_ADDRESS);
  });

  it('round-trips decode back to the wallet keys', () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    const decoded = decodeSilentPaymentAddress(VECTOR_ADDRESS);
    expect(decoded.scanPublicKey).toBe(keys.scanPublicKey);
    expect(decoded.spendPublicKey).toBe(keys.spendPublicKey);
  });

  it('labeled addresses differ from the base address and still validate', async () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    const labeled = silentPaymentAddressForLabel(keys, 2, 'mainnet');
    expect(labeled).not.toBe(VECTOR_ADDRESS);
    expect(isValidSilentPaymentAddress(labeled)).toBe(true);
  });

  it('rejects corrupted and garbage addresses', () => {
    const corrupted = `${VECTOR_ADDRESS.slice(0, -1)}${VECTOR_ADDRESS.endsWith('v') ? 'w' : 'v'}`;
    expect(isValidSilentPaymentAddress(corrupted)).toBe(false);
    expect(isValidSilentPaymentAddress('sp1garbage')).toBe(false);
    expect(() => decodeSilentPaymentAddress(VECTOR_ADDRESS, 'testnet3')).toThrow(/network/);
  });

  it('rejects x-only public keys at import (parity ambiguity)', () => {
    const keys = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    expect(() =>
      importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, spendPublicKey: keys.spendPublicKey.slice(2) }),
    ).toThrow(/33-byte compressed/);
  });
  it('matches the wallet address label mapping', async () => {
    const wallet = testWallet();
    const scanSecret = scalarToBytes32(7n);
    const label = 3;
    const address = decodeSilentPaymentAddress(silentPaymentAddressForLabel(wallet, label + 1, 'regtest'));
    const expected = tinysecp.pointAddScalar(
      hexToBytes(wallet.spendPublicKey),
      scalarToBytes32(bip352LabelTweak(scanSecret, label)),
      true,
    )!;
    expect(address.spendPublicKey).toBe(bytesToHex(expected));
  });
});
