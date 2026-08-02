import { GENESIS_HASHES, type HeaderChain, type TrustedCheckpoint } from 'bitcoin-headers';
import { assertNotAborted, errorMessage, isHash32Hex, type ChainNetwork, type ChainTip } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { ArchiveIdentity, LightBlockClient } from 'sp-light-client/client';
import { EsploraClient, type BlockProviderConfig } from '../providers/esploraClient';
import { independentBlockSources } from '../providers/blockRetrievalPolicy';
import { hostFetch } from '../providers/transport';
import { isHistoricalPage, SnapshotTipChanged } from './snapshotTip';

/** Sparse snapshot coordinates for ordinary sync or diagnostic provider checks.
 * Ordinary pages check linkage; advanced mode separately verifies every header. */
export class ProviderHeaderView {
  private readonly pins = new Map<number, string>();
  private transientPins = new Set<number>();
  constructor(
    readonly network: ChainNetwork,
    private readonly tip: ChainTip,
    private readonly source: Pick<EsploraClient, 'getBlockHashByHeight'>,
    private readonly serverTip?: (signal?: AbortSignal) => Promise<ChainTip>,
    readonly warnings: string[] = [],
  ) {}
  get height(): number {
    return this.tip.height;
  }
  hashAt(height: number): string {
    const hash = this.pins.get(height);
    if (!hash) throw new Error('block height not independently pinned');
    return hash;
  }
  async pin(height: number, signal?: AbortSignal): Promise<string> {
    assertNotAborted(signal);
    if (!Number.isSafeInteger(height) || height < 0 || height > this.height)
      throw new Error('block height outside pinned tip');
    const cached = this.pins.get(height);
    if (cached) return cached;
    const hash = await this.source.getBlockHashByHeight(height, signal);
    assertNotAborted(signal);
    if (!isHash32Hex(hash)) throw new Error('invalid independent block hash');
    this.pins.set(height, hash);
    return hash;
  }
  async checkCurrent(signal?: AbortSignal): Promise<void> {
    if (this.serverTip) {
      const current = await this.serverTip(signal);
      if (current.height !== this.tip.height || current.block_hash !== this.tip.block_hash)
        throw new SnapshotTipChanged();
    } else if ((await this.source.getBlockHashByHeight(this.height, signal)) !== this.tip.block_hash)
      throw new Error('independent block provider tip changed; retry');
    assertNotAborted(signal);
  }
  assertTip(tip: ChainTip): void {
    if (this.hashAt(tip.height) !== tip.block_hash) throw new Error('independent block hash mismatch');
  }
  async pinBlock(light: DecodedLightBlock, signal?: AbortSignal): Promise<void> {
    if (this.serverTip) this.pinServed(light.height, light.block_hash);
    else await this.pin(light.height, signal);
    this.assertTip(lightTip(light));
  }
  async pinPage(blocks: readonly DecodedLightBlock[], signal?: AbortSignal): Promise<void> {
    if (!blocks.length) return;
    const first = blocks[0],
      last = blocks[blocks.length - 1];
    if (this.serverTip) {
      for (const height of this.transientPins) this.pins.delete(height);
      this.transientPins.clear();
      if (first.height > 0) this.pinServed(first.height - 1, first.previous_block_hash);
    } else if (first.height > 0) await this.pin(first.height - 1, signal);
    await this.pinBlock(first, signal);
    await this.pinBlock(last, signal);
    this.assertBlockIdentities(blocks);
    if (!isHistoricalPage(last.height, this.height)) await this.checkCurrent(signal);
  }
  assertBlockIdentities(blocks: readonly DecodedLightBlock[]): void {
    if (blocks.length) {
      this.assertTip(lightTip(blocks[0]));
      this.assertTip(lightTip(blocks[blocks.length - 1]));
    }
    let previous: DecodedLightBlock | undefined;
    for (const block of blocks) {
      const hash = this.pins.get(block.height);
      if (hash !== undefined && hash !== block.block_hash) throw new Error('independent block hash mismatch');
      const parent = block.height === 0 ? '00'.repeat(32) : this.pins.get(block.height - 1);
      if (
        (parent !== undefined && parent !== block.previous_block_hash) ||
        (previous && (block.height !== previous.height + 1 || block.previous_block_hash !== previous.block_hash))
      )
        throw new Error('light block chain mismatch');
      if (block.height > this.height) throw new Error('block above pinned tip');
      previous = block;
    }
  }
  private pinServed(height: number, hash: string): void {
    const existing = this.pins.get(height);
    if (existing !== undefined && existing !== hash) throw new Error('served block hash mismatch');
    if (existing === undefined) {
      this.pins.set(height, hash);
      this.transientPins.add(height);
    }
  }
  clone(): ProviderHeaderView {
    const copy = new ProviderHeaderView(this.network, this.tip, this.source, this.serverTip, this.warnings);
    for (const [height, hash] of this.pins) copy.pins.set(height, hash);
    copy.transientPins = new Set(this.transientPins);
    return copy;
  }
}
const lightTip = (light: DecodedLightBlock): ChainTip => ({ height: light.height, block_hash: light.block_hash });

