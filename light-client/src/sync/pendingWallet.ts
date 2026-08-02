import type { VerifiedBlock } from 'sp-light-client-core/scanning';
import { mempoolNetwork } from 'sp-light-client-core/scanning';
import { ProcessingBudget } from 'sp-light-client/resources';
import { hexToBytes, own } from '@bitcoindata/common';
import { sameReplayInputs } from './reorg';
import type { LightClientState } from '../wallet/types';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import {
  applyLifecycleBlock,
  createLifecycleState,
  resetLifecycleChain,
  trackLifecycleTransaction,
  pruneFinalizedLifecycle,
} from './mempoolLifecycle';

/** Local raw transactions are evidence of intent, never evidence of network acceptance. */
export function trackPendingWallet(state: LightClientState): LightClientState {
  const budget = new ProcessingBudget();
  budget.consume(state.transactions.length);
  let lifecycle = state.mempoolLifecycle;
  for (const tx of state.transactions) {
    if (tx.demo || !tx.rawTxHex || tx.blockHeight != null || tx.confirmedConflict) continue;
    lifecycle ??= createLifecycleState(mempoolNetwork(state.network));
    budget.consume(Math.ceil(tx.rawTxHex.length / 64));
    if (!/^(?:[0-9a-f]{2}){10,4000000}$/.test(tx.rawTxHex)) throw new Error('invalid pending raw transaction');
    const raw = hexToBytes(tx.rawTxHex);
    budget.consume(Object.values(lifecycle.tracked).reduce((count, row) => count + row.inputs.length + 1, 0));
    lifecycle = trackLifecycleTransaction(lifecycle, raw, tx.txid);
  }
  return lifecycle ? { ...state, mempoolLifecycle: lifecycle } : state;
}
export function needsPendingBody(state: LightClientState): boolean {
  return (
    state.transactions.some(
      (tx) =>
        !tx.demo &&
        tx.rawTxHex &&
        (!!state.reorgPending ||
          (tx.blockHeight == null && !tx.confirmedConflict && !state.mempoolLifecycle?.tracked[tx.txid]?.confirmation)),
    ) || Object.values(state.mempoolLifecycle?.tracked ?? {}).some((tx) => !tx.confirmation)
  );
}
/** Pending discoveries must survive creation/spending in a single frozen range. */
export function pendingSyncProfile(
  state: LightClientState,
  profile: LightClientState['profile'],
): LightClientState['profile'] {
  return needsPendingBody(state) || !!state.unconfirmedMempool?.matches.length
    ? { ...profile, cutthrough: false, cutthroughStart: undefined }
    : profile;
}
/** Called only inside header-verified, atomic wallet pages. Mempool absence never releases inputs. */
export function applyPendingWalletBlock(
  state: LightClientState,
  light: DecodedLightBlock,
  verified: VerifiedBlock,
): LightClientState {
  let lifecycle = state.mempoolLifecycle;
  if (!lifecycle || !Object.keys(lifecycle.tracked).length) return state;
  if (!lifecycle.chain)
    lifecycle =
      light.height === 0
        ? { ...lifecycle, chain: { height: -1, hash: light.previous_block_hash }, undo: [] }
        : resetLifecycleChain(lifecycle, { height: light.height - 1, hash: light.previous_block_hash });
  lifecycle = applyLifecycleBlock(lifecycle, light, verified);
  const transactions = state.transactions.map((tx) => {
    const row = own(lifecycle.tracked, tx.txid);
    if (tx.demo || !row?.confirmation) return tx;
    if (row.status === 'confirmed-conflict')
      return { ...tx, source: 'scanner' as const, confirmedConflict: { ...row.confirmation } };
    if (row.status !== 'confirmed') return tx;
    return {
      ...tx,
      confirmedConflict: undefined,
      source: 'scanner' as const,
      blockHeight: row.confirmation.height,
      blockHash: row.confirmation.hash,
      confirmations: light.height - row.confirmation.height + 1,
    };
  });
  return { ...state, transactions, mempoolLifecycle: pruneFinalizedLifecycle(lifecycle) };
}

/** Active-provider selection may change on fallback; provider edits must invalidate prepared work. */
export function samePendingInputs(current: LightClientState, before: LightClientState): boolean {
  return (
    sameReplayInputs(current, before) &&
    current.tip?.block_hash === before.tip?.block_hash &&
    current.headerCheckpoint?.hash === before.headerCheckpoint?.hash &&
    current.mempoolLifecycle === before.mempoolLifecycle &&
    current.unconfirmedMempool === before.unconfirmedMempool &&
    current.mempoolTemplate === before.mempoolTemplate &&
    current.mempoolSource === before.mempoolSource &&
    JSON.stringify([current.providers.lightServers, current.providers.blockProviders]) ===
      JSON.stringify([before.providers.lightServers, before.providers.blockProviders])
  );
}

/** Expiry asks for review; it never deletes signed intent, releases coins or claims a drop. */
export const PENDING_REVIEW_AFTER_SECONDS = 14 * 24 * 60 * 60;
export function pendingWalletReview(
  state: Pick<
    LightClientState,
    'mempoolLifecycle' | 'transactions' | 'reorgPending' | 'walletAccountingHead' | 'minimumConfirmations'
  >,
  now = Date.now() / 1000,
) {
  if (!Number.isFinite(now) || now < 0) throw new Error('invalid pending review time');
  const lifecycle = state.mempoolLifecycle;
  return state.transactions
    .filter((tx) => !tx.demo && !!tx.rawTxHex)
    .map((tx) => {
      const row = lifecycle?.tracked[tx.txid];
      const created = Date.parse(tx.dateTime) / 1000;
      const reviewDue = !Number.isFinite(created) || created > now || now - created >= PENDING_REVIEW_AFTER_SECONDS;
      const status = state.reorgPending
        ? 'reorg-pending'
        : tx.confirmedConflict
          ? (state.walletAccountingHead ? state.walletAccountingHead.height - tx.confirmedConflict.height + 1 : 0) >=
            (state.minimumConfirmations ?? 1)
            ? 'confirmed-conflict'
            : 'pending-conflict'
          : tx.blockHeight != null
            ? (tx.confirmations ?? 0) >= (state.minimumConfirmations ?? 1)
              ? 'confirmed'
              : 'pending-confirmations'
            : (row?.status ?? 'unknown');
      const expired = reviewDue && status === 'unknown';
      return {
        txid: tx.txid,
        status: expired ? ('expired' as const) : status,
        reviewDue,
        conflictingTxid: state.reorgPending ? undefined : (tx.confirmedConflict?.txid ?? row?.conflictingTxid),
      };
    });
}
