import type { WalletKeyMaterial } from './keys/walletKeys';
import type { FiatCurrency, LightClientState, WalletLabel, WalletSummaryState } from './types';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import { addEvent } from './eventState';
import { initialLocalState } from '../sync/syncState';
import { deriveOpenUtxoBalance } from '@silent-payments/wallet/accounting';
import { normalizeLabels } from './labelState';

export function setWalletKey(state: LightClientState, walletKey: WalletKeyMaterial): LightClientState {
  const sameWallet =
    state.walletKey?.scanPublicKey === walletKey.scanPublicKey &&
    state.walletKey?.spendPublicKey === walletKey.spendPublicKey;
  return {
    ...state,
    walletKey,
    trustedAnchor: sameWallet || !state.wallet.setupComplete ? state.trustedAnchor : undefined,
    headerVerification: sameWallet ? state.headerVerification : undefined,
    walletUndo: sameWallet ? state.walletUndo : undefined,
    sampledHeaderDisagreement: sameWallet ? state.sampledHeaderDisagreement : undefined,
    reorgPending: sameWallet ? state.reorgPending : undefined,
    recovery: sameWallet ? state.recovery : undefined,
    connectionRevision: sameWallet ? state.connectionRevision : state.connectionRevision + 1,
    archiveIdentity: sameWallet ? state.archiveIdentity : undefined,
    progressScope: sameWallet ? state.progressScope : undefined,
    local: sameWallet ? state.local : { ...initialLocalState },
    walletOutputs: sameWallet ? state.walletOutputs : [],
    walletAccountingHead: sameWallet ? state.walletAccountingHead : undefined,
    mempoolTemplate: sameWallet ? state.mempoolTemplate : undefined,
    unconfirmedMempool: sameWallet ? state.unconfirmedMempool : undefined,
    mempoolLifecycle: sameWallet ? state.mempoolLifecycle : undefined,
    spendableUtxos: sameWallet ? state.spendableUtxos : [],
    transactions: sameWallet ? state.transactions : [],
    wallet: {
      ...state.wallet,
      balanceSat: sameWallet ? state.wallet.balanceSat : 0,
      descriptor: walletKey.descriptor ?? state.wallet.descriptor,
    },
    events: addEvent(
      state.events,
      'success',
      walletKey.mode === 'full-private'
        ? 'Loaded private scan key and private spend key'
        : 'Loaded watch-only key material: private scan key and public spend key',
    ),
  };
}

export function clearWalletKey(state: LightClientState): LightClientState {
  return {
    ...state,
    walletKey: undefined,
    trustedAnchor: undefined,
    headerVerification: undefined,
    walletUndo: undefined,
    sampledHeaderDisagreement: undefined,
    recovery: undefined,
    reorgPending: undefined,
    connectionRevision: state.connectionRevision + 1,
    archiveIdentity: undefined,
    progressScope: undefined,
    local: { ...initialLocalState },
    walletAccountingHead: undefined,
    walletOutputs: [],
    transactions: [],
    spendableUtxos: [],
    mempoolTemplate: undefined,
    unconfirmedMempool: undefined,
    mempoolLifecycle: undefined,
    wallet: { ...state.wallet, balanceSat: 0, setupComplete: false, setupKind: undefined, descriptor: undefined },
    events: addEvent(state.events, 'warning', 'Cleared wallet key material from memory'),
  };
}

export function completeWalletSetup(
  state: LightClientState,
  setup: Partial<WalletSummaryState> & { setupKind: NonNullable<WalletSummaryState['setupKind']> },
): LightClientState {
  return {
    ...state,
    wallet: {
      ...state.wallet,
      ...setup,
      setupComplete: true,
    },
    events: addEvent(state.events, 'success', 'Wallet setup complete'),
  };
}

export function importWalletHistory(
  state: LightClientState,
  imported: {
    wallet?: Partial<WalletSummaryState>;
    labels?: WalletLabel[];
    transactions?: WalletTransaction[];
    spendableUtxos?: WalletSpendableUtxo[];
    keyMaterial?: WalletKeyMaterial;
  },
): LightClientState {
  if (imported.keyMaterial) state = setWalletKey(state, imported.keyMaterial);
  const transactions = imported.transactions ?? state.transactions;
  const spendableUtxos = imported.spendableUtxos ?? state.spendableUtxos;
  return {
    ...state,
    walletKey: imported.keyMaterial ?? state.walletKey,
    wallet: {
      ...state.wallet,
      ...imported.wallet,
      importedHistory: true,
      balanceSat: deriveOpenUtxoBalance(spendableUtxos),
    },
    labels: imported.labels?.length ? normalizeLabels(imported.labels) : state.labels,
    transactions,
    spendableUtxos,
    events: addEvent(state.events, 'success', 'Imported wallet backup/history'),
  };
}

export function setDemoMode(
  state: LightClientState,
  enabled: boolean,
  demoData?: {
    transactions?: WalletTransaction[];
    spendableUtxos?: WalletSpendableUtxo[];
    labels?: WalletLabel[];
    keyMaterial?: WalletKeyMaterial;
    source?: string;
  },
): LightClientState {
  if (!enabled) {
    const transactions = state.transactions.filter((tx) => !tx.demo);
    const spendableUtxos = state.spendableUtxos.filter((utxo) => utxo.source !== 'demo');
    return {
      ...state,
      demo: { enabled: false },
      transactions,
      spendableUtxos,
      walletKey: state.walletKey?.source === 'demo' ? undefined : state.walletKey,
      wallet:
        state.demo.enabled && state.wallet.setupKind === 'history-import'
          ? {
              ...state.wallet,
              setupComplete: false,
              setupKind: undefined,
              importedHistory: false,
              balanceSat: deriveOpenUtxoBalance(spendableUtxos),
            }
          : { ...state.wallet, balanceSat: deriveOpenUtxoBalance(spendableUtxos) },
      events: addEvent(state.events, 'warning', 'Demo mode disabled'),
    };
  }

  const labels = demoData?.labels?.length ? normalizeLabels([...state.labels, ...demoData.labels]) : state.labels;
  const demoTransactions = demoData?.transactions ?? [];
  const nonDemoTransactions = state.transactions.filter((tx) => !tx.demo);
  const demoUtxos = demoData?.spendableUtxos ?? [];
  const nonDemoUtxos = state.spendableUtxos.filter((utxo) => utxo.source !== 'demo');
  const spendableUtxos = [...nonDemoUtxos, ...demoUtxos];

  return {
    ...state,
    demo: { enabled: true, loadedAt: new Date().toISOString(), source: demoData?.source ?? 'local demo data' },
    labels,
    walletKey: state.walletKey ?? demoData?.keyMaterial,
    transactions: [...demoTransactions, ...nonDemoTransactions],
    spendableUtxos,
    wallet: {
      ...state.wallet,
      setupComplete: true,
      setupKind: state.wallet.setupKind ?? 'history-import',
      importedHistory: true,
      balanceSat: deriveOpenUtxoBalance(spendableUtxos),
    },
    events: addEvent(
      state.events,
      'success',
      `Demo mode enabled${demoData?.source ? ` using ${demoData.source}` : ''}`,
    ),
  };
}

export function setFiatDisplay(
  state: LightClientState,
  selectedFiat: FiatCurrency,
  fiatRatePerBtc: number,
): LightClientState {
  return {
    ...state,
    wallet: {
      ...state.wallet,
      selectedFiat,
      fiatRatePerBtc: Math.max(0, fiatRatePerBtc),
    },
  };
}
