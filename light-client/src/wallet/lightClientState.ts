import { beginSession, loadAppSettings } from '../storage/persistence';
import type { LightClientState, WalletLabel, WalletSummaryState } from './types';
import { defaultRescanHeight } from '../settings/rescanDefaults';
import { initialLocalState } from '../sync/syncState';
import { loadAddressBook } from './addressBookState';
import { loadProviderPreferences } from '../storage/providerStorage';

const initialLabelTimestamp = new Date().toISOString();

const defaultLabels: WalletLabel[] = [
  { id: 1, path: ['change'], createdAt: initialLabelTimestamp, updatedAt: initialLabelTimestamp },
  { id: 2, path: ['receiving'], createdAt: initialLabelTimestamp, updatedAt: initialLabelTimestamp },
  { id: 3, path: ['donations'], createdAt: initialLabelTimestamp, updatedAt: initialLabelTimestamp },
];

const initialWalletState: WalletSummaryState = {
  setupComplete: false,
  balanceSat: 0,
  selectedFiat: 'EUR',
  fiatRatePerBtc: 0,
  importedHistory: false,
};

const initialState: Omit<LightClientState, 'network' | 'serverUrl' | 'providers' | 'settings'> = {
  connectionRevision: 0,
  status: 'idle',
  profile: {
    fullOutputKeys: false,

    cutthrough: false,
  },
  appSettings: loadAppSettings(),
  session: beginSession(),
  local: { ...initialLocalState },
  wallet: initialWalletState,
  labels: defaultLabels,
  addressBook: loadAddressBook(),
  transactions: [],
  demo: { enabled: false },
  walletOutputs: [],
  spendableUtxos: [],
  events: [],
};

/** A newly created engine reads the latest saved provider preferences, even in the same tab. */
export function initialStateWithStoredProviders(): LightClientState {
  const { network, providers } = loadProviderPreferences();
  return {
    ...initialState,
    network,
    providers,
    serverUrl: providers.lightServers.find((provider) => provider.id === providers.activeLightServerId)!.url,
    settings: { startHeight: 0, rangeCount: 100, rescanHeight: defaultRescanHeight(network) },
  };
}

export const initialLightClientState = initialStateWithStoredProviders();
