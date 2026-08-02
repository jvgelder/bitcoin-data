import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRUSTED_CHECKPOINTS,
  fetchTrustedHeaderChain,
  prepareHeaderBranch,
  type HeaderSource,
} from 'sp-light-client/headers';
import { HeaderChain, parseHeader } from 'bitcoin-headers';
import { hexToBytes } from '@bitcoindata/common';
import {
  TEST_HEADER_POLICY,
  genesis,
  mine,
  sequence,
  regtestCheckpoint,
} from '../../../bitcoin-headers/tests/support/headers';

function source(raws: Uint8Array[]): HeaderSource {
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
const signal = () => new AbortController().signal;

describe('trusted checkpoint header verification', () => {
  it('pins real mainnet activation header metadata', () => {
    const raw = hexToBytes(
      '04002020ccbcc674693ef8751c939c0e6d4728dde62e24fc12370100000000000000000077ec1447375fc68029ab7a85fd6989c5d31351b619e8f709de682008103bda6a6f9b9061ea690c1702730f54',
    );
    const trusted = DEFAULT_TRUSTED_CHECKPOINTS.mainnet;
    const header = parseHeader(raw);
    expect(header.hash).toBe(trusted.hash);
    expect(header.bits).toBe(trusted.bits);
    expect(header.time).toBe(trusted.periodStartTime);
    expect(trusted.height % 2016).toBe(0);
  });
  it('accepts each built-in genesis checkpoint', () => {
    for (const network of ['testnet3', 'testnet4', 'signet', 'regtest'] as const) {
      const trusted = DEFAULT_TRUSTED_CHECKPOINTS[network];
      const chain = HeaderChain.fromCheckpoint(network, TEST_HEADER_POLICY, trusted, [genesis(network)]);
      expect(chain.height).toBe(0);
      expect(chain.chainWork).toBe(BigInt('0x' + trusted.work));
    }
  });
  it('authenticates the exact checkpoint context and binds its parent', async () => {
    const raws = sequence(146),
      trusted = regtestCheckpoint(raws, 144),
      provider = source(raws);
    const chain = await fetchTrustedHeaderChain('regtest', TEST_HEADER_POLICY, trusted, [provider], signal());
    expect(provider.getHeadersEndingAt).toHaveBeenCalledTimes(2);
    expect(chain.height).toBe(144);
    expect(() => chain.hashAt(143)).toThrow('not verified');
    const anchor = parseHeader(raws[144]);
    chain.assertBlockIdentities([{ height: 144, block_hash: anchor.hash, previous_block_hash: anchor.previousHash }]);
  });
  it('verifies a server-selected greater-work fork without downloading the shared prefix', async () => {
    const raws = sequence(160),
      trusted = regtestCheckpoint(raws, 144);
    const chain = HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(134, 145));
    raws.slice(145).forEach((raw) => chain.append(raw));
    const other = raws.slice(0, 157);
    other.push(mine(other[156], parseHeader(other[156]).time + 601));
    while (other.length < 162) other.push(mine(other.at(-1)!));
    const provider = source(other);
    const result = await prepareHeaderBranch(
      chain,
      'regtest',
      TEST_HEADER_POLICY,
      { height: 161, block_hash: parseHeader(other[161]).hash },
      [provider],
      signal(),
      undefined,
      trusted,
    );
    expect(result.ancestor).toBe(156);
    expect(result.reorg).toBe(true);
    expect(result.chain.chainWork).toBe(324n);
    expect(chain.height).toBe(159);
    expect(provider.getHeadersEndingAt).not.toHaveBeenCalledWith(144, expect.anything());
    await expect(
      prepareHeaderBranch(
        chain,
        'regtest',
        TEST_HEADER_POLICY,
        { height: 159, block_hash: parseHeader(other[159]).hash },
        [provider],
        signal(),
      ),
    ).rejects.toThrow('accumulated work');
  });
});
