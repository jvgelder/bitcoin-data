import {
  type ChainNetwork,
  type ChainTip,
  type BlockIdentity,
  hasExactKeys as only,
  isUint32 as uint32,
  matchesPattern,
  bytesToHex,
  hexToBytes,
  isHash32Hex,
} from '@bitcoindata/common';
import {
  checkHeaderContext,
  validateCheckpointContext,
  compactTarget,
  headerWork,
  parseHeader,
  powLimit,
  targetCompact,
  type Header,
} from './headerChain.js';
import { sameTrustedCheckpoint, type TrustedCheckpoint } from './trustedCheckpoint.js';
import { validateHeaderPolicy, type HeaderPolicy } from './policy.js';

/** Locally trusted verification state, not a proof of pre-anchor consensus. */
export interface RollingCheckpoint {
  height: number;
  header: Header;
  periodStartTime: number;
  periodStartBits: number;
  lastNonMinBits: number;
  recentTimes: number[];
  work: string;
}

export interface RollingHeaderSnapshot {
  trusted: TrustedCheckpoint;
  base: RollingCheckpoint;
  /** Only the retained raw headers after base. */
  tail: string[];
}

const interval = (network: ChainNetwork) => (network === 'regtest' ? 144 : 2016);
const copy = (state: RollingCheckpoint): RollingCheckpoint => ({
  ...state,
  header: { ...state.header },
  recentTimes: [...state.recentTimes],
});

function validateBase(
  network: ChainNetwork,
  trusted: TrustedCheckpoint,
  base: RollingCheckpoint,
  policy: HeaderPolicy,
): void {
  const h = base.header;
  if (
    !only(base, ['height', 'header', 'periodStartTime', 'periodStartBits', 'lastNonMinBits', 'recentTimes', 'work']) ||
    !only(h, ['hash', 'previousHash', 'time', 'bits', 'version']) ||
    !Number.isInteger(base.height) ||
    base.height < trusted.height ||
    base.height > policy.maxHeight ||
    !isHash32Hex(h.hash) ||
    !isHash32Hex(h.previousHash) ||
    !uint32(h.time) ||
    !uint32(h.bits) ||
    !Number.isInteger(h.version) ||
    h.version < -0x8000_0000 ||
    h.version > 0x7fff_ffff ||
    !uint32(base.periodStartTime) ||
    !uint32(base.periodStartBits) ||
    !uint32(base.lastNonMinBits) ||
    !Array.isArray(base.recentTimes) ||
    base.recentTimes.length !== Math.min(11, base.height + 1) ||
    !base.recentTimes.every(uint32) ||
    base.recentTimes.at(-1) !== h.time ||
    !matchesPattern(base.work, /^[0-9a-f]{1,64}$/)
  )
    throw new Error('invalid rolling header checkpoint');
  const limit = powLimit(network);
  const target = compactTarget(h.bits, limit);
  compactTarget(base.periodStartBits, limit);
  compactTarget(base.lastNonMinBits, limit);
  if (BigInt('0x' + h.hash) > target || BigInt('0x' + base.work) < BigInt('0x' + trusted.work))
    throw new Error('invalid rolling checkpoint work');
  if (
    base.height % interval(network) === 0 &&
    (base.periodStartTime !== h.time || base.periodStartBits !== h.bits || base.lastNonMinBits !== h.bits)
  )
    throw new Error('invalid rolling checkpoint period');
  if (
    base.height === trusted.height &&
    (h.hash !== trusted.hash ||
      h.bits !== trusted.bits ||
      h.time !== trusted.periodStartTime ||
      BigInt('0x' + base.work) !== BigInt('0x' + trusted.work))
  )
    throw new Error('rolling checkpoint disagrees with trusted anchor');
}

/** Bounded header verifier. Only the base context and the configured reversible tail survive.
 * Restore trusts locally committed base metadata; the raw tail is reverified. */
export class RollingHeaderChain {
  private entries: { raw: Uint8Array; state: RollingCheckpoint }[] = [];
  private constructor(
    readonly network: ChainNetwork,
    readonly policy: HeaderPolicy,
    private readonly trusted: TrustedCheckpoint,
    private base: RollingCheckpoint,
  ) {
    validateHeaderPolicy(policy);
  }

