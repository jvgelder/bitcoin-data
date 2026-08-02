import { useEffect, useState } from 'react';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { pendingWalletReview } from '../sync/pendingWallet';
import { currentPendingSpentIds } from '../wallet/walletAccountingState';
import { Card, PrimaryButton } from './ui';
import { canRefreshMempool } from '../sync/mempoolRefresh';

export function PendingPanel() {
  const state = {
    mempoolLifecycle: useLightClientSelector((s) => s.mempoolLifecycle),
    mempoolTemplate: useLightClientSelector((s) => s.mempoolTemplate),
    transactions: useLightClientSelector((s) => s.transactions),
    reorgPending: useLightClientSelector((s) => s.reorgPending),
    walletAccountingHead: useLightClientSelector((s) => s.walletAccountingHead),
    minimumConfirmations: useLightClientSelector((s) => s.minimumConfirmations),
    archiveIdentity: useLightClientSelector((s) => s.archiveIdentity),
    walletKey: useLightClientSelector((s) => s.walletKey),
    demo: useLightClientSelector((s) => s.demo),
    tip: useLightClientSelector((s) => s.tip),
    local: useLightClientSelector((s) => s.local),
    headerCheckpoint: useLightClientSelector((s) => s.headerCheckpoint),
    unconfirmedMempool: useLightClientSelector((s) => s.unconfirmedMempool),
    mempoolNotice: useLightClientSelector((s) => s.mempoolNotice),
    walletOutputs: useLightClientSelector((s) => s.walletOutputs),
    status: useLightClientSelector((s) => s.status),
  };
  const actions = useLightClientActions();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, []);
  const lifecycle = state.mempoolLifecycle;
  const reviews = pendingWalletReview(state, now);
  const localIds = new Set(reviews.map((row) => row.txid));
  const snapshot = state.unconfirmedMempool;
  const fresh =
    snapshot &&
    snapshot.expiresAt > now &&
    snapshot.rpcTipHash === state.headerCheckpoint?.hash &&
    snapshot.rpcTipHash === state.tip?.block_hash &&
    !state.reorgPending;
  const pendingSpentIds = currentPendingSpentIds(state, now);
  return (
    <Card
      title="Pending transactions"
      subtitle="Unconfirmed payments cannot be spent. Disappearance may mean eviction, a selection change, or mining; reserved inputs stay reserved."
    >
      <div className="flex gap-3 items-end">
        <PrimaryButton
          disabled={busy || !canRefreshMempool(state) || state.status === 'syncing' || state.status === 'connecting'}
          onClick={() => {
            setBusy(true);
            void actions.refreshMempool().finally(() => setBusy(false));
          }}
        >
          Refresh pending
        </PrimaryButton>
      </div>
      {state.mempoolNotice && <p className="mt-3 text-sm text-slate-400">{state.mempoolNotice.message}</p>}
      {!canRefreshMempool(state) && (
        <p className="mt-3 text-sm text-slate-400">
          Sync confirmed blocks to the tip before checking pending transactions.
        </p>
      )}
      {snapshot && (
        <p className="mt-3 text-sm text-slate-400">
          {fresh ? 'Recent observation' : 'Observation expired; refresh to check again'}
        </p>
      )}
      <div className="mt-3 space-y-2 text-sm">
        {reviews
          .filter((row) => row.status !== 'confirmed')
          .map((row) => (
            <p key={row.txid} className="break-all">
              {row.txid} · {row.status === 'expired' ? 'review overdue' : row.status}
              {row.conflictingTxid ? ` · conflict ${row.conflictingTxid}` : ''}
              {row.status === 'expired' ? ' · old signed transactions can still confirm; reservations retained' : ''}
            </p>
          ))}
        {Object.values(lifecycle?.tracked ?? {})
          .filter((row) => !localIds.has(row.txid))
          .map((row) => (
            <p key={row.txid} className="break-all">
              {row.txid} · {row.status}
              {row.confirmation ? ` · block ${row.confirmation.height}` : ''}
            </p>
          ))}
        {state.walletOutputs
          .filter((output) => pendingSpentIds.has(output.uid))
          .map((output) => (
            <p key={`spend:${output.uid}`}>Output #{output.uid} · pending spend observed in current template</p>
          ))}
        {snapshot?.matches.map((output) => (
          <p key={output.id} className="break-all">
            Possible receive {output.valueSat} sats · {fresh ? 'unverified template observation' : 'unknown'} ·
            unavailable to spend
          </p>
        ))}
        {!snapshot && !lifecycle && <p className="text-slate-500">No pending observations yet.</p>}
      </div>
    </Card>
  );
}
