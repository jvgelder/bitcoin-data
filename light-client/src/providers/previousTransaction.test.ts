import { afterEach, expect, it, vi } from 'vitest';
import { fetchVerifiedPreviousTransactionWithFallback } from './blockProviderApi';
import { BlockRequestGate } from './blockRetrievalPolicy';
import { coinbase } from '../../packages/sp-light-client-core/tests/support/block';

const providers = [0, 1, 2, 3].map((i) => ({ name: `source${i}`, url: `https://s${i}.example` }));
const policy = () => ({ gate: new BlockRequestGate(0) });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it('fetches only the input txid, excludes the light origin and uses private fetch options', async () => {
  const tx = coinbase();
  const fetch = vi.fn(async () => new Response(new Uint8Array(tx.toBuffer())));
  vi.stubGlobal('fetch', fetch);
  const raw = await fetchVerifiedPreviousTransactionWithFallback(providers.slice(0, 2), tx.getId(), undefined, {
    ...policy(),
    excludedOrigins: [providers[0].url + '/light'],
  });
  expect(raw).toEqual(tx.toBuffer());
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]).toMatchObject([
    `${providers[1].url}/tx/${tx.getId()}/raw`,
    { redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' },
  ]);
});
it('rejects an incorrect previous txid before falling back to a verified source', async () => {
  const tx = coinbase(),
    wrong = coinbase(99);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(new Uint8Array(wrong.toBuffer())))
    .mockResolvedValueOnce(new Response(new Uint8Array(tx.toBuffer())));
  vi.stubGlobal('fetch', fetch);
  expect(
    await fetchVerifiedPreviousTransactionWithFallback(providers.slice(0, 2), tx.getId(), undefined, policy()),
  ).toEqual(tx.toBuffer());
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('caps bad source attempts at three, releases the gate and rejects invalid IDs before traffic', async () => {
  const fetch = vi.fn(async () => new Response(new Uint8Array([1])));
  vi.stubGlobal('fetch', fetch);
  const p = policy();
  await expect(
    fetchVerifiedPreviousTransactionWithFallback(providers, coinbase().getId(), undefined, p),
  ).rejects.toThrow('failed verification');
  expect(fetch).toHaveBeenCalledTimes(3);
  (await p.gate.enter())();
  await expect(fetchVerifiedPreviousTransactionWithFallback(providers, 'bad', undefined, p)).rejects.toThrow('invalid');
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('does not fall back to a light-server origin or continue after cancellation', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    fetchVerifiedPreviousTransactionWithFallback([providers[0]], coinbase().getId(), undefined, {
      ...policy(),
      excludedOrigins: [providers[0].url],
    }),
  ).rejects.toThrow('no independent');
  const c = new AbortController();
  c.abort(new Error('stop'));
  await expect(
    fetchVerifiedPreviousTransactionWithFallback(providers, coinbase().getId(), c.signal, policy()),
  ).rejects.toThrow('stop');
  expect(fetch).not.toHaveBeenCalled();
});
it('charges completed bad-ID bodies and stops immediately on page budget failure', async () => {
  const wrong = coinbase(99),
    fetch = vi.fn(async () => new Response(new Uint8Array(wrong.toBuffer())));
  vi.stubGlobal('fetch', fetch);
  const account = vi.fn(() => {
      throw new Error('page work exhausted');
    }),
    p = policy();
  await expect(
    fetchVerifiedPreviousTransactionWithFallback(providers, coinbase().getId(), undefined, p, account),
  ).rejects.toThrow('page work exhausted');
  expect(account).toHaveBeenCalledExactlyOnceWith(wrong.toBuffer().length);
  expect(fetch).toHaveBeenCalledOnce();
  (await p.gate.enter())();
});
