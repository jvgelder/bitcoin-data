import { hostFetch } from './transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EsploraClient } from './esploraClient';
import { LIGHT_BLOCK_BYTES, LIGHT_RANGE_BYTES } from 'sp-light-client/resources';
import { createLightSyncClient } from './createLightSyncClient';

afterEach(() => vi.unstubAllGlobals());

describe('API resource caps', () => {
  it('rejects huge single-block, range and error bodies before decoding', async () => {
    const api = createLightSyncClient('https://example.test');
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(new ReadableStream(), { headers: { 'content-length': String(LIGHT_BLOCK_BYTES + 1) } }),
        ),
      ),
    );
    await expect(api.getBlock(42, {})).rejects.toThrow('byte limit');
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(new ReadableStream(), { headers: { 'content-length': String(LIGHT_RANGE_BYTES + 1) } }),
        ),
      ),
    );
    await expect(api.getBlockRangeBinary({ start: 42 })).rejects.toThrow('byte limit');
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response(new ReadableStream(), { status: 500, headers: { 'content-length': '20000' } })),
      ),
    );
    await expect(api.getTip()).rejects.toThrow('byte limit');
  });
  it('bounds raw block and metadata bodies before their parsers', async () => {
    const api = new EsploraClient({ name: 'provider', url: 'https://example.test' }, hostFetch);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(new ReadableStream(), { headers: { 'content-length': '4000001' } }))),
    );
    await expect(api.getRawBlockByHash('11'.repeat(32))).rejects.toThrow('byte limit');
    await expect(api.getTipHeight()).rejects.toThrow('byte limit');
  });
});
