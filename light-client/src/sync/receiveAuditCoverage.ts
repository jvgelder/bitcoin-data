import {
  yieldToTask,
  awaitAbortable,
  assertNotAborted,
  asRecord,
  isArray,
  type Untrusted,
  isHash32Hex,
  type ChainNetwork,
  type ChainTip,
} from '@bitcoindata/common';
import { MAX_HEADER_HEIGHT, WALLET_BLOCK_TIMEOUT_MS, RAW_BLOCK_BYTES } from 'sp-light-client/resources';
import type { SyncProfileState } from 'sp-light-client/types';

import { AUDIT_PARENT_BYTES, AUDIT_PARENT_LOOKUPS } from 'sp-light-client/resources';
import { RECEIVE_AUDIT_MAX_BLOCKS, type ReceiveRangeAuditSummary } from './receiveRangeAudit';
import { createSyncSession } from 'sp-light-client/client';
export interface ReceiveAuditCoverageSummary {
  format: 'receive-audit-coverage';
  start: number;
  end: number;
  nextHeight: number;
  completedBlocks: number;
  complete: boolean;
  snapshot: ChainTip;
  network: ChainNetwork;
  labelCount: number;
  headerTrust: ReceiveRangeAuditSummary['headerTrust'];
  retentionPolicy: 'not-evaluated';
  completenessProven: false;
  spendabilityProven: false;
  query: ReceiveRangeAuditSummary['query'];
  totals: {
    fullMatches: number;
    filteredMatches: number;
    missing: number;
    unexpected: number;
    rawBytes: number;
    parentLookups: number;
    parentBytes: number;
  };
  lastBatch: ReceiveRangeAuditSummary['blocks'];
}
/** Provider-local diagnostic progress. Never serialized/imported as wallet state.
 * Production callbacks must use the actual header/body/input range auditor. */
