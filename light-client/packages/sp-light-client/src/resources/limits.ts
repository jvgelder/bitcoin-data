import { CountedBudget, CooperativeWorkBudget } from './workBudget.js';
import type { WorkCounter } from '@bitcoindata/common';
import { MAX_BLOCK_WEIGHT } from 'sp-light-client-core/encoding';

/** Local resource limits, not protocol field widths. The light server paginates
 * confirmed ranges to fit these defaults; clients still enforce them independently. */
export const LIGHT_BLOCK_BYTES = 4 * 1024 * 1024;
export const LIGHT_BLOCK_EXPANSION_BYTES = 16 * 1024 * 1024;
export const LIGHT_RANGE_BYTES = 16 * 1024 * 1024;
export const METADATA_BYTES = 256 * 1024;
export const ERROR_BYTES = 16 * 1024;
export const PROVIDER_JSON_BYTES = 4 * 1024 * 1024;
export const RAW_BLOCK_BYTES = MAX_BLOCK_WEIGHT;
export const REQUEST_TIMEOUT_MS = 60_000;
export const WALLET_BLOCK_TIMEOUT_MS = 120_000;
export const RANGE_EXPANSION_BYTES = 64 * 1024 * 1024;
/** Absolute record cap derived from the nominal two 32-byte hashes per block.
 * Packed bytes and record counts are enforced independently. */
export const RANGE_MESSAGES = LIGHT_RANGE_BYTES / 64;
export const AUXILIARY_WORK = 5_000_000;
export const AUXILIARY_SCANNER_WORK = 1_000_000;
export const MAX_RECEIVE_LABELS = 1000;
export const MAX_HEADER_HEIGHT = 7_999_999;
export const CLIENT_REORG_DEPTH = 10;
export const RECEIVE_PREVIOUS_TRANSACTIONS = 128;
export const RECEIVE_PREVIOUS_BYTES = 16 * 1024 * 1024;
export const AUDIT_PARENT_LOOKUPS = 4096;
export const AUDIT_PARENT_BYTES = 64 * 1024 * 1024;
export const MEMPOOL_MATCH_BYTES = 4 * 1024 * 1024;
export const MEMPOOL_MAX_OUTPUTS = 20_000;
export const MEMPOOL_MAX_SPENDS = 50_000;
export const MEMPOOL_MAX_AGE_SECONDS = 300;
export const MEMPOOL_SCAN_SECONDS = 30;
export const RECEIVE_PROBE_YIELD_MS = 8;
export const RECEIVE_LABEL_YIELD_INTERVAL = 16;

export class ProcessingBudget extends CountedBudget {
  constructor(limit = AUXILIARY_WORK) {
    super(limit, {
      invalidCountMessage: 'invalid processing work count',
      message: 'wallet page work budget exceeded; use a server with smaller response pages',
    });
  }
}

export class ScannerWorkBudget extends CooperativeWorkBudget {
  constructor(signal?: AbortSignal, parent?: WorkCounter) {
    super(
      parent ? AUXILIARY_SCANNER_WORK : Number.MAX_SAFE_INTEGER,
      { parent, message: 'receive scanner work limit exceeded' },
      signal,
    );
  }
}

export const SPENTNESS_PAGE_BYTES = 4 * 1024 * 1024;
