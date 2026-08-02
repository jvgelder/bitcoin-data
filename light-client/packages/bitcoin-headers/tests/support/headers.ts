import { compactTarget, parseHeader, type TrustedCheckpoint } from 'bitcoin-headers';
import { hexToBytes, type ChainNetwork } from '@bitcoindata/common';

const merkle = '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a';
export function genesis(network: ChainNetwork): Uint8Array {
  const params = {
    mainnet: [1231006505, 0x1d00ffff, 2083236893],
    testnet3: [1296688602, 0x1d00ffff, 414098458],
    testnet4: [1714777860, 0x1d00ffff, 393743547],
    signet: [1598918400, 0x1e0377ae, 52613770],
    regtest: [1296688602, 0x207fffff, 2],
  };
  const raw = new Uint8Array(80),
    view = new DataView(raw.buffer);
  view.setInt32(0, 1, true);
  raw.set(
    hexToBytes(network === 'testnet4' ? '4e7b2b9128fe0291db0693af2ae418b767e657cd407e80cb1434221eaea7a07a' : merkle),
    36,
  );
  const [time, bits, nonce] = params[network];
  view.setUint32(68, time, true);
  view.setUint32(72, bits, true);
  view.setUint32(76, nonce, true);
  return raw;
}
export function mine(
  previous: Uint8Array,
  time = parseHeader(previous).time + 600,
  bits = 0x207fffff,
  version = 4,
): Uint8Array {
  const raw = new Uint8Array(80),
    view = new DataView(raw.buffer);
  view.setInt32(0, version, true);
  raw.set(hexToBytes(parseHeader(previous).hash).reverse(), 4);
  raw[36] = 1;
  view.setUint32(68, time, true);
  view.setUint32(72, bits, true);
  const target = compactTarget(bits);
  for (let nonce = 0; nonce < 100_000; nonce++) {
    view.setUint32(76, nonce, true);
    if (BigInt('0x' + parseHeader(raw).hash) <= target) return raw;
  }
  throw new Error('test mining exhausted');
}
export function sequence(count: number): Uint8Array[] {
  const headers = [genesis('regtest')];
  while (headers.length < count) headers.push(mine(headers.at(-1)!));
  return headers;
}

/** Deliberately test-sized host policy; the verifier does not import client defaults. */
export const TEST_HEADER_POLICY = Object.freeze({ maxHeight: 10_000, reorgDepth: 10 });

/** Regtest fixture: every generated header contributes exactly two work units. */
export function regtestCheckpoint(raws: readonly Uint8Array[], height = 0): TrustedCheckpoint {
  const header = parseHeader(raws[height]);
  return {
    height,
    hash: header.hash,
    bits: header.bits,
    periodStartTime: header.time,
    work: (2n * BigInt(height + 1)).toString(16),
  };
}
