import type { AuditCoverageState, Ref, UpdateState } from './operationContext';
import type { createSyncOperations } from '../sync/syncOperations';
import { createSendActions } from './payments/sendActions';
import { errorMessage, type ChainNetwork } from '@bitcoindata/common';
import type { ReceiveAuditCoverageSummary } from '../sync/receiveAuditCoverage';
import { configureRecovery, type RecoveryPlan } from '../sync/recoveryPlan';
import { exportStateShare, importStateShare as mergeStateShare, type StateShare } from './stateShare';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { WalletPersistence } from '../storage/walletPersistence';
import type { WalletKeyMaterial } from './keys/walletKeys';
import type {
  AddressBookEntry,
  EndpointProvider,
  FiatCurrency,
  LightClientState,
  WalletLabel,
  WalletSummaryState,
} from './types';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import type { SyncProfileState } from 'sp-light-client/types';
import {
  addAddressBookEntry as addAddressBookEntryState,
  removeAddressBookEntry as removeAddressBookEntryState,
} from './addressBookState';
import {
  addWalletTransaction as addWalletTransactionState,
  setSpendableUtxos as setSpendableUtxosState,
} from './walletAccountingState';
import { appendClientEvent, clearEvents } from './eventState';
import {
  clearWalletKey as clearWalletKeyState,
  completeWalletSetup as completeWalletSetupState,
  importWalletHistory as importWalletHistoryState,
  setFiatDisplay as setFiatDisplayState,
  setDemoMode as setDemoModeState,
  setWalletKey as setWalletKeyState,
} from './walletIdentityState';
import { createNextLabel as createNextLabelState, upsertLabel as upsertLabelState } from './labelState';
import {
  removeProvider as removeProviderState,
  selectProvider as selectProviderState,
  upsertProvider as upsertProviderState,
} from '../settings/providerState';
import {
  confirmRecoveredSpend as confirmRecoveredSpendState,
  trackRecoveredOutputs as trackRecoveredOutputsState,
  trackUid,
  untrackUid,
} from './outputTrackingState';
import {
  resetLocalSync as resetLocalSyncState,
  rescanFromHeight as rescanFromHeightState,
  setNetwork as setNetworkState,
  setProfile as setProfileState,
  setSettings as setSettingsState,
} from '../sync/syncState';
import { setAppSettings as setAppSettingsState } from '../settings/appSettingsState';
import { persistProviderPreferences } from '../storage/providerStorage';
import { validateAnchor } from '../settings/trustedAnchor';
import type { TrustedCheckpoint } from 'bitcoin-headers';
import { storeEncryptedKeyMaterial, unlockStoredKeyMaterial, clearStoredKeyMaterial } from '../storage/keyStore';
import { createProviderActions } from './providerActions';
import { downloadWalletStateBackup } from './keys/backup';

