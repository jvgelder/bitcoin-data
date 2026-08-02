import { assertNotAborted } from '@bitcoindata/common';
import type { HeaderChain } from 'bitcoin-headers';
import { scanVerifiedReceiveBlock } from '../scanning/verifiedScan.js';
import { type ReceiveScanner, type ReceiveScanResult } from 'sp-light-client-core/scanning';
import type { LightClientQuery } from '../types.js';
import type { LightBlockSource, BlockSource } from './sources.js';

export interface ScanBlockOptions {
  lightSource: Pick<LightBlockSource, 'getBlock'>;
  blockSource: Pick<BlockSource, 'getRawBlockByHash'>;
  chain: HeaderChain;
  scanner: ReceiveScanner;
  height: number;
  query?: LightClientQuery;
  signal?: AbortSignal;
}

/** Download and verify a single block's receive observations. Supply a separately
 * verified header chain and independent Bitcoin evidence source.
 */
export async function scanBlock({
  lightSource,
  blockSource,
  chain,
  scanner,
  height,
  query = {},
  signal,
}: ScanBlockOptions): Promise<ReceiveScanResult> {
  assertNotAborted(signal);
  const light = await lightSource.getBlock(height, query, signal);
  if (light.height !== height) throw new Error('light block height mismatch');
  return scanVerifiedReceiveBlock({
    chain,
    light,
    scanner,
    signal,
    fetchRawBlock: () => blockSource.getRawBlockByHash(light.block_hash, signal),
  });
}
