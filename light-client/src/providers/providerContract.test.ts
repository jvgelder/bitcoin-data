import type { LightBlockClient } from 'sp-light-client/client';
import { hostFetch } from './transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLightSyncClient } from './createLightSyncClient';
import {
  archiveKey,
  verifyBlockProvider,
  verifyCheckpoint,
  verifyLightProvider,
  parseHealth,
  parseManifest,
  parseTip,
  selectVerifiedProvider,
} from 'sp-light-client/client';
import { EsploraClient } from './esploraClient';
import { GENESIS_HASHES } from 'bitcoin-headers';
import { coinbase, lightFor, makeBlock, payment } from '../../packages/sp-light-client-core/tests/support/block';

const hash = 'ab'.repeat(32);
const manifest = { network: 'regtest', start_height: 42, tip: { height: 43, block_hash: hash } };
function candidate(overrides: Record<string, unknown> = {}, origin = hash, firstTid = 0) {
  const api = createLightSyncClient('https://example.invalid');
  vi.spyOn(api, 'getHealth').mockResolvedValue({ ok: true });
  vi.spyOn(api, 'getManifest').mockImplementation(async () => parseManifest({ ...manifest, ...overrides }));
  vi.spyOn(api, 'getBlock').mockImplementation(async (height) => ({
    ...lightFor(makeBlock([coinbase(), payment()]), height, firstTid),
    block_hash: origin,
  }));
  return api;
}
afterEach(() => vi.unstubAllGlobals());

describe('one current API contract', () => {
  it('validates the current health, manifest and display-order hash shapes', () => {
    expect(parseManifest(manifest)).toEqual(manifest);
    expect(parseHealth({ ok: true })).toEqual({ ok: true });
    expect(parseTip(manifest.tip)).toEqual(manifest.tip);
    for (const value of [{}, null, [], { ok: 'true' }]) expect(() => parseHealth(value)).toThrow();
    for (const value of [
      { height: -1, block_hash: hash },
      { height: 1.5, block_hash: hash },
      { height: 1, block_hash: 'ff' },
    ])
      expect(() => parseTip(value)).toThrow();
  });
  it('rejects unknown and incomplete manifests without defaults', () => {
    for (const patch of [
      { network: 'testnet' },
      { start_height: -1 },
      { start_height: undefined },
      { tip: undefined },
      { tip: { height: 41, block_hash: hash } },
    ]) {
      expect(() => parseManifest({ ...manifest, ...patch })).toThrow();
    }
  });
  it('applies parsers on the actual API calls', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...manifest, network: 'testnet' }))),
    );
    await expect(createLightSyncClient('https://example.invalid').getManifest()).rejects.toThrow('manifest');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ height: -1, block_hash: hash }))));
    await expect(createLightSyncClient('https://example.invalid').getTip()).rejects.toThrow('tip');
  });
});
describe('archive pinning and provider selection', () => {
  it('pins network, archive start, block hash and tID origin independent of URL', async () => {
    const first = await verifyLightProvider(candidate(), 'regtest');
    expect(archiveKey((await verifyLightProvider(candidate(), 'regtest', first.archive)).archive)).toBe(
      archiveKey(first.archive),
    );
    await expect(verifyLightProvider(candidate(), 'mainnet')).rejects.toThrow('network mismatch');
    await expect(verifyLightProvider(candidate({ start_height: 41 }), 'regtest', first.archive)).rejects.toThrow(
      'namespace mismatch',
    );
    await expect(verifyLightProvider(candidate({}, 'cd'.repeat(32)), 'regtest', first.archive)).rejects.toThrow(
      'namespace mismatch',
    );
    await expect(verifyLightProvider(candidate({}, hash, 10), 'regtest')).rejects.toThrow('tID origin');
    await expect(verifyLightProvider(candidate({ start_height: 0 }, hash), 'regtest')).rejects.toThrow('tID origin');
    const unhealthy = candidate();
    vi.mocked(unhealthy.getHealth).mockResolvedValue({ ok: false });
    await expect(verifyLightProvider(unhealthy, 'regtest')).rejects.toThrow('unhealthy');
  });
  it('checks the persisted hash and refuses a lagging or changed chain', async () => {
    const api = candidate();
    const context = await verifyLightProvider(api, 'regtest');
    await verifyCheckpoint(api, context, { lastHeight: 42, lastBlockHash: hash });
    await expect(verifyCheckpoint(api, context, { lastHeight: 44, lastBlockHash: hash })).rejects.toThrow('outside');
    await expect(verifyCheckpoint(api, context, { lastHeight: 42, lastBlockHash: 'cd'.repeat(32) })).rejects.toThrow(
      'different chain',
    );
  });
  it('skips a wrong namespace before calling the work callback', async () => {
    const expected = (await verifyLightProvider(candidate(), 'regtest')).archive;
    const bad = candidate({}, 'cd'.repeat(32));
    const good = candidate();
    const work = vi.fn(async (_api: LightBlockClient) => 'payload');
    const chosen = await selectVerifiedProvider(
      [
        { provider: 'bad', name: 'bad', api: bad },
        { provider: 'good', name: 'good', api: good },
      ],
      'regtest',
      expected,
      { lastHeight: 42, lastBlockHash: hash },
      undefined,
      work,
    );
    expect(chosen.provider).toBe('good');
    expect(work).toHaveBeenCalledTimes(1);
    expect(work.mock.calls[0][0]).toBe(good);
  });
  it('propagates cancellation without trying another provider or accepting late work', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    const api = candidate();
    const next = candidate();
    vi.mocked(api.getManifest).mockImplementation(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(
      selectVerifiedProvider(
        [
          { provider: 1, name: 'first', api },
          { provider: 2, name: 'second', api: next },
        ],
        'regtest',
        undefined,
        {},
        controller.signal,
        vi.fn(),
      ),
    ).rejects.toBe(reason);
    expect(next.getManifest).not.toHaveBeenCalled();
    const later = new AbortController();
    await expect(
      selectVerifiedProvider(
        [{ provider: 1, name: 'first', api: candidate() }],
        'regtest',
        undefined,
        {},
        later.signal,
        async () => {
          later.abort(reason);
          return 'late';
        },
      ),
    ).rejects.toBe(reason);
  });
});
describe('Esplora chain identity', () => {
  it('requires both selected-network genesis and the concrete anchor', async () => {
    const api = {
      getBlockHashByHeight: vi.fn(async (height: number) => (height === 0 ? GENESIS_HASHES.regtest : hash)),
    };
    await verifyBlockProvider(api, { height: 42, block_hash: hash }, 'regtest');
    await expect(verifyBlockProvider(api, { height: 42, block_hash: hash }, 'mainnet')).rejects.toThrow(
      'network mismatch',
    );
    await expect(verifyBlockProvider(api, { height: 42, block_hash: 'cd'.repeat(32) }, 'regtest')).rejects.toThrow(
      'chain mismatch',
    );
    expect(new Set(Object.values(GENESIS_HASHES)).size).toBe(5);
  });
  it('rejects quoted, invalid hashes and negative heights in the current Esplora reader', async () => {
    const api = new EsploraClient({ name: 'provider', url: 'https://example.invalid' }, hostFetch);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`"${hash}"`)));
    await expect(api.getBlockHashByHeight(42)).rejects.toThrow('invalid block hash');
    await expect(api.getBlockHashByHeight(-1)).rejects.toThrow('invalid block height');
  });
});

