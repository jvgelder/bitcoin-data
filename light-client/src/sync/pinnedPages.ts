import { assertNotAborted } from '@bitcoindata/common';
import type { ReceiveWorkerLease } from './receiveWorkerCache';
import { ReceiveWorkerPool, receiveWorkerCount } from './receiveWorkerPool';
import { createSyncSession, runSyncSession, type RangeTiming } from 'sp-light-client/client';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import { recoveryProfile } from './recoveryPlan';
import { pendingSyncProfile } from './pendingWallet';
import { appendClientEvent } from '../wallet/eventState';
import { setTip } from './syncState';
import { createWalletHeaderVerifier } from './walletHeaderVerifier';
import type { SyncContext } from '../wallet/operationContext';
import { isHistoricalPage } from './snapshotTip';
import { createPinnedPageFetcher } from './pinnedPageSource';
import { assertScanContext, type PinnedBranch } from './pinnedBranch';
import { createPinnedPageApplication } from './pinnedPageApplication';

export async function syncPinnedPages(
  { stateRef, updateState, withLightServerFallback, receiveWorkers }: SyncContext,
  branch: PinnedBranch,
  start: number,
  requestedEnd: number | undefined,
) {
  const { initial, context, source, headers, blockProviders, blockPolicy, scanner, labels, signal, sessionStart } =
    branch;
  void updateState((latest) =>
    latest.connectionRevision !== initial.connectionRevision
      ? latest
      : appendClientEvent(latest, 'success', `Selected archive tip ${headers.height}; verifying page headers`),
  );
  const end = Math.min(requestedEnd ?? context.tip.height, context.tip.height);
  void updateState((latest) => setTip(latest, context.tip));
  if (end < start) {
    void updateState((latest) => ({
      ...appendClientEvent(latest, 'info', `Already at tip ${context.tip.height}`),
      status: 'idle',
    }));
    return;
  }
  const previousHash =
    initial.local.lastHeight != null && start === initial.local.lastHeight + 1
      ? initial.local.lastBlockHash
      : undefined;
  const profile = pendingSyncProfile(initial, recoveryProfile(initial));
  const session = createSyncSession(
    start,
    end,
    { ...profile, cutthroughStart: profile.cutthroughStart ?? sessionStart, includeSpentIds: true },
    previousHash,
  );
  const verifier = createWalletHeaderVerifier(
    context.archive,
    headers,
    blockProviders,
    blockPolicy.excludedOrigins,
    signal,
  );
  // At most the current and one prefetched range are retained. Timing belongs
  // to the request, not the current page's scan or its position in the queue.
  const requests = new Map<number, { started: number; finished: number; timing?: RangeTiming }>();
  const phase = (value: 'download' | 'verify' | 'scan') => {
    void updateState(
      (latest) =>
        latest.syncProgress && latest.status === 'syncing'
          ? { ...latest, syncProgress: { ...latest.syncProgress, phase: value } }
          : latest,
      false,
    );
  };
  const checkContext = () => assertScanContext(stateRef.current, initial, signal);
  const query = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const receiveBackend = query.get('receiveBackend') === 'native' ? 'native' : 'reference';
  let pool: ReceiveWorkerPool | undefined;
  let lease: ReceiveWorkerLease | undefined;
  let completed = false;
  let scanWorkerError: string | undefined;
  checkContext();
  const workerInitStarted = performance.now();
  if (scanner && initial.walletKey && typeof Worker !== 'undefined') {
    try {
      const count = receiveWorkerCount(typeof navigator === 'undefined' ? undefined : navigator.hardwareConcurrency);
      lease = receiveWorkers?.acquire(initial.walletKey, labels, signal, count, receiveBackend);
      pool = lease?.pool ?? new ReceiveWorkerPool(initial.walletKey, labels, signal, count, undefined, receiveBackend);
      await pool.ready();
    } catch (error) {
      if (lease) lease.release(false);
      else pool?.close();
      lease = undefined;
      pool = undefined;
      assertNotAborted(signal);
      scanWorkerError = error instanceof Error ? error.message : 'Unknown receive worker initialization error';
      if (receiveBackend === 'native') throw error;
      console.warn('Receive worker initialization failed; using local scanner:', scanWorkerError);
    }
  } else if (scanner && initial.walletKey) {
    scanWorkerError = 'Web Workers are unavailable in this environment';
    if (receiveBackend === 'native') throw new Error(scanWorkerError);
  }
  if (scanner && initial.walletKey) {
    void updateState(
      (latest) =>
        latest.syncProgress && latest.status === 'syncing'
          ? { ...latest, syncProgress: { ...latest.syncProgress, scanWorkers: pool?.count ?? 0, scanWorkerError } }
          : latest,
      false,
    );
  }
  const workerInitMs = performance.now() - workerInitStarted;
  const applyPage = createPinnedPageApplication({ stateRef, updateState }, branch, {
    verifier,
    pool,
    workerInitMs,
    scanWorkerError,
    start,
    end,
    phase,
    checkContext,
  });
  try {
    phase('download');
    await runSyncSession(
      session,
      signal,
      async (request: RangeRequest, fetchSignal = signal) => {
        const metrics: { started: number; finished: number; timing?: RangeTiming } = {
          started: performance.now(),
          finished: 0,
        };
        const fetchPage = createPinnedPageFetcher(
          source,
          context,
          end,
          fetchSignal,
          checkContext,
          withLightServerFallback,
        );
        const page = await fetchPage(request, (value) => {
          metrics.timing = value;
        });
        metrics.finished = performance.now();
        requests.set(request.start, metrics);
        return page;
      },
      async (response: DecodedLightBlockRange) => {
        const receivedAt = performance.now();
        const request = requests.get(response.start)!;
        requests.delete(response.start);
        await applyPage(response, request, receivedAt);
      },
      // Avoid download-ahead near the selected tip. Snapshot metadata and all
      // continuity/header checks are still applied to every prefetched page.
      (page) => isHistoricalPage(page.end + 1, context.tip.height),
    );
    checkContext();
    completed = true;
  } finally {
    if (lease) lease.release(completed);
    else pool?.close();
  }
  assertNotAborted(signal);
  void updateState((latest) => ({
    ...appendClientEvent(latest, 'success', `Synced through ${end} at snapshot ${context.tip.height}`),
    status: 'idle',
  }));
}
