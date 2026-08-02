import { describe, expect, it } from 'vitest';
import {
  HeaderChain,
  compactTarget,
  targetCompact,
  headerWork,
  expectedBits,
  parseHeader,
  powLimit,
  type Header,
  checkHeaderContext,
  GENESIS_HASHES,
} from 'bitcoin-headers';
import { NETWORKS, type ChainNetwork } from '@bitcoindata/common';

import { TEST_HEADER_POLICY, genesis, mine, sequence } from './support/headers';

const dummy = (bits: number, time: number): Header => ({
  bits,
  time,
  version: 4,
  hash: '00'.repeat(32),
  previousHash: '00'.repeat(32),
});

describe('header target and work arithmetic', () => {
  it('matches difficulty-one target and exact Core work formula', () => {
    expect(compactTarget(0x1d00ffff)).toBe(65535n << 208n);
    expect(headerWork(compactTarget(0x1d00ffff))).toBe(4295032833n);
    expect(headerWork(compactTarget(0x207fffff))).toBe(2n);
    for (const bits of [0x1d00ffff, 0x1e0377ae, 0x207fffff, 0x01120000, 0x02008000])
      expect(targetCompact(compactTarget(bits))).toBe(bits);
  });
  it('rejects signed, zero, overflow and network-excess targets', () => {
    for (const bits of [0, 0x01000001, 0x1d80ffff, 0x23000001, 0x22000100, 0x21010000, -1, 1.5])
      expect(() => compactTarget(bits)).toThrow();
    expect(() => compactTarget(0x207fffff, powLimit('mainnet'))).toThrow();
    expect(() => targetCompact(0n)).toThrow();
  });
  it('retargets with clamping, precision and the testnet4 period-first base', () => {
    const first = dummy(0x1c0ffff0, 100000),
      last = dummy(0x1d00ffff, 100000 + 1209600);
    const context = { height: 2016, previous: last, periodFirst: first, lastNonMinBits: first.bits };
    expect(expectedBits('mainnet', context, 0)).toBe(last.bits);
    expect(expectedBits('testnet4', context, 0)).toBe(first.bits);
    expect(expectedBits('mainnet', { ...context, previous: dummy(first.bits, first.time - 1) }, 0)).toBe(0x1c03fffc);
    expect(expectedBits('mainnet', { ...context, previous: dummy(first.bits, first.time + 99999999) }, 0)).toBe(
      0x1c3fffc0,
    );
    expect(expectedBits('mainnet', { ...context, previous: dummy(last.bits, first.time + 99999999) }, 0)).toBe(
      0x1d00ffff,
    );
  });
  it('matches the independent Bitcoin Core pow_tests retarget expectations', () => {
    // https://github.com/bitcoin/bitcoin/blob/master/src/test/pow_tests.cpp
    const cases = [
      [32256, 1261130161, 1262152739, 0x1d00ffff, 0x1d00d86a],
      [2016, 1231006505, 1233061996, 0x1d00ffff, 0x1d00ffff],
      [68544, 1279008237, 1279297671, 0x1c05a3f4, 0x1c0168fd],
      [46368, 1263163443, 1269211443, 0x1c387f6f, 0x1d00e1fd],
    ];
    for (const [height, first, last, bits, expected] of cases)
      expect(
        expectedBits(
          'mainnet',
          { height, previous: dummy(bits, last), periodFirst: dummy(bits, first), lastNonMinBits: bits },
          last + 600,
        ),
      ).toBe(expected);
  });
  it('enforces testnet4 time warp at the boundary, including equality', () => {
    const previous = dummy(0x1d00ffff, 2000000),
      periodFirst = dummy(0x1d00ffff, 1);
    const context = { height: 2016, previous, periodFirst, lastNonMinBits: previous.bits };
    const header = { ...dummy(0x1d00ffff, 1999400), previousHash: previous.hash };
    checkHeaderContext('testnet4', header, context, [1000, 2000, 3000], 2000000);
    expect(() =>
      checkHeaderContext('testnet4', { ...header, time: 1999399 }, context, [1000, 2000, 3000], 2000000),
    ).toThrow('BIP94');
    checkHeaderContext('testnet3', { ...header, time: 1999399 }, context, [1000, 2000, 3000], 2000000);
  });
  it('uses strict twenty-minute exception and returns the last non-minimum target', () => {
    const c = {
      height: 2015,
      previous: dummy(0x1d00ffff, 100000),
      periodFirst: dummy(0x1c0ffff0, 1),
      lastNonMinBits: 0x1c0ffff0,
    };
    for (const network of ['testnet3', 'testnet4'] as const) {
      expect(expectedBits(network, c, 101200)).toBe(0x1c0ffff0);
      expect(expectedBits(network, c, 101201)).toBe(0x1d00ffff);
    }
    expect(expectedBits('signet', { ...c, previous: dummy(0x1e0377ae, 100000) }, 101201)).toBe(0x1e0377ae);
    expect(expectedBits('regtest', { ...c, height: 144, previous: dummy(0x207fffff, 100000) }, 101201)).toBe(
      0x207fffff,
    );
  });
});

