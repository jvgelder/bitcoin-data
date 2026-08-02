import { blockSpentTids } from 'sp-light-client-core/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createLightSyncClient } from './createLightSyncClient';

const plainFrame = readFileSync(new URL('../../../tests/fixtures/range.bin', import.meta.url));
const block = readFileSync(new URL('../../../tests/fixtures/light-block.capnp', import.meta.url));
const TIP_HEIGHT = 43;
const frame = new Uint8Array(plainFrame);
const currentHeaders = {
  'x-bitcoindata-range-start': '42',
  'x-bitcoindata-range-end': '42',
  'x-bitcoindata-next-start': '43',
  'x-bitcoindata-tip-height': String(TIP_HEIGHT),
  'x-bitcoindata-tip-hash': 'ab'.repeat(32),
};
afterEach(() => vi.unstubAllGlobals());

describe('active binary API', () => {
  it('fetches binary ranges with the current query names and authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(frame, { headers: currentHeaders }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createLightSyncClient('http://localhost', { apiKey: 'test', apiKeyPlacement: 'bearer' });
    const range = await api.getBlockRange({
      start: 42,
      fullOutputKeys: false,
      cutthrough: true,
      cutthroughStart: 40,
    });
    expect(range.blocks[0].height).toBe(42);
    expect(range.next_start).toBe(43);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.has('filter_reuse')).toBe(false);
    expect(url.searchParams.has('cutthrough')).toBe(false);
    expect(range.tip_height).toBe(TIP_HEIGHT);
    // The server sizes the page; the request names only its first height.
    for (const removed of ['count', 'max_bytes', 'snapshot_height', 'snapshot_hash'])
      expect(url.searchParams.has(removed)).toBe(false);
    expect(url.searchParams.get('start')).toBe('42');
    expect(url.searchParams.has('cutthrough_tip')).toBe(false);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Accept: 'application/octet-stream',
      Authorization: 'Bearer test',
    });
  });
  it('reports the actual response bytes and separate decode and body wait timings', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frame, { headers: currentHeaders })));
    const timings = vi.fn();
    const api = createLightSyncClient('http://localhost');
    await api.getBlockRange({ start: 42 }, undefined, timings);
    expect(timings).toHaveBeenCalledOnce();
    expect(timings).toHaveBeenCalledWith({
      bytes: frame.byteLength,
      headersMs: expect.any(Number),
      readWaitMs: expect.any(Number),
      decodeMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
  });
  it('fetches a single packed light block and checks the requested height', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(new Response(block))),
    );
    const api = createLightSyncClient('http://localhost');
    expect(Array.from(blockSpentTids(await api.getBlock(42, {})))).toEqual([0, 99, 102]);
    await expect(api.getBlock(43, {})).rejects.toThrow('height mismatch');
  });
  it('rejects inconsistent response metadata and pagination', async () => {
    const api = createLightSyncClient('http://localhost');
    const invalidHeaders: Record<string, string>[] = [
      { 'x-bitcoindata-range-end': '43' },
      { 'x-bitcoindata-next-start': '44' },
      { 'x-bitcoindata-range-end': 'NaN' },
      // Tip below the page, tip reached without completion, and an invalid tip hash.
      { 'x-bitcoindata-tip-height': '41' },
      { 'x-bitcoindata-tip-height': '42' },
      { 'x-bitcoindata-tip-hash': 'AB'.repeat(32) },
    ];
    for (const headers of invalidHeaders) {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(frame, { headers: { ...currentHeaders, ...headers } })),
      );
      await expect(api.getBlockRange({ start: 42 })).rejects.toThrow();
    }
  });
  it('requires all current pagination headers', async () => {
    const api = createLightSyncClient('http://localhost');
    for (const name of Object.keys(currentHeaders)) {
      const headers = new Headers(currentHeaders);
      headers.delete(name);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frame, { headers })));
      await expect(api.getBlockRange({ start: 42 })).rejects.toThrow();
    }
  });
  it('rejects incorrect payload heights and invalid request bounds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frame, { headers: currentHeaders })));
    const api = createLightSyncClient('http://localhost');
    await expect(api.getBlockRange({ start: 41 })).rejects.toThrow('height mismatch');
    await expect(api.getBlockRange({ start: -1 })).rejects.toThrow('invalid range request');
  });
  it('keeps decoded records staged until EOF and rejects a late body failure', async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
          controller.enqueue(new Uint8Array(frame));
        },
      }),
      { headers: currentHeaders },
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    let published = false;
    const pending = createLightSyncClient('http://localhost')
      .getBlockRange({ start: 42 })
      .then((value) => {
        published = true;
        return value;
      });
    const checked = expect(pending).rejects.toThrow('late stream failure');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(published).toBe(false);
    body.error(new Error('late stream failure'));
    await checked;
    expect(published).toBe(false);
    expect(response.body!.locked).toBe(false);
  });

  it('cancels the body before decoding when required headers are malformed', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
      headers: { ...currentHeaders, 'x-bitcoindata-range-end': 'bad' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(createLightSyncClient('http://localhost').getBlockRange({ start: 42 })).rejects.toThrow('header');
    expect(cancel).toHaveBeenCalledOnce();
  });
});
