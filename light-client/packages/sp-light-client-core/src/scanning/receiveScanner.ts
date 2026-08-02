import {
  type WorkCounter,
  assertNotAborted,
  type ScanWorkBudget,
  yieldToTask,
  isHash32Hex,
  bytesToHex,
  hexToBytes,
} from '@bitcoindata/common';
import { tweakOutputCount, isP2trScriptHex, MAX_MONEY_SAT } from '../encoding/index.js';
import { prepareTaggedHashInto } from '../crypto/hash.js';
import type { ScanPolicy } from './policy.js';
import {
  Bip352Receiver,
  prepareOutputKey,
  type DerivedOutput,
  type PreparedOutputKey,
  type ReceiveDerivationProfile,
} from '../crypto/bip352Receiver.js';
import { prepareMempoolFingerprint, type MempoolMatchGroup } from './mempool.js';
import type { DecodedLightBlock } from '../types.js';
import { decodeFingerprints32, fingerprint32 } from './fingerprints.js';

import { BIP352_K_MAX } from '../crypto/bip352.js';

const MAX_OUTPUTS = 65535;

// Read only the advertised high bits; no digest hex string or full-width BigInt.
function fingerprintValue(bytes: Uint8Array, bits: number): bigint {
  let value = 0n;
  const length = Math.ceil(bits / 8);
  for (let i = 0; i < length; i++) value = (value << 8n) | BigInt(bytes[i]);
  return value >> BigInt(length * 8 - bits);
}

import type { GroupPlan, ReceiveCandidate, ReceiveScanPlan, ReceiveKeys } from './types.js';

export interface ReceiveProbeProfile extends ReceiveDerivationProfile {
  tweaks: number;
  derivations: number;
  fingerprints: number;
  sharedSecretMs: number;
  deriveMs: number;
  fingerprintMs: number;
  fingerprintHashMs: number;
  fingerprintLookupMs: number;
  nativeBatches: number;
  nativeFilteredDerivations: number;
  nativeFingerprintMs: number;
  workerDispatchMs: number;
  workerRoundTripMs: number;
  workerIdleMs: number;
  yieldMs: number;
  probeMs: number;
}

export function emptyReceiveProbeProfile(): ReceiveProbeProfile {
  return {
    tweaks: 0,
    derivations: 0,
    fingerprints: 0,
    sharedSecretMs: 0,
    deriveMs: 0,
    sharedHashMs: 0,
    generatorMs: 0,
    pointAddMs: 0,
    fingerprintMs: 0,
    fingerprintHashMs: 0,
    fingerprintLookupMs: 0,
    nativeBatches: 0,
    nativeFilteredDerivations: 0,
    nativeFingerprintMs: 0,
    workerDispatchMs: 0,
    workerRoundTripMs: 0,
    workerIdleMs: 0,
    yieldMs: 0,
    probeMs: 0,
  };
}

/** Host-supplied native arithmetic; no networking or WASM loader in the core. */
export interface ReceiveBatchBackend {
  readonly capacity: number;
  readonly labelCount: number;
  prepare: (tweaks: Uint8Array) => void;
  derive: (rows: Uint32Array, counters: Uint32Array) => Uint8Array;
  readonly maxFingerprintValues?: number;
  deriveMatches?: (
    rows: Uint32Array,
    counters: Uint32Array,
    blockHash: Uint8Array,
    fingerprints: readonly Uint32Array[],
  ) => { matches: { index: number; fingerprint: number; key: Uint8Array }[]; fingerprintMs: number };
  spendingScalar: (row: number, counter: number) => Uint8Array;
  clear: () => void;
  destroy: () => void;
}

export interface ReceiveProbeOptions {
  /** Session-local backend, owned exclusively by the caller for the duration of a probe. */
  batchBackend?: ReceiveBatchBackend;
  profile?: ReceiveProbeProfile;
  /** Only disable host yielding in an isolate that the caller can terminate. */
  yieldToHost?: boolean;
}

