import { useState } from 'react';
import { useLightClientSelector } from './LightClientProvider';
import type { AppPage } from '../wallet/types';
import { HomeIcon } from './icons';
import { Badge, Button, GhostButton } from './ui';

export function Header({ page, onNavigate }: { page: AppPage; onNavigate: (page: AppPage) => void }) {
  const state = {
    status: useLightClientSelector((s) => s.status),
    setupComplete: useLightClientSelector((s) => s.wallet.setupComplete),
    manifest: useLightClientSelector((s) => s.manifest),
    demoEnabled: useLightClientSelector((s) => s.demo.enabled),
    walletMode: useLightClientSelector((s) => s.walletKey?.mode),
  };
  const [open, setOpen] = useState(false);
  const tone = state.status === 'error' ? 'red' : state.status === 'syncing' ? 'indigo' : 'slate';
  const canShowWalletMenu = state.setupComplete;

  return (
    <header className="mb-8 flex items-start justify-between gap-4">
      <div>
        <div>
          <p className="text-sm font-medium uppercase tracking-[0.2em] text-indigo-300">bitcoindata</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-white lg:text-4xl">SP Light Wallet</h1>
        </div>
        <p className="mt-3 max-w-3xl text-sm leading-6 text-slate-400">
          A working demonstration of our Silent Payments light-client protocol. Simple and bandwidth-efficient enough to
          run directly in your browser, without sharing your private scan key.
        </p>
        <button
          type="button"
          aria-current={page === 'learn' ? 'page' : undefined}
          onClick={() => {
            setOpen(false);
            onNavigate('learn');
          }}
          className="mt-2 text-sm font-medium text-indigo-300 underline underline-offset-4 hover:text-indigo-100"
        >
          Learn more about the protocol
        </button>
        <div className="mt-4 flex flex-wrap gap-2">
          <Badge tone={tone}>{state.status}</Badge>
          {state.manifest?.network ? <Badge tone="green">{state.manifest.network}</Badge> : null}
          {state.demoEnabled ? <Badge tone="yellow">demo mode</Badge> : null}
          {state.walletMode ? (
            <Badge tone={state.walletMode === 'full-private' ? 'green' : 'indigo'}>
              {state.walletMode === 'full-private' ? 'full private' : 'watch-only'}
            </Badge>
          ) : null}
        </div>
      </div>

      {canShowWalletMenu || page !== 'wallet' ? (
        <nav aria-label="Wallet navigation" className="relative flex shrink-0 flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            aria-current={page === 'wallet' ? 'page' : undefined}
            onClick={() => {
              setOpen(false);
              onNavigate('wallet');
            }}
            className={`gap-2 ${page === 'wallet' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}`}
          >
            <HomeIcon /> Home
          </Button>
          {canShowWalletMenu && (
            <Button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              aria-label="Wallet menu"
            >
              Menu
            </Button>
          )}
          {canShowWalletMenu && open ? (
            <div className="absolute right-0 top-full z-20 mt-2 w-48 overflow-hidden rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl shadow-black/40">
              {(['addresses', 'backup', 'labels', 'settings', 'import'] as AppPage[]).map((item) => (
                <GhostButton
                  key={item}
                  className={`w-full justify-start rounded-none ${page === item ? 'bg-slate-800 text-white' : ''}`}
                  onClick={() => {
                    setOpen(false);
                    onNavigate(item);
                  }}
                >
                  {title(item)}
                </GhostButton>
              ))}
            </div>
          ) : null}
        </nav>
      ) : null}
    </header>
  );
}

function title(page: AppPage): string {
  return page[0].toUpperCase() + page.slice(1);
}
