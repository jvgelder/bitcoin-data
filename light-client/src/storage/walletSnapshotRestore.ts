import { sameTrustedCheckpoint } from 'bitcoin-headers';
import { walletAnchor } from '../settings/trustedAnchor';
import { verificationAnchor } from '../sync/headerVerificationState';
import { ProviderHeaderView, type HeaderView } from '../sync/providerHeaderView';
import { progressScope } from './persistence';
import type { ArchiveIdentity } from 'sp-light-client/client';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { PROFILE_FIELDS, type Snapshot } from './walletSnapshotTypes';
import { fields } from './walletSnapshotCodec';
import { validHeaderVerification } from './walletSnapshotValidation';
import type { LightClientState } from '../wallet/types';

/** Call only after validating archive/checkpoint against the accepted chain view. */
export function restoreWalletSnapshot(
  state: LightClientState,
  archive: ArchiveIdentity,
  data: Snapshot,
): LightClientState {
  if (state.network !== archive.network) throw new Error('Saved wallet archive network mismatch');
  if (
    state.trustedAnchor &&
    !sameTrustedCheckpoint(
      state.trustedAnchor,
      walletAnchor({ network: archive.network, trustedAnchor: data.trustedAnchor }),
    )
  )
    throw new Error('Saved wallet uses a different trusted checkpoint; reset before changing it');
  if (verificationAnchor(state) && data.trustedAnchor && data.trustedAnchor.height > archive.startHeight)
    throw new Error('Saved checkpoint is after archive origin');
  if (!validHeaderVerification(archive.network, data)) throw new Error('Invalid saved rolling header checkpoint');
  return reconcileWalletAccounting({
    ...state,
    ...data,
    headerVerification: data.headerVerification,
    walletUndo: data.walletUndo,
    sampledHeaderDisagreement: data.sampledHeaderDisagreement,
    profile: fields(data.profile, PROFILE_FIELDS) as unknown as Snapshot['profile'],
    wallet: { ...state.wallet, ...data.wallet },
    local: { ...data.local, recentBlocks: [] },
    archiveIdentity: archive,
    progressScope: progressScope(archive, state.walletKey),
    mempoolTemplate: undefined,
    unconfirmedMempool: undefined,
    mempoolLifecycle: undefined,
  });
}

/** Recheck restored checkpoint hashes; a full header-chain caller may also enforce saved work. */
export function verifyRestoredHeaders(
  chain: HeaderView,
  archive: ArchiveIdentity,
  snapshot: Pick<Snapshot, 'local' | 'headerCheckpoint'>,
): boolean {
  if (chain.network !== archive.network) throw new Error('restored header network mismatch');
  chain.assertTip({ height: archive.startHeight, block_hash: archive.startBlockHash });
  const accepted = snapshot.headerCheckpoint;
  const branchChanged =
    accepted != null && (accepted.height > chain.height || chain.hashAt(accepted.height) !== accepted.hash);
  if (
    accepted?.work &&
    branchChanged &&
    !(chain instanceof ProviderHeaderView) &&
    chain.chainWork <= BigInt('0x' + accepted.work)
  )
    throw new Error('restored candidate branch does not exceed saved accumulated work');
  return (
    branchChanged ||
    (snapshot.local.lastHeight != null &&
      (snapshot.local.lastHeight > chain.height ||
        chain.hashAt(snapshot.local.lastHeight) !== snapshot.local.lastBlockHash))
  );
}
