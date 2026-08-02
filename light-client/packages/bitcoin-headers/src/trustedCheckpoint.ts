/** A user-selected trust anchor at a difficulty-period boundary. Work is hexadecimal,
 * inclusive of the anchor. Pre-anchor consensus is trusted, not reverified. */
export interface TrustedCheckpoint {
  height: number;
  hash: string;
  bits: number;
  periodStartTime: number;
  work: string;
}

export function sameTrustedCheckpoint(a: TrustedCheckpoint, b: TrustedCheckpoint): boolean {
  return (
    a.height === b.height &&
    a.hash === b.hash &&
    a.bits === b.bits &&
    a.periodStartTime === b.periodStartTime &&
    a.work === b.work
  );
}

export interface HeaderChainSnapshot {
  /** Anchor metadata is compared to the independently selected trusted checkpoint on restore. */
  checkpoint: TrustedCheckpoint;
  /** Up to 11 linked headers ending at the anchor, oldest first, for MTP. */
  context: string[];
  /** Verified raw suffix, in chunks of at most 4096 headers, encoded as hex. */
  suffix: string[];
}
