import { CLIENT_SCAN_POLICY, ProcessingBudget } from 'sp-light-client/resources';
import { assertNotAborted } from '@bitcoindata/common';
import { prepareServerHeaderView } from './providerHeaderView';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { collectReservations } from '@silent-payments/wallet/accounting';
import { archiveKey } from 'sp-light-client/client';
import { fetchVerifiedRawBlockWithFallback } from '../providers/blockProviderApi';
import { walletLabelIdToBip352Label } from 'sp-light-client-core/crypto';
import { progressScope } from '../storage/persistence';
import { recoveryProfile, verifyRecoveryBoundary } from './recoveryPlan';
import { enabledProviders } from '../settings/providerState';
import { appendClientEvent } from '../wallet/eventState';
import { failConnectionOrSync } from './syncState';
import { markReorgPending, replayWalletBranch, sameReplayInputs } from './reorg';
import { createWalletHeaderVerifier } from './walletHeaderVerifier';
import { needsHeaderReplay, verificationAnchor } from './headerVerificationState';
import type { SyncContext } from '../wallet/operationContext';
import { createPinnedPageFetcher } from './pinnedPageSource';
import { assertScanContext, type PinnedBranch } from './pinnedBranch';
import { syncPinnedPages } from './pinnedPages';

export async function runPinnedSync(
  dependencies: SyncContext,
  start: number,
  requestedEnd: number | undefined,
  signal: AbortSignal,
  sessionStart = start,
) {
  const { stateRef, headersRef, updateState, withLightServerFallback } = dependencies;
  const initial = stateRef.current;
  if (!initial.archiveIdentity || initial.progressScope !== progressScope(initial.archiveIdentity, initial.walletKey))
    throw new Error('Connect to verified providers before syncing');
  const labels = initial.labels.filter((label) => label.id > 1).map((label) => walletLabelIdToBip352Label(label.id));
  const scanner = initial.walletKey
    ? await ReceiveScanner.create(initial.walletKey, CLIENT_SCAN_POLICY, labels, signal)
    : undefined;
  const blockProviders = enabledProviders(initial.providers.blockProviders, initial.providers.activeBlockProviderId);
  const blockPolicy = { excludedOrigins: initial.providers.lightServers.filter((p) => p.enabled).map((p) => p.url) };
  const active = headersRef.current?.network === initial.network ? headersRef.current : undefined;
  if (!active) headersRef.current = undefined;
  const discovered = await withLightServerFallback(
    async (api, _provider, context) => {
      const old = initial.archiveIdentity!;
      if (archiveKey(context.archive) !== archiveKey(old))
        throw new Error('archive coordinates changed; reconnect before syncing');
      const source = { api };
      const chain = await prepareServerHeaderView(
        context.archive,
        context.tip,
        {
          getBlock: (height, query, requestedSignal) => source.api.getBlock(height, query, requestedSignal),
          getTip: (requestedSignal) => source.api.getTip(requestedSignal),
        },
        blockProviders,
        blockPolicy.excludedOrigins,
        [
          active?.height,
          initial.local.lastHeight,
          initial.recovery?.birthday?.height,
          initial.headerCheckpoint?.height,
        ],
        signal,
        verificationAnchor(initial),
      );
      const reorg =
        initial.local.lastHeight != null &&
        (initial.local.lastHeight > chain.height ||
          chain.hashAt(initial.local.lastHeight) !== initial.local.lastBlockHash);
      const selection = { chain, reorg };
      return { context, selection, source };
    },
    signal,
    { checkpoint: {} },
  );
  const { context, selection, source } = discovered;
  assertNotAborted(signal);
  if (stateRef.current.connectionRevision !== initial.connectionRevision) throw new Error('sync context changed');
  const headers = selection.chain;
  verifyRecoveryBoundary(initial, headers);
  const checkpointChanged =
    initial.local.lastHeight != null &&
    (initial.local.lastHeight > headers.height ||
      headers.hashAt(initial.local.lastHeight) !== initial.local.lastBlockHash);
  // Cut-through can omit an older receive spent in the volatile tail. If that
  // snapshot is replaced above our applied cursor, a cursor-only rollback is
  // insufficient: rebuild the filtered history on the replacement branch.
  const forceArchiveReplay =
    recoveryProfile(initial).cutthrough &&
    (initial.reorgPending?.ancestor === 0 ||
      (initial.local.lastHeight != null &&
        active != null &&
        active.height >= context.archive.startHeight &&
        (active.height > headers.height || headers.hashAt(active.height) !== active.hashAt(active.height))));
  const replay =
    forceArchiveReplay ||
    needsHeaderReplay(initial) ||
    selection.reorg ||
    initial.reorgPending != null ||
    checkpointChanged ||
    context.archive.startBlockHash !== initial.archiveIdentity.startBlockHash;
  if (!sameReplayInputs(stateRef.current, initial)) throw new Error('wallet changed while verifying branch; retry');
  if (!replay) headersRef.current = headers;
  void updateState((latest) => ({ ...latest, providerWarnings: [...headers.warnings] }), false);
  const branch = {
    initial,
    context,
    source,
    headers,
    blockProviders,
    blockPolicy,
    scanner,
    labels,
    signal,
    sessionStart,
    forceArchiveReplay,
  };
  const targetHeight = replay ? context.tip.height : Math.min(requestedEnd ?? context.tip.height, context.tip.height);
  void updateState(
    (latest) => ({
      ...latest,
      syncProgress: {
        ...latest.syncProgress,
        startHeight: latest.syncProgress?.startHeight ?? sessionStart,
        targetHeight,
        replay,
      },
    }),
    false,
  );
  if (replay) {
    await replayPinnedBranch(dependencies, branch);
    return;
  }
  await syncPinnedPages(dependencies, branch, start, requestedEnd);
}

