import { WALLET_CONFIRMATIONS } from '@silent-payments/wallet/accounting';
import { assertNotAborted } from '@bitcoindata/common';
import { AUDIT_SCOPE_KEYS, type AuditCoverageState, type Ref } from './operationContext';
import { createStateUpdater } from './stateUpdater';
import { createSyncOperations } from '../sync/syncOperations';
import { canRefreshMempool } from '../sync/mempoolRefresh';
import type { HeaderView } from '../sync/providerHeaderView';
import { notifyConfirmedPayments, notifyPendingPayments } from './notifications';
import { newPayments } from './paymentEvents';
import { saveBlockCheckRecord } from '../sync/backgroundCheck';
import { AUTO_SYNC_INTERVAL_MS, HEARTBEAT_INTERVAL_MS, MEMPOOL_REFRESH_INTERVAL_MS } from './schedule';
import { recordSessionHeartbeat } from '../storage/persistence';
import { WalletPersistence } from '../storage/walletPersistence';
import type { LightClientState } from './types';
import { enabledProviders } from '../settings/providerState';
import { initialStateWithStoredProviders } from './lightClientState';
import { stopSync as stopSyncState } from '../sync/syncState';
import { ReceiveWorkerCache } from '../sync/receiveWorkerCache';
import { createEngineActions, type LightClientActions } from './engineActions';

/**
 * Wallet engine: owns wallet state, persistence, sync, mempool checks, timers and
 * payment notifications, independent of React. The UI subscribes to its state
 * and calls its actions; switching pages never stops or restarts syncing.
 */
export interface WalletEngine {
  getState: () => LightClientState;
  subscribe: (listener: () => void) => () => void;
  actions: LightClientActions;
  /** Start timers and listeners. */
  start: () => void;
  /** Stop timers, abort running work and flush pending saves. */
  stop: () => void;
}

/** Mutable holder, used where a value changes across awaits. */
function ref<T>(current: T): { current: T } {
  return { current };
}

export function createWalletEngine(initialState: LightClientState = initialStateWithStoredProviders()): WalletEngine {
  const stateRef = ref<LightClientState>({ ...initialState, minimumConfirmations: WALLET_CONFIRMATIONS });
  const listeners = new Set<() => void>();
  const abortRef = ref<AbortController | null>(null);
  const headersRef = ref<HeaderView | undefined>(undefined);
  const receiveWorkers = new ReceiveWorkerCache();
  const persistenceFailedRef = ref(false);
  const persistenceRef = ref<WalletPersistence | undefined>(undefined);
  persistenceRef.current ??= new WalletPersistence();
  const observedCommitRef = ref<Promise<boolean> | undefined>(undefined);
  const restoringRef = ref(false);
  const persistenceReadyRef = ref(false);
  // False only after stop(): late callbacks must not publish into a stopped engine.
  const mountedRef = ref(true);
  const runningRef = ref(false);
  const auditCoverageRef = ref<AuditCoverageState | undefined>(undefined);
  // Notify about newly recorded payments; null until the first state is observed.
  const seenTxIdsRef = ref<Set<string> | null>(null);
  const seenPendingRef = ref<Set<string> | null>(null);

  /** Replace the published state and notify subscribers (UI, notifications). */
  const publish = (next: LightClientState) => {
    const previous = stateRef.current;
    stateRef.current = next;
    if (
      previous.walletKey !== next.walletKey ||
      previous.labels !== next.labels ||
      previous.network !== next.network ||
      previous.connectionRevision !== next.connectionRevision ||
      previous.syncPaused !== next.syncPaused ||
      previous.demo.enabled !== next.demo.enabled ||
      previous.appSettings.backgroundScanEnabled !== next.appSettings.backgroundScanEnabled
    )
      receiveWorkers.close();
    // A saved audit plan is only valid for the wallet, connection and policy it was made for.
    if (AUDIT_SCOPE_KEYS.some((key) => previous[key] !== next[key])) auditCoverageRef.current = undefined;
    if (previous.transactions !== next.transactions || previous.unconfirmedMempool !== next.unconfirmedMempool)
      observePayments(next);
    if (
      previous.tip !== next.tip ||
      previous.providers !== next.providers ||
      previous.network !== next.network ||
      previous.appSettings.backgroundBlockCheck !== next.appSettings.backgroundBlockCheck
    )
      recordBlockCheck(next);
    for (const listener of listeners) listener();
  };

  /** Tell the service worker's background check which tip the open app has seen. */
  const recordBlockCheck = (current: LightClientState) => {
    if (!current.appSettings.backgroundBlockCheck || current.demo.enabled || !current.tip) return;
    const servers = enabledProviders(current.providers.lightServers, current.providers.activeLightServerId);
    if (!servers.length) return;
    const { url, apiKey, apiKeyPlacement, apiKeyName } = servers[0];
    void saveBlockCheckRecord({
      network: current.network,
      server: { url, apiKey, apiKeyPlacement, apiKeyName },
      seenHeight: current.tip.height,
    }).catch(() => undefined);
  };

  const observePayments = (current: LightClientState) => {
    const found = newPayments(current, seenTxIdsRef.current, seenPendingRef.current);
    seenTxIdsRef.current = found.seenTransactions;
    seenPendingRef.current = found.seenPending;
    if (!runningRef.current || !current.appSettings.notificationsEnabled) return;
    if (found.confirmed.length) void notifyConfirmedPayments(found.confirmed, current.appSettings.notificationAmounts);
    if (found.pending.length) void notifyPendingPayments(found.pending, current.appSettings.notificationAmounts);
  };

  const updateState = createStateUpdater({
    stateRef,
    publish,
    restoringRef,
    persistenceReadyRef,
    persistenceRef,
    observedCommitRef,
    mountedRef,
    persistenceFailedRef,
  });

  const stopSync = (pause = false) => {
    receiveWorkers.close();
    abortRef.current?.abort();
    abortRef.current = null;
    void updateState((current) => ({ ...stopSyncState(current), syncPaused: pause || current.syncPaused }));
  };

  const runWithAbort = async <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await work(controller.signal);
      assertNotAborted(controller.signal);
      return result;
    } catch (error) {
      assertNotAborted(controller.signal);
      throw error;
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  const operations = createSyncOperations({
    stateRef,
    receiveWorkers,
    abortRef,
    headersRef,
    persistenceRef,
    restoringRef,
    persistenceReadyRef,
    seenTxIdsRef,
    seenPendingRef,
    auditCoverageRef,
    updateState,
    runWithAbort,
  });

  const actions = createEngineActions({
    stateRef,
    abortRef,
    persistenceRef,
    mountedRef,
    auditCoverageRef,
    updateState,
    stopSync,
    operations,
  });

  const { start, stop } = createEngineSchedule({
    stateRef,
    runningRef,
    mountedRef,
    abortRef,
    persistenceRef,
    observePayments,
    recordBlockCheck,
    refreshMempool: operations.refreshMempool,
    syncToTip: operations.syncToTip,
  });

  return {
    getState: () => stateRef.current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    actions,
    start,
    stop: () => {
      receiveWorkers.close();
      stop();
    },
  };
}

