import { expect, it } from 'vitest';
import { networks, payments } from 'bitcoinjs-lib';
import { bitcoinNetwork } from 'sp-light-client-core/network';
import {
  detectPaymentInput,
  detectScriptType,
  parseBitcoinUri,
  parseManualAddressPayment,
  resolveScannedPaymentRequest,
} from '../wallet/payments/paymentRequest';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';
import { decodeSilentPaymentAddress } from '@silent-payments/wallet/spending';
import { silentPaymentAddressForLabel } from 'sp-light-client-core/crypto';

it('uses canonical network names and rejects unknown names rather than selecting mainnet', () => {
  expect(bitcoinNetwork('mainnet')).toBe(networks.bitcoin);
  for (const name of ['testnet3', 'testnet4', 'signet']) expect(bitcoinNetwork(name)).toBe(networks.testnet);
  expect(bitcoinNetwork('regtest')).toBe(networks.regtest);
  for (const name of ['bitcoin', 'testnet', 'unknown']) expect(() => bitcoinNetwork(name)).toThrow('unsupported');
});
it('validates standard recipient addresses against the selected network', () => {
  const testAddress = payments.p2wpkh({ hash: new Uint8Array(20).fill(1), network: networks.testnet }).address!;
  expect(detectScriptType(testAddress, 'testnet3')).toBe('p2wpkh');
  expect(detectScriptType(testAddress, 'testnet4')).toBe('p2wpkh');
  expect(detectScriptType(testAddress, 'mainnet')).toBe('unknown');
  expect(parseManualAddressPayment(testAddress, '0.001', undefined, false, 'testnet4').address).toBe(testAddress);
  expect(() => parseManualAddressPayment(testAddress, '0.001', undefined, false, 'mainnet')).toThrow(
    'active Bitcoin network',
  );
});
it('generates and checks Silent Payment prefixes for the selected network', async () => {
  const keys = importWalletKeyMaterial({
    privateScanKey: '01'.padStart(64, '0'),
    privateSpendKey: '02'.padStart(64, '0'),
  });
  const testAddress = silentPaymentAddressForLabel(keys, 1, 'testnet4');
  expect(testAddress.startsWith('tsp1')).toBe(true);
  expect(decodeSilentPaymentAddress(testAddress, 'testnet3').scanPublicKey).toBe(keys.scanPublicKey);
  await expect(resolveScannedPaymentRequest(testAddress, undefined, 'mainnet')).rejects.toThrow('network');
  await expect(resolveScannedPaymentRequest(testAddress, undefined, 'testnet4')).resolves.toMatchObject({
    detectedType: 'silent-payment',
  });
});

it('accepts standard address payment requests with or without amounts on the active network', async () => {
  const address = payments.p2wpkh({ hash: new Uint8Array(20).fill(2), network: networks.testnet }).address!;
  expect(detectPaymentInput(address, 'testnet4')).toMatchObject({ kind: 'address', scriptType: 'p2wpkh' });
  await expect(resolveScannedPaymentRequest(address, undefined, 'testnet4')).resolves.toMatchObject({
    address,
    detectedType: 'p2wpkh',
    amountSat: undefined,
  });
  await expect(
    resolveScannedPaymentRequest(`bitcoin:${address}?amount=0.00012345`, undefined, 'testnet4'),
  ).resolves.toMatchObject({ address, amountSat: 12345 });
  expect(() => parseBitcoinUri(`bitcoin:${address}`, 'bitcoin-uri', address, 'mainnet')).toThrow(
    'active Bitcoin network',
  );
  expect(() => parseBitcoinUri(`bitcoin:${address}?amount=0`, 'bitcoin-uri', address, 'testnet4')).toThrow(
    'greater than zero',
  );
});
