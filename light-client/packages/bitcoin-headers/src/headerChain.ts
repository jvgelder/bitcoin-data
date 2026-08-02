import { crypto } from 'bitcoinjs-lib';
import { GENESIS_HASHES } from './networks.js';
import {
  type ChainNetwork,
  type BlockIdentity,
  type ChainTip,
  bytesToHex,
  hexToBytes,
  isHash32Hex,
} from '@bitcoindata/common';
import { sameTrustedCheckpoint, type HeaderChainSnapshot, type TrustedCheckpoint } from './trustedCheckpoint.js';
import { validateHeaderPolicy, type HeaderPolicy } from './policy.js';

const TWO256 = 1n << 256n;
const CHUNK = 4096;
export interface Header {
  hash: string;
  previousHash: string;
  time: number;
  bits: number;
  version: number;
}
export interface DifficultyContext {
  height: number;
  previous: Header;
  periodFirst: Header;
  lastNonMinBits: number;
}
export function powLimit(network: ChainNetwork): bigint {
  return network === 'regtest'
    ? (1n << 255n) - 1n
    : network === 'signet'
      ? BigInt('0x00000377ae000000000000000000000000000000000000000000000000000000')
      : BigInt('0x00000000ffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
}
/** Bitcoin Core SetCompact range/sign semantics; contextual nBits must additionally match. */
export function compactTarget(bits: number, limit = TWO256 - 1n): bigint {
  if (!Number.isInteger(bits) || bits < 0 || bits > 0xffff_ffff) throw new Error('invalid compact target');
  const size = bits >>> 24,
    word = bits & 0x007f_ffff;
  const value = size <= 3 ? BigInt(word) >> BigInt(8 * (3 - size)) : BigInt(word) << BigInt(8 * (size - 3));
  if ((word !== 0 && (bits & 0x0080_0000) !== 0) || value === 0n || value >= TWO256 || value > limit)
    throw new Error('invalid compact target');
  return value;
}
export function targetCompact(target: bigint): number {
  if (target <= 0n || target >= TWO256) throw new Error('invalid target');
  let size = Math.ceil(target.toString(16).length / 2);
  let word = Number(size <= 3 ? target << BigInt(8 * (3 - size)) : target >> BigInt(8 * (size - 3)));
  if (word & 0x0080_0000) {
    word >>>= 8;
    size++;
  }
  return ((size << 24) | word) >>> 0;
}
export const headerWork = (target: bigint): bigint => TWO256 / (target + 1n);
export function parseHeader(raw: Uint8Array): Header {
  if (raw.length !== 80) throw new Error('header must contain exactly 80 bytes');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    hash: bytesToHex(crypto.hash256(raw).reverse()),
    previousHash: bytesToHex(raw.slice(4, 36).reverse()),
    time: view.getUint32(68, true),
    bits: view.getUint32(72, true),
    version: view.getInt32(0, true),
  };
}
/** Verify the self-contained proof, not contextual difficulty or chain work. */
export function verifyHeaderProof(network: ChainNetwork, raw: Uint8Array, expectedHash: string): Header {
  const header = parseHeader(raw);
  if (header.hash !== expectedHash) throw new Error('header hash mismatch');
  const target = compactTarget(header.bits, powLimit(network));
  if (BigInt('0x' + header.hash) > target) throw new Error('header proof of work failed');
  return header;
}
export function expectedBits(network: ChainNetwork, context: DifficultyContext, time: number): number {
  const { height, previous, periodFirst, lastNonMinBits } = context;
  const interval = network === 'regtest' ? 144 : 2016;
  const limit = powLimit(network),
    minBits = targetCompact(limit);
  if (height % interval !== 0) {
    if (network === 'testnet3' || network === 'testnet4' || network === 'regtest')
      return time > previous.time + 1200 ? minBits : lastNonMinBits;
    return previous.bits;
  }
  if (network === 'regtest') return previous.bits;
  const span = 14 * 24 * 60 * 60;
  const elapsed = Math.max(span / 4, Math.min(span * 4, previous.time - periodFirst.time));
  const base = compactTarget(network === 'testnet4' ? periodFirst.bits : previous.bits, limit);
  const target = (base * BigInt(elapsed)) / BigInt(span);
  return targetCompact(target > limit ? limit : target);
}
function minimumVersion(network: ChainNetwork, height: number): number {
  const heights =
    network === 'mainnet' ? [227931, 363725, 388381] : network === 'testnet3' ? [21111, 330776, 581885] : [1, 1, 1];
  return height >= heights[2] ? 4 : height >= heights[1] ? 3 : height >= heights[0] ? 2 : -0x8000_0000;
}
export function checkHeaderContext(
  network: ChainNetwork,
  header: Header,
  context: DifficultyContext,
  recentTimes: readonly number[],
  now: number,
): void {
  if (header.previousHash !== context.previous.hash) throw new Error('header branch changed; reorg replay required');
  if (header.bits !== expectedBits(network, context, header.time)) throw new Error('header difficulty mismatch');
  const sorted = [...recentTimes].sort((a, b) => a - b);
  if (!sorted.length || header.time <= sorted[Math.floor(sorted.length / 2)])
    throw new Error('header median time past failed');
  if (header.time > now + 7200) throw new Error('header timestamp too far in future');
  if (network === 'testnet4' && context.height % 2016 === 0 && header.time < context.previous.time - 600)
    throw new Error('header BIP94 time warp failed');
  if (header.version < minimumVersion(network, context.height)) throw new Error('obsolete header version');
}
/** Authenticate checkpoint context without constructing a retained chain. */
export function validateCheckpointContext(
  network: ChainNetwork,
  checkpoint: TrustedCheckpoint,
  context: readonly Uint8Array[],
  policy: HeaderPolicy,
): Header[] {
  validateHeaderPolicy(policy);
  const interval = network === 'regtest' ? 144 : 2016;
  if (
    !Number.isInteger(checkpoint.height) ||
    checkpoint.height < 0 ||
    checkpoint.height > policy.maxHeight ||
    checkpoint.height % interval !== 0 ||
    !isHash32Hex(checkpoint.hash) ||
    !/^[0-9a-f]{1,64}$/.test(checkpoint.work) ||
    context.length !== Math.min(11, checkpoint.height + 1)
  )
    throw new Error('invalid trusted checkpoint context');
  const headers = context.map(parseHeader);
  for (const [i, header] of headers.entries()) {
    const target = compactTarget(header.bits, powLimit(network));
    if (BigInt('0x' + header.hash) > target || (i > 0 && header.previousHash !== headers[i - 1].hash))
      throw new Error('invalid checkpoint header linkage or proof of work');
  }
  const anchor = Object.freeze(headers[headers.length - 1]);
  const work = BigInt('0x' + checkpoint.work);
  if (
    anchor.hash !== checkpoint.hash ||
    anchor.bits !== checkpoint.bits ||
    anchor.time !== checkpoint.periodStartTime ||
    work < headerWork(compactTarget(anchor.bits, powLimit(network))) ||
    (checkpoint.height === 0 &&
      (anchor.hash !== GENESIS_HASHES[network] ||
        anchor.previousHash !== '00'.repeat(32) ||
        work !== headerWork(compactTarget(anchor.bits, powLimit(network)))))
  )
    throw new Error('trusted checkpoint mismatch');
  return headers;
}

