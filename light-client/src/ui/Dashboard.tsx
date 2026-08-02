import { WALLET_CONFIRMATIONS } from '@silent-payments/wallet/accounting';
import { historicalRate } from '../providers/fiatRates';
import { usePublicFiatRates } from '../settings/fiatRates';
import { PendingPanel } from './PendingPanel';
import { useMemo } from 'react';
import { useLightClientSelector } from './LightClientProvider';
import { deriveOpenUtxoBalance } from '@silent-payments/wallet/accounting';
import type { WalletLabel } from '../wallet/types';
import { formatBtcFromSats, formatDateTime, formatFiatFromSats, formatSats, shortHash } from '../utils/format';
import { Badge, Button, Card, EmptyState, PrimaryButton } from './ui';

export function Dashboard({
  onOpenTransaction,
  onSend,
  onReceive,
}: {
  onOpenTransaction: (id: string) => void;
  onSend: () => void;
  onReceive: () => void;
}) {
  const state = {
    wallet: useLightClientSelector((s) => s.wallet),
    network: useLightClientSelector((s) => s.network),
    demo: useLightClientSelector((s) => s.demo),
    labels: useLightClientSelector((s) => s.labels),
    spendableUtxos: useLightClientSelector((s) => s.spendableUtxos),
    reorgPending: useLightClientSelector((s) => s.reorgPending),
    walletOutputs: useLightClientSelector((s) => s.walletOutputs),
    walletAccountingHead: useLightClientSelector((s) => s.walletAccountingHead),
    transactions: useLightClientSelector((s) => s.transactions),
    sampledHeaderDisagreement: useLightClientSelector((s) => s.sampledHeaderDisagreement),
    providerWarnings: useLightClientSelector((s) => s.providerWarnings),
    walletKey: useLightClientSelector((s) => s.walletKey),
  };
  const publicRates = usePublicFiatRates(state.wallet.selectedFiat);
  const showFiat = state.network === 'mainnet' || state.demo.enabled;
  const rates = showFiat ? publicRates : undefined;
  const labelsById = useMemo(() => new Map(state.labels.map((label) => [label.id, label])), [state.labels]);
  const balanceSat = useMemo(() => deriveOpenUtxoBalance(state.spendableUtxos), [state.spendableUtxos]);
  const pendingReceiveSat = state.reorgPending
    ? 0
    : state.walletOutputs.reduce((sum, output) => {
        const creation = output.confirmedOutput;
        const head = state.walletAccountingHead;
        const confirmations = creation && head ? head.height - creation.creationHeight + 1 : 0;
        return creation &&
          output.silentPayment &&
          output.status === 'tracked' &&
          confirmations > 0 &&
          confirmations < WALLET_CONFIRMATIONS
          ? sum + creation.valueSat
          : sum;
      }, 0);
  const sortedTransactions = [...state.transactions].sort(
    (a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime(),
  );

  return (
    <div className="space-y-5">
      {state.sampledHeaderDisagreement && (
        <Card title="Unresolved sampled header disagreement">
          <p className="text-sm text-amber-300">{state.sampledHeaderDisagreement}</p>
          <p className="mt-2 text-sm text-slate-300">
            This is a saved warning from a previous check. Verify the selected server before relying on its history.
          </p>
        </Card>
      )}
      {!!state.providerWarnings?.length && (
        <Card title="Bitcoin provider warning">
          <p className="text-sm text-amber-300">Following the selected light server. Independent checks reported:</p>
          <ul className="mt-2 list-disc pl-5 text-sm text-slate-300">
            {state.providerWarnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Card>
      )}
      <Card className="bg-slate-900/90">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm uppercase tracking-[0.2em] text-slate-500">Available balance</p>
            <div className="mt-2 text-4xl font-semibold tracking-tight text-white">{formatBtcFromSats(balanceSat)}</div>
            <div className="mt-2 text-sm text-slate-400">
              {formatSats(balanceSat)}
              {showFiat &&
                ` · ${formatFiatFromSats(balanceSat, rates?.current.rate ?? state.wallet.fiatRatePerBtc, state.wallet.selectedFiat)}`}
            </div>
            {rates && (
              <p className="mt-1 text-xs text-slate-500">
                Price from {rates.source} · {formatDateTime(new Date(rates.current.time * 1000).toISOString())}
              </p>
            )}
            {showFiat && !rates && state.wallet.fiatRatePerBtc > 0 && (
              <p className="mt-1 text-xs text-slate-500">Manual BTC rate</p>
            )}
            {state.walletAccountingHead && !state.reorgPending && (
              <p className="mt-2 text-xs text-slate-500">
                Checked through block {state.walletAccountingHead.height}. Reserved, immature and unverified outputs are
                excluded.
              </p>
            )}
            {state.walletKey?.mode === 'watch-only' && (
              <p className="mt-2 text-xs text-slate-500">Watch-only wallet · signing requires an external signer.</p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:w-72">
            <PrimaryButton disabled={!state.walletKey || !!state.reorgPending} onClick={onSend}>
              Send
            </PrimaryButton>
            <Button disabled={!state.walletKey} onClick={onReceive}>
              Receive
            </Button>
          </div>
        </div>
      </Card>

      {state.demo.enabled ? (
        <Card className="border-amber-800 bg-amber-950/20">
          <div className="text-sm text-amber-100">
            Explore our Silent Payments protocol demonstration in your browser. In demo mode, balances and transactions
            are examples, not real funds. Try the wallet interface without using your own keys.
          </div>
        </Card>
      ) : null}

      {!state.demo.enabled && pendingReceiveSat > 0 && (
        <Card title="Pending receives" subtitle="Available after three confirmations.">
          {formatSats(pendingReceiveSat)}
        </Card>
      )}
      {!state.demo.enabled && <PendingPanel />}

      <Card
        title="Recent transactions"
        subtitle={
          showFiat && !rates
            ? 'Select a row for details. Download prices in Settings to show historical fiat values.'
            : 'Pending and confirmed wallet activity and imported history. Select a row for details.'
        }
      >
        {sortedTransactions.length === 0 ? (
          <EmptyState>No wallet transactions yet. Sync with your scan key or import existing history.</EmptyState>
        ) : (
          <div className="divide-y divide-slate-800 overflow-hidden rounded-xl border border-slate-800">
            {sortedTransactions.map((tx) => {
              const historical = rates && historicalRate(rates.history, tx.dateTime);
              return (
                <button
                  key={tx.id}
                  type="button"
                  onClick={() => onOpenTransaction(tx.id)}
                  className="grid w-full gap-2 bg-slate-950/40 px-4 py-3 text-left transition hover:bg-slate-900 sm:grid-cols-[1fr_auto]"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-100">{formatDateTime(tx.dateTime)}</span>
                      <Badge tone={tx.direction === 'received' ? 'green' : 'yellow'}>{tx.direction}</Badge>
                      {state.reorgPending && !tx.demo ? (
                        <Badge tone="yellow">rechecking</Badge>
                      ) : tx.confirmedConflict ? (
                        <Badge tone="yellow">
                          {(state.walletAccountingHead?.height ?? 0) - tx.confirmedConflict.height + 1 <
                          WALLET_CONFIRMATIONS
                            ? 'pending conflict'
                            : 'confirmed conflict'}
                        </Badge>
                      ) : (
                        tx.confirmations != null && (
                          <Badge tone={tx.confirmations < WALLET_CONFIRMATIONS ? 'yellow' : undefined}>
                            {tx.confirmations < WALLET_CONFIRMATIONS ? 'pending · ' : ''}
                            {tx.confirmations} confirmations
                          </Badge>
                        )
                      )}
                      <span className="text-xs text-slate-500">{labelName(labelsById.get(tx.labelId))}</span>
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-500">{shortHash(tx.txid)}</div>
                  </div>
                  <div className="sm:text-right">
                    <div
                      className={
                        tx.direction === 'received' ? 'font-semibold text-emerald-200' : 'font-semibold text-amber-200'
                      }
                    >
                      {tx.direction === 'received' ? '+' : '-'}
                      {formatSats(tx.amountSat)}
                      {tx.amountIncludesFee && <span className="ml-1 text-xs">including fee share</span>}
                    </div>
                    {rates && (
                      <div className="mt-1 text-xs text-slate-500">
                        {historical
                          ? `≈ ${formatFiatFromSats(tx.amountSat, historical.rate, state.wallet.selectedFiat)} at transaction date`
                          : 'Historical rate unavailable'}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

function labelName(label?: WalletLabel): string {
  if (!label) return 'unlabeled';
  if (label.id === 1) return 'change';
  return `/${label.path.join('/')}`;
}
