import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LightBlockClient } from 'sp-light-client/client';
import { claimedSpent, validateSpentnessBits } from 'sp-light-client/codec';
import { SPENTNESS_PAGE_BYTES } from 'sp-light-client/resources';

interface Case {
  start: number;
  count: number;
  remaining: number;
  hex: string;
}
const oracle = JSON.parse(
  readFileSync(new URL('../../../../../tests/fixtures/spentness/expectations.json', import.meta.url), 'utf8'),
) as {
  key_spends: number[];
  script_spends: number[];
  cases: Case[];
};
const tipHash = 'ab'.repeat(32);
function response(c: Case, overrides: Record<string, string> = {}) {
  const body = Uint8Array.from(Buffer.from(c.hex, 'hex'));
  return new Response(body, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-bitcoindata-bit-count': String(c.count),
      'x-bitcoindata-bits-remaining': String(c.remaining),
      'x-bitcoindata-tip-height': '42',
      'x-bitcoindata-tip-hash': tipHash,
      ...overrides,
    },
  });
}

describe('canonical spentness pages', () => {
  it.each(oracle.cases)('decodes tIDs from $start with $count valid bits', async (c) => {
    const fetch = vi.fn(async (_input: RequestInfo | URL) => response(c));
    const client = new LightBlockClient('https://example.invalid', { fetch });
    const page = await client.getSpentnessPage(c.start);
    expect(page).toMatchObject({
      start: c.start,
      bitCount: c.count,
      bitsRemaining: c.remaining,
      tipHeight: 42,
      tipHash,
    });
    const spent = new Set([...oracle.key_spends, ...oracle.script_spends]);
    for (let tid = c.start; tid < c.start + c.count; tid++) expect(claimedSpent(page, tid)).toBe(spent.has(tid));
    expect(claimedSpent(page, c.start - 1)).toBeUndefined();
    expect(claimedSpent(page, c.start + c.count)).toBeUndefined();
    expect(fetch.mock.calls[0]?.[0]).toBe(`https://example.invalid/outputs/spentness?start=${c.start}`);
  });

  it('iterates pages without changing the snapshot or exclusive boundary', async () => {
    const cases = oracle.cases.slice(0, 4);
    const fetch = vi.fn(async () => response(cases.shift()!));
    const client = new LightBlockClient('https://example.invalid', { fetch });
    const starts = [];
    for await (const page of client.spentnessPages(0)) starts.push(page.start);
    expect(starts).toEqual([0, 8, 64, 128]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each<Record<string, string>>([
    { 'x-bitcoindata-tip-hash': 'cd'.repeat(32) },
    { 'x-bitcoindata-tip-height': '43' },
    { 'x-bitcoindata-bits-remaining': '76' },
  ])('rejects pagination snapshot changes: %j', async (override) => {
    const client = new LightBlockClient('https://example.invalid', {
      fetch: vi
        .fn()
        .mockResolvedValueOnce(response(oracle.cases[0]))
        .mockResolvedValueOnce(response(oracle.cases[1], override)),
    });
    const pages = client.spentnessPages(0);
    await expect(pages.next()).resolves.toMatchObject({ done: false });
    await expect(pages.next()).rejects.toThrow('snapshot changed');
  });

  it.each<Record<string, string>>([
    { 'x-bitcoindata-bit-count': '-1' },
    { 'x-bitcoindata-bit-count': String(SPENTNESS_PAGE_BYTES * 8 + 1) },
    { 'x-bitcoindata-bit-count': '0' },
    { 'x-bitcoindata-bit-count': '7' },
    { 'x-bitcoindata-bits-remaining': '4294967295' },
    { 'x-bitcoindata-tip-hash': 'bad' },
    { 'content-length': '2' },
    { 'content-type': 'text/html' },
  ])('rejects invalid metadata: %j', async (override) => {
    const client = new LightBlockClient('https://example.invalid', {
      fetch: async () => response(oracle.cases[0], override),
    });
    await expect(client.getSpentnessPage(0)).rejects.toThrow();
  });

  it('rejects truncated or overlong bytes and nonzero final padding', () => {
    expect(() => validateSpentnessBits(new Uint8Array(), 1)).toThrow('length');
    expect(() => validateSpentnessBits(Uint8Array.of(0, 0), 1)).toThrow('length');
    expect(() => validateSpentnessBits(Uint8Array.of(0x81), 1)).toThrow('padding');
    expect(() => validateSpentnessBits(Uint8Array.of(0x80), 1)).not.toThrow();
  });
});