/** Charge every operation, but suspend only when the time slice expires. */
class ProbeWork {
  private readonly budget: ScanWorkBudget;
  private lastYield = performance.now();
  constructor(
    private readonly policy: ScanPolicy,
    private readonly signal?: AbortSignal,
    shared?: WorkCounter,
    private readonly options?: ReceiveProbeOptions,
  ) {
    this.budget = policy.createScannerBudget(signal, shared);
  }
  step(count: number): Promise<void> | undefined {
    assertNotAborted(this.signal);
    this.budget.consume(count);
    if (this.options?.yieldToHost === false || performance.now() - this.lastYield < this.policy.probeYieldMs) return;
    const started = performance.now();
    return yieldToTask(this.signal).then(() => {
      this.lastYield = performance.now();
      if (this.options?.profile) this.options.profile.yieldMs += this.lastYield - started;
    });
  }
}

/** Frozen local keys/labels for one sync session. Never serialize this object. */
export class ReceiveScanner {
  private readonly receiver: Bip352Receiver;

  constructor(
    wallet: ReceiveKeys,
    readonly policy: ScanPolicy,
    bip352Labels: readonly number[] = [],
  ) {
    this.receiver = new Bip352Receiver(hexToBytes(wallet.privateScanKey), hexToBytes(wallet.spendPublicKey));
    if (bip352Labels.length > policy.maxLabels) throw new Error('too many receive labels');
    // Change is always scanned, including watch-only and backup recovery.
    for (const label of new Set([0, ...bip352Labels])) this.receiver.addLabel(label);
  }

  sharedSecret(scanPoint: string): Uint8Array {
    return this.receiver.sharedSecret(hexToBytes(scanPoint));
  }

  get labelCount(): number {
    return this.receiver.labelCount;
  }

  /** Construct a host-owned batch context using the same ordered label points. */
  createBatchBackend(factory: (labels: Uint8Array) => ReceiveBatchBackend): ReceiveBatchBackend {
    const backend = factory(this.receiver.packedLabelPoints());
    if (backend.labelCount !== this.labelCount || !Number.isSafeInteger(backend.capacity) || backend.capacity < 1) {
      backend.destroy();
      throw new Error('invalid receive batch backend');
    }
    return backend;
  }

  /** Prepare labels in small batches so cancellation can run between curve operations. */
  static async create(
    wallet: ReceiveKeys,
    policy: ScanPolicy,
    bip352Labels: readonly number[] = [],
    signal?: AbortSignal,
  ): Promise<ReceiveScanner> {
    assertNotAborted(signal);
    if (bip352Labels.length > policy.maxLabels) throw new Error('too many receive labels');
    const scanner = new ReceiveScanner(wallet, policy);
    const labels = [...new Set(bip352Labels)].filter((label) => label !== 0);
    for (let i = 0; i < labels.length; i += 1) {
      assertNotAborted(signal);
      scanner.receiver.addLabel(labels[i]);
      if ((i + 1) % policy.labelYieldInterval === 0) await yieldToTask(signal);
    }
    assertNotAborted(signal);
    return scanner;
  }

  private candidate(scanPoint: string, k: number, match: DerivedOutput): ReceiveCandidate {
    const outputPublicKey = bytesToHex(match.publicKey);
    return {
      scanPoint,
      k,
      label: match.label,
      isChange: match.label === 0,
      spendTweak: bytesToHex(match.spendTweak),
      outputPublicKey,
      scriptPubKey: `5120${outputPublicKey.slice(2)}`,
    };
  }

  /** Exact transaction scan, also used directly by the official receiver vectors. */
  async scanScripts(
    scanPoint: string,
    scripts: readonly string[],
    signal?: AbortSignal,
    pageBudget?: WorkCounter,
  ): Promise<ReceiveCandidate[]> {
    if (scripts.length > MAX_OUTPUTS) throw new Error('too many receive outputs');
    const remaining = new Set<string>();
    for (const script of scripts) {
      if (!isP2trScriptHex(script)) throw new Error('invalid receive P2TR script');
      remaining.add(script);
    }
    const shared = this.sharedSecret(scanPoint);
    const budget = this.policy.createScannerBudget(signal, pageBudget);
    const found: ReceiveCandidate[] = [];
    for (let k = 0; k < Math.min(scripts.length, BIP352_K_MAX) && remaining.size; k += 1) {
      await budget.step(this.labelCount);
      const matches = new Map<string, DerivedOutput>();
      let candidateScript: string;
      this.receiver.visitDerived(
        shared,
        k,
        (key) => {
          candidateScript = `5120${bytesToHex(key.subarray(1))}`;
          return remaining.has(candidateScript);
        },
        (match) => matches.set(candidateScript, match),
      );
      let script: string | undefined;
      for (const value of remaining)
        if (matches.has(value)) {
          script = value;
          break;
        }
      if (!script) break;
      const match = matches.get(script)!;
      found.push(this.candidate(scanPoint, k, match));
      // Preserve input order and last-label ties; duplicate outpoints follow later.
      remaining.delete(script);
    }
    return found;
  }

