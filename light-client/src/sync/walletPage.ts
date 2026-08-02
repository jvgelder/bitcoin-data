import { rememberWalletBoundary } from './walletUndo';
import { yieldToTask, assertNotAborted } from '@bitcoindata/common';
import { trackPendingWallet, applyPendingWalletBlock } from './pendingWallet';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { applyBlocks } from './syncState';
import { applyReceiveScans } from '../wallet/outputTrackingState';
import { applyConfirmedWalletBlock } from '@silent-payments/wallet/accounting';
import type { LightClientState } from '../wallet/types';
import { summarizeBlock } from 'sp-light-client/client';
import { scanReceiveBlock, type ReceiveProbe, type VerifiedBlock } from 'sp-light-client-core/scanning';
import { pruneFinalizedLifecycle } from './mempoolLifecycle';
import { matchBlockSpentTids } from 'sp-light-client-core/encoding';
import { WALLET_BLOCK_TIMEOUT_MS } from 'sp-light-client/resources';

/** Prepare atomically: failed downloads, contradictions or cancellation never apply
 * a partial page. The archive supplies scan points and complete spent-ID streams. */
export async function prepareWalletPage(
  state: LightClientState,
  blocks: DecodedLightBlock[],
  scanner: ReceiveProbe | undefined,
  fetchBlock: (light: DecodedLightBlock, signal: AbortSignal) => Promise<VerifiedBlock>,
  signal: AbortSignal,
  retainedCreations?: ReadonlyMap<number, LightClientState['walletOutputs']>,
): Promise<LightClientState> {
  assertNotAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pageSignal = controller.signal;
  try {
    let next = trackPendingWallet(state);
    let lastYield = performance.now();
    for (const light of blocks) {
      assertNotAborted(pageSignal);
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error('wallet block processing timeout')), WALLET_BLOCK_TIMEOUT_MS);
      const walletUndo = rememberWalletBoundary(next);
      const retained = retainedCreations
        ?.get(light.height)
        ?.filter(
          (output) =>
            output.confirmedOutput?.creationBlockHash === light.block_hash &&
            !next.walletOutputs.some((row) => row.uid === output.uid),
        );
      if (retained?.length)
        next = {
          ...next,
          walletOutputs: [
            ...next.walletOutputs,
            ...retained.map((output) => ({
              ...output,
              status: 'tracked' as const,
              confirmedSpendingBlock: undefined,
              verifiedThroughHeight: undefined,
              spendSignalHeight: undefined,
              lastSeenSpentIdHeight: undefined,
            })),
          ],
        };
      let verified: VerifiedBlock | undefined;
      const fetchOnce = async () => {
        if (verified) return verified;
        assertNotAborted(pageSignal);
        verified = await new Promise<VerifiedBlock>((resolve, reject) => {
          const stop = () => {
            pageSignal.removeEventListener('abort', stop);
            reject(pageSignal.reason);
          };
          pageSignal.addEventListener('abort', stop, { once: true });
          Promise.resolve()
            .then(() => fetchBlock(light, pageSignal))
            .then(
              (value) => {
                pageSignal.removeEventListener('abort', stop);
                if (pageSignal.aborted) reject(pageSignal.reason);
                else resolve(value);
              },
              (error: unknown) => {
                pageSignal.removeEventListener('abort', stop);
                reject(error);
              },
            );
        });
        return verified;
      };
      if (scanner) {
        const scan = await scanReceiveBlock(light, scanner, fetchOnce, pageSignal);
        next = applyReceiveScans(next, [scan]);
      }
      const spent = matchBlockSpentTids(
        light,
        next.walletOutputs.map((output) => output.uid),
      );
      if (
        next.walletOutputs.some(
          (output) =>
            (output.status !== 'confirmed-spent' && spent.has(output.uid)) ||
            (output.silentPayment != null && output.confirmedOutput?.creationHeight === light.height),
        )
      )
        // A retained owned creation is an earlier receive match. Recheck its exact
        // body on replay, even when the private scan key is not available.
        await fetchOnce();
      assertNotAborted(pageSignal);
      next = applyConfirmedWalletBlock(next, light, verified, new Date().toISOString(), spent);
      if (verified) next = applyPendingWalletBlock(next, light, verified);
      else if (next.mempoolLifecycle?.chain)
        next = {
          ...next,
          mempoolLifecycle: pruneFinalizedLifecycle({
            ...next.mempoolLifecycle,
            chain: { height: light.height, hash: light.block_hash },
            undo: [],
          }),
        };
      if (next.unconfirmedMempool && next.unconfirmedMempool.rpcTipHash !== light.block_hash)
        next = { ...next, unconfirmedMempool: undefined, mempoolTemplate: undefined };
      next = applyBlocks(next, [summarizeBlock(light)], [{ height: light.height, spentIds: [...spent] }]);
      next = { ...next, walletUndo };
      if (performance.now() - lastYield >= 8) {
        await yieldToTask(pageSignal);
        lastYield = performance.now();
      }
    }
    assertNotAborted(pageSignal);
    return next;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
