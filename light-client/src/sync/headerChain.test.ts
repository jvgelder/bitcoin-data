import { hostFetch } from '../providers/transport';
import { describe, expect, it, vi } from 'vitest';
import { GENESIS_HASHES, parseHeader } from 'bitcoin-headers';
import { EsploraClient } from '../providers/esploraClient';
import { sequence } from '../../packages/bitcoin-headers/tests/support/headers';

import { parseEsploraHeaders } from '../providers/esploraHeaders';
import { bytesToHex } from '@bitcoindata/common';

function esploraHeaderRows(headers: Uint8Array[], end: number): unknown[] {
  return headers
    .slice(Math.max(0, end - 9), end + 1)
    .map((raw, i) => {
      const h = parseHeader(raw),
        v = new DataView(raw.buffer);
      return {
        id: h.hash,
        height: Math.max(0, end - 9) + i,
        version: h.version,
        timestamp: h.time,
        bits: h.bits,
        nonce: v.getUint32(76, true),
        previousblockhash: h.previousHash,
        merkle_root: bytesToHex(raw.slice(36, 68).reverse()),
        difficulty: -999,
        mediantime: -999,
      };
    })
    .reverse();
}

describe('HTTP header provider', () => {
  it('strictly reconstructs headers without trusting difficulty or mediantime', () => {
    const headers = sequence(12),
      parsed = parseEsploraHeaders(esploraHeaderRows(headers, 11), 11);
    expect(parsed.map((r) => r.height)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(parsed.at(-1)!.raw).toEqual(headers[11]);
    expect(parseEsploraHeaders(esploraHeaderRows(headers, 0), 0)[0].raw).toEqual(headers[0]);
    expect(() => parseEsploraHeaders(esploraHeaderRows(headers, 11).slice(1), 11)).toThrow('count');
    for (const [key, value] of [
      ['id', 'ff'.repeat(32)],
      ['height', 99],
      ['nonce', -1],
      ['version', 0x80000000],
      ['merkle_root', 'AA'.repeat(32)],
    ]) {
      const bad = esploraHeaderRows(headers, 11) as Record<string, unknown>[];
      bad[0][key as string] = value;
      expect(() => parseEsploraHeaders(bad, 11)).toThrow();
    }
  });
  it('downloads exact raw block hashes without following redirects', async () => {
    const hash = GENESIS_HASHES.regtest;
    const transport = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    const api = new EsploraClient({ name: 'test', url: 'https://example.com' }, transport);
    expect(await api.getRawBlockByHash(hash)).toEqual(new Uint8Array([1, 2, 3]));
    expect(transport).toHaveBeenCalledWith(
      `https://example.com/block/${hash}/raw`,
      expect.objectContaining({ redirect: 'error' }),
    );
  });
  it('uses the byte-capped header endpoint and rejects malformed HTTP responses', async () => {
    const headers = sequence(1),
      original = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(esploraHeaderRows(headers, 0))));
      const api = new EsploraClient({ name: 'test', url: 'https://example.com' }, hostFetch);
      expect((await api.getHeadersEndingAt(0))[0].hash).toBe(GENESIS_HASHES.regtest);
      expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com/blocks/0', expect.anything());
      globalThis.fetch = vi.fn(async () => new Response('[]', { headers: { 'content-length': '262145' } }));
      await expect(api.getHeadersEndingAt(0)).rejects.toThrow('limit');
    } finally {
      globalThis.fetch = original;
    }
  });
});