  static fromCheckpoint(
    network: ChainNetwork,
    policy: HeaderPolicy,
    trusted: TrustedCheckpoint,
    raw: readonly Uint8Array[],
  ): RollingHeaderChain {
    const context = validateCheckpointContext(network, trusted, raw, policy);
    return new RollingHeaderChain(
      network,
      policy,
      { ...trusted },
      {
        height: trusted.height,
        header: context.at(-1)!,
        periodStartTime: trusted.periodStartTime,
        periodStartBits: trusted.bits,
        lastNonMinBits: trusted.bits,
        recentTimes: context.map((h) => h.time),
        work: trusted.work,
      },
    );
  }

  static restore(
    network: ChainNetwork,
    policy: HeaderPolicy,
    trusted: TrustedCheckpoint,
    snapshot: RollingHeaderSnapshot,
  ): RollingHeaderChain {
    validateHeaderPolicy(policy);
    if (
      !only(snapshot, ['trusted', 'base', 'tail']) ||
      !only(snapshot.trusted, ['height', 'hash', 'bits', 'periodStartTime', 'work']) ||
      !sameTrustedCheckpoint(trusted, snapshot.trusted) ||
      !Array.isArray(snapshot.tail) ||
      snapshot.tail.length > policy.reorgDepth ||
      snapshot.tail.some((raw) => !matchesPattern(raw, /^[0-9a-f]{160}$/))
    )
      throw new Error('invalid rolling header snapshot');
    validateBase(network, trusted, snapshot.base, policy);
    const chain = new RollingHeaderChain(network, policy, { ...trusted }, copy(snapshot.base));
    for (const raw of snapshot.tail) chain.append(hexToBytes(raw));
    return chain;
  }

  private get head(): RollingCheckpoint {
    return this.entries.at(-1)?.state ?? this.base;
  }
  get height(): number {
    return this.head.height;
  }
  get startHeight(): number {
    return this.base.height;
  }
  get chainWork(): bigint {
    return BigInt('0x' + this.head.work);
  }
  hashAt(height: number): string {
    return this.stateAt(height).header.hash;
  }
  private stateAt(height: number): RollingCheckpoint {
    if (!Number.isInteger(height) || height < this.startHeight || height > this.height)
      throw new Error('header outside retained reorg window');
    return height === this.startHeight ? this.base : this.entries[height - this.startHeight - 1].state;
  }
  forkAt(height: number): RollingHeaderChain {
    this.stateAt(height);
    const fork = new RollingHeaderChain(this.network, this.policy, this.trusted, this.base);
    fork.entries = this.entries.slice(0, height - this.startHeight);
    return fork;
  }
  snapshot(): RollingHeaderSnapshot {
    return {
      trusted: { ...this.trusted },
      base: copy(this.base),
      tail: this.entries.map((entry) => bytesToHex(entry.raw)),
    };
  }
  append(raw: Uint8Array, now = Math.floor(Date.now() / 1000)): Header {
    const previous = this.head;
    const height = previous.height + 1;
    if (height > this.policy.maxHeight) throw new Error('header height limit exceeded');
    const header = Object.freeze(parseHeader(raw));
    const target = compactTarget(header.bits, powLimit(this.network));
    if (BigInt('0x' + header.hash) > target) throw new Error('header proof of work failed');
    checkHeaderContext(
      this.network,
      header,
      {
        height,
        previous: previous.header,
        periodFirst: { ...previous.header, time: previous.periodStartTime, bits: previous.periodStartBits },
        lastNonMinBits: previous.lastNonMinBits,
      },
      previous.recentTimes,
      now,
    );
    const boundary = height % interval(this.network) === 0;
    this.entries.push({
      raw: raw.slice(),
      state: {
        height,
        header,
        periodStartTime: boundary ? header.time : previous.periodStartTime,
        periodStartBits: boundary ? header.bits : previous.periodStartBits,
        lastNonMinBits:
          boundary || header.bits !== targetCompact(powLimit(this.network)) ? header.bits : previous.lastNonMinBits,
        recentTimes: [...previous.recentTimes, header.time].slice(-11),
        work: (this.chainWork + headerWork(target)).toString(16),
      },
    });
    if (this.entries.length > this.policy.reorgDepth) this.base = this.entries.shift()!.state;
    return header;
  }
  assertTip(tip: ChainTip): void {
    if (this.hashAt(tip.height) !== tip.block_hash) throw new Error('snapshot header mismatch');
  }
  assertBlockIdentity(block: BlockIdentity): void {
    const header = this.stateAt(block.height).header;
    if (header.hash !== block.block_hash || header.previousHash !== block.previous_block_hash)
      throw new Error('block header mismatch');
  }
}
