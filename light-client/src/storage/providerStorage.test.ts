import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { storageKey } from './storageRecord';
import { initialStateWithStoredProviders } from '../wallet/lightClientState';
import { enabledProviders, removeProvider, selectProvider, upsertProvider } from '../settings/providerState';
import { loadProviderPreferences, persistProviderPreferences } from './providerStorage';
import { setNetwork } from '../sync/syncState';
import type { EndpointProvider } from '../wallet/types';

const key = storageKey('provider-settings');
let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

const remote: EndpointProvider = {
  id: 'remote',
  name: 'Remote light server',
  kind: 'light-server',
  url: 'http://192.168.1.20:3000',
  enabled: true,
  apiKeyPlacement: 'header',
  apiKeyName: 'x-api-key',
  apiKey: 'session-only-secret',
};

it('restores saved providers, enabled flags, network and both primary selections without trusting a connection', () => {
  const initial = initialStateWithStoredProviders();
  let state = upsertProvider(initial, 'lightServers', remote);
  state = upsertProvider(state, 'lightServers', { ...state.providers.lightServers[0], enabled: false });
  state = selectProvider(state, 'lightServers', remote.id);
  state = selectProvider(state, 'blockProviders', 'mempool-mainnet');
  state = persistProviderPreferences(state, setNetwork(state, 'signet'));
  const restored = initialStateWithStoredProviders();
  expect(restored.network).toBe('signet');
  expect(restored.settings.rescanHeight).toBe(0);
  expect(restored.providers.activeLightServerId).toBe(remote.id);
  expect(restored.providers.activeBlockProviderId).toBe('mempool-mainnet');
  expect(restored.serverUrl).toBe(remote.url);
  expect(restored.providers.lightServers[0].enabled).toBe(false);
  expect(enabledProviders(restored.providers.lightServers, remote.id).map((provider) => provider.id)).toEqual([
    remote.id,
  ]);
  expect(restored.providers.lightServers[1]).toEqual({ ...remote, apiKey: undefined });
  expect(state.providers.lightServers[1].apiKey).toBe(remote.apiKey);
  expect(values.get(key)).not.toContain('session-only-secret');
  expect(restored.archiveIdentity).toBeUndefined();
  expect(restored.progressScope).toBeUndefined();
  expect(restored.tip).toBeUndefined();
  expect(restored.local.lastHeight).toBeUndefined();
});

it('persists edits and removes the selected provider with a valid replacement selection', () => {
  let state = upsertProvider(initialStateWithStoredProviders(), 'lightServers', remote);
  state = selectProvider(state, 'lightServers', remote.id);
  state = upsertProvider(state, 'lightServers', { ...remote, url: 'https://remote.example/api/' });
  expect(initialStateWithStoredProviders().serverUrl).toBe('https://remote.example/api');
  state = removeProvider(state, 'lightServers', remote.id);
  const restored = initialStateWithStoredProviders();
  expect(restored.providers).toEqual(state.providers);
  expect(restored.serverUrl).toBe(state.serverUrl);
  expect(restored.providers.activeLightServerId).toBe('local-light-server');
  expect(selectProvider(state, 'lightServers', 'missing')).toBe(state);
  expect(selectProvider(state, 'lightServers', 'local-light-server')).toBe(state);
});

it('rejects invalid URLs without overwriting the last saved configuration', () => {
  const state = upsertProvider(initialStateWithStoredProviders(), 'lightServers', remote);
  const saved = values.get(key);
  for (const url of ['file:///tmp/server', 'https://user:pass@example.com', 'https://example.com?token=secret']) {
    const next = upsertProvider(state, 'lightServers', { ...remote, url });
    expect(next.providers).toBe(state.providers);
    expect(next.events.at(-1)?.level).toBe('error');
    expect(values.get(key)).toBe(saved);
  }
});

it('falls back to fresh defaults for corrupt records, invalid primary IDs or duplicate entries', () => {
  const defaults = loadProviderPreferences();
  const invalidRecords = [
    'invalid JSON',
    JSON.stringify({ ...defaults, network: 'unknown' }),
    JSON.stringify({ ...defaults, providers: { ...defaults.providers, activeLightServerId: 'missing' } }),
    JSON.stringify({
      ...defaults,
      providers: {
        ...defaults.providers,
        lightServers: [...defaults.providers.lightServers, ...defaults.providers.lightServers],
      },
    }),
  ];
  for (const raw of invalidRecords) {
    values.set(key, raw);
    expect(loadProviderPreferences()).toEqual(defaults);
    expect(values.get(key)).toBe(raw);
  }
  const loaded = loadProviderPreferences();
  loaded.providers.lightServers[0].name = 'changed';
  expect(loadProviderPreferences()).toEqual(defaults);
});

it('projects only preferences even if a stored record contains credentials or verification metadata', () => {
  const defaults = loadProviderPreferences();
  values.set(
    key,
    JSON.stringify({
      ...defaults,
      archiveIdentity: { verified: true },
      providers: {
        ...defaults.providers,
        lightServers: [{ ...defaults.providers.lightServers[0], apiKey: 'not-restored', verified: true }],
      },
    }),
  );
  expect(loadProviderPreferences()).toEqual(defaults);
});

it('retains valid settings in memory and reports a warning when browser storage fails', () => {
  const initial = initialStateWithStoredProviders();
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota exceeded');
    },
  });
  const state = upsertProvider(initial, 'lightServers', remote);
  expect(state.providers.lightServers[1]).toEqual(remote);
  expect(state.events.at(-1)?.level).toBe('warning');
  expect(state.events.at(-1)?.message).toContain('only in memory');
  expect(initialStateWithStoredProviders().providers).toEqual(initial.providers);
});

it('loads default network and providers at module initialization when stored preferences are obsolete or corrupt', async () => {
  const defaults = loadProviderPreferences();
  const invalidRecords = [
    JSON.stringify({ network: 'signet', providers: { lightServers: ['http://localhost:3000'] } }),
    '{invalid JSON',
    JSON.stringify({ network: 'signet', providers: null }),
  ];
  for (const raw of invalidRecords) {
    values.set(key, raw);
    vi.resetModules();
    const { initialLightClientState } = await import('../wallet/lightClientState');
    expect(initialLightClientState.network).toBe(defaults.network);
    expect(initialLightClientState.providers).toEqual(defaults.providers);
    expect(initialLightClientState.serverUrl).toBe(defaults.providers.lightServers[0].url);
    expect(initialLightClientState.settings.rescanHeight).toBe(709_632);
    expect(values.get(key)).toBe(raw);
  }
});