function createEngineSchedule({
  stateRef,
  runningRef,
  mountedRef,
  abortRef,
  persistenceRef,
  observePayments,
  recordBlockCheck,
  refreshMempool,
  syncToTip,
}: {
  stateRef: Ref<LightClientState>;
  runningRef: Ref<boolean>;
  mountedRef: Ref<boolean>;
  abortRef: Ref<AbortController | null>;
  persistenceRef: Ref<WalletPersistence | undefined>;
  observePayments: (current: LightClientState) => void;
  recordBlockCheck: (current: LightClientState) => void;
  refreshMempool: () => Promise<void>;
  syncToTip: () => Promise<void>;
}) {
  // --- Scheduling ------------------------------------------------------------
  // Timers belong to the engine, not to any screen, so sync and mempool checks
  // run whichever page is shown. Hidden tabs keep checking the mempool only when
  // payment notifications are on (browsers throttle hidden-tab timers anyway).
  const timers: ReturnType<typeof setInterval>[] = [];
  const beat = () => {
    recordSessionHeartbeat(stateRef.current.session.startedAt);
  };

  const refreshMempoolIfIdle = () => {
    const s = stateRef.current;
    const visible = document.visibilityState === 'visible';
    if (
      (visible || s.appSettings.notificationsEnabled) &&
      !abortRef.current &&
      !s.syncPaused &&
      s.mempoolNotice?.kind !== 'unsupported' &&
      canRefreshMempool(s)
    )
      void refreshMempool();
  };

  const syncToTipIfIdle = () => {
    const current = stateRef.current;
    if (!current.appSettings.backgroundScanEnabled || current.demo.enabled) return;
    if (!current.wallet.setupComplete || !current.archiveIdentity) return;
    if (abortRef.current || current.syncPaused || current.status === 'syncing' || current.status === 'connecting')
      return;
    void syncToTip();
  };

  /** Start timers and listeners. Idempotent. */
  const start = () => {
    if (runningRef.current) return;
    runningRef.current = true;
    mountedRef.current = true;
    observePayments(stateRef.current);
    // Opening the app clears any posted "new blocks" reminder.
    recordBlockCheck(stateRef.current);
    timers.push(setInterval(refreshMempoolIfIdle, MEMPOOL_REFRESH_INTERVAL_MS));
    // Heartbeat: tab close cannot be observed, so record "last seen alive"
    // periodically and on visibility changes for the next session to read.
    timers.push(setInterval(beat, HEARTBEAT_INTERVAL_MS));
    timers.push(setInterval(syncToTipIfIdle, AUTO_SYNC_INTERVAL_MS));
    document.addEventListener('visibilitychange', beat);
    window.addEventListener('pagehide', beat);
  };

  /** Stop timers, abort running work and flush pending saves. */
  const stop = () => {
    if (!runningRef.current) return;
    runningRef.current = false;
    mountedRef.current = false;
    for (const timer of timers.splice(0)) clearInterval(timer);
    document.removeEventListener('visibilitychange', beat);
    window.removeEventListener('pagehide', beat);
    abortRef.current?.abort();
    // Started commits may finish, but no callback publishes after stop.
    void persistenceRef.current!.flush();
  };

  return { start, stop };
}