export interface LightClientActions
  extends ReturnType<typeof createProviderActions>,
    ReturnType<typeof createSendActions> {
  exportBackup: (password?: string) => Promise<void>;
  exportPublicState: (subset: Parameters<typeof exportStateShare>[1]) => StateShare;
  storeEncryptedKey: typeof storeEncryptedKeyMaterial;
  unlockStoredKey: typeof unlockStoredKeyMaterial;
  clearStoredKey: typeof clearStoredKeyMaterial;
  setTrustedAnchor: (anchor: TrustedCheckpoint | undefined) => void;
  setNetwork: (network: ChainNetwork) => void;
  setProfile: (profile: Partial<SyncProfileState>) => void;
  setSettings: (settings: Partial<LightClientState['settings']>) => void;
  upsertProvider: (listName: 'lightServers' | 'blockProviders', provider: EndpointProvider) => void;
  removeProvider: (listName: 'lightServers' | 'blockProviders', providerId: string) => void;
  selectProvider: (listName: 'lightServers' | 'blockProviders', providerId: string) => void;
  connect: () => Promise<void>;
  syncRange: (start: number, count: number) => Promise<void>;
  auditReceiveCoverage: (
    start: number,
    count: number,
    onProgress?: (summary: ReceiveAuditCoverageSummary) => void,
  ) => Promise<ReceiveAuditCoverageSummary>;
  discardReceiveAuditCoverage: () => boolean;
  syncToTip: () => Promise<void>;
  refreshMempool: () => Promise<void>;
  stopSync: () => void;
  addTrackedUid: (uid: number) => void;
  removeTrackedUid: (uid: number) => void;
  trackRecoveredOutputs: (light: DecodedLightBlock, rawBlock: Uint8Array, candidateScripts: string[]) => void;
  confirmRecoveredSpend: (uid: number, light: DecodedLightBlock, rawBlock: Uint8Array) => void;
  resetLocalSync: () => Promise<void>;
  clearEvents: () => void;
  setWalletKey: (walletKey: WalletKeyMaterial) => void;
  clearWalletKey: () => void;
  completeWalletSetup: (
    setup: Partial<WalletSummaryState> & { setupKind: NonNullable<WalletSummaryState['setupKind']> },
  ) => void;
  importWalletHistory: (imported: {
    wallet?: Partial<WalletSummaryState>;
    labels?: WalletLabel[];
    transactions?: WalletTransaction[];
    spendableUtxos?: WalletSpendableUtxo[];
    keyMaterial?: WalletKeyMaterial;
  }) => void;
  addWalletTransaction: (transaction: WalletTransaction) => void;
  setSpendableUtxos: (utxos: WalletSpendableUtxo[]) => void;
  addAddressBookEntry: (entry: Pick<AddressBookEntry, 'name' | 'address' | 'detectedType'>) => void;
  removeAddressBookEntry: (id: string) => void;
  setAppSettings: (settings: Partial<LightClientState['appSettings']>) => void;
  upsertLabel: (label: Pick<WalletLabel, 'id' | 'path'>) => void;
  createNextLabel: (path: string[]) => void;
  setFiatDisplay: (currency: FiatCurrency, fiatRatePerBtc: number) => void;
  setDemoMode: (
    enabled: boolean,
    demoData?: {
      transactions?: WalletTransaction[];
      spendableUtxos?: WalletSpendableUtxo[];
      labels?: WalletLabel[];
      keyMaterial?: WalletKeyMaterial;
      source?: string;
    },
  ) => void;
  rescanFromHeight: (height: number) => void;
  configureRecovery: (mode: RecoveryPlan['mode'], birthday?: RecoveryPlan['birthday']) => void;
  importStateShare: (data: StateShare) => void;
}

