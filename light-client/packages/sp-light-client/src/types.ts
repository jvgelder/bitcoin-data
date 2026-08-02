import type { ChainNetwork, ChainTip } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';

export interface HealthResponse {
  ok: boolean;
}

export interface ManifestResponse {
  network: ChainNetwork;
  start_height: number;
  tip: ChainTip | null;
}

export interface DecodedLightBlockRange {
  start: number;
  /** Last returned height; chosen by the server from its response limits. */
  end: number;
  count: number;
  /** Latest served tip when the response was built (display-order hash). */
  tip_height: number;
  tip_hash: string;
  complete: boolean;
  next_start?: number | null;
  blocks: DecodedLightBlock[];
}

export interface LightClientQuery {
  fullOutputKeys?: boolean;
  /** Include per-block spent IDs; defaults to true. */
  includeSpentIds?: boolean;

  cutthrough?: boolean;
  cutthroughStart?: number;
}

/** Ranges name only the first height; the server picks the end and reports `next_start`. */
export interface RangeRequest extends LightClientQuery {
  start: number;
}

export interface BinaryRangeFrame {
  messages: Uint8Array[];
}

export interface RangeHeaders {
  start: number;
  end: number;
  nextStart?: number;
  tipHeight: number;
  tipHash: string;
}

export interface BinaryRangeResponse {
  frame: BinaryRangeFrame;
  headers: RangeHeaders;
}

export type ApiKeyPlacement = 'none' | 'header' | 'bearer' | 'query';
export interface ApiAuthOptions {
  apiKey?: string;
  apiKeyPlacement?: ApiKeyPlacement;
  apiKeyName?: string;
}
export interface SyncProfileState {
  includeSpentIds?: boolean;
  fullOutputKeys: boolean;

  cutthrough: boolean;
  cutthroughStart?: number;
}

/** A raw MSB-first page in canonical tID order. Advisory, not spend proof. */
export interface SpentnessPage {
  start: number;
  bitCount: number;
  bitsRemaining: number;
  tipHeight: number;
  tipHash: string;
  bits: Uint8Array;
}