  /** Prepared mempool payload uses the same scan point with its own 128-bit hash domain. */
  async mempoolCandidates(
    group: MempoolMatchGroup,
    signal?: AbortSignal,
    budget = this.policy.createScannerBudget(signal),
  ): Promise<ReceiveCandidate[]> {
    if (!group.outputs.length || group.outputs.length > MAX_OUTPUTS)
      throw new Error('invalid mempool receive output count');
    const shared = this.sharedSecret(group.scanPoint);
    const hashes = new Set<bigint>();
    let sum = 0;
    for (const output of group.outputs) {
      if (!/^[0-9a-f]{32}$/.test(output.fingerprint) || !Number.isSafeInteger(output.valueSat) || output.valueSat < 0)
        throw new Error('invalid mempool output');
      sum += output.valueSat;
      if (sum > Number(MAX_MONEY_SAT)) throw new Error('mempool amount exceeds money range');
      hashes.add(BigInt(`0x${output.fingerprint}`));
    }
    const fingerprint = prepareMempoolFingerprint(group.scanPoint);
    const candidates: ReceiveCandidate[] = [];
    for (let k = 0; k < Math.min(group.outputs.length, BIP352_K_MAX); k += 1) {
      await budget.step(this.labelCount);
      const before = candidates.length;
      this.receiver.visitDerived(
        shared,
        k,
        (key) => hashes.has(fingerprintValue(fingerprint(key.subarray(1)), 128)),
        (match) => candidates.push(this.candidate(group.scanPoint, k, match)),
      );
      if (candidates.length === before) break;
    }
    return candidates;
  }

  /** Label lookup is O(outputs*k), rather than deriving every label at every k.
   * Full keys remain untrusted download triggers; full block/input verification is unchanged.
   */
  private async probeFullKeys(
    light: DecodedLightBlock,
    count: number,
    signal?: AbortSignal,
    shared?: WorkCounter,
    options?: ReceiveProbeOptions,
  ): Promise<ReceiveScanPlan> {
    assertNotAborted(signal);
    const encoded = light.full_output_keys!;
    if (encoded.length !== count * 32) throw new Error('invalid full output key coverage');
    const budget = new ProbeWork(this.policy, signal, shared, options);
    const profile = options?.profile;
    const createMatcher = this.receiver.createOutputMatcher();
    const groups: GroupPlan[] = [];
    let offset = 0,
      candidateCount = 0;
    for (let index = 0; index < light.tweaks.outputCounts.length; index++) {
      const outputCount = light.tweaks.outputCounts[index];
      const point = light.tweaks.compressedPoints.subarray(index * 33, (index + 1) * 33);
      const remaining = new Map<string, PreparedOutputKey>();
      for (let i = 0; i < outputCount; i++) {
        const pause = budget.step(1);
        if (pause) await pause;
        const key = encoded.subarray((offset + i) * 32, (offset + i + 1) * 32);
        const outputKey = prepareOutputKey(key);
        if (outputKey) remaining.set(bytesToHex(key), outputKey);
      }
      offset += outputCount;
      const secretStarted = profile ? performance.now() : 0;
      const secret = this.receiver.sharedSecret(point);
      if (profile) {
        profile.tweaks++;
        profile.sharedSecretMs += performance.now() - secretStarted;
      }
      const candidates: ReceiveCandidate[] = [];
      for (let k = 0; k < Math.min(outputCount, BIP352_K_MAX) && remaining.size; k++) {
        const pause = budget.step(1);
        if (pause) await pause;
        const matches: string[] = [];
        if (this.labelCount < remaining.size) {
          // A very large output set with few labels is cheaper to scan forward.
          const pause = budget.step(this.labelCount);
          if (pause) await pause;
          const started = profile ? performance.now() : 0;
          let id: string;
          this.receiver.visitDerived(
            secret,
            k,
            (key) => {
              id = bytesToHex(key.subarray(1));
              return remaining.has(id);
            },
            (match) => {
              candidates.push(this.candidate(bytesToHex(point), k, match));
              matches.push(id);
            },
            profile,
          );
          if (profile) {
            profile.derivations += this.labelCount;
            profile.deriveMs += performance.now() - started;
          }
        } else {
          const matcherStarted = profile ? performance.now() : 0;
          const matchOutput = createMatcher(secret, k, profile);
          if (profile) profile.deriveMs += performance.now() - matcherStarted;
          for (const [key, outputPoint] of remaining) {
            const pause = budget.step(2);
            if (pause) await pause;
            const started = profile ? performance.now() : 0;
            const match = matchOutput(outputPoint);
            if (profile) {
              profile.derivations++;
              profile.deriveMs += performance.now() - started;
            }
            if (match) {
              candidates.push(this.candidate(bytesToHex(point), k, match));
              matches.push(key);
            }
          }
        }
        if (!matches.length) break;
        for (const key of matches) remaining.delete(key);
      }
      if (candidates.length) groups.push({ outputCount, candidates });
      candidateCount += candidates.length;
    }
    return { groups, candidateCount };
  }

