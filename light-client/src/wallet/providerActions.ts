import { hostFetch } from '../providers/transport';
import { verifyLightProvider, verifyBlockProvider } from 'sp-light-client/client';
import { EsploraClient } from '../providers/esploraClient';
import { GENESIS_HASHES } from 'bitcoin-headers';
import { createLightSyncClient } from '../providers/createLightSyncClient';
import { formatInteger, shortHash } from '../utils/format';
import type { EndpointProvider, LightClientState } from './types';
import { enabledProviders } from '../settings/providerState';
import { fetchFeeEstimatesWithFallback } from '../providers/blockProviderApi';
import type { Ref } from './operationContext';

export type ProviderTestKind = 'light-status' | 'light-block' | 'block-hash' | 'raw-block';

export async function describeProviderTest(
  provider: EndpointProvider,
  kind: ProviderTestKind,
  state: LightClientState,
  heightInput: number,
): Promise<string> {
  if (kind === 'light-status') {
    const api = createLightSyncClient(provider.url, providerAuth(provider));
    const { health, manifest, tip } = await verifyLightProvider(api, state.network, state.archiveIdentity);
    return `OK: ${!health.ok ? 'unhealthy' : 'healthy'}, ${manifest.network}, tip ${tip.height}`;
  }
  const height = heightInput;
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('Enter a valid non-negative test height.');
  if (kind === 'light-block') {
    const api = createLightSyncClient(provider.url, providerAuth(provider));
    await verifyLightProvider(api, state.network, state.archiveIdentity);
    const block = await api.getBlock(height, state.profile);
    return `OK: light block ${block.height}, ${shortHash(block.block_hash)}, ${formatInteger(block.tweaks.outputCounts.length)} tweaks`;
  }
  const api = new EsploraClient(provider, hostFetch);
  await verifyBlockProvider(api, state.tip ?? { height: 0, block_hash: GENESIS_HASHES[state.network] }, state.network);
  if (kind === 'block-hash') {
    const hash = await api.getBlockHashByHeight(height);
    return `OK: ${shortHash(hash)} for height ${height}`;
  }
  const raw = await api.getRawBlockByHeight(height);
  return `OK: ${formatInteger(raw.rawBlock.length)} raw bytes for ${shortHash(raw.blockHash)}`;
}

function providerAuth(provider: EndpointProvider) {
  return {
    apiKey: provider.apiKey,
    apiKeyPlacement: provider.apiKeyPlacement,
    apiKeyName: provider.apiKeyName,
  };
}

export function createProviderActions(stateRef: Ref<LightClientState>) {
  return {
    testProvider: (provider: EndpointProvider, kind: ProviderTestKind, height: number) =>
      describeProviderTest(provider, kind, stateRef.current, height),
    estimateFees: (signal?: AbortSignal) => {
      const state = stateRef.current;
      const providers = enabledProviders(state.providers.blockProviders, state.providers.activeBlockProviderId);
      return fetchFeeEstimatesWithFallback(providers, { network: state.network, anchor: state.tip }, signal);
    },
  };
}
