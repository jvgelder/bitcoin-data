import { GENESIS_HASHES } from 'bitcoin-headers';
import { afterEach, expect, it, vi } from 'vitest';
import { BlockRequestGate } from './blockRetrievalPolicy';
import { fetchVerifiedRawBlockWithFallback } from './blockProviderApi';
import { coinbase, lightFor, makeBlock, payment, spend } from '../../packages/sp-light-client-core/tests/support/block';

function minedBlock(txs: Parameters<typeof makeBlock>[0]) {
  const block = makeBlock(txs);
  while (!block.checkProofOfWork()) block.nonce++;
  return block;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('does not accept a commitment-correct body with a duplicate spending outpoint', async () => {
  const parent = payment();
  const a = spend(parent);
  const b = spend(parent);
  b.locktime = 1;
  const block = minedBlock([coinbase(), parent, a, b]);
  const light = lightFor(block);
  const fetchMock = vi.fn(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/block-height/0') return new Response(GENESIS_HASHES.regtest);
    if (path === `/block-height/${light.height}`) return new Response(light.block_hash);
    return new Response(Uint8Array.from(block.toBuffer()).buffer);
  });
  vi.stubGlobal('fetch', fetchMock);
  await expect(
    fetchVerifiedRawBlockWithFallback([{ name: 'bad', url: 'http://bad' }], light, 'regtest'),
  ).rejects.toThrow('duplicate spending outpoint');
});

it('rejects a substituted body and retries the exact hash with the next provider', async () => {
  const block = minedBlock([coinbase(), payment()]);
  const light = lightFor(block);
  const wrong = block.toBuffer();
  wrong[76] ^= 1;
  const fetchMock = vi.fn().mockImplementation(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/block-height/0') return new Response(GENESIS_HASHES.regtest);
    if (parsed.pathname === `/block-height/${light.height}`) return new Response(light.block_hash);
    return new Response(Uint8Array.from(parsed.hostname === 'bad' ? wrong : block.toBuffer()).buffer);
  });
  vi.stubGlobal('fetch', fetchMock);
  const providers = [
    { name: 'bad', url: 'http://bad' },
    { name: 'good', url: 'http://good', apiKey: 'test', apiKeyPlacement: 'header' as const },
  ];
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
    (array as Uint32Array).fill(1);
    return array;
  });
  const result = await fetchVerifiedRawBlockWithFallback(providers, light, 'regtest');
  expect(result.block.getId()).toBe(light.block_hash);
  expect(result.raw).toEqual(block.toBuffer());
  expect(result.txids).toEqual(block.transactions!.map((tx) => tx.getId()));
  expect(fetchMock.mock.calls.map((call) => new URL(call[0]).pathname)).toEqual([
    '/block-height/0',
    `/block/${light.block_hash}/raw`,
    '/block-height/0',
    `/block/${light.block_hash}/raw`,
  ]);
  expect(fetchMock.mock.calls[3][1].headers['x-api-key']).toBe('test');
});

it('reports failed verification and preserves cancellation', async () => {
  const block = minedBlock([coinbase(), payment()]);
  const light = lightFor(block);
  const provider = [{ name: 'bad', url: 'http://bad' }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]))));
  await expect(fetchVerifiedRawBlockWithFallback(provider, light, 'regtest')).rejects.toThrow('failed verification');
  const cancelled = new DOMException('cancelled', 'AbortError');
  const mock = vi.fn().mockRejectedValue(cancelled);
  vi.stubGlobal('fetch', mock);
  await expect(fetchVerifiedRawBlockWithFallback([...provider, ...provider], light, 'regtest')).rejects.toBe(cancelled);
  expect(mock).toHaveBeenCalledTimes(1);
});

it('excludes light origins, caps source attempts and constrains HTTP identity/redirects', async () => {
  const block = minedBlock([coinbase(), payment()]),
    light = lightFor(block);
  const providers = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, url: `https://s${i}.example` }));
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    (array as Uint32Array).fill(0);
    return array;
  });
  const mock = vi.fn(async () => new Response(GENESIS_HASHES.mainnet));
  vi.stubGlobal('fetch', mock);
  await expect(
    fetchVerifiedRawBlockWithFallback(providers, light, 'regtest', undefined, {
      excludedOrigins: [providers[0].url],
      gate: new BlockRequestGate(0),
    }),
  ).rejects.toThrow('network mismatch');
  expect(mock).toHaveBeenCalledTimes(3);
  for (const [url, init] of mock.mock.calls as unknown as [string, RequestInit][]) {
    expect(new URL(url).origin).not.toBe(providers[0].url);
    expect(new URL(url).pathname).toBe('/block-height/0');
    expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
  }
});

it('checks genesis once per provider in a sync policy and checks again for a new policy', async () => {
  const block = minedBlock([coinbase(), payment()]);
  const light = lightFor(block);
  const providers = [{ name: 'node', url: 'https://node.example' }];
  const mock = vi.fn(async (url: string) =>
    new URL(url).pathname === '/block-height/0'
      ? new Response(GENESIS_HASHES.regtest)
      : new Response(Uint8Array.from(block.toBuffer()).buffer),
  );
  vi.stubGlobal('fetch', mock);
  const policy = { gate: new BlockRequestGate(0) };
  await fetchVerifiedRawBlockWithFallback(providers, light, 'regtest', undefined, policy);
  await fetchVerifiedRawBlockWithFallback(providers, light, 'regtest', undefined, policy);
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/block-height/0'))).toHaveLength(1);
  await fetchVerifiedRawBlockWithFallback(providers, light, 'regtest', undefined, { gate: new BlockRequestGate(0) });
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/block-height/0'))).toHaveLength(2);
});

it('rejects a matching full body whose header does not satisfy its target', async () => {
  const block = minedBlock([coinbase(), payment()]);
  while (block.checkProofOfWork()) block.nonce++;
  const light = lightFor(block);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('/block-height/0')
        ? new Response(GENESIS_HASHES.regtest)
        : new Response(Uint8Array.from(block.toBuffer()).buffer),
    ),
  );
  await expect(
    fetchVerifiedRawBlockWithFallback([{ name: 'node', url: 'https://node.example' }], light, 'regtest', undefined, {
      gate: new BlockRequestGate(0),
    }),
  ).rejects.toThrow('proof of work');
});