it('checks fee and broadcast providers before exposing a transaction payload', async () => {
  const { broadcastTransactionWithFallback, fetchFeeEstimatesWithFallback } = await import('./blockProviderApi');
  const requests: { host: string; path: string; method: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      requests.push({ host: parsed.hostname, path: parsed.pathname, method: init?.method ?? 'GET' });
      if (parsed.pathname === '/block-height/0')
        return new Response(parsed.hostname === 'bad' ? GENESIS_HASHES.mainnet : GENESIS_HASHES.regtest);
      if (parsed.pathname === '/block-height/42') return new Response(hash);
      if (parsed.pathname === '/fee-estimates') return new Response(JSON.stringify({ '6': 2 }));
      if (parsed.pathname === '/tx') return new Response(payment().getId());
      throw new Error('unexpected request');
    }),
  );
  const providers = [
    { name: 'wrong network', url: 'https://bad' },
    { name: 'matching chain', url: 'https://good' },
  ];
  const chain = { network: 'regtest' as const, anchor: { height: 42, block_hash: hash } };
  expect((await fetchFeeEstimatesWithFallback(providers, chain)).providerName).toBe('matching chain');
  expect((await broadcastTransactionWithFallback(providers, payment().toHex(), chain)).providerName).toBe(
    'matching chain',
  );
  expect(requests.filter((request) => request.path === '/tx')).toEqual([{ host: 'good', path: '/tx', method: 'POST' }]);
  expect(requests.some((request) => request.host === 'bad' && request.path === '/fee-estimates')).toBe(false);
});

it('keeps the frozen snapshot and filters when a page falls back to a provider with a newer tip', async () => {
  const { createSyncSession, runSyncSession } = await import('sp-light-client/client');
  const h = (n: number) => n.toString(16).padStart(64, '0');
  const primary = candidate();
  const secondary = candidate({ tip: { height: 50, block_hash: h(50) } });
  const archive = (await verifyLightProvider(primary, 'regtest')).archive;
  const failed = vi
    .spyOn(primary, 'getBlockRange')
    .mockRejectedValue(new Error('409 archive was reset during the response; retry'));
  const fallback = vi.spyOn(secondary, 'getBlockRange').mockImplementation(async (request) => ({
    start: request.start,
    end: request.start,
    count: 1,
    complete: request.start === 44,
    next_start: request.start === 44 ? null : request.start + 1,
    tip_height: 44,
    tip_hash: h(44),
    blocks: [
      {
        ...lightFor(makeBlock([coinbase(), payment()]), request.start, 0),
        previous_block_hash: h(request.start - 1),
        block_hash: h(request.start),
      },
    ],
  }));
  const session = createSyncSession(42, 44, { fullOutputKeys: true, cutthrough: true }, h(41));
  const applied = vi.fn();
  const signal = new AbortController().signal;
  await runSyncSession(
    session,
    signal,
    async (request) =>
      (
        await selectVerifiedProvider(
          [
            { provider: 'primary', name: 'primary', api: primary },
            { provider: 'secondary', name: 'secondary', api: secondary },
          ],
          'regtest',
          archive,
          {},
          signal,
          (api) => api.getBlockRange(request, signal),
        )
      ).result,
    applied,
  );
  expect(applied).toHaveBeenCalledTimes(3);
  expect(failed).toHaveBeenCalledTimes(3);
  for (const [request] of fallback.mock.calls)
    expect(request).toEqual({
      start: request.start,
      fullOutputKeys: true,
      cutthroughStart: 42,
    });
});

it('rejects a broadcast acknowledgement for a different transaction', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(hash)),
  );
  await expect(
    new EsploraClient({ name: 'wrong ID', url: 'https://wrong.example' }, hostFetch).broadcastTransaction(
      payment().toHex(),
    ),
  ).rejects.toThrow('identity');
  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
});
