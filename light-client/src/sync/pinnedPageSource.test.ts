import { expect, it, vi } from 'vitest';
import { LightBlockClient, type ProviderContext } from 'sp-light-client/client';
import type { DecodedLightBlockRange } from 'sp-light-client/types';
import type { LightServerFallback } from '../wallet/operationContext';
import type { EndpointProvider } from '../wallet/types';
import { createPinnedPageFetcher } from './pinnedPageSource';

const tip = { height: 100, block_hash: 'aa'.repeat(32) };
const context: ProviderContext = {
  tip,
  health: { ok: true },
  manifest: { network: 'regtest', start_height: 1, tip },
  archive: { network: 'regtest', startHeight: 1, startBlockHash: 'bb'.repeat(32), firstTid: 0 },
};
const provider: EndpointProvider = {
  id: 'fallback',
  name: 'Fallback',
  kind: 'light-server',
  url: 'https://fallback.invalid',
  enabled: true,
  apiKeyPlacement: 'none',
};
const page = { end: 50, tip_height: 100, tip_hash: tip.block_hash } as DecodedLightBlockRange;
function makeApi() {
  const api = new LightBlockClient('https://example.invalid', { fetch: vi.fn() });
  return { api, get: vi.spyOn(api, 'getBlockRange').mockResolvedValue(page) };
}

it('reuses the verified API and only verifies a fallback after request failure', async () => {
  const first = makeApi(),
    second = makeApi();
  const source = { api: first.api };
  const verify = vi.fn();
  const fallback: LightServerFallback = async (work) => {
    verify();
    return work(second.api, provider, context);
  };
  const fetchPage = createPinnedPageFetcher(source, context, 100, new AbortController().signal, vi.fn(), fallback);
  await fetchPage({ start: 1 });
  await fetchPage({ start: 20 });
  expect(verify).not.toHaveBeenCalled();
  first.get.mockRejectedValueOnce(new Error('offline'));
  await fetchPage({ start: 30 });
  expect(verify).toHaveBeenCalledOnce();
  expect(source.api).toBe(second.api);
  await fetchPage({ start: 40 });
  expect(second.get).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledOnce();
});
