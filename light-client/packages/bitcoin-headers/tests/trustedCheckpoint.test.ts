import { describe, expect, it } from 'vitest';
import { HeaderChain, commonAncestor, parseHeader } from 'bitcoin-headers';
import { TEST_HEADER_POLICY, mine, sequence, regtestCheckpoint } from './support/headers';

describe('trusted checkpoint header verification', () => {
  it('authenticates the exact checkpoint context and binds its parent', () => {
    const raws = sequence(146),
      trusted = regtestCheckpoint(raws, 144);
    const chain = HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(134, 145));
    expect(chain.height).toBe(144);
    expect(() => chain.hashAt(143)).toThrow('not verified');
    const anchor = parseHeader(raws[144]);
    chain.assertBlockIdentities([{ height: 144, block_hash: anchor.hash, previous_block_hash: anchor.previousHash }]);
    expect(() => HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(135, 145))).toThrow(
      'context',
    );
    expect(() =>
      HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, { ...trusted, bits: 0x207ffffe }, raws.slice(134, 145)),
    ).toThrow('checkpoint');
    const wrong = raws.slice(134, 145);
    wrong[0] = mine(raws[133], parseHeader(raws[134]).time + 1);
    expect(() => HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, wrong)).toThrow('linkage');
    chain.append(raws[145]);
    expect(chain.chainWork).toBe(292n);
  });
  it('rejects invalid contextual difficulty and median time immediately after the anchor', () => {
    const raws = sequence(145),
      trusted = regtestCheckpoint(raws, 144);
    const chain = HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(134));
    expect(() => chain.append(mine(raws[144], parseHeader(raws[144]).time + 600, 0x207ffffe))).toThrow('difficulty');
    expect(() => chain.append(mine(raws[144], parseHeader(raws[139]).time))).toThrow('median');
    expect(chain.height).toBe(144);
  });
  it('restores without network requests and rejects checkpoint substitution or corrupt raw headers', () => {
    const raws = sequence(150),
      trusted = regtestCheckpoint(raws, 144);
    const chain = HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(134, 145));
    raws.slice(145).forEach((raw) => chain.append(raw));
    const snapshot = chain.snapshot();
    const restored = HeaderChain.restore('regtest', TEST_HEADER_POLICY, trusted, JSON.parse(JSON.stringify(snapshot)));
    expect(restored.height).toBe(chain.height);
    expect(restored.chainWork).toBe(chain.chainWork);
    expect(restored.hashAt(149)).toBe(chain.hashAt(149));
    expect(() => HeaderChain.restore('regtest', TEST_HEADER_POLICY, { ...trusted, work: 'ffff' }, snapshot)).toThrow(
      'checkpoint',
    );
    expect(() =>
      HeaderChain.restore('regtest', TEST_HEADER_POLICY, trusted, { ...snapshot, suffix: ['00'.repeat(80)] }),
    ).toThrow();
  });
  it('forks locally across chunks and preserves the original branch', () => {
    const raws = sequence(4250),
      trusted = regtestCheckpoint(raws, 144);
    const chain = HeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, raws.slice(134, 145));
    raws.slice(145).forEach((raw) => chain.append(raw));
    const fork = chain.forkAt(4239);
    expect(fork.chainWork).toBe(8480n);
    fork.append(mine(raws[4239], parseHeader(raws[4239]).time + 601));
    expect(commonAncestor(chain, fork)).toBe(4239);
    expect(chain.hashAt(4240)).toBe(parseHeader(raws[4240]).hash);
    expect(HeaderChain.restore('regtest', TEST_HEADER_POLICY, trusted, chain.snapshot()).hashAt(4249)).toBe(
      chain.hashAt(4249),
    );
  });
});
