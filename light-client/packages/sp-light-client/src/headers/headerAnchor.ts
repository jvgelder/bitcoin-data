import { type ChainNetwork, assertNotAborted, errorMessage } from '@bitcoindata/common';
import {
  HeaderChain,
  parseHeader,
  RollingHeaderChain,
  type HeaderPolicy,
  type TrustedCheckpoint,
} from 'bitcoin-headers';
import type { HeaderSource } from './headerSync.js';

/** Header providers serve batches of ten; a non-genesis anchor needs eleven timestamps.
 * Fetch only that small context and authenticate every link to the trusted hash. */
async function fetchCheckpointContext<T>(
  checkpoint: TrustedCheckpoint,
  sources: readonly HeaderSource[],
  signal: AbortSignal,
  validate: (raw: Uint8Array[]) => T,
): Promise<T> {
  const errors: string[] = [];
  const start = Math.max(0, checkpoint.height - 10);
  for (const source of sources) {
    try {
      assertNotAborted(signal);
      const rows = [...(await source.getHeadersEndingAt(checkpoint.height, signal))];
      if (rows.length > 0 && rows[0].height > start) {
        const preceding = await source.getHeadersEndingAt(rows[0].height - 1, signal);
        rows.unshift(...preceding.filter((row) => row.height >= start));
      }
      assertNotAborted(signal);
      if (
        rows.length !== checkpoint.height - start + 1 ||
        rows.some((row, i) => row.height !== start + i || parseHeader(row.raw).hash !== row.hash)
      )
        throw new Error('invalid checkpoint source range');
      return validate(rows.map((row) => row.raw));
    } catch (error) {
      assertNotAborted(signal);
      errors.push(errorMessage(error));
    }
  }
  throw new Error(`All checkpoint sources failed: ${errors.join('; ')}`);
}

export async function fetchTrustedHeaderChain(
  network: ChainNetwork,
  policy: HeaderPolicy,
  checkpoint: TrustedCheckpoint,
  sources: readonly HeaderSource[],
  signal: AbortSignal,
): Promise<HeaderChain> {
  return fetchCheckpointContext(checkpoint, sources, signal, (raw) =>
    HeaderChain.fromCheckpoint(network, policy, checkpoint, raw),
  );
}

export async function bootstrapRollingHeaderChain(
  network: ChainNetwork,
  policy: HeaderPolicy,
  checkpoint: TrustedCheckpoint,
  sources: readonly HeaderSource[],
  signal: AbortSignal,
): Promise<RollingHeaderChain> {
  return fetchCheckpointContext(checkpoint, sources, signal, (raw) =>
    RollingHeaderChain.fromCheckpoint(network, policy, checkpoint, raw),
  );
}
