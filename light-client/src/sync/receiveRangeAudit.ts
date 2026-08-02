import { type ArchiveIdentity, createSyncSession, runSyncSession } from 'sp-light-client/client';
import { type ChainTip, assertNotAborted, awaitAbortable } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import { CountedBudget, ProcessingBudget, RAW_BLOCK_BYTES, WALLET_BLOCK_TIMEOUT_MS } from 'sp-light-client/resources';
import type { SyncProfileState } from 'sp-light-client/types';
import { ProviderHeaderView, type HeaderView } from './providerHeaderView';
import {
  type ReceiveScanner,
  type PreviousTransactionFetcher,
  auditVerifiedReceiveBlock,
  type VerifiedBlock,
} from 'sp-light-client-core/scanning';
import { AUDIT_PARENT_BYTES, AUDIT_PARENT_LOOKUPS } from 'sp-light-client/resources';
export const RECEIVE_AUDIT_MAX_BLOCKS = 8;
export interface ReceiveRangeAuditSummary {
  format: 'receive-range-audit';
  start: number;
  end: number;
  snapshot: ChainTip;
  network: ArchiveIdentity['network'];
  headerTrust: 'locally-verified-header-branch' | 'independent-provider-hashes';
  retentionPolicy: 'not-evaluated';
  completenessProven: false;
  spendabilityProven: false;
  query: ReturnType<typeof createSyncSession>['query'];
  labelCount: number;
  rawBytes: number;
  parentLookups: number;
  parentBytes: number;
  blocks: {
    height: number;
    blockHash: string;
    fullMatches: number;
    filteredMatches: number;
    missing: number;
    unexpected: number;
  }[];
}
/** Diagnostic only. Every selected height is fetched, including filter-negative
 * rows. No wallet state is read/written; only counts survive the complete batch. */
export async function auditReceiveRange(
  chain: HeaderView,
  archive: ArchiveIdentity,
  tip: ChainTip,
  start: number,
  count: number,
  profile: SyncProfileState,
  scanner: ReceiveScanner,
  fetchPage: (request: RangeRequest, signal: AbortSignal) => Promise<DecodedLightBlockRange>,
  fetchBlock: (light: DecodedLightBlock, signal: AbortSignal) => Promise<VerifiedBlock>,
  fetchPrevious: PreviousTransactionFetcher,
  parentSignal: AbortSignal,
): Promise<ReceiveRangeAuditSummary> {
  assertNotAborted(parentSignal);
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > RECEIVE_AUDIT_MAX_BLOCKS ||
    !Number.isSafeInteger(start) ||
    start < archive.startHeight ||
    chain.network !== archive.network
  )
    throw new Error('invalid receive audit range or network');
  const headers = chain.clone(),
    snapshot = { ...tip },
    end = start + count - 1;
  headers.assertTip(snapshot);
  headers.assertTip({ height: archive.startHeight, block_hash: archive.startBlockHash });
  if (headers instanceof ProviderHeaderView) {
    for (let height = Math.max(0, start - 1); height <= end; height++) await headers.pin(height, parentSignal);
    await headers.checkCurrent(parentSignal);
  }
  const session = createSyncSession(start, end, profile, start > 0 ? headers.hashAt(start - 1) : undefined);
  const controller = new AbortController(),
    signal = controller.signal;
  const stop = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('receive range audit timeout')), WALLET_BLOCK_TIMEOUT_MS);
  const work = new ProcessingBudget();
  const requests = new CountedBudget(AUDIT_PARENT_LOOKUPS, { message: 'range audit parent lookup limit' });
  const parents = new CountedBudget(AUDIT_PARENT_BYTES, { message: 'range audit parent byte limit' });
  const bodies = new CountedBudget(RECEIVE_AUDIT_MAX_BLOCKS * RAW_BLOCK_BYTES, {
    message: 'range audit body byte limit',
  });
  const blocks: ReceiveRangeAuditSummary['blocks'] = [];
  const previous: PreviousTransactionFetcher = async (txid, requestedSignal, account) => {
    requests.consume(1);
    const raw = await awaitAbortable(
      () =>
        fetchPrevious(txid, requestedSignal, (size) => {
          parents.consume(size);
          account?.(size);
        }),
      signal,
    );
    parents.consume(raw.length);
    return raw;
  };
  try {
    await runSyncSession(
      session,
      signal,
      (request) => awaitAbortable(() => fetchPage(request, signal), signal),
      async (page) => {
        headers.assertBlockIdentities(page.blocks);
        for (const light of page.blocks) {
          const verified = await awaitAbortable(() => fetchBlock(light, signal), signal);
          const raw = verified.raw;
          if (raw.length < 81 || raw.length > RAW_BLOCK_BYTES) throw new Error('invalid audit body length');
          bodies.consume(raw.length);
          const report = await auditVerifiedReceiveBlock(
            light,
            { height: light.height, blockHash: headers.hashAt(light.height) },
            verified,
            scanner,
            previous,
            signal,
            work,
          );
          blocks.push({
            height: light.height,
            blockHash: light.block_hash,
            fullMatches: report.fullScan.length,
            filteredMatches: report.filteredScan.length,
            missing: report.missingFromFilteredScan.length,
            unexpected: report.unexpectedFromFilteredScan.length,
          });
        }
      },
    );
    assertNotAborted(signal);
    if (blocks.length !== count) throw new Error('incomplete receive range audit');
    return {
      format: 'receive-range-audit',
      start,
      end,
      snapshot,
      network: headers.network,
      headerTrust:
        headers instanceof ProviderHeaderView ? 'independent-provider-hashes' : 'locally-verified-header-branch',
      retentionPolicy: 'not-evaluated',
      completenessProven: false,
      spendabilityProven: false,
      query: session.query,
      labelCount: scanner.labelCount,
      rawBytes: bodies.consumed,
      parentLookups: requests.consumed,
      parentBytes: parents.consumed,
      blocks,
    };
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', stop);
  }
}
