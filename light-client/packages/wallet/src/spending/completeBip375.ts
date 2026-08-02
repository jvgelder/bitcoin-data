import type { UnsignedPsbtPlan } from './psbt.js';
import {
  checkedBip375Envelope,
  acceptCompletedBip375,
  serializeBip375,
  psbtEntry,
  optionalPsbtValue,
} from './bip375Plan.js';
import { deriveOutputScriptsForScanKey } from './silentPayments.js';
import { computeInputHash } from 'sp-light-client-core/crypto';
import { liftXOnlyEven, sumPoints } from 'sp-light-client-core/crypto';
import { hexToBytes, assertNotAborted, awaitAbortable, yieldToTask } from '@bitcoindata/common';
import { snapshotSigningPlan } from './planSnapshot.js';
import type { SigningPrevout } from './signing.js';

export interface GlobalEcdhShare {
  share: Uint8Array;
  proof: Uint8Array;
}
export type EcdhShareProvider = (
  scanKey: Uint8Array,
  coins: readonly SigningPrevout[],
  signal?: AbortSignal,
) => GlobalEcdhShare | Promise<GlobalEcdhShare>;

export async function completeBip375Plan(
  intent: UnsignedPsbtPlan,
  provideShare: EcdhShareProvider,
  signal?: AbortSignal,
): Promise<UnsignedPsbtPlan> {
  assertNotAborted(signal);
  if (
    intent.psbtVersion !== 2 ||
    !intent.selectedUtxos.length ||
    intent.selectedUtxos.length > 100 ||
    !intent.expectedOutputs.length ||
    intent.expectedOutputs.length > 100 ||
    intent.psbtBase64.length > 1_000_000
  )
    throw new Error('Invalid BIP375 completion bounds');
  const plan = snapshotSigningPlan(intent),
    coins = plan.selectedUtxos,
    e = checkedBip375Envelope(plan.psbtBase64, plan);
  if (e.inputMaps.some((m) => optionalPsbtValue(m, 0x13) != null || optionalPsbtValue(m, 0x08) != null))
    throw new Error('Already signed BIP375 input');
  if (!plan.expectedOutputs.some((o) => o.silentPaymentInfo)) return acceptCompletedBip375(plan.psbtBase64, plan);
  const inputHash = computeInputHash(
    coins,
    sumPoints(coins.map((c) => liftXOnlyEven(hexToBytes(c.scriptPubKey).subarray(2)))),
  );
  e.globalMap.entries = e.globalMap.entries.filter((x) => x.keyType !== 0x07 && x.keyType !== 0x08);
  const scanKeys = [
    ...new Set(plan.expectedOutputs.flatMap((o) => (o.silentPaymentInfo ? [o.silentPaymentInfo.slice(0, 66)] : []))),
  ];
  for (const scanHex of scanKeys) {
    assertNotAborted(signal);
    const scan = hexToBytes(scanHex),
      supplied = await awaitAbortable(
        async () =>
          provideShare(
            scan.slice(),
            coins.map((c) => ({ txid: c.txid, vout: c.vout, valueSat: c.valueSat, scriptPubKey: c.scriptPubKey })),
            signal,
          ),
        signal,
      );
    if (
      !(supplied.share instanceof Uint8Array) ||
      supplied.share.length !== 33 ||
      !(supplied.proof instanceof Uint8Array) ||
      supplied.proof.length !== 64
    )
      throw new Error('Invalid BIP375 share/proof bounds');
    const share = new Uint8Array(supplied.share),
      proof = new Uint8Array(supplied.proof);
    e.globalMap.entries.push(psbtEntry(0x07, share, scan), psbtEntry(0x08, proof, scan));
    const codes = plan.expectedOutputs.flatMap((o, i) =>
      o.silentPaymentInfo?.startsWith(scanHex)
        ? [{ outputIndex: i, scanKey: scan, spendKey: hexToBytes(o.silentPaymentInfo.slice(66)) }]
        : [],
    );
    for (const output of deriveOutputScriptsForScanKey(share, inputHash, codes)) {
      const m = e.outputMaps[output.outputIndex];
      m.entries = m.entries.filter((x) => x.keyType !== 0x04);
      m.entries.push(psbtEntry(0x04, hexToBytes(output.scriptHex)));
    }
    await yieldToTask(signal);
  }
  assertNotAborted(signal);
  return acceptCompletedBip375(serializeBip375(e), plan);
}
