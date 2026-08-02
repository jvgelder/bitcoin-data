import type { HeaderChain } from './headerChain.js';
import { sameTrustedCheckpoint } from './trustedCheckpoint.js';

export interface BranchSelection {
  chain: HeaderChain;
  ancestor: number;
  reorg: boolean;
}
/** Hash equality is monotone across the common prefix of two fully validated chains. */
export function commonAncestor(a: HeaderChain, b: HeaderChain): number {
  if (
    a.network !== b.network ||
    a.startHeight !== b.startHeight ||
    a.height < a.startHeight ||
    b.height < b.startHeight ||
    a.hashAt(a.startHeight) !== b.hashAt(b.startHeight) ||
    (a.trustedCheckpoint && b.trustedCheckpoint && !sameTrustedCheckpoint(a.trustedCheckpoint, b.trustedCheckpoint))
  )
    throw new Error('header branches do not share a verified checkpoint');
  let low = a.startHeight,
    high = Math.min(a.height, b.height);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (a.hashAt(middle) === b.hashAt(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}
/** Equal-work ties retain the active branch; height is never a work substitute. */
export function selectHeaderBranch(active: HeaderChain | undefined, candidate: HeaderChain): BranchSelection {
  if (candidate.height < 0) throw new Error('empty candidate header branch');
  if (!active || active.height < 0) return { chain: candidate, ancestor: -1, reorg: false };
  const ancestor = commonAncestor(active, candidate);
  if (active.height === candidate.height && ancestor === active.height)
    return { chain: active, ancestor, reorg: false };
  if (candidate.chainWork <= active.chainWork)
    throw new Error('candidate branch does not exceed active accumulated work');
  return { chain: candidate, ancestor, reorg: ancestor < active.height };
}
