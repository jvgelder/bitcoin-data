import { progressScope } from '../storage/persistence';
import { archiveKey, type ArchiveIdentity, NETWORKS, type BlockSummary } from 'sp-light-client/client';
import { walletAnchor } from '../settings/trustedAnchor';
import { type ChainNetwork, type ChainTip } from '@bitcoindata/common';
import type { HealthResponse, ManifestResponse, SyncProfileState } from 'sp-light-client/types';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import type { UnconfirmedSnapshot } from 'sp-light-client-core/scanning';
import type { MempoolLifecycleState } from './mempoolLifecycle';
import type { ClientEventLevel, LightClientState, SyncSettingsState } from '../wallet/types';
import { defaultRescanHeight } from '../settings/rescanDefaults';
import { addEvent, addManyEvents } from '../wallet/eventState';
import { deriveOpenUtxoBalance } from '@silent-payments/wallet/accounting';

const MAX_RECENT_BLOCKS = 10;

export const initialLocalState: LightClientState['local'] = {
  totalBlocks: 0,
  totalCandidateOutputs: 0,
  totalTweaks: 0,
  totalSpentIds: 0,
  totalPayloadBytes: 0,
  recentBlocks: [],
};

export function setNetwork(state: LightClientState, network: ChainNetwork): LightClientState {
  if (!NETWORKS.includes(network)) throw new Error('unsupported network');
  if (state.network === network) return state;
  return {
    ...state,
    network,
    trustedAnchor: undefined,
    recovery: undefined,
    headerCheckpoint: undefined,
    providerWarnings: undefined,
    reorgPending: undefined,
    connectionRevision: state.connectionRevision + 1,
    status: 'idle',
    error: undefined,
    archiveIdentity: undefined,
    progressScope: undefined,
    manifest: undefined,
    tip: undefined,
    health: undefined,
    settings: { ...state.settings, startHeight: 0, rescanHeight: defaultRescanHeight(network) },
    walletAccountingHead: undefined,
    walletOutputs: [],
    transactions: [],
    spendableUtxos: [],
    ...resetScanProgress(state, []),
    events: addEvent(state.events, 'info', `Selected ${network}; connect to matching providers`),
  };
}

export function setProfile(state: LightClientState, profile: Partial<SyncProfileState>): LightClientState {
  return { ...state, profile: { ...state.profile, ...profile } };
}

export function setSettings(state: LightClientState, settings: Partial<SyncSettingsState>): LightClientState {
  return { ...state, settings: { ...state.settings, ...settings } };
}

export function startConnecting(state: LightClientState): LightClientState {
  return {
    ...state,
    status: 'connecting',
    error: undefined,
    events: addEvent(state.events, 'info', 'Connecting to light server'),
  };
}

export function connectSucceeded(
  state: LightClientState,
  health: HealthResponse,
  manifest: ManifestResponse,
  tip: ChainTip,
  archive: ArchiveIdentity,
  restored?: Omit<LightClientState['local'], 'recentBlocks'>,
): LightClientState {
  const scope = progressScope(archive, state.walletKey);
  const sameArchiveAndWallet =
    state.archiveIdentity && archiveKey(state.archiveIdentity) === archiveKey(archive) && state.progressScope === scope;
  const spendableUtxos = sameArchiveAndWallet
    ? state.spendableUtxos
    : state.spendableUtxos.filter((utxo) => utxo.source !== 'scanner');
  return reconcileWalletAccounting<LightClientState>({
    ...state,
    status: 'idle',
    archiveIdentity: archive,
    progressScope: scope,
    local: sameArchiveAndWallet ? state.local : { ...initialLocalState, ...restored },
    walletOutputs: sameArchiveAndWallet ? state.walletOutputs : [],
    walletAccountingHead: sameArchiveAndWallet ? state.walletAccountingHead : undefined,
    headerVerification: sameArchiveAndWallet ? state.headerVerification : undefined,
    walletUndo: sameArchiveAndWallet ? state.walletUndo : undefined,
    sampledHeaderDisagreement: sameArchiveAndWallet ? state.sampledHeaderDisagreement : undefined,
    spendableUtxos,
    transactions: sameArchiveAndWallet
      ? state.transactions
      : state.transactions.filter((tx) => tx.source !== 'scanner'),
    wallet: sameArchiveAndWallet
      ? state.wallet
      : { ...state.wallet, balanceSat: deriveOpenUtxoBalance(spendableUtxos) },
    mempoolTemplate: sameArchiveAndWallet ? state.mempoolTemplate : undefined,
    unconfirmedMempool: sameArchiveAndWallet ? state.unconfirmedMempool : undefined,
    mempoolLifecycle: sameArchiveAndWallet ? state.mempoolLifecycle : undefined,
    health,
    manifest,
    tip,
    mempoolNotice: undefined,
    syncProgress: undefined,
    error: undefined,
    settings: {
      ...state.settings,
      startHeight: Math.max(state.settings.startHeight, manifest.start_height),
      rescanHeight: Math.max(state.settings.rescanHeight, manifest.start_height),
    },
    events: addEvent(state.events, 'success', `Connected to ${manifest.network} light server at height ${tip.height}`),
  });
}

