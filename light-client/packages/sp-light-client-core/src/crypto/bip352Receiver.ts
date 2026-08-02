import * as ecc from 'tiny-secp256k1';
import { Point, mod, pointFromCompressed, multiplyCompressedPoint, scalarToBytes32, secretToScalar } from './secp.js';
import { bip352LabelTweak, bip352SharedSecretTweak } from './bip352.js';
import { bytesToHex } from '@bitcoindata/common';

interface ReceiveLabel {
  label?: number;
  scalar: bigint;
  point: Point;
  uncompressed: Uint8Array;
}

export interface DerivedOutput {
  publicKey: Uint8Array;
  spendTweak: Uint8Array;
  label?: number;
}

/** Internal cached key representation. Scanners must not perform curve arithmetic on it. */
export type PreparedOutputKey = Point;

export function prepareOutputKey(xOnly: Uint8Array): PreparedOutputKey | undefined {
  const compressed = new Uint8Array(33);
  compressed[0] = 2;
  compressed.set(xOnly, 1);
  try {
    return pointFromCompressed(compressed);
  } catch {
    return undefined;
  } // Bitcoin permits unspendable P2TR x coordinates.
}

export interface ReceiveDerivationProfile {
  sharedHashMs: number;
  generatorMs: number;
  pointAddMs: number;
}

function derivedOutput(publicKey: Uint8Array, scalar: Uint8Array, label: ReceiveLabel): DerivedOutput {
  return {
    publicKey,
    spendTweak:
      label.scalar === 0n
        ? scalar.slice()
        : scalarToBytes32(mod(secretToScalar(scalar, 'shared-secret tweak') + label.scalar)),
    label: label.label,
  };
}

/** BIP352 cryptographic implementation boundary. Replace operations here when native
 * tiny-secp256k1 BIP352 bindings are available; no server or scanning policy belongs here.
 */
export class Bip352Receiver {
  private readonly scanSecret: Uint8Array;
  private readonly spendPoint: Point;
  private readonly labels: ReceiveLabel[];
  // Synchronous scratch: consumed by the hash before any caller callback runs.
  private readonly counter = new Uint8Array(4);

  constructor(scanSecret: Uint8Array, spendPublicKey: Uint8Array) {
    secretToScalar(scanSecret, 'scan key');
    this.scanSecret = scanSecret.slice();
    this.spendPoint = pointFromCompressed(spendPublicKey);
    this.labels = [{ scalar: 0n, point: this.spendPoint, uncompressed: this.spendPoint.toBytes(false) }];
  }

  addLabel(label: number): void {
    const scalar = bip352LabelTweak(this.scanSecret, label);
    const point = this.spendPoint.add(Point.BASE.multiply(scalar));
    if (point.is0()) throw new Error('labeled spend key is infinity');
    this.labels.push({ label, scalar, point, uncompressed: point.toBytes(false) });
  }

  get labelCount(): number {
    return this.labels.length;
  }

  /** Native batch initialization must use the exact same label order as visitDerived. */
  packedLabelPoints(): Uint8Array {
    const points = new Uint8Array(this.labels.length * 33);
    for (const [index, label] of this.labels.entries()) points.set(label.point.toBytes(true), index * 33);
    return points;
  }

  materializeCandidate(key: Uint8Array, scalar: Uint8Array, labelIndex: number): DerivedOutput {
    return derivedOutput(key, scalar, this.labels[labelIndex]);
  }

  sharedSecret(scanPoint: Uint8Array): Uint8Array {
    return multiplyCompressedPoint(scanPoint, this.scanSecret);
  }

  private sharedSecretTweak(sharedSecret: Uint8Array, k: number, profile?: ReceiveDerivationProfile): Uint8Array {
    const started = profile ? performance.now() : 0;
    const scalar = bip352SharedSecretTweak(sharedSecret, k, this.counter);
    if (profile) profile.sharedHashMs += performance.now() - started;
    return scalar;
  }

  /** Keep intermediate points uncompressed and avoid wrapper/copy/closure allocations
   * for misses. The library still validates scalar and point encodings. */
  visitDerived(
    sharedSecret: Uint8Array,
    k: number,
    matches: (key: Uint8Array) => boolean,
    onMatch: (output: DerivedOutput) => void,
    profile?: ReceiveDerivationProfile,
  ): void {
    const scalar = this.sharedSecretTweak(sharedSecret, k, profile);
    const started = profile ? performance.now() : 0;
    const tweakPoint = ecc.pointFromScalar(scalar, false);
    if (profile) profile.generatorMs += performance.now() - started;
    if (!tweakPoint) throw new Error('invalid scalar: out of range');
    for (const label of this.labels) {
      const addStarted = profile ? performance.now() : 0;
      const key = ecc.pointAdd(label.uncompressed, tweakPoint, true);
      if (profile) profile.pointAddMs += performance.now() - addStarted;
      if (!key) throw new Error('receive output key is infinity');
      if (matches(key)) onMatch(derivedOutput(key, scalar, label));
    }
  }

  /** Build the label lookup once per probe, then one tweak point per k. Both output
   * parities must be checked because the transaction carries an x-only key.
   */
  createOutputMatcher(): (
    sharedSecret: Uint8Array,
    k: number,
    profile?: ReceiveDerivationProfile,
  ) => (point: PreparedOutputKey) => DerivedOutput | undefined {
    const labels = new Map<string, ReceiveLabel>();
    for (const label of this.labels) labels.set(bytesToHex(label.point.toBytes(true)), label);
    return (sharedSecret, k, profile) => {
      const scalar = this.sharedSecretTweak(sharedSecret, k, profile);
      const started = profile ? performance.now() : 0;
      const tweak = Point.BASE.multiplyBytes(scalar);
      if (profile) profile.generatorMs += performance.now() - started;
      return (point) => {
        for (const signed of [point, point.negate()]) {
          const difference = signed.subtract(tweak);
          if (difference.is0()) continue;
          const label = labels.get(bytesToHex(difference.toBytes(true)));
          if (label) return derivedOutput(signed.toBytes(true), scalar, label);
        }
      };
    };
  }
}
