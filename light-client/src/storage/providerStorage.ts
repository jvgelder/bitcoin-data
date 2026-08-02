import { NETWORKS, type ChainNetwork } from '@bitcoindata/common';
import type { EndpointProvider, LightClientState, ProviderKind, ProviderSettingsState } from '../wallet/types';
import { recordObject, smallRecord } from './storageRecord';
import { addEvent } from '../wallet/eventState';

interface ProviderPreferences {
  network: ChainNetwork;
  providers: ProviderSettingsState;
}

function defaultProviderSettings(): ProviderSettingsState {
  return {
    lightServers: [
      {
        id: 'local-light-server',
        name: 'Local light-server',
        kind: 'light-server',
        url: import.meta.env.VITE_LIGHT_SERVER_URL ?? 'http://127.0.0.1:3000',
        enabled: true,
        apiKeyPlacement: 'none',
      },
    ],
    blockProviders: [
      {
        id: 'blockstream-mainnet',
        name: 'Blockstream Esplora',
        kind: 'esplora-blocks',
        url: 'https://blockstream.info/api',
        enabled: true,
        apiKeyPlacement: 'none',
      },
      {
        id: 'mempool-mainnet',
        name: 'mempool.space',
        kind: 'esplora-blocks',
        url: 'https://mempool.space/api',
        enabled: true,
        apiKeyPlacement: 'none',
      },
    ],
    activeLightServerId: 'local-light-server',
    activeBlockProviderId: 'blockstream-mainnet',
  };
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value;
}

function validBaseUrl(value: unknown): value is string {
  if (!text(value, 2048)) return false;
  try {
    const url = new URL(value);
    // API clients append paths and query parameters; do not persist embedded credentials.
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function parseProviders(value: unknown, kind: ProviderKind): EndpointProvider[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) return;
  const providers: EndpointProvider[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (
      !recordObject(item) ||
      !text(item.id, 128) ||
      ids.has(item.id) ||
      !text(item.name, 200) ||
      item.kind !== kind ||
      !validBaseUrl(item.url) ||
      typeof item.enabled !== 'boolean' ||
      (item.apiKeyPlacement !== 'none' &&
        item.apiKeyPlacement !== 'header' &&
        item.apiKeyPlacement !== 'bearer' &&
        item.apiKeyPlacement !== 'query') ||
      (item.apiKeyName !== undefined && !text(item.apiKeyName, 128))
    )
      return;
    ids.add(item.id);
    // API key values and all runtime/verification metadata are deliberately excluded.
    providers.push({
      id: item.id,
      name: item.name,
      kind,
      url: item.url,
      enabled: item.enabled,
      apiKeyPlacement: item.apiKeyPlacement,
      ...(item.apiKeyName === undefined ? {} : { apiKeyName: item.apiKeyName }),
    });
  }
  return providers;
}

const providerPreferencesRecord = smallRecord<ProviderPreferences>({
  name: 'provider-settings',
  maxChars: 1024 * 1024,
  defaults: () => ({ network: 'mainnet', providers: defaultProviderSettings() }),
  parse(value) {
    if (!recordObject(value) || !NETWORKS.includes(value.network as ChainNetwork) || !recordObject(value.providers))
      return;
    const { providers } = value;
    const lightServers = parseProviders(providers.lightServers, 'light-server');
    const blockProviders = parseProviders(providers.blockProviders, 'esplora-blocks');
    const { activeLightServerId, activeBlockProviderId } = providers;
    if (
      !lightServers ||
      !blockProviders ||
      typeof activeLightServerId !== 'string' ||
      typeof activeBlockProviderId !== 'string' ||
      !lightServers.some((p) => p.id === activeLightServerId) ||
      !blockProviders.some((p) => p.id === activeBlockProviderId)
    )
      return;
    return {
      network: value.network as ChainNetwork,
      providers: { lightServers, blockProviders, activeLightServerId, activeBlockProviderId },
    };
  },
});

export function loadProviderPreferences(): ProviderPreferences {
  return providerPreferencesRecord.read().value;
}

/** Store only configuration, not a verified connection or wallet progress. */
export function persistProviderPreferences(previous: LightClientState, next: LightClientState): LightClientState {
  if (previous.network === next.network && previous.providers === next.providers) return next;
  const result = providerPreferencesRecord.write({ network: next.network, providers: next.providers });
  if (!result.ok && result.reason === 'invalid') {
    return {
      ...previous,
      events: addEvent(
        previous.events,
        'error',
        'Invalid provider settings. Use a valid HTTP(S) base URL without credentials, query or fragment.',
      ),
    };
  }
  return {
    ...next,
    events: result.ok
      ? addEvent(next.events, 'success', 'Saved provider settings')
      : addEvent(next.events, 'warning', 'Provider settings are only in memory; browser storage did not save them.'),
  };
}