export function createEngineActions({
  stateRef,
  abortRef,
  persistenceRef,
  mountedRef,
  auditCoverageRef,
  updateState,
  stopSync,
  operations,
}: {
  stateRef: Ref<LightClientState>;
  abortRef: Ref<AbortController | null>;
  persistenceRef: Ref<WalletPersistence | undefined>;
  mountedRef: Ref<boolean>;
  auditCoverageRef: Ref<AuditCoverageState | undefined>;
  updateState: UpdateState;
  stopSync: (pause?: boolean) => void;
  operations: ReturnType<typeof createSyncOperations>;
}): LightClientActions {
  const resetScopeRef: Ref<string | undefined> = { current: undefined };
  const { connect, syncRange, syncToTip, auditCoverage, refreshMempool } = operations;
  return {
    ...createProviderActions(stateRef),
    exportBackup: (password) => downloadWalletStateBackup(stateRef.current, password),
    exportPublicState: (subset) => exportStateShare(stateRef.current, subset),
    storeEncryptedKey: storeEncryptedKeyMaterial,
    unlockStoredKey: unlockStoredKeyMaterial,
    clearStoredKey: clearStoredKeyMaterial,
    setTrustedAnchor(anchor) {
      void updateState((current) => {
        if (current.wallet.setupComplete || current.archiveIdentity)
          throw new Error('Checkpoint selection is only available before wallet setup');
        if (anchor) validateAnchor(current.network, anchor);
        return { ...current, trustedAnchor: anchor, connectionRevision: current.connectionRevision + 1 };
      });
    },
    setNetwork(network) {
      stopSync();
      void updateState((current) => persistProviderPreferences(current, setNetworkState(current, network)));
    },
    setProfile(profile) {
      void updateState((current) => setProfileState(current, profile));
    },
    setSettings(settings) {
      void updateState((current) => setSettingsState(current, settings));
    },
    upsertProvider(listName, provider) {
      void updateState((current) => upsertProviderState(current, listName, provider));
    },
    removeProvider(listName, providerId) {
      void updateState((current) => removeProviderState(current, listName, providerId));
    },
    selectProvider(listName, providerId) {
      void updateState((current) => selectProviderState(current, listName, providerId));
    },
    connect,
    syncRange,
    auditReceiveCoverage: auditCoverage,
    discardReceiveAuditCoverage: () => {
      if (abortRef.current) return false;
      auditCoverageRef.current = undefined;
      return true;
    },
    syncToTip,
    refreshMempool,
    stopSync: () => stopSync(true),
    addTrackedUid(uid) {
      void updateState((current) => trackUid(current, uid));
    },
    removeTrackedUid(uid) {
      void updateState((current) => untrackUid(current, uid));
    },
    trackRecoveredOutputs(light, rawBlock, candidateScripts) {
      void updateState((current) => {
        try {
          return trackRecoveredOutputsState(current, light, rawBlock, candidateScripts);
        } catch (error) {
          return appendClientEvent(current, 'error', errorMessage(error));
        }
      });
    },
    confirmRecoveredSpend(uid, light, rawBlock) {
      void updateState((current) => {
        try {
          return confirmRecoveredSpendState(current, uid, light, rawBlock);
        } catch (error) {
          return appendClientEvent(current, 'error', errorMessage(error));
        }
      });
    },
    async resetLocalSync() {
      stopSync();
      const scope = stateRef.current.progressScope ?? resetScopeRef.current;
      resetScopeRef.current = scope;
      const removal = scope ? persistenceRef.current!.clear(scope) : Promise.resolve(true);
      void updateState(resetLocalSyncState);
      const saved = await removal;
      if (saved && resetScopeRef.current === scope) resetScopeRef.current = undefined;
      if (mountedRef.current)
        void updateState((current) =>
          appendClientEvent(
            current,
            saved ? 'success' : 'error',
            saved
              ? 'Saved wallet scan state reset'
              : 'Saved wallet reset failed. Retry reset before reconnecting; the previous saved record remains.',
          ),
        );
    },
    clearEvents() {
      void updateState(clearEvents);
    },
    setWalletKey(walletKey) {
      stopSync();
      void updateState((current) => setWalletKeyState(current, walletKey));
    },
    clearWalletKey() {
      stopSync();
      void updateState(clearWalletKeyState);
    },
    completeWalletSetup(setup) {
      void updateState((current) => completeWalletSetupState(current, setup));
    },
    importWalletHistory(imported) {
      stopSync();
      void updateState((current) => importWalletHistoryState(current, imported));
    },
    addAddressBookEntry(entry) {
      void updateState((current) => addAddressBookEntryState(current, entry));
    },
    setAppSettings(settings) {
      void updateState((current) => setAppSettingsState(current, settings));
    },
    removeAddressBookEntry(id) {
      void updateState((current) => removeAddressBookEntryState(current, id));
    },
    ...createSendActions(stateRef, updateState, stopSync),
    addWalletTransaction(transaction) {
      void updateState((current) => addWalletTransactionState(current, transaction));
    },
    setSpendableUtxos(utxos) {
      void updateState((current) => setSpendableUtxosState(current, utxos));
    },
    upsertLabel(label) {
      void updateState((current) => upsertLabelState(current, label));
    },
    createNextLabel(path) {
      void updateState((current) => createNextLabelState(current, path));
    },
    setFiatDisplay(currency, fiatRatePerBtc) {
      void updateState((current) => setFiatDisplayState(current, currency, fiatRatePerBtc));
    },
    setDemoMode(enabled, demoData) {
      void updateState((current) => setDemoModeState(current, enabled, demoData));
    },
    configureRecovery(mode, birthday) {
      stopSync();
      void updateState((current) => configureRecovery(current, mode, birthday));
    },
    importStateShare(data) {
      stopSync();
      void updateState((current) => mergeStateShare(current, data));
    },
    rescanFromHeight(height) {
      stopSync();
      void updateState((current) => rescanFromHeightState(current, height));
    },
  };
}
