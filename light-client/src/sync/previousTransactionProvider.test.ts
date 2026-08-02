import { afterEach, expect, it, vi } from 'vitest';
import { BlockRequestGate } from '../providers/blockRetrievalPolicy';
import { fetchVerifiedPreviousTransactionWithFallback } from '../providers/blockProviderApi';
import { payment } from '../../packages/sp-light-client-core/tests/support/block';

afterEach(() => vi.unstubAllGlobals());

it('uses screened independent providers for previous transaction bytes', async () => {
  const tx = payment();
  const policy = { gate: new BlockRequestGate(0), excludedOrigins: ['https://light.example'] };
  const providers = [
    { name: 'light', url: 'https://light.example' },
    { name: 'independent', url: 'https://raw.example' },
  ];
  const fetch = vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array(tx.toBuffer())),
  );
  vi.stubGlobal('fetch', fetch);
  expect(await fetchVerifiedPreviousTransactionWithFallback(providers, tx.getId(), undefined, policy)).toEqual(
    tx.toBuffer(),
  );
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0];
  expect(url instanceof Request ? url.url : url.toString()).toContain('https://raw.example/tx/');
  expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
});

it('stops previous-transaction provider fallback on accounting failure and releases the gate', async () => {
  const policy = { gate: new BlockRequestGate(0) };
  const providers = [0, 1, 2].map((i) => ({ name: String(i), url: `https://s${i}.example` }));
  const fetch = vi.fn(async () => new Response(new Uint8Array([1])));
  vi.stubGlobal('fetch', fetch);
  await expect(
    fetchVerifiedPreviousTransactionWithFallback(providers, payment().getId(), undefined, policy, () => {
      throw new Error('budget');
    }),
  ).rejects.toThrow('budget');
  expect(fetch).toHaveBeenCalledOnce();
  (await policy.gate.enter())();
});
