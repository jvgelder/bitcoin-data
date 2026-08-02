import { describe, expect, it, vi } from 'vitest';
import { fetchTrustedHeaderChain, bootstrapRollingHeaderChain } from 'sp-light-client/headers';
import { parseHeader } from 'bitcoin-headers';
import { TEST_HEADER_POLICY, sequence } from '../../../bitcoin-headers/tests/support/headers';

const signal = new AbortController().signal;
function provider(raws: Uint8Array[]) {
  return {
    getBlockHashByHeight: vi.fn(async (height: number) => parseHeader(raws[height]).hash),
    getHeadersEndingAt: vi.fn(async (height: number) =>
      raws.slice(Math.max(0, height - 9), height + 1).map((raw, i) => ({
        height: Math.max(0, height - 9) + i,
        hash: parseHeader(raw).hash,
        raw,
      })),
    ),
  };
}

describe('rolling wallet header checkpoints', () => {
  it('authenticates the same non-genesis checkpoint context in both verifiers', async () => {
    const raws = sequence(166);
    const anchor = parseHeader(raws[144]);
    const checkpoint = {
      height: 144,
      hash: anchor.hash,
      bits: anchor.bits,
      periodStartTime: anchor.time,
      work: 290n.toString(16),
    };
    const corrupted = [...raws];
    corrupted[140] = raws[139];
    const sources = [provider(corrupted), provider(raws)];
    const full = await fetchTrustedHeaderChain('regtest', TEST_HEADER_POLICY, checkpoint, sources, signal);
    const rolling = await bootstrapRollingHeaderChain('regtest', TEST_HEADER_POLICY, checkpoint, sources, signal);
    for (const raw of raws.slice(145)) {
      full.append(raw);
      rolling.append(raw);
    }
    expect(sources[1].getHeadersEndingAt).toHaveBeenCalledTimes(4);
    expect(rolling.chainWork).toBe(full.chainWork);
    expect(rolling.hashAt(165)).toBe(full.hashAt(165));
    expect(rolling.snapshot().tail).toHaveLength(TEST_HEADER_POLICY.reorgDepth);
  });
});