describe('genesis anchored contextual headers', () => {
  it.each(NETWORKS)('pins %s genesis and counts its real work', (network: ChainNetwork) => {
    const chain = new HeaderChain(network, TEST_HEADER_POLICY);
    expect(chain.append(genesis(network)).hash).toBe(GENESIS_HASHES[network]);
    expect(chain.chainWork).toBe(headerWork(compactTarget(parseHeader(genesis(network)).bits)));
    expect(chain.hashAt(0)).toBe(GENESIS_HASHES[network]);
  });
  it('checks exact header size, wrong genesis, PoW and network target', () => {
    expect(() => parseHeader(new Uint8Array(81))).toThrow('80 bytes');
    expect(() => new HeaderChain('testnet3', TEST_HEADER_POLICY).append(genesis('mainnet'))).toThrow('genesis');
    const raw = genesis('regtest');
    const v = new DataView(raw.buffer);
    v.setUint32(72, 0x1d00ffff, true);
    expect(() => new HeaderChain('regtest', TEST_HEADER_POLICY).append(raw)).toThrow('proof of work');
    expect(() => new HeaderChain('mainnet', TEST_HEADER_POLICY).append(genesis('regtest'))).toThrow('target');
  });
  it('rejects bad context atomically and follows regtest through its no-retarget boundary', () => {
    const headers = sequence(146),
      chain = new HeaderChain('regtest', TEST_HEADER_POLICY);
    for (const raw of headers) chain.append(raw);
    expect(chain.height).toBe(145);
    expect(chain.chainWork).toBe(292n);
    const work = chain.chainWork;
    const prev = headers.at(-1)!;
    const median = parseHeader(headers[140]).time;
    expect(() => chain.append(mine(prev, median))).toThrow('median time');
    expect(() => chain.append(mine(prev, parseHeader(prev).time + 600, 0x207ffffe))).toThrow('difficulty');
    expect(() => chain.append(mine(prev, parseHeader(prev).time + 600, 0x207fffff, 3))).toThrow('version');
    expect(() => chain.append(mine(headers[0]))).toThrow('branch changed');
    expect(() => chain.append(mine(prev), parseHeader(prev).time - 7201)).toThrow('future');
    expect(chain.height).toBe(145);
    expect(chain.chainWork).toBe(work);
    expect(chain.hashAt(145)).toBe(parseHeader(prev).hash);
    expect(() => chain.hashAt(146)).toThrow('not verified');
  });
  it('retains exact hashes across compact storage chunk boundaries', () => {
    const chain = new HeaderChain('regtest', TEST_HEADER_POLICY);
    let raw = genesis('regtest'),
      boundary = '';
    for (let height = 0; height <= 4096; height++) {
      if (height) raw = mine(raw);
      const h = chain.append(raw);
      if (height === 4095) boundary = h.hash;
    }
    expect(chain.hashAt(0)).toBe(GENESIS_HASHES.regtest);
    expect(chain.hashAt(4095)).toBe(boundary);
    expect(chain.hashAt(4096)).toBe(parseHeader(raw).hash);
    expect(chain.chainWork).toBe(8194n);
  });
  it('cannot mutate retained context through the returned header', () => {
    const chain = new HeaderChain('regtest', TEST_HEADER_POLICY),
      raw = genesis('regtest');
    const result = chain.append(raw);
    expect(Object.isFrozen(result)).toBe(true);
    raw.fill(0);
    expect(chain.hashAt(0)).toBe(GENESIS_HASHES.regtest);
    chain.append(mine(genesis('regtest')));
  });
  it('binds block identities and snapshot hash to verified height and previous header', () => {
    const headers = sequence(3),
      chain = new HeaderChain('regtest', TEST_HEADER_POLICY);
    headers.forEach((raw) => chain.append(raw));
    const h = parseHeader(headers[1]);
    const light = { height: 1, block_hash: h.hash, previous_block_hash: h.previousHash };
    chain.assertBlockIdentities([light]);
    expect(() => chain.assertBlockIdentities([{ ...light, block_hash: 'ff'.repeat(32) }])).toThrow('snapshot');
    expect(() => chain.assertBlockIdentities([{ ...light, previous_block_hash: 'ff'.repeat(32) }])).toThrow('previous');
    expect(() => chain.assertTip({ height: 3, block_hash: h.hash })).toThrow('not verified');
  });
});

it('enforces caller-supplied header storage limits and retains them on clones', () => {
  const chain = new HeaderChain('regtest', { ...TEST_HEADER_POLICY, maxHeight: 0 });
  const raw = genesis('regtest');
  chain.append(raw);
  expect(() => chain.append(mine(raw))).toThrow('storage limit');
  expect(() => chain.clone().append(mine(raw))).toThrow('storage limit');
});
