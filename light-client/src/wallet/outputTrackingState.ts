import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import {
  recoverMatches,
  verifyFullBlock,
  verifySpend,
  type ConfirmedOutput,
  type ReceiveScanResult,
} from 'sp-light-client-core/scanning';
import type { LightClientState } from './types';
import type { WalletOutputState } from '@silent-payments/wallet/accounting';
import { addEvent } from './eventState';

export function trackUid(state: LightClientState, uid: number): LightClientState {
  if (state.walletOutputs.some((output) => output.uid === uid)) {
    return state;
  }

  const output: WalletOutputState = {
    uid,
    status: 'tracked',
    addedAt: new Date().toISOString(),
  };

  return {
    ...state,
    walletOutputs: [...state.walletOutputs, output].sort((a, b) => a.uid - b.uid),
    events: addEvent(state.events, 'info', `Tracking UID ${uid}`),
  };
}

export function untrackUid(state: LightClientState, uid: number): LightClientState {
  if (state.walletOutputs.some((output) => output.uid === uid && output.silentPayment)) return state;
  return {
    ...state,
    walletOutputs: state.walletOutputs.filter((output) => output.uid !== uid),
    events: addEvent(state.events, 'info', `Removed UID ${uid}`),
  };
}

/** Merge an exact recovered outpoint without dropping existing spend evidence or reservations. */
function mergeRecoveredOutput(
  previous: WalletOutputState | undefined,
  confirmedOutput: ConfirmedOutput,
): WalletOutputState {
  const previousOutput = previous?.confirmedOutput;
  if (
    previousOutput &&
    (previousOutput.txid !== confirmedOutput.txid ||
      previousOutput.vout !== confirmedOutput.vout ||
      previousOutput.creationBlockHash !== confirmedOutput.creationBlockHash)
  ) {
    throw new Error('canonical tID is already bound to another recovered output');
  }
  const spendingTxid = confirmedOutput.sameBlockSpendingTxid;
  return {
    ...previous,
    uid: confirmedOutput.tid,
    addedAt: previous?.addedAt ?? new Date().toISOString(),
    confirmedOutput,
    status: spendingTxid ? 'confirmed-spent' : (previous?.status ?? 'tracked'),
    confirmedSpendingBlock: spendingTxid
      ? {
          height: confirmedOutput.creationHeight,
          hash: confirmedOutput.creationBlockHash,
          txid: spendingTxid,
        }
      : previous?.confirmedSpendingBlock,
  };
}

export function trackRecoveredOutputs(
  state: LightClientState,
  light: DecodedLightBlock,
  rawBlock: Uint8Array,
  candidateScripts: string[],
): LightClientState {
  const recovered = recoverMatches(light, verifyFullBlock(light, rawBlock), candidateScripts);
  const outputs = new Map(state.walletOutputs.map((output) => [output.uid, output]));
  for (const confirmedOutput of recovered) {
    outputs.set(confirmedOutput.tid, mergeRecoveredOutput(outputs.get(confirmedOutput.tid), confirmedOutput));
  }
  return {
    ...state,
    walletOutputs: [...outputs.values()].sort((a, b) => a.uid - b.uid),
    events: addEvent(
      state.events,
      'info',
      `Recovered ${recovered.length} exact output match${recovered.length === 1 ? '' : 'es'} from verified block ${light.height}. Spentness verification is required before spending.`,
    ),
  };
}

/** Receive scanner results have passed exact block/script verification before this reducer. */
export function applyReceiveScans(state: LightClientState, scans: ReceiveScanResult[]): LightClientState {
  const outputs = new Map(state.walletOutputs.map((output) => [output.uid, output]));
  let discovered = 0;
  for (const scan of scans)
    for (const match of scan.outputs) {
      const { silentPayment, ...confirmedOutput } = match;
      if (match.creationHeight !== scan.height || match.creationBlockHash !== scan.blockHash)
        throw new Error('receive scan block mismatch');
      const previous = outputs.get(match.tid);
      const recoveredOutput = mergeRecoveredOutput(previous, confirmedOutput);
      if (previous?.silentPayment && previous.silentPayment.spendTweak !== silentPayment.spendTweak)
        throw new Error('receive derivation changed');
      if (!previous?.silentPayment) discovered += 1;
      outputs.set(match.tid, { ...recoveredOutput, silentPayment });
    }
  return {
    ...state,
    walletOutputs: [...outputs.values()].sort((a, b) => a.uid - b.uid),
    events: discovered
      ? addEvent(
          state.events,
          'success',
          `Detected ${discovered} Silent Payment output${discovered === 1 ? '' : 's'} in verified blocks. Spentness must be verified before spending.`,
        )
      : state.events,
  };
}

export function confirmRecoveredSpend(
  state: LightClientState,
  uid: number,
  light: DecodedLightBlock,
  rawBlock: Uint8Array,
): LightClientState {
  const output = state.walletOutputs.find((candidate) => candidate.uid === uid);
  if (!output?.confirmedOutput) throw new Error('spend confirmation requires a recovered exact outpoint');
  const txid = verifySpend(light, rawBlock, output.confirmedOutput);
  return reconcileWalletAccounting<LightClientState>({
    ...state,
    walletOutputs: state.walletOutputs.map((output) =>
      output.uid === uid
        ? {
            ...output,
            status: 'confirmed-spent',
            confirmedSpendingBlock: { height: light.height, hash: light.block_hash, txid },
          }
        : output,
    ),
    events: addEvent(state.events, 'success', `Confirmed spend for UID ${uid}`),
  });
}
