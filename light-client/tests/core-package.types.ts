import { CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY, ProcessingBudget } from 'sp-light-client/resources';
import { decodeLightBlock } from 'sp-light-client/codec/decode';
import { decodeFingerprints } from 'sp-light-client-core/fingerprints';
import type { ChainNetwork } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
const network: ChainNetwork = 'regtest';
const decode: (bytes: Uint8Array) => DecodedLightBlock = decodeLightBlock;
const fingerprints: bigint[] = decodeFingerprints(new Uint8Array(), 0, 0);
void [network, decode, fingerprints];
import { LightBlockClient, createSyncSession, runSyncSession } from 'sp-light-client/client';
import type { FetchTransport, BlockDecoder } from 'sp-light-client/client';
const transport: FetchTransport = async () => {
  throw new Error('host transport');
};
const client = new LightBlockClient('https://example.invalid', { fetch: transport });
const session = createSyncSession(0, 0, { fullOutputKeys: false, cutthrough: false });
void runSyncSession(
  session,
  new AbortController().signal,
  (request) => client.getBlockRange(request),
  () => {},
);
const capabilities = (decoder: BlockDecoder) =>
  new LightBlockClient('https://example.invalid', { fetch: transport, decoder });
void capabilities;

const standardTransport: FetchTransport = fetch;
void standardTransport;
import {
  ReceiveScanner,
  ReceiveInputVerifier,
  scanReceiveBlock,
  type ReceiveKeys,
  type PreviousTransactionFetcher,
} from 'sp-light-client-core/scanning';
import { HeaderChain } from 'bitcoin-headers';
import { prepareHeaderBranch } from 'sp-light-client/headers';
import { computeInputHash } from 'sp-light-client-core/crypto';
const watchOnly: ReceiveKeys = { privateScanKey: '01'.repeat(32), spendPublicKey: '02' + '01'.repeat(32) };
const previous: PreviousTransactionFetcher = async () => new Uint8Array();
void [
  ReceiveScanner.create(watchOnly, CLIENT_SCAN_POLICY),
  new ReceiveInputVerifier(previous, CLIENT_SCAN_POLICY),
  scanReceiveBlock,
  new HeaderChain(network, CLIENT_HEADER_POLICY),
  prepareHeaderBranch,
  computeInputHash,
];
import { applyConfirmedWalletBlock, reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import type { WalletAccountingState } from '@silent-payments/wallet/accounting';
const accounting: WalletAccountingState = {
  walletOutputs: [],
  spendableUtxos: [],
  transactions: [],
  local: {},
  wallet: { balanceSat: 0 },
};
const hostAccounting = { ...accounting, hostMetadata: { name: 'independent host' } };
const retainedHostName: string = reconcileWalletAccounting(hostAccounting).hostMetadata.name;
void [applyConfirmedWalletBlock, retainedHostName];
import {
  createBip375Plan,
  createUnsignedPsbtPlan,
  verifyPlannedSignedTransaction,
  initializeSpendingEcc,
} from '@silent-payments/wallet/spending';
import type { Bip375PlanContext, PaymentRecipient, SchnorrVerifier } from '@silent-payments/wallet/spending';
const publicChange: Bip375PlanContext = { network: 'regtest', change: { scanPublicKey: '', spendPublicKey: '' } };
const recipient: PaymentRecipient = { address: '', amountSat: 1000 };
const verifier: SchnorrVerifier = () => false;
void [
  createBip375Plan,
  createUnsignedPsbtPlan,
  verifyPlannedSignedTransaction,
  initializeSpendingEcc,
  publicChange,
  recipient,
  verifier,
];
import {
  signKeyPathPlan,
  completeBip375Plan,
  createChangeOnlyReplacement,
  commitSignedIntent,
  broadcastCommittedTransaction,
} from '@silent-payments/wallet/spending';
import type {
  KeyPathSigner,
  EcdhShareProvider,
  SignedIntentStore,
  CommittedBroadcaster,
} from '@silent-payments/wallet/spending';
const signerCapability: KeyPathSigner = { sign: async () => new Uint8Array(64), verifySchnorr: () => false };
const shareCapability: EcdhShareProvider = async () => ({ share: new Uint8Array(33), proof: new Uint8Array(64) });
const intentStore: SignedIntentStore<{ revision: number }> = {
  current: () => ({ revision: 0 }),
  persist: async () => true,
  validateScope() {},
  isCurrent: () => false,
};
const broadcaster: CommittedBroadcaster<{ txid: string }> = {
  commit: async () => ({ assertCurrent() {} }),
  broadcast: async () => ({ txid: '' }),
};
void [
  signKeyPathPlan,
  completeBip375Plan,
  createChangeOnlyReplacement,
  commitSignedIntent,
  broadcastCommittedTransaction,
  signerCapability,
  shareCapability,
  intentStore,
  broadcaster,
];
import { rewindWalletAccounting, collectReservations, restoreReservations } from '@silent-payments/wallet/accounting';
const retainedReservations = collectReservations(accounting, new ProcessingBudget());
void [rewindWalletAccounting, restoreReservations(accounting, retainedReservations)];
import { verifyLightProvider, verifyBlockProvider, selectVerifiedProvider } from 'sp-light-client/client';
import type { LightBlockSource, MempoolTemplateSource, BlockSource } from 'sp-light-client/client';
const httpSource: LightBlockSource & MempoolTemplateSource = client;
const blockSource: BlockSource = {
  getBlockHashByHeight: async () => {
    throw new Error('host block hash');
  },
  getHeadersEndingAt: async () => [],
  getRawBlockByHash: async () => new Uint8Array(),
};
// An adapter need not extend the HTTP client or import app state.
const customSource: LightBlockSource = {
  getHealth: async () => ({ ok: true }),
  getManifest: async () => ({ network, start_height: 0, tip: null }),
  getTip: async () => {
    throw new Error('no tip');
  },
  getBlock: async () => {
    throw new Error('no block');
  },
  getBlockRange: async () => {
    throw new Error('no range');
  },
};
void [httpSource, blockSource, customSource, verifyLightProvider, verifyBlockProvider, selectVerifiedProvider];
