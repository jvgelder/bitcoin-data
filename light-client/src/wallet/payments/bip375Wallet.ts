import { completeBip375Plan } from '@silent-payments/wallet/spending';
import '../crypto/initBitcoinJs';
import { Point, mod, scalarToBytes32, secretToScalar, bip352LabelTweak } from 'sp-light-client-core/crypto';
import { generateDleqProof } from '@silent-payments/wallet/spending';
import { bytesToHex, hexToBytes, assertNotAborted } from '@bitcoindata/common';
import type { LightClientState } from '../types';
import { validateSigningCoins } from './localSigning';
import {
  deriveSigningSecret,
  createBip375Plan,
  checkedBip375Envelope,
  acceptCompletedBip375,
  optionalPsbtValue,
  computeEcdhShare,
  sumPrivateKeys,
  type CreatePsbtArgs,
  type PaymentRecipient,
  type UnsignedPsbtPlan,
} from '@silent-payments/wallet/spending';

export function createWalletBip375Plan<P extends PaymentRecipient>(
  args: CreatePsbtArgs<P>,
  state: LightClientState,
): UnsignedPsbtPlan {
  const wallet = state.walletKey;
  if (!wallet?.scanPublicKey || state.demo.enabled)
    throw new Error('Silent Payment construction requires a real wallet');
  const scan = hexToBytes(wallet.scanPublicKey),
    spend = hexToBytes(wallet.spendPublicKey);
  const scanSecret = hexToBytes(wallet.privateScanKey);
  if (bytesToHex(Point.BASE.multiply(secretToScalar(scanSecret, 'scan key')).toBytes(true)) !== wallet.scanPublicKey)
    throw new Error('Wallet scan keys disagree');
  const changeSpend = Point.fromBytes(spend).add(Point.BASE.multiply(bip352LabelTweak(scanSecret, 0)));
  if (changeSpend.is0()) throw new Error('Invalid change public key');
  const plan = createBip375Plan(args, {
    network: state.network,
    change: { scanPublicKey: bytesToHex(scan), spendPublicKey: bytesToHex(changeSpend.toBytes(true)) },
  });
  validateSigningCoins(plan, state);
  return plan;
}

export async function prepareBip375Locally(
  plan: UnsignedPsbtPlan,
  state: LightClientState,
  signal?: AbortSignal,
): Promise<UnsignedPsbtPlan> {
  assertNotAborted(signal);
  const coins = validateSigningCoins(plan, state),
    e = checkedBip375Envelope(plan.psbtBase64, plan);
  if (e.inputMaps.some((m) => optionalPsbtValue(m, 0x13) != null || optionalPsbtValue(m, 0x08) != null))
    throw new Error('Already signed BIP375 input');
  if (!plan.expectedOutputs.some((o) => o.silentPaymentInfo)) return acceptCompletedBip375(plan.psbtBase64, plan);
  const keys: Uint8Array[] = [];
  try {
    for (const [i, c] of coins.entries()) {
      assertNotAborted(signal);
      const secret = deriveSigningSecret(c, state.walletKey);
      keys.push(secret);
      if (Point.BASE.multiply(secretToScalar(secret, 'input key')).toBytes(true)[0] === 3)
        secret.set(scalarToBytes32(mod(-secretToScalar(secret, 'input key'))));
      if (i % 8 === 7) {
        await new Promise<void>((r) => setTimeout(r, 0));
        assertNotAborted(signal);
      }
    }
    const sum = sumPrivateKeys(keys);
    keys.push(sum);
    const completed = await completeBip375Plan(
      plan,
      (scan) => {
        const aux = new Uint8Array(32);
        try {
          globalThis.crypto.getRandomValues(aux);
          return {
            share: computeEcdhShare(sum, scan),
            proof: generateDleqProof({ secret: sum, basePoint: scan, auxRand: aux }),
          };
        } finally {
          aux.fill(0);
        }
      },
      signal,
    );
    assertNotAborted(signal);
    validateSigningCoins(completed, state);
    return completed;
  } finally {
    keys.forEach((k) => k.fill(0));
  }
}