/** One validated branch. Candidates clone it without mutating the active branch. */
export class HeaderChain {
  private chunks: Uint8Array[] = [];
  private rawChunks: Uint8Array[] = [];
  private checkpoint?: TrustedCheckpoint;
  private anchorContext: string[] = [];
  private base = 0;
  private previous?: Header;
  private periodFirst?: Header;
  private recentTimes: number[] = [];
  private lastNonMinBits = 0;
  private work = 0n;
  private count = 0;
  constructor(
    readonly network: ChainNetwork,
    readonly policy: HeaderPolicy,
  ) {
    validateHeaderPolicy(policy);
  }
  /** A non-genesis anchor needs the preceding ten raw headers, linked to its
   * trusted hash. Their timestamps are authenticated without trusting the provider. */
  static fromCheckpoint(
    network: ChainNetwork,
    policy: HeaderPolicy,
    checkpoint: TrustedCheckpoint,
    context: readonly Uint8Array[],
  ): HeaderChain {
    const headers = validateCheckpointContext(network, checkpoint, context, policy);
    const anchor = Object.freeze(headers[headers.length - 1]);
    const work = BigInt('0x' + checkpoint.work);
    const chain = new HeaderChain(network, policy);
    chain.checkpoint = Object.freeze({ ...checkpoint });
    chain.anchorContext = context.map(bytesToHex);
    chain.base = checkpoint.height;
    chain.count = checkpoint.height;
    chain.storeHeader(anchor.hash, context[context.length - 1]);
    chain.count++;
    chain.previous = anchor;
    chain.periodFirst = anchor;
    chain.recentTimes = headers.map((header) => header.time);
    chain.lastNonMinBits = anchor.bits;
    chain.work = work;
    return chain;
  }
  get startHeight(): number {
    return this.base;
  }
  get trustedCheckpoint(): Readonly<TrustedCheckpoint> | undefined {
    return this.checkpoint;
  }
  get height(): number {
    return this.count - 1;
  }
  get chainWork(): bigint {
    return this.work;
  }
  clone(): HeaderChain {
    const copy = new HeaderChain(this.network, this.policy);
    copy.chunks = [...this.chunks];
    copy.rawChunks = [...this.rawChunks];
    copy.base = this.base;
    copy.checkpoint = this.checkpoint;
    copy.anchorContext = this.anchorContext;
    // Complete chunks never change; the appendable final chunk must be owned.
    if (copy.chunks.length) copy.chunks[copy.chunks.length - 1] = copy.chunks[copy.chunks.length - 1].slice();
    if (copy.rawChunks.length)
      copy.rawChunks[copy.rawChunks.length - 1] = copy.rawChunks[copy.rawChunks.length - 1].slice();
    copy.previous = this.previous;
    copy.periodFirst = this.periodFirst;
    copy.recentTimes = [...this.recentTimes];
    copy.lastNonMinBits = this.lastNonMinBits;
    copy.work = this.work;
    copy.count = this.count;
    return copy;
  }
  hashAt(height: number): string {
    if (!Number.isInteger(height) || height < this.base || height >= this.count)
      throw new Error('header height not verified');
    const index = height - this.base;
    const offset = (index % CHUNK) * 32;
    return bytesToHex(this.chunks[Math.floor(index / CHUNK)].subarray(offset, offset + 32));
  }
  private storeHeader(hash: string, raw: Uint8Array): void {
    const index = this.count - this.base;
    if (index % CHUNK === 0) {
      this.chunks.push(new Uint8Array(CHUNK * 32));
      this.rawChunks.push(new Uint8Array(CHUNK * 80));
    }
    this.chunks[Math.floor(index / CHUNK)].set(hexToBytes(hash), (index % CHUNK) * 32);
    this.rawChunks[Math.floor(index / CHUNK)].set(raw, (index % CHUNK) * 80);
  }
  private rawAt(height: number): Uint8Array {
    const index = height - this.base;
    const offset = (index % CHUNK) * 80;
    return this.rawChunks[Math.floor(index / CHUNK)].subarray(offset, offset + 80);
  }
  private rawBitsAt(height: number): number {
    const raw = this.rawAt(height);
    return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(72, true);
  }
  /** Reconstruct a verified prefix locally, without fetching historical headers. */
  forkAt(height: number): HeaderChain {
    if (!Number.isInteger(height) || height < this.base || height > this.height)
      throw new Error('header fork outside verified range');
    if (height === this.height) return this.clone();
    const fork = this.clone();
    const length = height - this.base + 1;
    const chunks = Math.ceil(length / CHUNK);
    fork.chunks = fork.chunks.slice(0, chunks);
    fork.rawChunks = fork.rawChunks.slice(0, chunks);
    // The final retained chunk may have been shared with the original branch.
    if (chunks !== this.chunks.length) {
      fork.chunks[chunks - 1] = fork.chunks[chunks - 1].slice();
      fork.rawChunks[chunks - 1] = fork.rawChunks[chunks - 1].slice();
    }
    for (let h = this.height; h > height; h--)
      fork.work -= headerWork(compactTarget(this.rawBitsAt(h), powLimit(this.network)));
    fork.count = height + 1;
    fork.previous = Object.freeze(parseHeader(this.rawAt(height)));
    const interval = this.network === 'regtest' ? 144 : 2016;
    const period = height - (height % interval);
    fork.periodFirst = Object.freeze(parseHeader(this.rawAt(period)));
    let last = height;
    const minBits = targetCompact(powLimit(this.network));
    while (last > period && this.rawBitsAt(last) === minBits) last--;
    fork.lastNonMinBits = this.rawBitsAt(last);
    const times = this.anchorContext.slice(0, -1).map((raw) => parseHeader(hexToBytes(raw)).time);
    for (let h = Math.max(this.base, height - 10); h <= height; h++) {
      const raw = this.rawAt(h);
      times.push(new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(68, true));
    }
    fork.recentTimes = times.slice(-11);
    return fork;
  }
  /** Persist raw data rather than unauthenticated cached difficulty/work fields.
   * The caller must supply the independently trusted anchor when restoring. */
  snapshot(): HeaderChainSnapshot {
    if (!this.checkpoint) throw new Error('explicit trusted checkpoint required for persistence');
    const suffix: string[] = [];
    for (let h = this.base + 1; h <= this.height; ) {
      const index = h - this.base;
      const end = Math.min(this.height + 1, h + CHUNK - (index % CHUNK));
      const offset = (index % CHUNK) * 80;
      suffix.push(bytesToHex(this.rawChunks[Math.floor(index / CHUNK)].subarray(offset, offset + (end - h) * 80)));
      h = end;
    }
    return { checkpoint: { ...this.checkpoint }, context: [...this.anchorContext], suffix };
  }
  static restore(
    network: ChainNetwork,
    policy: HeaderPolicy,
    trusted: TrustedCheckpoint,
    snapshot: HeaderChainSnapshot,
  ): HeaderChain {
    if (!sameTrustedCheckpoint(trusted, snapshot.checkpoint)) throw new Error('persisted trusted checkpoint mismatch');
    if (
      snapshot.context.length !== Math.min(11, trusted.height + 1) ||
      snapshot.context.some((raw) => !/^[0-9a-f]{160}$/.test(raw))
    )
      throw new Error('invalid persisted checkpoint context');
    const chain = HeaderChain.fromCheckpoint(network, policy, trusted, snapshot.context.map(hexToBytes));
    let headerCount = 0;
    for (const chunk of snapshot.suffix) {
      if (!chunk.length || chunk.length > CHUNK * 160 || chunk.length % 160 !== 0 || !/^[0-9a-f]+$/.test(chunk))
        throw new Error('invalid persisted header chunk');
      headerCount += chunk.length / 160;
      if (trusted.height + headerCount > policy.maxHeight) throw new Error('persisted header storage limit exceeded');
      const bytes = hexToBytes(chunk);
      for (let offset = 0; offset < bytes.length; offset += 80) chain.append(bytes.subarray(offset, offset + 80));
    }
    return chain;
  }
  append(raw: Uint8Array, now = Math.floor(Date.now() / 1000)): Header {
    if (this.count > this.policy.maxHeight) throw new Error('header chain storage limit exceeded');
    const header = Object.freeze(parseHeader(raw)),
      height = this.count;
    const target = compactTarget(header.bits, powLimit(this.network));
    if (BigInt('0x' + header.hash) > target) throw new Error('header proof of work failed');
    if (height === 0) {
      if (header.hash !== GENESIS_HASHES[this.network] || header.previousHash !== '00'.repeat(32))
        throw new Error('header genesis mismatch');
    } else {
      checkHeaderContext(
        this.network,
        header,
        { height, previous: this.previous!, periodFirst: this.periodFirst!, lastNonMinBits: this.lastNonMinBits },
        this.recentTimes,
        now,
      );
    }
    // No chain mutation until every contextual check succeeds.
    this.storeHeader(header.hash, raw);
    const interval = this.network === 'regtest' ? 144 : 2016;
    if (height % interval === 0) this.periodFirst = header;
    if (height % interval === 0 || header.bits !== targetCompact(powLimit(this.network)))
      this.lastNonMinBits = header.bits;
    this.previous = header;
    this.recentTimes.push(header.time);
    if (this.recentTimes.length > 11) this.recentTimes.shift();
    this.work += headerWork(target);
    this.count++;
    return header;
  }
  assertTip(tip: ChainTip): void {
    if (!isHash32Hex(tip.block_hash) || this.hashAt(tip.height) !== tip.block_hash)
      throw new Error('snapshot header mismatch');
  }
  assertBlockIdentities(blocks: readonly BlockIdentity[]): void {
    for (const block of blocks) {
      this.assertTip({ height: block.height, block_hash: block.block_hash });
      const parent =
        block.height === this.base ? parseHeader(this.rawAt(this.base)).previousHash : this.hashAt(block.height - 1);
      if (block.previous_block_hash !== parent) throw new Error('block previous header mismatch');
    }
  }
}
