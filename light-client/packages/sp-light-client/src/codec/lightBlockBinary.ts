import { bytesToHex } from '@bitcoindata/common';
import { visitSpentTids } from 'sp-light-client-core/encoding';
import { Message } from 'capnp-es';
import { LightBlock } from '../generated/light.js';
import type { DecodedLightBlock, TweakColumns } from 'sp-light-client-core/types';
import { LIGHT_BLOCK_BYTES, LIGHT_BLOCK_EXPANSION_BYTES } from '../resources/index.js';

const MAX_SECTION_COUNT = 65_535;
const MAX_TID = 0xffff_ffff;

/** Preflight packed expansion and the segment table before allocating in capnp-es. */
export function validatePackedMessage(bytes: Uint8Array): number {
  if (bytes.length > LIGHT_BLOCK_BYTES) throw new Error('packed message byte limit exceeded');
  const prefix: number[] = [];
  let offset = 0;
  let expanded = 0;
  function append(value: number): void {
    expanded += 1;
    if (expanded > LIGHT_BLOCK_EXPANSION_BYTES) throw new Error('packed message expansion exceeds limit');
    if (prefix.length < 520) prefix.push(value);
  }
  while (offset < bytes.length) {
    const tag = bytes[offset++];
    for (let bit = 0; bit < 8; bit += 1) {
      if ((tag & (1 << bit)) !== 0) {
        if (offset >= bytes.length) throw new Error('truncated packed word');
        append(bytes[offset++]);
      } else append(0);
    }
    if (tag === 0 || tag === 255) {
      if (offset >= bytes.length) throw new Error('truncated packed run');
      const runBytes = bytes[offset++] * 8;
      if (expanded + runBytes > LIGHT_BLOCK_EXPANSION_BYTES) throw new Error('packed message expansion exceeds limit');
      if (tag === 255 && offset + runBytes > bytes.length) throw new Error('truncated packed literal run');
      const prefixBytes = Math.min(runBytes, 520 - prefix.length);
      for (let i = 0; i < prefixBytes; i += 1) prefix.push(tag === 0 ? 0 : bytes[offset + i]);
      if (tag === 255) offset += runBytes;
      expanded += runBytes;
    }
  }
  if (expanded < 8) throw new Error('truncated segment table');
  const view = new DataView(Uint8Array.from(prefix).buffer);
  const segments = view.getUint32(0, true) + 1;
  if (segments > 128) throw new Error('too many message segments');
  const tableBytes = Math.ceil((segments + 1) / 2) * 8;
  if (expanded < tableBytes) throw new Error('truncated segment table');
  let expected = tableBytes;
  for (let i = 0; i < segments; i += 1) expected += view.getUint32(4 + i * 4, true) * 8;
  if (expected !== expanded) throw new Error('packed message segment length mismatch');
  return expanded;
}

export { decodeSpentTids } from 'sp-light-client-core/encoding';

export function decodeBlockHash(bytes: Uint8Array): string {
  if (bytes.length !== 32) throw new Error('block hash must contain 32 bytes');
  return bytesToHex(bytes.slice().reverse());
}

type GroupedTweakFields = Pick<
  LightBlock,
  | 'tweakOutputCounts'
  | 'oneOutputTweaks'
  | 'twoOutputTweaks'
  | 'threeOutputTweaks'
  | 'outputCount'
  | 'tweaks'
  | 'tweakParity'
>;

export function decodeGroupedTweaks(
  block: GroupedTweakFields,
  maxOutputs: number,
): { tweaks: TweakColumns; outputCount: number } {
  const directory = block.tweakOutputCounts.toUint8Array();
  if (directory.length % 4 !== 0 || directory.length / 4 > MAX_SECTION_COUNT)
    throw new Error('invalid tweak directory length');
  const groups: [number, number][] = [
    [1, block.oneOutputTweaks],
    [2, block.twoOutputTweaks],
    [3, block.threeOutputTweaks],
  ];
  let previous = 3;
  for (let i = 0; i < directory.length; i += 4) {
    const count = directory[i] | (directory[i + 1] << 8);
    const number = directory[i + 2] | (directory[i + 3] << 8);
    if (count <= previous || number === 0)
      throw new Error('exceptional groups must have ascending counts >= 4 and positive tweak counts');
    previous = count;
    groups.push([count, number]);
  }
  const tweakCount = groups.reduce((total, [, number]) => total + number, 0);
  const outputCount = groups.reduce((total, [count, number]) => total + count * number, 0);
  if (tweakCount > MAX_SECTION_COUNT || outputCount > MAX_SECTION_COUNT || outputCount > maxOutputs)
    throw new Error('tweak output count overflow');
  if (outputCount !== block.outputCount) throw new Error('output count coverage mismatch');
  const x = block.tweaks.toUint8Array(),
    parity = block.tweakParity.toUint8Array();
  if (x.length !== tweakCount * 32) throw new Error('invalid tweak x coordinate length');
  if (parity.length !== Math.ceil(tweakCount / 8)) throw new Error('invalid parity length');
  if (tweakCount % 8 && parity[parity.length - 1] & ((1 << (8 - (tweakCount % 8))) - 1))
    throw new Error('nonzero parity padding');
  const outputCounts = new Uint16Array(tweakCount);
  const compressedPoints = new Uint8Array(tweakCount * 33);
  let slot = 0;
  for (const [count, number] of groups) {
    outputCounts.fill(count, slot, slot + number);
    for (let i = 0; i < number; i += 1, slot += 1) {
      const odd = (parity[slot >>> 3] >>> (7 - (slot & 7))) & 1;
      compressedPoints[slot * 33] = 2 + odd;
      compressedPoints.set(x.subarray(slot * 32, slot * 32 + 32), slot * 33 + 1);
    }
  }
  return { tweaks: { outputCounts, compressedPoints }, outputCount };
}

export function decodeLightBlock(bytes: Uint8Array): DecodedLightBlock {
  validatePackedMessage(bytes);
  const block = new Message(bytes.slice().buffer).getRoot(LightBlock);
  const nextTid = block.firstTid + block.p2trOutputCount;
  if (nextTid > MAX_TID) throw new Error('P2TR tID range overflow');
  const { tweaks, outputCount } = decodeGroupedTweaks(block, block.p2trOutputCount);
  const full = block.fullOutputKeys.toUint8Array();
  if (full.length !== 0 && full.length !== outputCount * 32) throw new Error('full output key length mismatch');
  const fingerprints = block.truncatedOutputHashes.toUint8Array();
  if (full.length && fingerprints.length !== 0) throw new Error('mixed full and truncated output representations');
  if (!full.length && fingerprints.length !== outputCount * 4)
    throw new Error('fingerprint length mismatch or missing output representation');
  const spent = block.spentTids.toUint8Array();
  visitSpentTids(spent, block.spentTidCount, undefined, nextTid);
  return {
    height: block.height,
    block_hash: decodeBlockHash(block.blockHash.toUint8Array()),
    previous_block_hash: decodeBlockHash(block.previousBlockHash.toUint8Array()),
    first_tid: block.firstTid,
    p2tr_output_count: block.p2trOutputCount,
    tweaks,
    ...(full.length ? { full_output_keys: new Uint8Array(full) } : {}),
    truncated_output_hash_bytes: fingerprints.length,
    truncated_output_hashes: new Uint8Array(fingerprints),
    spent_count: block.spentTidCount,
    spent_id_bytes: spent.length,
    spent_ids: new Uint8Array(spent),
  };
}