export class ReceiveAuditCoverage {
  readonly snapshot: Readonly<ChainTip>;
  readonly profile: Readonly<SyncProfileState>;
  private readonly query: ReceiveRangeAuditSummary['query'];
  private next: number;
  private running = false;
  private totals: ReceiveAuditCoverageSummary['totals'] = {
    fullMatches: 0,
    filteredMatches: 0,
    missing: 0,
    unexpected: 0,
    rawBytes: 0,
    parentLookups: 0,
    parentBytes: 0,
  };
  private last: ReceiveRangeAuditSummary['blocks'] = [];
  constructor(
    readonly start: number,
    readonly end: number,
    tip: ChainTip,
    readonly network: ChainNetwork,
    profile: SyncProfileState,
    readonly labelCount: number,
    private readonly headerTrust: ReceiveRangeAuditSummary['headerTrust'] = 'locally-verified-header-branch',
  ) {
    if (
      !Number.isSafeInteger(end) ||
      end > MAX_HEADER_HEIGHT ||
      end > tip.height ||
      !Number.isSafeInteger(labelCount) ||
      labelCount < 1 ||
      labelCount > 1000
    )
      throw new Error('invalid audit coverage bounds');
    this.snapshot = Object.freeze({ ...tip });
    this.profile = Object.freeze({
      ...profile,
      cutthroughStart: profile.cutthrough ? (profile.cutthroughStart ?? start) : undefined,
    });
    this.query = createSyncSession(start, end, this.profile).query;
    this.next = start;
  }
  summary(): ReceiveAuditCoverageSummary {
    return {
      format: 'receive-audit-coverage',
      start: this.start,
      end: this.end,
      nextHeight: this.next,
      completedBlocks: this.next - this.start,
      complete: this.next > this.end,
      snapshot: { ...this.snapshot },
      network: this.network,
      labelCount: this.labelCount,
      headerTrust: this.headerTrust,
      retentionPolicy: 'not-evaluated',
      completenessProven: false,
      spendabilityProven: false,
      query: { ...this.query },
      totals: { ...this.totals },
      lastBatch: this.last.map((row) => ({ ...row })),
    };
  }
  /** Re-verifies a batch from the caller-supplied fetcher before it advances coverage. */
  private accept(value: unknown, count: number): void {
    const integer = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
    const report: Untrusted<ReceiveRangeAuditSummary> | undefined = asRecord(value);
    const snapshot = asRecord(report?.snapshot),
      query = asRecord(report?.query);
    const sameQuery =
      !!query &&
      (Object.keys(this.query) as (keyof typeof this.query)[]).every((key) => query[key] === this.query[key]) &&
      Object.keys(query).every((key) => Object.hasOwn(this.query, key));
    if (
      !report ||
      !snapshot ||
      report.format !== 'receive-range-audit' ||
      report.start !== this.next ||
      report.end !== this.next + count - 1 ||
      snapshot.height !== this.snapshot.height ||
      snapshot.block_hash !== this.snapshot.block_hash ||
      report.network !== this.network ||
      report.labelCount !== this.labelCount ||
      report.headerTrust !== this.headerTrust ||
      report.retentionPolicy !== 'not-evaluated' ||
      report.completenessProven ||
      report.spendabilityProven ||
      !sameQuery ||
      !isArray(report.blocks) ||
      report.blocks.length !== count ||
      !integer(report.rawBytes, count * RAW_BLOCK_BYTES) ||
      !integer(report.parentLookups, AUDIT_PARENT_LOOKUPS) ||
      !integer(report.parentBytes, AUDIT_PARENT_BYTES)
    )
      throw new Error('audit coverage batch binding mismatch');
    const totals = { ...this.totals };
    const rows: ReceiveRangeAuditSummary['blocks'] = [];
    for (const [index, item] of report.blocks.entries()) {
      const row: Untrusted<ReceiveRangeAuditSummary['blocks'][number]> | undefined = asRecord(item);
      if (
        row?.height !== this.next + index ||
        !isHash32Hex(row.blockHash) ||
        !integer(row.fullMatches, 65535) ||
        !integer(row.filteredMatches, 65535) ||
        !integer(row.missing, 65535) ||
        !integer(row.unexpected, 65535) ||
        row.missing > row.fullMatches ||
        row.unexpected > row.filteredMatches ||
        row.fullMatches - row.missing !== row.filteredMatches - row.unexpected
      )
        throw new Error('invalid audit coverage counts');
      totals.fullMatches += row.fullMatches;
      totals.filteredMatches += row.filteredMatches;
      totals.missing += row.missing;
      totals.unexpected += row.unexpected;
      // Checked above; keep a private copy.
      rows.push({ ...row } as ReceiveRangeAuditSummary['blocks'][number]);
    }
    totals.rawBytes += report.rawBytes;
    totals.parentLookups += report.parentLookups;
    totals.parentBytes += report.parentBytes;
    if (!Object.values(totals).every((value) => integer(value))) throw new Error('audit coverage aggregate overflow');
    this.totals = totals;
    this.last = rows;
    this.next += count;
  }
  async run(
    fetchBatch: (start: number, count: number, signal: AbortSignal) => Promise<ReceiveRangeAuditSummary>,
    parentSignal: AbortSignal,
    onProgress?: (summary: ReceiveAuditCoverageSummary) => void,
  ): Promise<ReceiveAuditCoverageSummary> {
    assertNotAborted(parentSignal);
    if (this.running) throw new Error('audit coverage already running');
    this.running = true;
    const controller = new AbortController(),
      signal = controller.signal;
    const abort = () => controller.abort(parentSignal.reason);
    parentSignal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error('audit coverage time slice ended; resume from completed batches')),
      WALLET_BLOCK_TIMEOUT_MS,
    );
    try {
      onProgress?.(this.summary());
      while (this.next <= this.end) {
        const count = Math.min(RECEIVE_AUDIT_MAX_BLOCKS, this.end - this.next + 1);
        const report = await awaitAbortable(() => fetchBatch(this.next, count, signal), signal);
        assertNotAborted(signal);
        this.accept(report, count);
        onProgress?.(this.summary());
        if (this.next <= this.end) await yieldToTask(signal);
      }
      return this.summary();
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', abort);
      this.running = false;
    }
  }
}