export function failConnectionOrSync(state: LightClientState, error: string): LightClientState {
  return {
    ...state,
    status: 'error',
    error,
    events: addEvent(state.events, 'error', error),
  };
}

export function setTip(state: LightClientState, tip: ChainTip): LightClientState {
  return reconcileWalletAccounting<LightClientState>({ ...state, tip });
}

export function startSync(state: LightClientState): LightClientState {
  return {
    ...state,
    status: 'syncing',
    syncPaused: false,
    syncProgress: undefined,
    error: undefined,
    events: addEvent(state.events, 'info', 'Sync started'),
  };
}

export function stopSync(state: LightClientState): LightClientState {
  return {
    ...state,
    status: 'stopped',
    events: addEvent(state.events, 'warning', 'Sync stopped'),
  };
}

export function applyBlocks(
  state: LightClientState,
  blocks: BlockSummary[],
  rawSpentIdsByHeight: { height: number; spentIds: number[] }[],
): LightClientState {
  if (blocks.length === 0) {
    return state;
  }

  const lastBlock = blocks[blocks.length - 1];
  const spentSignals = new Map<number, number>();
  for (const entry of rawSpentIdsByHeight) {
    for (const uid of entry.spentIds) {
      spentSignals.set(uid, entry.height);
    }
  }

  const walletOutputs = state.walletOutputs.map((output) => {
    const signalHeight = spentSignals.get(output.uid);
    if (signalHeight == null || output.status === 'confirmed-spent') {
      return output;
    }
    return {
      ...output,
      status: 'spend-signal' as const,
      spendSignalHeight: output.spendSignalHeight ?? signalHeight,
      lastSeenSpentIdHeight: signalHeight,
    };
  });

  const signaledUids = walletOutputs
    .filter((output) => output.status === 'spend-signal' && spentSignals.has(output.uid))
    .map((output) => output.uid);

  return reconcileWalletAccounting<LightClientState>({
    ...state,
    status: 'idle',
    error: undefined,
    local: {
      lastHeight: lastBlock.height,
      lastBlockHash: lastBlock.blockHash,
      totalBlocks: state.local.totalBlocks + blocks.length,
      totalCandidateOutputs:
        state.local.totalCandidateOutputs + blocks.reduce((sum, block) => sum + block.outputCount, 0),
      totalTweaks: state.local.totalTweaks + blocks.reduce((sum, block) => sum + block.tweakCount, 0),
      totalSpentIds: state.local.totalSpentIds + blocks.reduce((sum, block) => sum + block.spentCount, 0),
      totalPayloadBytes:
        state.local.totalPayloadBytes +
        blocks.reduce((sum, block) => sum + block.truncatedHashBytes + block.spentIdBytes, 0),
      recentBlocks: [...state.local.recentBlocks, ...blocks].slice(-MAX_RECENT_BLOCKS),
    },
    walletOutputs,
    events: addManyEvents(state.events, [
      ['success', `Applied ${blocks.length} block${blocks.length === 1 ? '' : 's'} through height ${lastBlock.height}`],
      ...signaledUids.map((uid): [ClientEventLevel, string] => [
        'warning',
        `Spent-ID signal for UID ${uid}. Full spending block confirmation is still required.`,
      ]),
    ]),
  });
}

function resetConfirmedTransaction(tx: LightClientState['transactions'][number]): LightClientState['transactions'] {
  if (!tx.rawTxHex) return [];
  return [
    {
      ...tx,
      source: undefined,
      blockHeight: undefined,
      blockHash: undefined,
      confirmedConflict: undefined,
      confirmations: 0,
    },
  ];
}

