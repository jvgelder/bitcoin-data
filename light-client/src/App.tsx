import { useState, type ReactNode } from 'react';
import { AddressBookPage } from './ui/AddressBookPage';
import { BackupPage } from './ui/BackupPage';
import { Dashboard } from './ui/Dashboard';
import { Header } from './ui/Header';
import { SyncProgress } from './ui/SyncProgress';
import { ImportPage } from './ui/ImportPage';
import { LabelEditor } from './ui/LabelEditor';
import { LearnMorePage } from './ui/LearnMorePage';
import { OnboardingFlow } from './ui/OnboardingFlow';
import { ReceivePage } from './ui/ReceivePage';
import { SendPage } from './ui/SendPage';
import { SettingsPage } from './ui/SettingsPage';
import { TransactionDetail } from './ui/TransactionDetail';
import { useLightClientSelector } from './ui/LightClientProvider';
import type { AppPage } from './wallet/types';

export function App() {
  const setupComplete = useLightClientSelector((s) => s.wallet.setupComplete);
  const [page, setPage] = useState<AppPage>('wallet');
  const [selectedTransactionId, setSelectedTransactionId] = useState<string>();
  const selectedTransaction = useLightClientSelector((s) =>
    page === 'transaction' ? s.transactions.find((tx) => tx.id === selectedTransactionId) : undefined,
  );

  if (page === 'learn') {
    return (
      <Shell page={page} onNavigate={setPage}>
        <LearnMorePage onBack={() => setPage('wallet')} />
      </Shell>
    );
  }

  if (!setupComplete && page !== 'import') {
    return (
      <Shell page={page} onNavigate={setPage}>
        <OnboardingFlow onComplete={() => setPage('wallet')} onImport={() => setPage('import')} />
      </Shell>
    );
  }

  return (
    <Shell page={page} onNavigate={setPage}>
      {page === 'wallet' ? (
        <Dashboard
          onSend={() => setPage('send')}
          onReceive={() => setPage('receive')}
          onOpenTransaction={(id) => {
            setSelectedTransactionId(id);
            setPage('transaction');
          }}
        />
      ) : null}
      {page === 'send' ? <SendPage onDone={() => setPage('wallet')} /> : null}
      {page === 'receive' ? <ReceivePage /> : null}
      {page === 'addresses' ? <AddressBookPage /> : null}
      {page === 'backup' ? <BackupPage /> : null}
      {page === 'labels' ? <LabelEditor /> : null}
      {page === 'settings' ? <SettingsPage /> : null}
      {page === 'import' ? <ImportPage onImported={() => setPage('wallet')} /> : null}
      {page === 'transaction' ? (
        <TransactionDetail transaction={selectedTransaction} onBack={() => setPage('wallet')} />
      ) : null}
    </Shell>
  );
}

function Shell({
  children,
  page,
  onNavigate,
}: {
  children: ReactNode;
  page: AppPage;
  onNavigate: (page: AppPage) => void;
}) {
  const reorgPending = useLightClientSelector((s) => Boolean(s.reorgPending));
  const showSync = useLightClientSelector((s) => s.wallet.setupComplete && !s.demo.enabled);
  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top_left,_rgba(79,70,229,0.22),_transparent_34rem),linear-gradient(180deg,_#020617_0%,_#0f172a_100%)] px-4 py-6 text-slate-100 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-5xl">
        <Header page={page} onNavigate={onNavigate} />
        {reorgPending && (
          <div
            role="status"
            className="mb-5 rounded-xl border border-amber-800 bg-amber-950/30 p-4 text-sm text-amber-100"
          >
            The chain changed. Your wallet is rebuilding its history and available balance. If recovery stops, sync
            again to retry.
          </div>
        )}
        {showSync && (
          <div className="mb-5">
            <SyncProgress />
          </div>
        )}
        <div className="space-y-5">{children}</div>
      </div>
    </main>
  );
}
