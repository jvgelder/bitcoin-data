import { type ChainTip, type ChainNetwork, assertNotAborted, errorMessage } from '@bitcoindata/common';
import {
  type HeaderPolicy,
  HeaderChain,
  sameTrustedCheckpoint,
  type TrustedCheckpoint,
  selectHeaderBranch,
  type BranchSelection,
} from 'bitcoin-headers';
import { syncHeaders, type HeaderSource } from './headerSync.js';
import { fetchTrustedHeaderChain } from './headerAnchor.js';

export async function prepareHeaderBranch(
  active: HeaderChain | undefined,
  network: ChainNetwork,
  policy: HeaderPolicy,
  tip: ChainTip,
  sources: readonly HeaderSource[],
  signal: AbortSignal,
  progress?: (height: number, work: bigint, candidate: HeaderChain) => void,
  checkpoint?: TrustedCheckpoint,
): Promise<BranchSelection> {
  if (active && active.network !== network) active = undefined;
  assertNotAborted(signal);
  if (active && (active.policy.maxHeight !== policy.maxHeight || active.policy.reorgDepth !== policy.reorgDepth))
    throw new Error('active branch uses a different header storage policy');
  if (
    active &&
    checkpoint &&
    (!active.trustedCheckpoint || !sameTrustedCheckpoint(active.trustedCheckpoint, checkpoint))
  )
    throw new Error('active branch uses a different trusted checkpoint');
  if (tip.height === active?.height && tip.block_hash === active.hashAt(active.height))
    return { chain: active, ancestor: active.height, reorg: false };
  if (
    active &&
    tip.height < active.height &&
    tip.height >= active.startHeight &&
    active.hashAt(tip.height) === tip.block_hash
  )
    throw new Error('snapshot behind active header head');
  // Fast path for extensions; failed candidate mutations never touch the active chain.
  if (active && tip.height > active.height) {
    const extension = active.clone();
    try {
      await syncHeaders(extension, tip, sources, signal, (h, work) => progress?.(h, work, extension));
      return selectHeaderBranch(active, extension);
    } catch {
      assertNotAborted(signal);
    }
  }
  if (active && active.height >= active.startHeight) {
    // Provider hashes only locate a candidate fork; the candidate's actual headers,
    // exact requested tip and accumulated work are independently verified below.
    const errors: string[] = [];
    for (const source of sources) {
      try {
        const ancestor = await findFork(active, tip, source, signal);
        const candidate = active.forkAt(ancestor);
        await syncHeaders(candidate, tip, [source], signal, (h, work) => progress?.(h, work, candidate));
        return selectHeaderBranch(active, candidate);
      } catch (error) {
        assertNotAborted(signal);
        errors.push(errorMessage(error));
      }
    }
    throw new Error(`All header fork sources failed: ${errors.join('; ')}`);
  }
  const candidate = checkpoint
    ? await fetchTrustedHeaderChain(network, policy, checkpoint, sources, signal)
    : new HeaderChain(network, policy);
  await syncHeaders(candidate, tip, sources, signal, (h, work) => progress?.(h, work, candidate));
  return selectHeaderBranch(active, candidate);
}

async function findFork(
  active: HeaderChain,
  tip: ChainTip,
  source: HeaderSource,
  signal: AbortSignal,
): Promise<number> {
  const base = active.startHeight;
  if (tip.height < base || (await source.getBlockHashByHeight(base, signal)) !== active.hashAt(base))
    throw new Error('candidate does not share trusted checkpoint');
  let low = base;
  let high = Math.min(active.height, tip.height);
  while (low < high) {
    assertNotAborted(signal);
    const middle = Math.ceil((low + high) / 2);
    if ((await source.getBlockHashByHeight(middle, signal)) === active.hashAt(middle)) low = middle;
    else high = middle - 1;
  }
  assertNotAborted(signal);
  return low;
}
