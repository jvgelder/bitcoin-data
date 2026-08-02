import type { EndpointProvider, LightClientState, ProviderSettingsState } from '../wallet/types';
import { addEvent } from '../wallet/eventState';
import { persistProviderPreferences } from '../storage/providerStorage';

function setProviderSettings(state: LightClientState, providers: ProviderSettingsState): LightClientState {
  const activeLight = getActiveProvider(providers.lightServers, providers.activeLightServerId);
  const activeBlock = getActiveProvider(providers.blockProviders, providers.activeBlockProviderId);
  return persistProviderPreferences(state, {
    ...state,
    serverUrl: activeLight?.url ?? state.serverUrl,
    mempoolNotice: providers.lightServers === state.providers.lightServers ? state.mempoolNotice : undefined,
    providers: {
      ...providers,
      activeLightServerId: activeLight?.id ?? '',
      activeBlockProviderId: activeBlock?.id ?? '',
    },
  });
}

export function upsertProvider(
  state: LightClientState,
  listName: 'lightServers' | 'blockProviders',
  provider: EndpointProvider,
): LightClientState {
  return setProviderSettings(state, updateProviderList(state.providers, listName, provider));
}

export function removeProvider(
  state: LightClientState,
  listName: 'lightServers' | 'blockProviders',
  providerId: string,
): LightClientState {
  const currentList = state.providers[listName];
  if (currentList.length <= 1) {
    return { ...state, events: addEvent(state.events, 'error', 'Keep at least one provider in each list') };
  }
  const nextList = currentList.filter((provider) => provider.id !== providerId);
  const selectedIdName = listName === 'lightServers' ? 'activeLightServerId' : 'activeBlockProviderId';
  const nextSelected =
    state.providers[selectedIdName] === providerId ? (nextList[0]?.id ?? '') : state.providers[selectedIdName];
  return setProviderSettings(state, { ...state.providers, [listName]: nextList, [selectedIdName]: nextSelected });
}

export function selectProvider(
  state: LightClientState,
  listName: 'lightServers' | 'blockProviders',
  providerId: string,
): LightClientState {
  const selectedIdName = listName === 'lightServers' ? 'activeLightServerId' : 'activeBlockProviderId';
  if (state.providers[selectedIdName] === providerId) return state;
  if (!state.providers[listName].some((provider) => provider.id === providerId)) return state;
  return setProviderSettings(state, { ...state.providers, [selectedIdName]: providerId });
}

export function enabledProviders(providers: EndpointProvider[], activeId: string): EndpointProvider[] {
  const enabled = providers.filter((provider) => provider.enabled);
  const active = enabled.find((provider) => provider.id === activeId);
  return active ? [active, ...enabled.filter((provider) => provider.id !== activeId)] : enabled;
}

function updateProviderList(
  providers: ProviderSettingsState,
  listName: 'lightServers' | 'blockProviders',
  provider: EndpointProvider,
): ProviderSettingsState {
  const cleaned = cleanProvider(provider);
  const list = providers[listName];
  const exists = list.some((entry) => entry.id === cleaned.id);
  const nextList = exists ? list.map((entry) => (entry.id === cleaned.id ? cleaned : entry)) : [...list, cleaned];
  const selectedIdName = listName === 'lightServers' ? 'activeLightServerId' : 'activeBlockProviderId';
  const selectedId = providers[selectedIdName] || cleaned.id;
  return { ...providers, [listName]: nextList, [selectedIdName]: selectedId };
}

function cleanProvider(provider: EndpointProvider): EndpointProvider {
  return {
    ...provider,
    id: provider.id || `provider-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name: provider.name.trim() || 'Unnamed provider',
    url: provider.url.trim().replace(/\/$/, ''),
    apiKey: provider.apiKey?.trim() || undefined,
    apiKeyName: provider.apiKeyName?.trim() || undefined,
  };
}

function getActiveProvider(providers: EndpointProvider[], activeId: string): EndpointProvider | undefined {
  return providers.find((provider) => provider.id === activeId) ?? providers[0];
}
