import { describe, expect, it, vi } from 'vitest';
import { HeaderChain, parseHeader } from 'bitcoin-headers';
import { syncHeaders, type HeaderSource } from 'sp-light-client/headers';
import { TEST_HEADER_POLICY, sequence } from '../../../bitcoin-headers/tests/support/headers';

function source(headers: Uint8Array[]): HeaderSource {
  return {
    getBlockHashByHeight: vi.fn(async (h: number) => parseHeader(headers[h]).hash),
    getHeadersEndingAt: vi.fn(async (end: number) =>
      headers.slice(Math.max(0, end - 9), end + 1).map((raw, i) => ({
        height: Math.max(0, end - 9) + i,
        hash: parseHeader(raw).hash,
        raw,
      })),
    ),
  };
}
describe('raw header source and sync gate', () => {
  it('downloads through snapshot, resumes from verified prefix and pins each source once', async () => {
    const headers = sequence(23),
      good = source(headers),
      chain = new HeaderChain('regtest', TEST_HEADER_POLICY),
      signal = new AbortController().signal;
    const tip = { height: 22, block_hash: parseHeader(headers[22]).hash };
    const progress = vi.fn();
    await syncHeaders(chain, tip, [good], signal, progress);
    expect(chain.height).toBe(22);
    expect(chain.chainWork).toBe(46n);
    expect(good.getBlockHashByHeight).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledTimes(3);
    await syncHeaders(chain, tip, [good], signal);
    expect(good.getHeadersEndingAt).toHaveBeenCalledTimes(3);
    await expect(
      syncHeaders(chain, { height: 20, block_hash: parseHeader(headers[20]).hash }, [good], signal),
    ).rejects.toThrow('behind');
  });
  it('falls back on malformed/wrong snapshot sources and refuses to trust failed batches', async () => {
    const headers = sequence(3),
      tip = { height: 2, block_hash: parseHeader(headers[2]).hash };
    const chain = new HeaderChain('regtest', TEST_HEADER_POLICY),
      good = source(headers);
    const bad = { ...source(headers), getBlockHashByHeight: vi.fn(async () => 'ff'.repeat(32)) };
    await syncHeaders(chain, tip, [bad, good], new AbortController().signal);
    expect(bad.getHeadersEndingAt).not.toHaveBeenCalled();
    const invalid = {
      ...good,
      getHeadersEndingAt: async () => [{ height: 0, hash: 'ff'.repeat(32), raw: headers[0] }],
    };
    await expect(
      syncHeaders(new HeaderChain('regtest', TEST_HEADER_POLICY), tip, [invalid], new AbortController().signal),
    ).rejects.toThrow('All header sources');
    await expect(
      syncHeaders(
        new HeaderChain('regtest', TEST_HEADER_POLICY),
        { ...tip, height: TEST_HEADER_POLICY.maxHeight + 1 },
        [good],
        new AbortController().signal,
      ),
    ).rejects.toThrow('storage');
  });
  it('cancels between batches and retries without replaying already verified headers', async () => {
    const headers = sequence(21),
      chain = new HeaderChain('regtest', TEST_HEADER_POLICY),
      good = source(headers),
      controller = new AbortController();
    const tip = { height: 20, block_hash: parseHeader(headers[20]).hash };
    await expect(
      syncHeaders(chain, tip, [good], controller.signal, () => controller.abort(new Error('stop'))),
    ).rejects.toThrow('stop');
    expect(chain.height).toBe(9);
    await syncHeaders(chain, tip, [good], new AbortController().signal);
    expect(chain.height).toBe(20);
  });
});
