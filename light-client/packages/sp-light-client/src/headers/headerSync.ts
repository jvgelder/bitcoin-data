import { errorMessage, assertNotAborted, type ChainTip, isHash32Hex, yieldToTask } from '@bitcoindata/common';
import { type HeaderChain, parseHeader } from 'bitcoin-headers';

export interface HeaderRecord {
  height: number;
  hash: string;
  raw: Uint8Array;
}
export interface HeaderSource {
  /** Up to ten consecutive raw headers in ascending height order, ending at height. */
  getHeadersEndingAt: (height: number, signal?: AbortSignal) => Promise<HeaderRecord[]>;
  getBlockHashByHeight: (height: number, signal?: AbortSignal) => Promise<string>;
}
/** Keep only verified prefixes on interruption. A changed branch never replaces an accepted one. */
export async function syncHeaders(
  chain: HeaderChain,
  tip: ChainTip,
  sources: readonly HeaderSource[],
  signal: AbortSignal,
  progress?: (height: number, work: bigint) => void,
): Promise<void> {
  if (
    !Number.isInteger(tip.height) ||
    tip.height < 0 ||
    tip.height > chain.policy.maxHeight ||
    !isHash32Hex(tip.block_hash)
  )
    throw new Error('invalid header snapshot or storage limit');
  assertNotAborted(signal);
  if (tip.height < chain.height) throw new Error('snapshot behind verified header head');
  const pinned = new Set<HeaderSource>();
  while (chain.height < tip.height) {
    const start = chain.height + 1,
      end = Math.min(start + 9, tip.height);
    const errors: string[] = [];
    let accepted = false;
    for (const source of sources) {
      assertNotAborted(signal);
      try {
        // Pin the committed snapshot for every source, including fallback.
        if (!pinned.has(source)) {
          if ((await source.getBlockHashByHeight(tip.height, signal)) !== tip.block_hash)
            throw new Error('header source snapshot mismatch');
          pinned.add(source);
        }
        const batch = await source.getHeadersEndingAt(end, signal);
        assertNotAborted(signal);
        const wanted = batch.filter((row) => row.height >= start && row.height <= end);
        if (wanted.length !== end - start + 1) throw new Error('header source range mismatch');
        for (const [i, row] of wanted.entries()) {
          assertNotAborted(signal);
          if (row.height !== start + i || parseHeader(row.raw).hash !== row.hash)
            throw new Error('header source identity mismatch');
          if (row.height === tip.height && row.hash !== tip.block_hash)
            throw new Error('header source snapshot changed');
          chain.append(row.raw);
        }
        accepted = true;
        break;
      } catch (error) {
        assertNotAborted(signal);
        errors.push(errorMessage(error));
        // A verified partial prefix is useful, but next iteration must request its successor.
        if (chain.height >= start) {
          accepted = true;
          break;
        }
      }
    }
    if (!accepted) throw new Error(`All header sources failed: ${errors.join('; ')}`);
    progress?.(chain.height, chain.chainWork);
    await yieldToTask(signal);
  }
  assertNotAborted(signal);
  chain.assertTip(tip);
}
