import type { HeaderChain } from 'bitcoin-headers';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { assertNotAborted } from '@bitcoindata/common';
import {
  type ReceiveScanner,
  scanReceiveBlock,
  verifyFullBlock,
  type ReceiveScanResult,
} from 'sp-light-client-core/scanning';

export interface VerifiedReceiveScanOptions {
  chain: Pick<HeaderChain, 'assertBlockIdentities'>;
  light: DecodedLightBlock;
  scanner: ReceiveScanner;
  fetchRawBlock: () => Promise<Uint8Array>;
  signal?: AbortSignal;
}

/** Verify observations against a caller-verified header chain and exact output scripts.
 * Scan points are supplied by the archive, not reconstructed from prevouts.
 * Does not establish archive completeness or current unspentness.
 */
export async function scanVerifiedReceiveBlock({
  chain,
  light,
  scanner,
  fetchRawBlock,
  signal,
}: VerifiedReceiveScanOptions): Promise<ReceiveScanResult> {
  assertNotAborted(signal);
  chain.assertBlockIdentities([light]);
  return scanReceiveBlock(light, scanner, async () => verifyFullBlock(light, await fetchRawBlock()), signal);
}
