import { assertNotAborted } from '@bitcoindata/common';
import { emptyReceiveProbeProfile, type ReceiveProbe } from 'sp-light-client-core/scanning';
import type { RangeTiming } from 'sp-light-client/client';
import type { DecodedLightBlockRange } from 'sp-light-client/types';
import { verifyPage } from './providerHeaderView';
import { fetchVerifiedRawBlockWithFallback } from '../providers/blockProviderApi';
import type { LightClientState, SyncPageTiming } from '../wallet/types';
import type { SyncContext } from '../wallet/operationContext';
import type { PinnedBranch } from './pinnedBranch';
import type { createWalletHeaderVerifier } from './walletHeaderVerifier';
import type { ReceiveWorkerPool } from './receiveWorkerPool';
import { sameReplayInputs } from './reorg';
import { prepareWalletPage } from './walletPage';
import { failConnectionOrSync } from './syncState';
import { isHistoricalPage } from './snapshotTip';

export interface PinnedRequestTiming {
  started: number;
  finished: number;
  timing?: RangeTiming;
}
export function createPinnedPageApplication(
  { stateRef, updateState }: Pick<SyncContext, 'stateRef' | 'updateState'>,
  { initial, context, headers, blockProviders, blockPolicy, scanner, signal, sessionStart }: PinnedBranch,
  {
    verifier,
    pool,
    workerInitMs,
    scanWorkerError,
    start,
    end,
    phase,
    checkContext,
  }: {
    verifier: ReturnType<typeof createWalletHeaderVerifier>;
    pool?: ReceiveWorkerPool;
    workerInitMs: number;
    scanWorkerError?: string;
    start: number;
    end: number;
    phase: (value: 'verify' | 'scan') => void;
    checkContext: () => void;
  },
) {
  return async (response: DecodedLightBlockRange, request: PinnedRequestTiming, receivedAt: number) => {
    const fetchTiming = request.timing;
    phase('verify');
    await verifyPage(headers, response.blocks, signal);
    let before = stateRef.current;
    const verified = await verifier.verifyPage(
      before,
      response.blocks,
      before.local.lastHeight == null && !before.walletAccountingHead
        ? async (snapshot) => {
            assertNotAborted(signal);
            if (!sameReplayInputs(stateRef.current, before)) throw new Error('wallet changed during header bootstrap');
            const saved = await updateState((latest) => ({ ...latest, headerVerification: snapshot }));
            const expected = { ...before, headerVerification: snapshot };
            if (!sameReplayInputs(stateRef.current, expected))
              throw new Error('wallet changed during header bootstrap');
            before = stateRef.current;
            if (!saved) throw new Error('Could not persist header bootstrap progress');
          }
        : undefined,
    );
    const verificationMs = performance.now() - receivedAt;
    phase('scan');
    const scanStarted = performance.now();
    let fullBlockMs = 0;
    let probeWaitMs = 0;
    const probeProfile = emptyReceiveProbeProfile();
    const workerProbe = pool?.prepare(response.blocks, probeProfile);
    const pageScanner: ReceiveProbe | undefined = scanner && {
      policy: scanner.policy,
      probe: async (light, pageSignal, budget) => {
        const started = performance.now();
        try {
          return workerProbe
            ? await workerProbe.probe(light, pageSignal, budget)
            : await scanner.probe(light, pageSignal, budget, { profile: probeProfile });
        } finally {
          probeWaitMs += performance.now() - started;
        }
      },
    };
    const prepared = await prepareWalletPage(
      before,
      response.blocks,
      pageScanner,
      async (light, pageSignal) => {
        const started = performance.now();
        try {
          await headers.pinBlock(light, pageSignal);
          return await fetchVerifiedRawBlockWithFallback(
            blockProviders,
            light,
            initial.network,
            pageSignal,
            blockPolicy,
          );
        } finally {
          fullBlockMs += performance.now() - started;
        }
      },
      signal,
    );
    const scanMs = performance.now() - scanStarted;
    const finalCheckStarted = performance.now();
    if (!isHistoricalPage(response.end, context.tip.height)) await headers.checkCurrent(signal);
    const downloadMs = (fetchTiming?.headersMs ?? 0) + (fetchTiming?.readWaitMs ?? 0);
    const decodeMs = fetchTiming?.decodeMs ?? 0;
    const timing: SyncPageTiming = {
      blocks: response.blocks.length,
      bytes: fetchTiming?.bytes ?? 0,
      downloadMs,
      decodeMs,
      transportOtherMs: Math.max(0, request.finished - request.started - downloadMs - decodeMs),
      prefetchLeadMs: Math.max(0, receivedAt - request.finished),
      verificationMs: verificationMs + performance.now() - finalCheckStarted,
      scanMs,
      fullBlockMs,
      probeWaitMs,
      orderedApplicationMs: Math.max(0, scanMs - probeWaitMs - fullBlockMs),
      workerInitMs: response.start === start ? workerInitMs : undefined,
      scanWorkers: pool?.count ?? 0,
      receiveBackend: pool?.backend ?? 'reference',
      scanWorkerError,
      probeProfile,
    };
    checkContext();
    const unchanged = (latest: LightClientState) =>
      latest.connectionRevision === initial.connectionRevision &&
      latest.walletOutputs === before.walletOutputs &&
      latest.transactions === before.transactions &&
      latest.spendableUtxos === before.spendableUtxos &&
      latest.local === before.local &&
      latest.walletAccountingHead === before.walletAccountingHead &&
      latest.headerVerification === before.headerVerification &&
      latest.walletUndo === before.walletUndo &&
      latest.mempoolLifecycle === before.mempoolLifecycle &&
      latest.unconfirmedMempool === before.unconfirmedMempool &&
      latest.mempoolTemplate === before.mempoolTemplate;
    if (!unchanged(stateRef.current)) throw new Error('wallet accounting changed while preparing sync page; retry');
    const saveStarted = performance.now();
    const saved = updateState((latest) =>
      !unchanged(latest)
        ? failConnectionOrSync(latest, 'Wallet changed before page commit; retry sync')
        : {
            ...latest,
            walletOutputs: prepared.walletOutputs,
            transactions: prepared.transactions,
            spendableUtxos: prepared.spendableUtxos,
            walletAccountingHead: prepared.walletAccountingHead,
            ...verified,
            providerWarnings: [...headers.warnings],
            walletUndo: prepared.walletUndo,
            wallet: {
              ...latest.wallet,
              balanceSat: prepared.wallet.balanceSat,
              lastOnlineHeight: prepared.wallet.lastOnlineHeight,
              lastOnlineAt: prepared.wallet.lastOnlineAt,
            },
            local: prepared.local,
            syncProgress: {
              startHeight: latest.syncProgress?.startHeight ?? sessionStart,
              targetHeight: end,
              appliedHeight: prepared.local.lastHeight,
              scanWorkers: pool?.count ?? 0,
              scanWorkerError,
              timing,
            },
            unconfirmedMempool: prepared.unconfirmedMempool,
            mempoolTemplate: prepared.mempoolTemplate,
            mempoolLifecycle: prepared.mempoolLifecycle,
            events: prepared.events,
            status: 'syncing',
          },
    );
    void saved.then((persisted) => {
      const measured = { ...timing, persistenceMs: performance.now() - saveStarted, persisted };
      console.info('Wallet sync page', {
        start: response.start,
        end: response.end,
        ...measured,
      });
      void updateState(
        (latest) =>
          latest.syncProgress?.timing === timing
            ? { ...latest, syncProgress: { ...latest.syncProgress, timing: measured } }
            : latest,
        false,
      );
    });
  };
}