export type HeaderView = HeaderChain | ProviderHeaderView;

export async function verifyPage(chain: HeaderView, blocks: readonly DecodedLightBlock[], signal?: AbortSignal) {
  if (chain instanceof ProviderHeaderView) await chain.pinPage(blocks, signal);
  else chain.assertBlockIdentities(blocks);
}

/** Pin the selected network, archive origin, and served tip, plus any stored
 * checkpoint heights needed by the caller. No historical header downloads. */
export async function prepareProviderHeaderView(
  archive: ArchiveIdentity,
  tip: ChainTip,
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[],
  heights: readonly (number | undefined)[],
  signal: AbortSignal,
): Promise<ProviderHeaderView> {
  const errors: string[] = [];
  for (const provider of independentBlockSources(providers, excludedOrigins)) {
    try {
      const view = new ProviderHeaderView(archive.network, tip, new EsploraClient(provider, hostFetch));
      await view.pin(0, signal);
      view.assertTip({ height: 0, block_hash: GENESIS_HASHES[archive.network] });
      await view.pin(archive.startHeight, signal);
      view.assertTip({ height: archive.startHeight, block_hash: archive.startBlockHash });
      await view.pin(tip.height, signal);
      view.assertTip(tip);
      for (const height of heights) if (height !== undefined && height <= tip.height) await view.pin(height, signal);
      await view.checkCurrent(signal);
      return view;
    } catch (error) {
      assertNotAborted(signal);
      errors.push(`${provider.name}: ${errorMessage(error)}`);
    }
  }
  throw new Error(`No independent block provider matches the archive: ${errors.join('; ')}`);
}

/** The selected light server defines the target branch. Independent hash checks
 * are warnings; advanced mode additionally requires valid PoW headers. */
export async function prepareServerHeaderView(
  archive: ArchiveIdentity,
  tip: ChainTip,
  api: Pick<LightBlockClient, 'getBlock' | 'getTip'>,
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[],
  heights: readonly (number | undefined)[],
  signal: AbortSignal,
  trusted?: TrustedCheckpoint,
): Promise<ProviderHeaderView> {
  if (trusted && archive.startHeight < trusted.height)
    throw new Error('archive starts before the trusted header checkpoint');
  const sources = independentBlockSources(providers, excludedOrigins);
  const warnings: string[] = [];
  const view = new ProviderHeaderView(
    archive.network,
    tip,
    {
      getBlockHashByHeight: async (height, requestedSignal) => {
        if (height === 0) return GENESIS_HASHES[archive.network];
        if (height === archive.startHeight) return archive.startBlockHash;
        if (height === tip.height) return tip.block_hash;
        return (await api.getBlock(height, { includeSpentIds: false }, requestedSignal)).block_hash;
      },
    },
    async (requestedSignal) => {
      const current = await api.getTip(requestedSignal);
      if (current.height <= tip.height) return current;
      const block = await api.getBlock(tip.height, { includeSpentIds: false }, requestedSignal);
      return { height: block.height, block_hash: block.block_hash };
    },
    warnings,
  );
  const checks = [
    ...new Set([
      0,
      archive.startHeight,
      tip.height,
      ...heights.filter(
        (height): height is number => height !== undefined && height >= archive.startHeight && height <= tip.height,
      ),
    ]),
  ];
  for (const height of checks) await view.pin(height, signal);
  for (const provider of sources) {
    const source = new EsploraClient(provider, hostFetch);
    try {
      for (const height of checks) {
        if ((await source.getBlockHashByHeight(height, signal)) !== view.hashAt(height)) {
          warnings.push(`${provider.name} differs from the selected light server at height ${height}`);
          break;
        }
      }
    } catch (error) {
      assertNotAborted(signal);
      warnings.push(`${provider.name}: independent hash check unavailable (${errorMessage(error)})`);
    }
  }
  await view.checkCurrent(signal);
  return view;
}
