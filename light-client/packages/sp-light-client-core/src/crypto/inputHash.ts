import type { Point } from './secp.js';
import { secretToScalar } from './secp.js';
import { taggedHash } from './hash.js';
import { hexToBytes } from '@bitcoindata/common';

export interface Outpoint {
  /** Transaction id in display (big-endian hex) form. */
  txid: string;
  vout: number;
}

/** 36-byte consensus serialization: little-endian txid || little-endian vout. */
export function serializeOutpoint(outpoint: Outpoint): Uint8Array {
  const txid = hexToBytes(outpoint.txid);
  if (txid.length !== 32) throw new Error('Outpoint txid must be 32 bytes.');
  if (!Number.isInteger(outpoint.vout) || outpoint.vout < 0 || outpoint.vout > 0xffffffff) {
    throw new Error('Outpoint vout must be a uint32.');
  }
  const bytes = new Uint8Array(36);
  bytes.set(txid.reverse(), 0);
  new DataView(bytes.buffer).setUint32(32, outpoint.vout, true);
  return bytes;
}

function lexicographicallySmallest(outpoints: Uint8Array[]): Uint8Array {
  let smallest = outpoints[0];
  for (const candidate of outpoints.slice(1)) {
    for (let i = 0; i < 36; i += 1) {
      if (candidate[i] < smallest[i]) {
        smallest = candidate;
        break;
      }
      if (candidate[i] > smallest[i]) break;
    }
  }
  return smallest;
}

/**
 * input_hash = hash_BIP0352/Inputs(outpoint_L || A_sum), a strict scalar.
 * `outpoints` must cover ALL transaction inputs (eligible or not), while
 * `summedEligiblePublicKeys` is the sum over eligible inputs only.
 */
export function computeInputHash(outpoints: Outpoint[], summedEligiblePublicKeys: Point): bigint {
  if (outpoints.length === 0) throw new Error('At least one outpoint is required for the input hash.');
  const smallest = lexicographicallySmallest(outpoints.map(serializeOutpoint));
  const hash = taggedHash('BIP0352/Inputs', smallest, summedEligiblePublicKeys.toBytes(true));
  return secretToScalar(hash, 'BIP-352 input hash');
}
