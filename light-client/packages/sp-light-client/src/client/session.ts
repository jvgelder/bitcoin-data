import type { DecodedLightBlockRange, LightClientQuery, RangeRequest } from '../types.js';
import type { SyncProfileState } from '../types.js';
import { assertNotAborted } from '@bitcoindata/common';
import { assertRangeContinuity } from './lightBlock.js';

export interface SyncSession {
  readonly start: number;
  /** Last height the caller wants; usually its verified header tip. */
  readonly end: number;
  readonly query: Readonly<LightClientQuery>;
  readonly previousHash?: string;
}

/** Copy every setting once. New settings affect the next session. */
export function createSyncSession(
  start: number,
  end: number,
  profile: SyncProfileState,
  previousHash?: string,
): SyncSession {
  if (![start, end].every(Number.isSafeInteger) || start < 0 || end < start) throw new Error('invalid sync session');
  const query = Object.freeze({
    fullOutputKeys: profile.fullOutputKeys,
    ...(profile.includeSpentIds === undefined ? {} : { includeSpentIds: profile.includeSpentIds }),
    // The server applies cut-through only to blocks at or above the boundary.
    cutthroughStart: profile.cutthrough ? (profile.cutthroughStart ?? start) : undefined,
  });
  if (query.cutthroughStart != null && (!Number.isSafeInteger(query.cutthroughStart) || query.cutthroughStart < 0))
    throw new Error('invalid cutthrough boundary');
  return Object.freeze({ start, end, query, previousHash });
}

/**
 * Follow server-sized pages from `start` to `end`. Each page must continue the
 * previous block hash; callers check blocks against their own header chain.
 * Blocks past `end` (the served tip grew) are dropped before `applyPage`.
 */
export async function runSyncSession(
  session: SyncSession,
  signal: AbortSignal,
  fetchPage: (request: RangeRequest, signal?: AbortSignal) => Promise<DecodedLightBlockRange>,
  applyPage: (page: DecodedLightBlockRange) => void | Promise<void>,
  prefetch?: (page: DecodedLightBlockRange) => boolean,
): Promise<void> {
  // Prefetch is opt-in. The replay and audit callers keep their serial behavior.
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  assertNotAborted(signal);
  signal.addEventListener('abort', abort, { once: true });
  const request = (start: number) => {
    assertNotAborted(controller.signal);
    const query = { ...session.query, start };
    return prefetch ? fetchPage(query, controller.signal) : fetchPage(query);
  };
  let start = session.start;
  let previousHash = session.previousHash;
  let pending: Promise<DecodedLightBlockRange> | undefined;
  try {
    while (start <= session.end) {
      assertNotAborted(controller.signal);
      const page = await (pending ?? request(start));
      pending = undefined;
      assertNotAborted(controller.signal);
      assertRangeContinuity(page.blocks, start, previousHash);
      const last = page.blocks[page.blocks.length - 1];
      if (page.start !== start || last.height !== page.end || page.count !== page.blocks.length)
        throw new Error('sync page bounds mismatch');
      if (page.complete && page.end < session.end) throw new Error('server tip is below the sync end');
      const wanted =
        page.end > session.end
          ? {
              ...page,
              end: session.end,
              count: session.end - start + 1,
              blocks: page.blocks.slice(0, session.end - start + 1),
            }
          : page;
      if (wanted.end < session.end && prefetch?.(wanted)) {
        // Observe an early failure immediately, but report it in order only
        // after the current page has finished. Never publish prefetched data.
        pending = Promise.resolve().then(() => request(wanted.end + 1));
        void pending.catch(() => undefined);
      }
      await applyPage(wanted);
      assertNotAborted(controller.signal);
      const applied = wanted.blocks[wanted.blocks.length - 1];
      start = applied.height + 1;
      previousHash = applied.block_hash;
    }
  } finally {
    controller.abort();
    signal.removeEventListener('abort', abort);
  }
}