async function replayPinnedBranch(
  { stateRef, headersRef, updateState, withLightServerFallback }: SyncContext,
  { initial, context, source, headers, blockProviders, blockPolicy, scanner, signal, forceArchiveReplay }: PinnedBranch,
) {
  const verifier = createWalletHeaderVerifier(
    context.archive,
    headers,
    blockProviders,
    blockPolicy.excludedOrigins,
    signal,
  );
  const rollback = await verifier.rollback(initial);
  const { oldHeaders } = rollback;
  const ancestor = forceArchiveReplay ? 0 : rollback.ancestor;
  if (!sameReplayInputs(stateRef.current, initial)) throw new Error('wallet changed while locating reorg ancestor');
  const reservations = collectReservations(stateRef.current, new ProcessingBudget());
  void updateState((latest) =>
    latest.connectionRevision !== initial.connectionRevision
      ? latest
      : appendClientEvent(
          markReorgPending(latest, ancestor, context.tip),
          'warning',
          ancestor > 0
            ? `Reorg after ${ancestor}; replaying retained wallet tail`
            : `Deep reorg or missing verified checkpoint; rebuilding from archive origin through ${context.tip.height}`,
        ),
  );
  headersRef.current = headers;
  const before = stateRef.current;
  let sampledHeaderDisagreement = before.sampledHeaderDisagreement;
  const prepared = await replayWalletBranch(
    before,
    headers,
    ancestor,
    context.archive,
    context.tip,
    scanner,
    createPinnedPageFetcher(
      source,
      context,
      context.tip.height,
      signal,
      () => assertScanContext(stateRef.current, initial, signal),
      withLightServerFallback,
      true,
    ),
    async (light, pageSignal) => {
      await headers.pinBlock(light, pageSignal);
      return fetchVerifiedRawBlockWithFallback(blockProviders, light, initial.network, pageSignal, blockPolicy);
    },
    signal,
    reservations,
    async (state, blocks) => {
      const verified = await verifier.verifyPage(state, blocks);
      sampledHeaderDisagreement = verified.sampledHeaderDisagreement ?? sampledHeaderDisagreement;
      return verified.headerVerification;
    },
  );
  verifier.assertReplacement(oldHeaders, prepared);
  await headers.checkCurrent(signal);
  assertScanContext(stateRef.current, initial, signal);
  if (!sameReplayInputs(stateRef.current, before)) throw new Error('wallet changed during reorg replay; retry');
  void updateState((latest) => {
    if (!sameReplayInputs(latest, before))
      return failConnectionOrSync(latest, 'Wallet changed before reorg commit; retry');
    return appendClientEvent(
      {
        ...latest,
        reorgPending: undefined,
        archiveIdentity: context.archive,
        progressScope: progressScope(context.archive, latest.walletKey),
        manifest: context.manifest,
        health: context.health,
        tip: context.tip,
        walletOutputs: prepared.walletOutputs,
        transactions: prepared.transactions,
        spendableUtxos: prepared.spendableUtxos,
        walletAccountingHead: prepared.walletAccountingHead,
        headerVerification: prepared.headerVerification,
        providerWarnings: [...headers.warnings],
        sampledHeaderDisagreement,
        walletUndo: prepared.walletUndo,
        local: prepared.local,
        wallet: {
          ...latest.wallet,
          balanceSat: prepared.wallet.balanceSat,
          lastOnlineHeight: prepared.wallet.lastOnlineHeight,
          lastOnlineAt: prepared.wallet.lastOnlineAt,
        },
        mempoolTemplate: undefined,
        unconfirmedMempool: undefined,
        mempoolLifecycle: prepared.mempoolLifecycle,
        events: prepared.events,
        status: 'idle',
        syncProgress: undefined,
        error: undefined,
      },
      'success',
      `Reorg replayed through ${context.tip.height}`,
    );
  });
}
