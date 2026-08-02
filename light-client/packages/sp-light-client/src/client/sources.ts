import type { ChainTip } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type {
  DecodedLightBlockRange,
  HealthResponse,
  LightClientQuery,
  ManifestResponse,
  RangeRequest,
  SpentnessPage,
} from '../types.js';
import type { HeaderSource } from '../headers/headerSync.js';
import type { MempoolTemplateSnapshot } from '../codec/mempoolTemplates.js';

/** Decoded current-format data; callers must verify chain and ownership independently. */
export interface LightBlockSource {
  getHealth: (signal?: AbortSignal) => Promise<HealthResponse>;
  getManifest: (signal?: AbortSignal) => Promise<ManifestResponse>;
  getTip: (signal?: AbortSignal) => Promise<ChainTip>;
  getBlock: (height: number, query: LightClientQuery, signal?: AbortSignal) => Promise<DecodedLightBlock>;
  getBlockRange: (request: RangeRequest, signal?: AbortSignal) => Promise<DecodedLightBlockRange>;
}

/** Optional raw canonical tID bitmap source; server-reported state only. */
export interface SpentnessSource {
  getSpentnessPage: (start: number, signal?: AbortSignal) => Promise<SpentnessPage>;
}

/** Optional unconfirmed receive hints. Never authoritative for confirmed spending. */
export interface MempoolTemplateSource {
  getMempoolTemplate: (signal?: AbortSignal) => Promise<MempoolTemplateSnapshot>;
}

/** Independent Bitcoin evidence source, implemented by the host. */
export interface BlockSource extends HeaderSource {
  getRawBlockByHash: (hash: string, signal?: AbortSignal) => Promise<Uint8Array>;
  /** Only needed by explicit transaction ancestry audits. */
  getRawTransaction?: (txid: string, signal?: AbortSignal) => Promise<Uint8Array>;
}
