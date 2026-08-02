import { afterEach, expect, it, vi } from 'vitest';
import { bytesToHex } from '@bitcoindata/common';
import { parseHeader, verifyHeaderProof } from 'bitcoin-headers';
import { makeBlock, coinbase, lightFor } from '../../packages/sp-light-client-core/tests/support/block';
import { sequence } from '../../packages/bitcoin-headers/tests/support/headers';
import { initialLightClientState } from '../wallet/lightClientState';
import { DEFAULT_HEADER_CHECK_INTERVAL } from '../settings/headerSettings';
import { sampleHeaders, verifySampledHeaders } from './sampledHeaders';

const providers = [{ name: 'Independent', url: 'https://headers.example' }];
const signal = () => new AbortController().signal;
const pickLast = (bound: number) => bound - 1;
const state = {
  ...initialLightClientState,
  network: 'regtest' as const,
  appSettings: { ...initialLightClientState.appSettings, headerCheckInterval: 1 },
};
function fixture(raw: Uint8Array) {
  const header = parseHeader(raw);
  return {
    ...lightFor(makeBlock([coinbase()])),
    height: 1,
    block_hash: header.hash,
    previous_block_hash: header.previousHash,
  };
}
function mockProvider(raw: Uint8Array, hash = parseHeader(raw).hash) {
  const fetcher = vi.fn(async (input: string) => {
    const path = new URL(input).pathname;
    if (path === '/block-height/1') return new Response(hash);
    if (path === `/block/${hash}/header`) return new Response(bytesToHex(raw));
    throw new Error('unexpected provider request');
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());

it('uses committed scan counts across pages and samples each crossed interval separately', () => {
  expect(DEFAULT_HEADER_CHECK_INTERVAL).toBe(100_000);
  expect(sampleHeaders([1, 2, 3], 99_996, 100_000, pickLast)).toEqual([]);
  expect(sampleHeaders([4, 5, 6], 99_999, 100_000, pickLast)).toEqual([4]);
  expect(sampleHeaders([1, 2, 3, 4, 5, 6, 7], 1, 3, pickLast)).toEqual([2, 5]);
  expect(sampleHeaders([1, 2], 0, 1, pickLast)).toEqual([1, 2]);
  expect(() => sampleHeaders([1], 0, 0, pickLast)).toThrow('invalid header check interval');
});

it('makes no header requests before crossing the default interval', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await verifySampledHeaders(
    { ...state, appSettings: { ...state.appSettings, headerCheckInterval: undefined } },
    [fixture(sequence(2)[1])],
    providers,
    [],
    [],
    signal(),
  );
  expect(fetcher).not.toHaveBeenCalled();
});

it('checks only the chosen independent height and raw header', async () => {
  const raw = sequence(2)[1];
  const fetcher = mockProvider(raw);
  const warnings: string[] = [];
  await verifySampledHeaders(
    state,
    [fixture(raw)],
    [...providers, { name: 'Light', url: 'https://light.example' }],
    ['https://light.example'],
    warnings,
    signal(),
  );
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://headers.example/block-height/1',
    `https://headers.example/block/${parseHeader(raw).hash}/header`,
  ]);
  expect(warnings).toEqual([]);
});

it('warns without blocking on disagreement or unavailable samples', async () => {
  const raw = sequence(2)[1];
  const warnings: string[] = [];
  const fetcher = mockProvider(raw, 'aa'.repeat(32));
  const disagreement = await verifySampledHeaders(state, [fixture(raw)], providers, [], warnings, signal());
  expect(disagreement).toContain('No responding independent provider agreed');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(warnings[0]).toContain('differs');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  expect(await verifySampledHeaders(state, [fixture(raw)], providers, [], warnings, signal())).toBeUndefined();
  expect(warnings.at(-1)).toContain('unavailable');
});

it('does not retain an all-provider disagreement when another provider agrees', async () => {
  const raw = sequence(2)[1];
  const hash = parseHeader(raw).hash;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      const url = new URL(input);
      if (url.pathname === '/block-height/1') {
        return Promise.resolve(new Response(url.hostname === 'other.example' ? 'aa'.repeat(32) : hash));
      }
      if (url.pathname === `/block/${hash}/header`) return Promise.resolve(new Response(bytesToHex(raw)));
      throw new Error('unexpected provider request');
    }),
  );
  expect(
    await verifySampledHeaders(
      state,
      [fixture(raw)],
      [...providers, { name: 'Other', url: 'https://other.example' }],
      [],
      [],
      signal(),
    ),
  ).toBeUndefined();
});

it('rejects a matching header with bad PoW or a contradictory parent', async () => {
  const raw = sequence(2)[1];
  mockProvider(raw);
  await expect(
    verifySampledHeaders(
      state,
      [{ ...fixture(raw), previous_block_hash: 'aa'.repeat(32) }],
      providers,
      [],
      [],
      signal(),
    ),
  ).rejects.toThrow('No valid proof');
  const view = new DataView(raw.buffer);
  view.setUint32(72, 0x2100ffff, true);
  mockProvider(raw);
  expect(() => verifyHeaderProof('regtest', raw, parseHeader(raw).hash)).toThrow('invalid compact target');
  await expect(verifySampledHeaders(state, [fixture(raw)], providers, [], [], signal())).rejects.toThrow(
    'No valid proof',
  );
});
