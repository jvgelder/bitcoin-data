import { isHash32Hex, type ChainNetwork, type ChainTip } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { HealthResponse, ManifestResponse } from '../types.js';
import type { LightBlockSource } from './sources.js';
import type { HeaderSource } from '../headers/headerSync.js';

import { GENESIS_HASHES } from 'bitcoin-headers';
export interface ArchiveIdentity {
  network: ChainNetwork;
  startHeight: number;
  startBlockHash: string;
  firstTid: number;
}
export interface ProviderContext {
  health: HealthResponse;
  manifest: ManifestResponse;
  tip: ChainTip;
  archive: ArchiveIdentity;
}
export function archiveKey(archive: ArchiveIdentity): string {
  return JSON.stringify([archive.network, archive.startHeight, archive.startBlockHash, archive.firstTid]);
}
function assertArchive(expected: ArchiveIdentity, actual: ArchiveIdentity): void {
  if (archiveKey(expected) !== archiveKey(actual)) throw new Error('light provider archive namespace mismatch');
}
/** Check the concrete wire anchor, not a provider URL or an advertised network alone. */
export async function verifyLightProvider(
  api: Pick<LightBlockSource, 'getHealth' | 'getManifest' | 'getBlock'>,
  expectedNetwork: ChainNetwork,
  expectedArchive?: ArchiveIdentity,
  signal?: AbortSignal,
): Promise<ProviderContext> {
  const [health, manifest] = await Promise.all([api.getHealth(signal), api.getManifest(signal)]);
  if (!health.ok) throw new Error('light provider is unhealthy');
  if (manifest.network !== expectedNetwork)
    throw new Error(`light provider network mismatch: expected ${expectedNetwork}, received ${manifest.network}`);
  if (!manifest.tip) throw new Error('archive has no committed tip');
  const tip = manifest.tip;
  const anchor = await api.getBlock(manifest.start_height, {}, signal);
  if (
    anchor.height !== manifest.start_height ||
    anchor.first_tid !== 0 ||
    (anchor.height === 0 && anchor.block_hash !== GENESIS_HASHES[expectedNetwork])
  )
    throw new Error('invalid archive tID origin');
  const archive: ArchiveIdentity = {
    network: expectedNetwork,
    startHeight: manifest.start_height,
    startBlockHash: anchor.block_hash,
    firstTid: anchor.first_tid,
  };
  if (expectedArchive) assertArchive(expectedArchive, archive);
  return { health, manifest, tip, archive };
}
export async function verifyCheckpoint(
  api: Pick<LightBlockSource, 'getBlock'>,
  context: ProviderContext,
  checkpoint: { lastHeight?: number; lastBlockHash?: string },
  signal?: AbortSignal,
): Promise<void> {
  if (checkpoint.lastHeight == null) return;
  if (
    checkpoint.lastHeight < context.archive.startHeight ||
    checkpoint.lastHeight > context.tip.height ||
    !isHash32Hex(checkpoint.lastBlockHash)
  ) {
    throw new Error('saved scan checkpoint is outside this provider archive');
  }
  const block = await api.getBlock(checkpoint.lastHeight, {}, signal);
  if (block.block_hash !== checkpoint.lastBlockHash)
    throw new Error('saved scan checkpoint is on a different chain; reset or roll back before syncing');
}
export async function verifyProviderNetwork(
  api: Pick<HeaderSource, 'getBlockHashByHeight'>,
  expectedNetwork: ChainNetwork,
  signal?: AbortSignal,
): Promise<void> {
  if ((await api.getBlockHashByHeight(0, signal)) !== GENESIS_HASHES[expectedNetwork])
    throw new Error('block provider network mismatch');
}
/** Bitcoin evidence source identity check at a concrete archived height; consensus verification is separate. */
export async function verifyBlockProvider(
  api: Pick<HeaderSource, 'getBlockHashByHeight'>,
  anchor: Pick<DecodedLightBlock, 'height' | 'block_hash'>,
  expectedNetwork: ChainNetwork,
  signal?: AbortSignal,
): Promise<void> {
  await verifyProviderNetwork(api, expectedNetwork, signal);
  if ((await api.getBlockHashByHeight(anchor.height, signal)) !== anchor.block_hash)
    throw new Error('block provider chain mismatch');
}