  /** A fingerprint match triggers a download; a slot is never treated as a tID. */
  async probe(
    light: DecodedLightBlock,
    signal?: AbortSignal,
    shared?: WorkCounter,
    options?: ReceiveProbeOptions,
  ): Promise<ReceiveScanPlan> {
    const started = performance.now();
    const profile = options?.profile;
    assertNotAborted(signal);
    try {
      const count = tweakOutputCount(light.tweaks);
      if (
        count > MAX_OUTPUTS ||
        count > light.p2tr_output_count ||
        (count > 0 && light.full_output_keys === undefined && light.truncated_output_hashes.length === 0)
      )
        throw new Error('invalid receive fingerprint coverage');
      if (light.full_output_keys !== undefined) {
        const plan = await this.probeFullKeys(light, count, signal, shared, options);
        assertNotAborted(signal);
        return plan;
      }
      const fingerprints = decodeFingerprints32(light.truncated_output_hashes, count);
      if (!isHash32Hex(light.block_hash)) throw new Error('invalid receive block hash');
      const blockHash = hexToBytes(light.block_hash).reverse();
      const fingerprint = prepareTaggedHashInto('bitcoindata/light-truncated-output-hash/v1', blockHash);
      const fingerprintDigest = new Uint8Array(32);
      const budget = new ProbeWork(this.policy, signal, shared, options);
      const groups: GroupPlan[] = [];
      const backend = options?.batchBackend;
      const capacity = backend?.capacity ?? 1;
      if (backend && (backend.labelCount !== this.labelCount || !Number.isSafeInteger(capacity) || capacity < 1))
        throw new Error('invalid receive batch backend');
      let offset = 0;
      let candidateCount = 0;
      for (let base = 0; base < light.tweaks.outputCounts.length; base += capacity) {
        const size = Math.min(capacity, light.tweaks.outputCounts.length - base);
        const points = light.tweaks.compressedPoints.subarray(base * 33, (base + size) * 33);
        const rows = Array.from({ length: size }, (_, row) => {
          const index = base + row;
          const outputCount = light.tweaks.outputCounts[index];
          const values = fingerprints.subarray(offset, offset + outputCount);
          offset += outputCount;
          return {
            row,
            outputCount,
            values,
            hashes: outputCount > 8 ? new Set(values) : undefined,
            point: points.subarray(row * 33, (row + 1) * 33),
            candidates: [] as ReceiveCandidate[],
            pointHex: undefined as string | undefined,
          };
        });
        try {
          assertNotAborted(signal);
          const secretStarted = profile ? performance.now() : 0;
          // Reference mode has one row; native mode normalizes all shared points together.
          const secret = backend ? undefined : this.receiver.sharedSecret(points);
          backend?.prepare(points);
          if (profile) {
            profile.tweaks += size;
            if (backend) profile.nativeBatches++;
            profile.sharedSecretMs += performance.now() - secretStarted;
          }
          let active = rows;
          for (let k = 0; k < BIP352_K_MAX && active.length; k++) {
            active = active.filter((row) => k < row.outputCount);
            if (!active.length) break;
            const pause = budget.step(this.labelCount * active.length);
            if (pause) await pause;
            const deriveStarted = profile ? performance.now() : 0;
            const hashBefore = profile?.fingerprintMs ?? 0;
            const indices = backend ? Uint32Array.from(active, (row) => row.row) : undefined;
            const counters = backend ? new Uint32Array(active.length).fill(k) : undefined;
            const filtered =
              backend?.deriveMatches &&
              active.every((row) => row.values.length <= (backend.maxFingerprintValues ?? 0) && row.values.length > 0)
                ? backend.deriveMatches(
                    indices!,
                    counters!,
                    blockHash,
                    active.map((row) => row.values),
                  )
                : undefined;
            const packed = filtered ? undefined : backend?.derive(indices!, counters!);
            let matchIndex = 0;
            if (filtered && profile) {
              profile.fingerprints += active.length * this.labelCount;
              profile.nativeFilteredDerivations += active.length * this.labelCount;
              profile.fingerprintMs += filtered.fingerprintMs;
              profile.nativeFingerprintMs += filtered.fingerprintMs;
            }
            if (packed && packed.length !== active.length * this.labelCount * 33)
              throw new Error('invalid native candidate coverage');
            const next: typeof active = [];
            for (const [index, row] of active.entries()) {
              const before = row.candidates.length;
              const matches = (key: Uint8Array) => {
                const hashStarted = profile ? performance.now() : 0;
                fingerprint(fingerprintDigest, key.subarray(1));
                const value = fingerprint32(fingerprintDigest);
                const lookupStarted = profile ? performance.now() : 0;
                const matched = row.hashes ? row.hashes.has(value) : row.values.includes(value);
                if (profile) {
                  const finished = performance.now();
                  profile.fingerprints++;
                  profile.fingerprintHashMs += lookupStarted - hashStarted;
                  profile.fingerprintLookupMs += finished - lookupStarted;
                  profile.fingerprintMs += finished - hashStarted;
                }
                return matched;
              };
              const onMatch = (match: DerivedOutput) => {
                const candidate = this.candidate((row.pointHex ??= bytesToHex(row.point)), k, match);
                // Never consume truncated slots: only full block evidence identifies outputs.
                row.candidates.push(candidate);
              };
              if (backend && (packed || filtered)) {
                let scalar: Uint8Array | undefined;
                try {
                  const materialize = (key: Uint8Array, label: number) => {
                    scalar ??= backend.spendingScalar(row.row, k);
                    onMatch(this.receiver.materializeCandidate(key, scalar, label));
                  };
                  const first = index * this.labelCount;
                  if (filtered) {
                    let previous = first - 1;
                    while (matchIndex < filtered.matches.length) {
                      const hit = filtered.matches[matchIndex];
                      if (hit.index >= first + this.labelCount) break;
                      if (!Number.isInteger(hit.index) || hit.index <= previous || hit.key.length !== 33)
                        throw new Error('invalid native match order');
                      previous = hit.index;
                      matchIndex++;
                      // Independently check the protocol digest on hits before materializing candidates.
                      fingerprint(fingerprintDigest, hit.key.subarray(1));
                      const value = fingerprint32(fingerprintDigest);
                      if (value !== hit.fingerprint || !row.values.includes(value))
                        throw new Error('invalid native fingerprint match');
                      materialize(hit.key, hit.index - first);
                    }
                  } else {
                    for (let label = 0; label < this.labelCount; label++) {
                      const start = (first + label) * 33;
                      const key = packed!.subarray(start, start + 33);
                      if (matches(key)) materialize(key, label);
                    }
                  }
                } finally {
                  scalar?.fill(0);
                }
              } else {
                this.receiver.visitDerived(secret!, k, matches, onMatch, profile);
              }
              if (row.candidates.length !== before) next.push(row);
            }
            if (filtered && matchIndex !== filtered.matches.length) throw new Error('invalid native match order');
            if (profile) {
              profile.derivations += active.length * this.labelCount;
              profile.deriveMs += Math.max(0, performance.now() - deriveStarted - (profile.fingerprintMs - hashBefore));
            }
            active = next;
          }
          // Round-wise execution must not change the original group/label ordering.
          for (const { outputCount, candidates } of rows) {
            if (candidates.length) groups.push({ outputCount, candidates });
            candidateCount += candidates.length;
          }
        } finally {
          backend?.clear();
        }
      }
      // Preserve cancellation at the asynchronous API boundary even for tiny blocks.
      await Promise.resolve();
      assertNotAborted(signal);
      return { groups, candidateCount };
    } finally {
      if (profile) profile.probeMs += performance.now() - started;
    }
  }
}

export type ReceiveProbe = Pick<ReceiveScanner, 'probe' | 'policy'>;
