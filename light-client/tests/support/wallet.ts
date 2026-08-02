import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';
import { importWalletKeyMaterial } from '../../src/wallet/keys/walletKeys';

export function testWallet(scan = 7n, spend = 13n) {
  return importWalletKeyMaterial({
    privateScanKey: bytesToHex(scalarToBytes32(scan)),
    privateSpendKey: bytesToHex(scalarToBytes32(spend)),
  });
}

export function testWatchOnlyWallet(scan = 7n, spend = 13n) {
  return importWalletKeyMaterial({
    privateScanKey: bytesToHex(scalarToBytes32(scan)),
    spendPublicKey: bytesToHex(Point.BASE.multiply(spend).toBytes(true)),
  });
}
