import type { LightBlockClient } from 'sp-light-client/client';
import { assertNotAborted } from '@bitcoindata/common';
import { selectVerifiedProvider, type ArchiveIdentity, type ProviderContext } from 'sp-light-client/client';
import { createLightSyncClient } from '../providers/createLightSyncClient';
import type { EndpointProvider } from '../wallet/types';
import { enabledProviders, selectProvider as selectProviderState } from '../settings/providerState';
import type { SyncContext, LightServerFallback } from '../wallet/operationContext';

export function createLightServerFallback({
  stateRef,
  updateState,
}: Pick<SyncContext, 'stateRef' | 'updateState'>): LightServerFallback {
  const lightServerCandidates = (): EndpointProvider[] => {
    const current = stateRef.current;
    return enabledProviders(current.providers.lightServers, current.providers.activeLightServerId);
  };

  const createLightApi = (provider: EndpointProvider): LightBlockClient => {
    return createLightSyncClient(provider.url, {
      apiKey: provider.apiKey,
      apiKeyPlacement: provider.apiKeyPlacement,
      apiKeyName: provider.apiKeyName,
    });
  };

  const withLightServerFallback = async <T>(
    work: (api: LightBlockClient, provider: EndpointProvider, context: ProviderContext) => Promise<T>,
    signal?: AbortSignal,
    verification?: { archive?: ArchiveIdentity; checkpoint: { lastHeight?: number; lastBlockHash?: string } },
  ): Promise<T> => {
    const current = stateRef.current;
    const providers = lightServerCandidates();
    if (providers.length === 0) throw new Error('Enable at least one light-server provider.');
    const selected = await selectVerifiedProvider(
      providers.map((provider) => ({ provider, name: provider.name, api: createLightApi(provider) })),
      current.network,
      verification ? verification.archive : current.archiveIdentity,
      verification ? verification.checkpoint : current.local,
      signal,
      work,
    );
    assertNotAborted(signal);
    if (stateRef.current.connectionRevision !== current.connectionRevision)
      throw new Error('wallet or network changed during request');
    if (stateRef.current.providers.activeLightServerId !== selected.provider.id)
      void updateState((latest) =>
        latest.connectionRevision === current.connectionRevision
          ? selectProviderState(latest, 'lightServers', selected.provider.id)
          : latest,
      );
    return selected.result;
  };

  return withLightServerFallback;
}
