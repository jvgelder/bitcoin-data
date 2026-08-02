import { bip352LabelTweak } from './bip352.js';
import { Point } from './secp.js';
import { silentPaymentHrp } from '../network.js';
import { isCompressedPubkeyHex } from '../encoding/index.js';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { bech32mEncode, convertBits } from './bech32m.js';

/** BIP-352 Silent Payment addresses use an extended 1023-character bech32m limit. */

export function silentPaymentAddressForLabel(
  walletKey: { scanPublicKey?: string; spendPublicKey: string; privateScanKey: string },
  labelId: number,
  network?: string,
): string {
  const hrp = silentPaymentHrp(network);
  const scanPublicKey = requireCompressedPublicKey(walletKey.scanPublicKey, 'scan public key');
  const spendPublicKey = requireCompressedPublicKey(walletKey.spendPublicKey, 'spend public key');
  const labelNumber = walletLabelIdToBip352Label(labelId);
  const labeledSpendPublicKey =
    labelNumber > 0 ? addBip352LabelTweak(spendPublicKey, walletKey.privateScanKey, labelNumber) : spendPublicKey;
  return bech32mEncode(hrp, [
    0,
    ...convertBits([...hexToBytes(scanPublicKey), ...hexToBytes(labeledSpendPublicKey)], 8, 5, true),
  ]);
}

export function walletLabelIdToBip352Label(labelId: number): number {
  if (!Number.isInteger(labelId) || labelId < 0) {
    throw new Error('Wallet label id must be a non-negative integer.');
  }
  // Label ids 0/1 map to the base (unlabeled) address; BIP-352 label m=0 is
  // reserved for change and must never be handed out in an address.
  return labelId <= 1 ? 0 : labelId - 1;
}

function addBip352LabelTweak(spendPublicKey: string, privateScanKey: string, labelNumber: number): string {
  if (!Number.isInteger(labelNumber) || labelNumber <= 0 || labelNumber >= 2 ** 32)
    throw new Error('BIP352 receiving address label must be in [1, 2^32)');
  const tweak = bip352LabelTweak(hexToBytes(privateScanKey), labelNumber);
  const labeled = Point.fromBytes(hexToBytes(spendPublicKey)).add(Point.BASE.multiply(tweak));
  if (labeled.is0()) throw new Error('Unable to apply Silent Payment label tweak to spend public key.');
  return bytesToHex(labeled.toBytes(true));
}

function requireCompressedPublicKey(value: string | undefined, label: string): string {
  if (!isCompressedPubkeyHex(value)) {
    throw new Error(
      `Missing or invalid ${label}: a lowercase 33-byte compressed key (02/03 prefix) is required. ` +
        'X-only keys are not accepted because the point parity changes the derived Silent Payment address.',
    );
  }
  return value;
}
