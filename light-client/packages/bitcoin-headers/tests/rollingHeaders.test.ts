import { describe, expect, it } from 'vitest';
import { RollingHeaderChain, parseHeader } from 'bitcoin-headers';
import { TEST_HEADER_POLICY, genesis, mine, sequence, regtestCheckpoint } from './support/headers';

const trusted = regtestCheckpoint([genesis('regtest')]);

describe('rolling header checkpoints', () => {
  it('discards all but ten raw headers and restores across a difficulty boundary', () => {
    const raws = sequence(166);
    const chain = RollingHeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, [raws[0]]);
    for (const raw of raws.slice(1, 165)) chain.append(raw);
    const snapshot = chain.snapshot();
    expect(snapshot.tail).toHaveLength(TEST_HEADER_POLICY.reorgDepth);
    expect(snapshot.tail.join('')).toHaveLength(1600);
    expect(snapshot.base.height).toBe(154);
    expect(snapshot.base.periodStartTime).toBe(parseHeader(raws[144]).time);
    expect(snapshot.base.recentTimes).toHaveLength(11);
    expect(() => chain.hashAt(153)).toThrow('retained');
    const restored = RollingHeaderChain.restore('regtest', TEST_HEADER_POLICY, trusted, snapshot);
    expect(restored.chainWork).toBe(chain.chainWork);
    restored.append(raws[165]);
    expect(restored.hashAt(165)).toBe(parseHeader(raws[165]).hash);
    expect(restored.snapshot().base.height).toBe(155);
  });
  it('forks at the oldest retained ancestor without modifying the accepted branch', () => {
    const raws = sequence(25);
    const chain = RollingHeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, [raws[0]]);
    raws.slice(1).forEach((raw) => chain.append(raw));
    const fork = chain.forkAt(14);
    let raw = raws[14];
    for (let h = 15; h <= 25; h++) {
      raw = mine(raw, parseHeader(raw).time + 601);
      fork.append(raw);
    }
    expect(fork.chainWork).toBeGreaterThan(chain.chainWork);
    expect(chain.hashAt(24)).toBe(parseHeader(raws[24]).hash);
    expect(() => chain.forkAt(13)).toThrow('retained');
  });
  it('rejects altered tails and invalid contextual headers without advancing', () => {
    const raws = sequence(13);
    const chain = RollingHeaderChain.fromCheckpoint('regtest', TEST_HEADER_POLICY, trusted, [raws[0]]);
    raws.slice(1).forEach((raw) => chain.append(raw));
    const snapshot = chain.snapshot();
    snapshot.tail[0] = '00'.repeat(80);
    expect(() => RollingHeaderChain.restore('regtest', TEST_HEADER_POLICY, trusted, snapshot)).toThrow();
    expect(() => chain.append(mine(raws[12], parseHeader(raws[12]).time + 600, 0x207ffffe))).toThrow('difficulty');
    expect(chain.height).toBe(12);
  });
});

it('retains the caller-selected reorg depth and preserves it when forking or restoring', () => {
  const raws = sequence(8);
  const policy = { ...TEST_HEADER_POLICY, reorgDepth: 2 };
  const chain = RollingHeaderChain.fromCheckpoint('regtest', policy, trusted, [raws[0]]);
  raws.slice(1).forEach((raw) => chain.append(raw));
  expect(chain.startHeight).toBe(5);
  expect(chain.snapshot().tail).toHaveLength(2);
  expect(() => chain.hashAt(4)).toThrow('retained');
  const restored = RollingHeaderChain.restore('regtest', policy, trusted, chain.snapshot());
  expect(restored.forkAt(6).policy).toEqual(policy);
  expect(restored.hashAt(7)).toBe(chain.hashAt(7));
});
