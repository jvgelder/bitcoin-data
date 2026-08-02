import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Card, DangerButton, PrimaryButton } from './ui';
import type { SyncPageTiming } from '../wallet/types';
import { syncProgressView } from '../sync/syncProgress';

export function SyncProgress() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    settings: useLightClientSelector((s) => s.settings),
    local: useLightClientSelector((s) => s.local),
    tip: useLightClientSelector((s) => s.tip),
    syncProgress: useLightClientSelector((s) => s.syncProgress),
    archiveIdentity: useLightClientSelector((s) => s.archiveIdentity),
    reorgPending: useLightClientSelector((s) => s.reorgPending),
    syncPaused: useLightClientSelector((s) => s.syncPaused),
    error: useLightClientSelector((s) => s.error),
  };
  const actions = useLightClientActions();
  const view = syncProgressView(state);
  const busy = state.status === 'syncing' || state.status === 'connecting';
  return (
    <Card title="Wallet synchronization">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-slate-300" role="status">
          {view.message}
        </div>
        <div className="flex gap-2">
          <PrimaryButton disabled={busy} onClick={() => void actions.syncToTip()}>
            Start sync
          </PrimaryButton>
          <DangerButton disabled={!busy} onClick={() => actions.stopSync()}>
            Stop
          </DangerButton>
        </div>
      </div>
      {(view.percent !== undefined || busy) && (
        <div className="mt-3">
          <progress
            aria-label="Confirmed block synchronization"
            className="h-2 w-full accent-indigo-500"
            max={100}
            value={view.percent}
          />
          <div className="mt-1 flex flex-wrap justify-between gap-2 text-xs text-slate-400">
            <span>Applied height: {state.local.lastHeight?.toLocaleString() ?? 'Not scanned'}</span>
            {view.target !== undefined && <span>Target: {view.target.toLocaleString()}</span>}
            {view.percent !== undefined && <span>{view.percent.toFixed(1)}%</span>}
          </div>
        </div>
      )}
      {state.status === 'syncing' && !!state.syncProgress?.scanWorkers && (
        <p className="mt-2 text-xs text-slate-400" role="status">
          Parallel scanning: {state.syncProgress.scanWorkers} receive workers
        </p>
      )}
      {state.syncProgress?.scanWorkerError && (
        <p className="mt-2 text-sm text-amber-300" role="status">
          Parallel scanning unavailable; using local scanner. {state.syncProgress.scanWorkerError}
        </p>
      )}
      {state.syncProgress?.timing && <PageTimings timing={state.syncProgress.timing} />}
      {state.status === 'error' && state.error && (
        <p className="mt-2 text-sm text-rose-300" role="alert">
          {state.error}
        </p>
      )}
    </Card>
  );
}

function PageTimings({ timing }: { timing: SyncPageTiming }) {
  const duration = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
  const rows = [
    ['HTTP / body wait', duration(timing.downloadMs)],
    ['Decode / worker', duration(timing.decodeMs)],
    ['Framing / other request work', duration(timing.transportOtherMs)],
    ['Header verification', duration(timing.verificationMs)],
    ['Wallet scan (including full blocks)', duration(timing.scanMs)],
    ['Full-block retrieval / verification', duration(timing.fullBlockMs)],
    ...(timing.probeProfile
      ? [
          ['Receive workers', timing.scanWorkers ? String(timing.scanWorkers) : 'Local scanner'],
          ['Receive backend', timing.receiveBackend === 'native' ? 'Native BIP352 WASM' : 'tiny-secp256k1'],
          ['Receive probe wait (wall)', duration(timing.probeWaitMs ?? 0)],
          ['Ordered application (other)', duration(timing.orderedApplicationMs ?? 0)],
          ...(timing.workerInitMs === undefined ? [] : [['Worker initialization', duration(timing.workerInitMs)]]),
          [
            'Tweaks / derivations',
            `${timing.probeProfile.tweaks.toLocaleString()} / ${timing.probeProfile.derivations.toLocaleString()}`,
          ],
          ...(timing.probeProfile.nativeBatches > 0
            ? [
                ['Native batches', timing.probeProfile.nativeBatches.toLocaleString()],
                ['Native filtered derivations', timing.probeProfile.nativeFilteredDerivations.toLocaleString()],
                ['Native fingerprint (sum)', duration(timing.probeProfile.nativeFingerprintMs)],
              ]
            : []),
          ['Shared secret (sum)', duration(timing.probeProfile.sharedSecretMs)],
          ['Output derivation (sum)', duration(timing.probeProfile.deriveMs)],
          ['Shared-secret tagged hash (sum)', duration(timing.probeProfile.sharedHashMs)],
          ['Generator multiplication (sum)', duration(timing.probeProfile.generatorMs)],
          ['Forward point addition (sum)', duration(timing.probeProfile.pointAddMs)],
          ['Fingerprint match (sum)', duration(timing.probeProfile.fingerprintMs)],
          ['JS fingerprint hash (sum)', duration(timing.probeProfile.fingerprintHashMs)],
          ['JS fingerprint lookup (sum)', duration(timing.probeProfile.fingerprintLookupMs)],
          ['Worker dispatch (sum)', duration(timing.probeProfile.workerDispatchMs)],
          ['Worker round trip (sum)', duration(timing.probeProfile.workerRoundTripMs)],
          ['Worker idle estimate (sum)', duration(timing.probeProfile.workerIdleMs)],
          ['Scanner yielding (sum)', duration(timing.probeProfile.yieldMs)],
          ['Prefetch ready ahead of use', duration(timing.prefetchLeadMs ?? 0)],
        ]
      : []),
    [
      'Storage (async)',
      timing.persistenceMs === undefined
        ? 'Pending'
        : `${duration(timing.persistenceMs)}${timing.persisted ? '' : ' — not saved'}`,
    ],
  ];
  return (
    <details className="mt-3 text-xs text-slate-400">
      <summary className="cursor-pointer">
        Last page: {timing.blocks.toLocaleString()} blocks · {(timing.bytes / 1024).toFixed(1)} KiB
      </summary>
      <dl className="mt-2 grid grid-cols-2 gap-1">
        {rows.map(([name, value]) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd className="text-right">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
