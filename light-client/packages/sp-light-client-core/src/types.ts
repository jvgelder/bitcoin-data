import type { BlockIdentity } from '@bitcoindata/common';

export interface TweakEntryJson {
  output_count: number;
  tweak: string;
}

/** Compact, owned columns: one UInt16 output count and one SEC point per tweak. */
export interface TweakColumns {
  outputCounts: Uint16Array<ArrayBuffer>;
  compressedPoints: Uint8Array<ArrayBuffer>;
}

export interface DecodedLightBlock extends BlockIdentity {
  first_tid: number;
  p2tr_output_count: number;
  tweaks: TweakColumns;
  /** Ordered x-only keys for full_output_keys=true; absent for fingerprint-only responses. */
  full_output_keys?: Uint8Array<ArrayBuffer>;
  truncated_output_hash_bytes: number;
  /** Owned, big-endian 32-bit fingerprints, never expanded to hex during decoding. */
  truncated_output_hashes: Uint8Array<ArrayBuffer>;
  spent_count: number;
  spent_id_bytes: number;
  /** Validated Elias-delta stream; expand only the block being inspected. */
  spent_ids: Uint8Array<ArrayBuffer>;
}
