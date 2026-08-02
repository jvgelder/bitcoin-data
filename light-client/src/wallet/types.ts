import type { WalletSpendableUtxo, WalletOutputState, WalletTransaction } from '@silent-payments/wallet/accounting';
import type { ApiKeyPlacement, SyncProfileState } from 'sp-light-client/types';
import type { ChainTip } from '@bitcoindata/common';
import type { HealthResponse, ManifestResponse } from 'sp-light-client/types';
import type { WalletKeyMaterial } from './keys/walletKeys';
import type { BlockSummary } from 'sp-light-client/client';
import type { ReceiveProbeProfile, UnconfirmedSnapshot } from 'sp-light-client-core/scanning';
import type { MempoolLifecycleState } from '../sync/mempoolLifecycle';

export type ClientEventLevel = 'info' | 'warning' | 'error' | 'success';
export type AppPage =
  | 'wallet'
  | 'send'
  | 'receive'
  | 'addresses'
  | 'backup'
  | 'labels'
  | 'settings'
  | 'import'
  | 'transaction'
  | 'learn';
export type WalletSetupKind = 'generated' | 'watch-only' | 'descriptor' | 'history-import';
export type FiatCurrency = 'EUR' | 'USD' | 'GBP' | 'CHF';
export type ProviderKind = 'light-server' | 'esplora-blocks';
export type AddressScriptType = 'p2tr' | 'p2wpkh' | 'p2wsh' | 'p2sh' | 'p2pkh' | 'silent-payment' | 'unknown';

export interface AppSettingsState {
  /** Poll the light server for new blocks periodically while the app is open. */
  backgroundScanEnabled: boolean;
  /** Notify when an incoming payment is discovered (pending) or confirmed. */
  notificationsEnabled: boolean;
  /** Include amounts in notifications; off by default because they can show on a lock screen. */
  notificationAmounts: boolean;
  /** While the app is closed, periodically check for new blocks and post a generic reminder (Chromium only). */
  backgroundBlockCheck: boolean;
  /** Advanced opt-in; absent means sampled verification. */
  fullHeaderVerification?: boolean;
  /** Number of scanned blocks between independent header samples. */
  headerCheckInterval?: number;
}

export interface SessionState {
  startedAt: string;
  /** Heartbeat time of the previous session (tab close cannot be observed). */
  previousLastActiveAt?: string;
}

export interface SyncSettingsState {
  startHeight: number;
  rangeCount: number;
  rescanHeight: number;
}

export interface EndpointProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  url: string;
  enabled: boolean;
  apiKey?: string;
  apiKeyPlacement: ApiKeyPlacement;
  apiKeyName?: string;
}

export interface ProviderSettingsState {
  lightServers: EndpointProvider[];
  blockProviders: EndpointProvider[];
  activeLightServerId: string;
  activeBlockProviderId: string;
}

export interface DemoState {
  enabled: boolean;
  loadedAt?: string;
  source?: string;
}

export interface PendingPaymentRequest {
  address: string;
  amountSat?: number;
  label?: string;
  message?: string;
  source: 'bitcoin-uri' | 'bip73-url' | 'manual-address' | 'payment-url' | 'silent-payment';
  original: string;
  detectedType?: AddressScriptType;
}

export interface ClientEvent {
  id: string;
  level: ClientEventLevel;
  message: string;
  timestamp: string;
}

export interface LocalSyncState {
  lastHeight?: number;
  lastBlockHash?: string;
  totalBlocks: number;
  totalCandidateOutputs: number;
  totalTweaks: number;
  totalSpentIds: number;
  totalPayloadBytes: number;
  recentBlocks: BlockSummary[];
}

export interface AddressBookEntry {
  id: string;
  name: string;
  address: string;
  detectedType?: AddressScriptType;
  createdAt: string;
}

