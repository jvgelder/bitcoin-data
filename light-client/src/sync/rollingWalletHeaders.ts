import { CLIENT_HEADER_POLICY } from 'sp-light-client/resources';
import { DEFAULT_TRUSTED_CHECKPOINTS, bootstrapRollingHeaderChain } from 'sp-light-client/headers';
import { RollingHeaderChain, parseHeader, type RollingHeaderSnapshot, type TrustedCheckpoint } from 'bitcoin-headers';
import { assertNotAborted, errorMessage } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { ArchiveIdentity } from 'sp-light-client/client';
import { EsploraClient, type BlockProviderConfig } from '../providers/esploraClient';
import { independentBlockSources } from '../providers/blockRetrievalPolicy';
import { hostFetch } from '../providers/transport';

/** Verify only through the accounting page, never the entire tip ahead of scanning.
 * Only header-only bootstrap progress may be saved separately before the first page. */
export async function verifyWalletHeaders(
  archive: ArchiveIdentity,
  previous: RollingHeaderSnapshot | undefined,
  blocks: readonly DecodedLightBlock[],
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[] | undefined,
  signal: AbortSignal,
  trusted: TrustedCheckpoint = DEFAULT_TRUSTED_CHECKPOINTS[archive.network],
  saveGap?: (snapshot: RollingHeaderSnapshot) => Promise<void>,
): Promise<RollingHeaderSnapshot | undefined> {
  if (!blocks.length) return previous;
  if (archive.startHeight < trusted.height || blocks[0].height < trusted.height)
    throw new Error('archive or scan range predates trusted checkpoint');
  const sources = () =>
    independentBlockSources(providers, excludedOrigins).map((provider) => new EsploraClient(provider, hostFetch));
  const gapPinned = new Set<string>();
  const first = blocks[0],
    last = blocks[blocks.length - 1];
  let chain = previous
    ? RollingHeaderChain.restore(archive.network, CLIENT_HEADER_POLICY, trusted, previous)
    : await bootstrapRollingHeaderChain(archive.network, CLIENT_HEADER_POLICY, trusted, sources(), signal);
  if (previous && saveGap) {
    // An unaccounted prefix can be discarded safely if the next requested scan
    // starts earlier, or a provider on the pinned page branch contradicts it.
    let restart = first.height <= chain.height;
    if (!restart && chain.height > trusted.height) {
      for (const source of sources()) {
        try {
          if ((await source.getBlockHashByHeight(first.height - 1, signal)) !== first.previous_block_hash) continue;
          if ((await source.getBlockHashByHeight(chain.height, signal)) === chain.hashAt(chain.height)) {
            gapPinned.add(source.baseUrl);
            restart = false;
            break;
          }
          restart = true;
        } catch {
          assertNotAborted(signal);
        }
      }
    }
    if (restart) {
      chain = await bootstrapRollingHeaderChain(archive.network, CLIENT_HEADER_POLICY, trusted, sources(), signal);
      if (chain.height < first.height) await saveGap(chain.snapshot());
      gapPinned.clear();
    }
  }
  if (first.height < chain.height || (previous && !saveGap && first.height !== chain.height + 1))
    throw new Error('wallet header cursor does not precede page; replay required');
  // The initial gap can contain no light data. Authenticate the archive origin
  // while passing through it, and every served block before pruning its header.
  const check = (candidate: RollingHeaderChain, height: number) => {
    if (height === archive.startHeight) candidate.assertTip({ height, block_hash: archive.startBlockHash });
    if (height >= first.height) candidate.assertBlockIdentity(blocks[height - first.height]);
    if (height === first.height - 1 && candidate.hashAt(height) !== first.previous_block_hash)
      throw new Error('light page previous header mismatch');
  };
  check(chain, chain.height);
  let savedHeight = chain.height;
  while (chain.height < last.height) {
    assertNotAborted(signal);
    const start = chain.height + 1;
    const end = Math.min(start + 9, start < first.height ? first.height - 1 : last.height);
    const expectedEnd =
      end >= first.height
        ? blocks[end - first.height].block_hash
        : end === first.height - 1
          ? first.previous_block_hash
          : end === archive.startHeight
            ? archive.startBlockHash
            : undefined;
    const errors: string[] = [];
    let accepted = false;
    for (const source of sources()) {
      try {
        // Before the light range, avoid committing a prefix from a provider on a
        // different archive branch. A known page endpoint can instead be fetched by hash.
        if (!expectedEnd && !gapPinned.has(source.baseUrl)) {
          if ((await source.getBlockHashByHeight(first.height - 1, signal)) !== first.previous_block_hash)
            throw new Error('provider differs before the requested light range');
          gapPinned.add(source.baseUrl);
        }
        const candidate = chain.forkAt(chain.height);
        let rows: Awaited<ReturnType<EsploraClient['getHeadersEndingAt']>>;
        try {
          rows = (await source.getHeadersEndingAt(end, signal)).filter((row) => row.height >= start);
          if (expectedEnd && rows.at(-1)?.hash !== expectedEnd) throw new Error('provider height branch differs');
        } catch (error) {
          assertNotAborted(signal);
          if (!expectedEnd) throw error;
          rows = [];
          let hash = expectedEnd;
          for (let height = end; height >= start; height--) {
            const raw = await source.getRawHeaderByHash(hash, signal);
            rows.unshift({ height, hash, raw });
            hash = parseHeader(raw).previousHash;
          }
        }
        if (rows.length !== end - start + 1) throw new Error('header batch range mismatch');
        for (const [i, row] of rows.entries()) {
          assertNotAborted(signal);
          if (row.height !== start + i || parseHeader(row.raw).hash !== row.hash)
            throw new Error('header batch identity mismatch');
          candidate.append(row.raw);
          check(candidate, row.height);
        }
        chain = candidate;
        accepted = true;
        break;
      } catch (error) {
        assertNotAborted(signal);
        errors.push(`${source.name}: ${errorMessage(error)}`);
      }
    }
    if (!accepted) throw new Error(`No provider supplied valid headers for the selected branch: ${errors.join('; ')}`);
    if (
      saveGap &&
      chain.height < first.height &&
      (chain.height - savedHeight >= 100 || chain.height === first.height - 1)
    ) {
      await saveGap(chain.snapshot());
      savedHeight = chain.height;
    }
  }
  return chain.snapshot();
}
