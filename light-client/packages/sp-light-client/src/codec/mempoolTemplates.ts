import { Message } from 'capnp-es';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { MAX_MONEY_SAT, tweakEntries } from 'sp-light-client-core/encoding';
import { pointFromCompressed } from 'sp-light-client-core/crypto';
import { MEMPOOL_MAX_OUTPUTS, MEMPOOL_MAX_SPENDS } from '../resources/index.js';
import type { MempoolMatchSnapshot } from 'sp-light-client-core/scanning';
import { MempoolLightBlock } from '../generated/light.js';
import { decodeBlockHash, decodeGroupedTweaks, decodeSpentTids, validatePackedMessage } from './lightBlockBinary.js';

export type MempoolTemplateSnapshot = MempoolMatchSnapshot;
export type MempoolTemplateState = Pick<
  MempoolMatchSnapshot,
  'rpcTipHash' | 'observedAt' | 'expiresAt' | 'pendingSpentIds'
>;

/** Decode a complete packed snapshot. Age is supplied by the HTTP response, not the payload. */
export function parseMempoolTemplate(
  bytes: Uint8Array,
  age: number,
  maxAge: number,
  now = Date.now() / 1000,
): MempoolTemplateSnapshot {
  if (
    !Number.isFinite(now) ||
    !Number.isInteger(age) ||
    age < 0 ||
    !Number.isInteger(maxAge) ||
    maxAge < 1 ||
    maxAge > 300 ||
    age >= maxAge
  )
    throw new Error('invalid or stale mempool age');
  validatePackedMessage(bytes);
  const block = new Message(bytes.slice().buffer).getRoot(MempoolLightBlock);
  const { tweaks, outputCount } = decodeGroupedTweaks(block, MEMPOOL_MAX_OUTPUTS);
  const hashes = block.truncatedOutputHashes.toUint8Array();
  const amounts = block.amounts.toUint8Array();
  if (hashes.length !== outputCount * 16 || amounts.length !== outputCount * 8)
    throw new Error('mempool output column length mismatch');
  if (block.spentTidCount > MEMPOOL_MAX_SPENDS) throw new Error('mempool spent count exceeds limit');
  const pendingSpentIds = decodeSpentTids(block.spentTids.toUint8Array(), block.spentTidCount);
  const view = new DataView(amounts.buffer, amounts.byteOffset, amounts.byteLength);
  let slot = 0;
  const groups = Array.from(tweakEntries(tweaks), (entry) => {
    pointFromCompressed(hexToBytes(entry.tweak));
    let sum = 0n;
    const outputs = Array.from({ length: entry.output_count }, () => {
      const value = view.getBigUint64(slot * 8, true);
      sum += value;
      if (sum > MAX_MONEY_SAT) throw new Error('mempool amount exceeds money range');
      const fingerprint = bytesToHex(hashes.subarray(slot * 16, ++slot * 16));
      return { fingerprint, valueSat: Number(value) };
    });
    return { scanPoint: entry.tweak, outputs };
  });
  const observedAt = now - age;
  return {
    rpcTipHash: decodeBlockHash(block.tipHash.toUint8Array()),
    observedAt,
    expiresAt: observedAt + maxAge,
    groups,
    pendingSpentIds,
  };
}