export interface WalletLabel {
  id: number;
  path: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WalletSummaryState {
  setupComplete: boolean;
  setupKind?: WalletSetupKind;
  balanceSat: number;
  selectedFiat: FiatCurrency;
  fiatRatePerBtc: number;
  lastOnlineHeight?: number;
  lastOnlineAt?: string;
  importedHistory: boolean;
  descriptor?: string;
}

export interface LightClientState {
  recovery?: import('../sync/recoveryPlan').RecoveryPlan;
  /** Withdraw chain-derived spendability until a verified replacement snapshot is published. */
  reorgPending?: {
    ancestor: number;
    height: number;
    hash: string;
    reservations: readonly (readonly [string, string])[];
  };
  /** Last committed scan cursor or full-mode verified header checkpoint. */
  headerCheckpoint?: { height: number; hash: string; work?: string };
  /** Explicit user-selected initial trust anchor; otherwise the network default. */
  trustedAnchor?: import('bitcoin-headers').TrustedCheckpoint;
  /** Optional full-mode rolling PoW context, committed with accounting or during initial header-only bootstrap. */
  headerVerification?: import('bitcoin-headers').RollingHeaderSnapshot;
  providerWarnings?: readonly string[];
  /** Most recent sampled height where all responding providers disagreed; retained until reset. */
  sampledHeaderDisagreement?: string;
  minimumConfirmations?: number;
  walletUndo?: import('../sync/walletUndo').WalletUndo[];
  connectionRevision: number;
  network: import('@bitcoindata/common').ChainNetwork;
  archiveIdentity?: import('sp-light-client/client').ArchiveIdentity;
  progressScope?: string;
  serverUrl: string;
  status: 'idle' | 'connecting' | 'syncing' | 'error' | 'stopped';
  /** Current confirmed scan coordinates, not persisted. */
  syncProgress?: {
    startHeight: number;
    targetHeight?: number;
    appliedHeight?: number;
    replay?: boolean;
    phase?: 'download' | 'verify' | 'scan';
    timing?: SyncPageTiming;
    scanWorkers?: number;
    scanWorkerError?: string;
  };
  /** Explicit user pause, distinct from internal cancellation for wallet edits. */
  syncPaused?: boolean;
  /** Optional mempool capability/availability, independent of confirmed scan status. */
  mempoolNotice?: { kind: 'unsupported' | 'unavailable' | 'error'; message: string };
  error?: string;
  health?: HealthResponse;
  manifest?: ManifestResponse;
  tip?: ChainTip;
  providers: ProviderSettingsState;
  profile: SyncProfileState;
  settings: SyncSettingsState;
  appSettings: AppSettingsState;
  session: SessionState;
  local: LocalSyncState;
  walletKey?: WalletKeyMaterial;
  wallet: WalletSummaryState;
  labels: WalletLabel[];
  addressBook: AddressBookEntry[];
  transactions: WalletTransaction[];
  demo: DemoState;
  walletOutputs: WalletOutputState[];
  walletAccountingHead?: { height: number; hash: string; nextTid: number };
  spendableUtxos: WalletSpendableUtxo[];
  /** Ephemeral unverified observations, never a source for coin selection or balance. */
  unconfirmedMempool?: UnconfirmedSnapshot;
  mempoolLifecycle?: MempoolLifecycleState;
  /** Source of the last complete template observation. */
  mempoolSource?: string;
  /** Ephemeral pending spend hints, never persisted or authoritative. */
  mempoolTemplate?: import('sp-light-client/codec').MempoolTemplateState;
  events: ClientEvent[];
}

/** Last completed page; durations are wall time, not CPU utilization. */
export interface SyncPageTiming {
  blocks: number;
  bytes: number;
  downloadMs: number;
  decodeMs: number;
  transportOtherMs: number;
  verificationMs: number;
  scanMs: number;
  fullBlockMs: number;
  prefetchLeadMs?: number;
  probeWaitMs?: number;
  orderedApplicationMs?: number;
  workerInitMs?: number;
  scanWorkers?: number;
  receiveBackend?: 'reference' | 'native';
  scanWorkerError?: string;
  probeProfile?: ReceiveProbeProfile;
  persistenceMs?: number;
  persisted?: boolean;
}
