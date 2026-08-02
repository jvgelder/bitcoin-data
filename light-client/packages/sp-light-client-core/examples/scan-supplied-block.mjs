import { assertNotAborted } from '@bitcoindata/common';
import { ReceiveScanner, scanReceiveBlock, verifyFullBlock } from 'sp-light-client-core/scanning';

/** The host supplies a verified header chain, decoded light-block data, and local or
 * remote raw Bitcoin evidence. No HTTP, wire decoder or spend private key is required.
 */
export async function scanSuppliedBlock({ chain, light, keys, policy, labels = [], fetchRawBlock, signal }) {
  assertNotAborted(signal);
  chain.assertBlockIdentities([light]);
  const scanner = await ReceiveScanner.create(keys, policy, labels, signal);
  return scanReceiveBlock(light, scanner, async () => verifyFullBlock(light, await fetchRawBlock()), signal);
}