function resetScanProgress(state: LightClientState, spendableUtxos: LightClientState['spendableUtxos']) {
  return {
    wallet: {
      ...state.wallet,
      balanceSat: deriveOpenUtxoBalance(spendableUtxos),
      lastOnlineHeight: undefined,
      lastOnlineAt: undefined,
    },
    local: { ...initialLocalState },
    syncProgress: undefined,
    mempoolNotice: undefined,
    headerVerification: undefined,
    walletUndo: undefined,
    sampledHeaderDisagreement: undefined,
    mempoolTemplate: undefined,
    unconfirmedMempool: undefined,
    mempoolLifecycle: undefined,
  };
}

export function rescanFromHeight(state: LightClientState, height: number): LightClientState {
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('invalid rescan height');
  const nextHeight = Math.max(
    height,
    state.archiveIdentity?.startHeight ?? 0,
    state.appSettings.fullHeaderVerification ? walletAnchor(state).height : 0,
  );
  const spendableUtxos = state.spendableUtxos.filter((utxo) => utxo.source !== 'scanner');
  const reservations = new Map(
    state.spendableUtxos.filter((u) => u.reservedByTxid).map((u) => [`${u.txid}:${u.vout}`, u.reservedByTxid]),
  );
  return {
    ...state,
    settings: {
      ...state.settings,
      startHeight: nextHeight,
      rescanHeight: nextHeight,
    },
    connectionRevision: state.connectionRevision + 1,
    walletAccountingHead: undefined,
    spendableUtxos,
    ...resetScanProgress(state, spendableUtxos),
    transactions: state.transactions.flatMap((tx) => {
      if (
        (tx.source !== 'scanner' && !tx.confirmedConflict) ||
        (tx.blockHeight != null && tx.blockHeight < nextHeight) ||
        (tx.confirmedConflict != null && tx.confirmedConflict.height < nextHeight)
      )
        return [tx];
      return resetConfirmedTransaction(tx);
    }),
    walletOutputs: state.walletOutputs.map((output) => ({
      ...output,
      reservedByTxid:
        output.reservedByTxid ??
        (output.confirmedOutput && reservations.get(`${output.confirmedOutput.txid}:${output.confirmedOutput.vout}`)),
      status:
        output.confirmedSpendingBlock && output.confirmedSpendingBlock.height < nextHeight
          ? 'confirmed-spent'
          : 'tracked',
      confirmedSpendingBlock:
        output.confirmedSpendingBlock && output.confirmedSpendingBlock.height < nextHeight
          ? output.confirmedSpendingBlock
          : undefined,
      verifiedThroughHeight:
        output.verifiedThroughHeight == null || output.confirmedOutput!.creationHeight >= nextHeight
          ? undefined
          : Math.min(output.verifiedThroughHeight, nextHeight - 1),
      spendSignalHeight: undefined,
      lastSeenSpentIdHeight: undefined,
    })),
    events: addEvent(state.events, 'warning', `Prepared rescan from height ${nextHeight}`),
  };
}

export function resetLocalSync(state: LightClientState): LightClientState {
  const spendableUtxos = state.spendableUtxos.filter((utxo) => utxo.source !== 'scanner');
  return {
    ...state,
    connectionRevision: state.connectionRevision + 1,
    reorgPending: undefined,
    archiveIdentity: undefined,
    progressScope: undefined,
    manifest: undefined,
    tip: undefined,
    health: undefined,
    walletAccountingHead: undefined,
    walletOutputs: [],
    transactions: state.transactions.flatMap((tx) =>
      tx.source !== 'scanner' && !tx.confirmedConflict ? [tx] : resetConfirmedTransaction(tx),
    ),
    spendableUtxos,
    ...resetScanProgress(state, spendableUtxos),
    events: addEvent(state.events, 'warning', 'Local sync state reset'),
  };
}

/** Replaces only the current observation. Absence is not a mining/eviction verdict. */
export function recordMempoolSnapshot(state: LightClientState, snapshot: UnconfirmedSnapshot): LightClientState {
  if (snapshot.expiresAt < Date.now() / 1000) throw new Error('expired mempool observation');
  if (state.unconfirmedMempool && snapshot.observedAt < state.unconfirmedMempool.observedAt)
    throw new Error('older mempool observation');
  return { ...state, unconfirmedMempool: snapshot };
}

/** Lifecycle observations never promote outputs into coin selection or release reservations. */
export function recordMempoolLifecycle(state: LightClientState, lifecycle: MempoolLifecycleState): LightClientState {
  return { ...state, mempoolLifecycle: lifecycle };
}
