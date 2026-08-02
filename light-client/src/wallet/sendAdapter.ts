import { commitSignedIntent, type SignedIntentReceipt } from '@silent-payments/wallet/spending';
import { progressScope } from '../storage/persistence';
import type { LightClientState } from './types';

/** App scope and reference checks; the shared lifecycle owns commit ordering. */
export function commitWalletIntent(
  current: () => LightClientState,
  publish: (updater: (state: LightClientState) => LightClientState) => Promise<boolean>,
  reserve: (state: LightClientState) => LightClientState,
): Promise<SignedIntentReceipt> {
  return commitSignedIntent(
    {
      current,
      persist: (next) => publish(() => next),
      validateScope(next) {
        if (!next.archiveIdentity || next.progressScope !== progressScope(next.archiveIdentity, next.walletKey))
          throw new Error('Connect before saving a signed intent');
      },
      isCurrent(next, latest) {
        return (
          latest.connectionRevision === next.connectionRevision &&
          latest.progressScope === next.progressScope &&
          latest.network === next.network &&
          latest.walletKey === next.walletKey &&
          latest.archiveIdentity === next.archiveIdentity &&
          latest.reorgPending === next.reorgPending &&
          latest.walletAccountingHead === next.walletAccountingHead &&
          latest.tip?.height === next.tip?.height &&
          latest.tip?.block_hash === next.tip?.block_hash &&
          latest.headerCheckpoint?.height === next.headerCheckpoint?.height &&
          latest.headerCheckpoint?.hash === next.headerCheckpoint?.hash &&
          latest.headerCheckpoint?.work === next.headerCheckpoint?.work &&
          latest.walletOutputs === next.walletOutputs &&
          latest.spendableUtxos === next.spendableUtxos &&
          latest.transactions === next.transactions &&
          latest.recovery === next.recovery
        );
      },
    },
    reserve,
  );
}
