import { scanReceiveMempool, type ReceiveScanner } from 'sp-light-client-core/scanning';
import type { LightClientState } from '../wallet/types';
import type { MempoolTemplateSource } from 'sp-light-client/client';
import { assertNotAborted } from '@bitcoindata/common';
import { trackPendingWallet } from './pendingWallet';

/** Stage a complete advisory observation; never create spendable funds. */
export async function prepareMempoolRefresh(
  initial: LightClientState,
  source: string,
  scanner: ReceiveScanner,
  api: MempoolTemplateSource,
  signal: AbortSignal,
): Promise<LightClientState> {
  assertNotAborted(signal);
  const next = trackPendingWallet(initial);
  const snapshot = await api.getMempoolTemplate(signal);
  if (snapshot.rpcTipHash !== initial.headerCheckpoint?.hash || snapshot.rpcTipHash !== initial.tip?.block_hash)
    throw new Error('Mempool tip differs from verified chain; sync first');
  const unconfirmedMempool = await scanReceiveMempool(snapshot, scanner, signal);
  const { rpcTipHash, observedAt, expiresAt, pendingSpentIds } = snapshot;
  return {
    ...next,
    unconfirmedMempool,
    mempoolTemplate: { rpcTipHash, observedAt, expiresAt, pendingSpentIds },
    mempoolSource: source,
  };
}
