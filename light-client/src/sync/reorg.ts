import type { VerifiedBlock } from 'sp-light-client-core/scanning';
import { ProcessingBudget } from 'sp-light-client/resources';
import { collectReservations, restoreReservations, rewindWalletAccounting } from '@silent-payments/wallet/accounting';
import { pendingSyncProfile } from './pendingWallet';
import { recoveryProfile, verifyRecoveryBoundary } from './recoveryPlan';
import { type ChainTip, assertNotAborted } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import { type ArchiveIdentity, createSyncSession, runSyncSession } from 'sp-light-client/client';
import type { LightClientState } from '../wallet/types';
import { initialLocalState } from './syncState';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { ProviderHeaderView, verifyPage, type HeaderView } from './providerHeaderView';
import type { ReceiveScanner } from 'sp-light-client-core/scanning';
import { rollbackWalletTail } from './walletUndo';
import { prepareWalletPage } from './walletPage';
import { assertSnapshotTip } from './snapshotTip';

export function markReorgPending(state: LightClientState, ancestor: number, tip: ChainTip): LightClientState {
  return reconcileWalletAccounting({
    ...state,
    reorgPending: {
      ancestor,
      height: tip.height,
      hash: tip.block_hash,
      reservations: [...collectReservations(state, new ProcessingBudget())],
    },
    unconfirmedMempool: undefined,
    mempoolLifecycle: undefined,
  });
}
/** Roll back to the archive origin and rebuild accounting, without retaining a large undo journal. */
export function rollbackForReplay(
  state: LightClientState,
  chain: HeaderView,
  ancestor: number,
  archive: ArchiveIdentity,
  tip: ChainTip,
): LightClientState {
  if (
    state.network !== chain.network ||
    archive.network !== chain.network ||
    !Number.isInteger(ancestor) ||
    ancestor < 0 ||
    ancestor > chain.height
  )
    throw new Error('invalid wallet reorg context');
  chain.assertTip(tip);
  chain.assertTip({ height: archive.startHeight, block_hash: archive.startBlockHash });
  const rolled = rewindWalletAccounting(
    state,
    {
      startHeight: archive.startHeight,
      ancestor,
      hashAt: (height) => chain.hashAt(height),
    },
    new ProcessingBudget(),
  );
  return reconcileWalletAccounting({
    ...state,
    reorgPending: undefined,
    tip,
    archiveIdentity: archive,
    ...rolled,
    local: { ...initialLocalState, recentBlocks: [] },
    walletAccountingHead: undefined,
    headerVerification: undefined,
    walletUndo: undefined,
    unconfirmedMempool: undefined,
    mempoolLifecycle: undefined,
    wallet: { ...state.wallet, lastOnlineHeight: undefined, lastOnlineAt: undefined },
  });
}
/** A frozen full replay stays off-state until every page has succeeded. */
export async function replayWalletBranch(
  state: LightClientState,
  chain: HeaderView,
  ancestor: number,
  archive: ArchiveIdentity,
  tip: ChainTip,
  scanner: ReceiveScanner | undefined,
  fetchPage: (request: RangeRequest) => Promise<DecodedLightBlockRange>,
  fetchBlock: (light: DecodedLightBlock, signal: AbortSignal) => Promise<VerifiedBlock>,
  signal: AbortSignal,
  reservations: ReadonlyMap<string, string> = collectReservations(state, new ProcessingBudget()),
  verifyHeaders?: (
    state: LightClientState,
    blocks: DecodedLightBlock[],
  ) => Promise<LightClientState['headerVerification']>,
): Promise<LightClientState> {
  assertNotAborted(signal);
  verifyRecoveryBoundary(state, chain);
  const localRollback =
    ancestor >= archive.startHeight ? rollbackWalletTail(state, ancestor, chain.hashAt(ancestor)) : undefined;
  let prepared = localRollback
    ? { ...localRollback, tip }
    : rollbackForReplay(state, chain, verifyHeaders ? 0 : ancestor, archive, tip);
  const retained = new Map<number, LightClientState['walletOutputs']>();
  if (!localRollback && verifyHeaders) {
    for (const output of state.walletOutputs) {
      const creation = output.confirmedOutput;
      if (!creation || !output.silentPayment || creation.creationHeight < archive.startHeight) continue;
      const rows = retained.get(creation.creationHeight) ?? [];
      rows.push(output);
      retained.set(creation.creationHeight, rows);
    }
  }
  const effective = { ...pendingSyncProfile(prepared, recoveryProfile(state)), includeSpentIds: true };
  const profile = state.recovery
    ? effective
    : { ...effective, cutthroughStart: effective.cutthrough ? archive.startHeight : undefined };
  const start = localRollback ? ancestor + 1 : archive.startHeight;
  if (start > tip.height) return restoreReservations(prepared, reservations);
  const session = createSyncSession(start, tip.height, profile, localRollback?.local.lastBlockHash);
  await runSyncSession(session, signal, fetchPage, async (page) => {
    if (chain instanceof ProviderHeaderView) assertSnapshotTip(page, tip);
    await verifyPage(chain, page.blocks, signal);
    const headerVerification = await verifyHeaders?.(prepared, page.blocks);
    prepared = await prepareWalletPage(prepared, page.blocks, scanner, fetchBlock, signal, retained);
    if (verifyHeaders) prepared = { ...prepared, headerVerification };
  });
  assertNotAborted(signal);
  if (prepared.local.lastHeight !== tip.height || prepared.local.lastBlockHash !== tip.block_hash)
    throw new Error('wallet reorg replay did not reach frozen snapshot');
  return restoreReservations(prepared, reservations);
}
/** User edits/revisions cannot be overwritten by an asynchronous replacement. */
export function sameReplayInputs(current: LightClientState, before: LightClientState): boolean {
  return (
    current.connectionRevision === before.connectionRevision &&
    current.network === before.network &&
    current.walletKey === before.walletKey &&
    current.labels === before.labels &&
    current.profile === before.profile &&
    current.settings === before.settings &&
    current.recovery === before.recovery &&
    current.reorgPending === before.reorgPending &&
    current.walletOutputs === before.walletOutputs &&
    current.transactions === before.transactions &&
    current.spendableUtxos === before.spendableUtxos &&
    current.local === before.local &&
    current.walletAccountingHead === before.walletAccountingHead &&
    current.trustedAnchor === before.trustedAnchor &&
    current.headerVerification === before.headerVerification &&
    current.walletUndo === before.walletUndo &&
    current.archiveIdentity === before.archiveIdentity
  );
}
