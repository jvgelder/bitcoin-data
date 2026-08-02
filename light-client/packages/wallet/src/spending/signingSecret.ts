import { isCompressedPubkeyHex } from 'sp-light-client-core/encoding';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import {
  Point,
  mod,
  scalarToBytes32,
  secretToScalar,
  bip352LabelTweak,
  bip352SharedSecretTweak,
  BIP352_K_MAX,
} from 'sp-light-client-core/crypto';
import type { WalletSpendableUtxo } from '../accounting/types.js';

export interface SigningKeyMaterial {
  mode: string;
  source: string;
  privateScanKey: string;
  privateSpendKey?: string;
  spendPublicKey: string;
}

/** BIP352 Q = B_spend + (t_k + label)G. No BIP86/TapTweak is applied to this output key. */
export function deriveSigningSecret(coin: WalletSpendableUtxo, wallet: SigningKeyMaterial | undefined): Uint8Array {
  const receive = coin.silentPayment;
  if (!receive) throw new Error('Missing receive derivation');
  if (wallet?.mode !== 'full-private' || !wallet.privateSpendKey || wallet.source === 'demo')
    throw new Error('Local signing requires real private spend keys');
  const spend = secretToScalar(hexToBytes(wallet.privateSpendKey), 'spend key');
  if (bytesToHex(Point.BASE.multiply(spend).toBytes(true)) !== wallet.spendPublicKey)
    throw new Error('Wallet spend keys disagree');
  if (
    !isCompressedPubkeyHex(receive.scanPoint) ||
    !Number.isInteger(receive.k) ||
    receive.k < 0 ||
    receive.k >= BIP352_K_MAX ||
    (receive.label != null && (!Number.isInteger(receive.label) || receive.label < 0 || receive.label > 0xffffffff)) ||
    receive.isChange !== (receive.label === 0)
  )
    throw new Error('Invalid receive derivation');
  const scanBytes = hexToBytes(wallet.privateScanKey);
  const scan = secretToScalar(scanBytes, 'scan key');
  const shared = Point.fromBytes(hexToBytes(receive.scanPoint)).multiply(scan).toBytes(true);
  const tweak = secretToScalar(bip352SharedSecretTweak(shared, receive.k), 'receive tweak');
  const label = receive.label == null ? 0n : bip352LabelTweak(scanBytes, receive.label);
  const total = mod(tweak + label),
    secret = mod(spend + total);
  if (!secret || bytesToHex(scalarToBytes32(total)) !== receive.spendTweak)
    throw new Error('Receive signing tweak disagrees');
  const publicKey = Point.BASE.multiply(secret).toBytes(true);
  if (
    bytesToHex(publicKey) !== receive.outputPublicKey ||
    `5120${bytesToHex(publicKey.subarray(1))}` !== coin.scriptPubKey
  )
    throw new Error('Receive signing key disagrees with verified output');
  return scalarToBytes32(secret);
}
