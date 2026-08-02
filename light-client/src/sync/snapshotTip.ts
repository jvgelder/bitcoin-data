import { CLIENT_REORG_DEPTH } from 'sp-light-client/resources';
import { LightBlockClientError, ProviderSelectionError } from 'sp-light-client/client';

import type { ChainTip } from '@bitcoindata/common';
import type { DecodedLightBlockRange } from 'sp-light-client/types';

export class SnapshotTipChanged extends Error {
  constructor() {
    super('Served snapshot tip changed');
    this.name = 'SnapshotTipChanged';
  }
}

export function assertSnapshotTip(page: DecodedLightBlockRange, tip: ChainTip): void {
  if (page.tip_height !== tip.height || page.tip_hash !== tip.block_hash) throw new SnapshotTipChanged();
}

/** A page ending at least one wallet rollback window below the selected tip
 * needs no extra tip request. Cut-through is still bound to the returned
 * snapshot because even a historical creation can be spent in its volatile tail. */
export function isHistoricalPage(end: number, tipHeight: number): boolean {
  return tipHeight - end >= CLIENT_REORG_DEPTH;
}

export function assertPageSnapshot(page: DecodedLightBlockRange, tip: ChainTip, cutthrough: boolean): void {
  if (cutthrough || !isHistoricalPage(page.end, tip.height)) {
    assertSnapshotTip(page, tip);
  } else if (page.tip_height < tip.height || (page.tip_height === tip.height && page.tip_hash !== tip.block_hash)) {
    throw new SnapshotTipChanged();
  }
}

export function isSnapshotTipChanged(error: unknown): boolean {
  return (
    error instanceof SnapshotTipChanged ||
    (error instanceof LightBlockClientError && error.status === 409) ||
    (error instanceof ProviderSelectionError && error.failures.some((failure) => isSnapshotTipChanged(failure.error)))
  );
}
