import { blockSpentTids, packTweakEntries, tweakEntries } from 'sp-light-client-core/encoding';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeFingerprints } from 'sp-light-client-core/fingerprints';
import { decodeLightBlock, decodeSpentTids } from 'sp-light-client/codec';
import { parseBinaryRangeFrame } from 'sp-light-client/codec';
import { hasOutputFingerprint } from 'sp-light-client-core/scanning';

interface ExpectedBlock {
  height: number;
  block_hash: string;
  previous_block_hash: string;
  first_tid: number;
  p2tr_output_count: number;
  tweaks: { output_count: number; tweak: string }[];
  output_offsets?: number[];
  fingerprint_bits: number;
  fingerprint_hex: string;
  fingerprints: string[];
  spent_ids: number[];
  spent_hex: string;
}
interface Contract {
  version: number;
  cases: { name: string; blocks: ExpectedBlock[] }[];
  blocks: { groups: { outputs: { key: string }[] }[] }[];
  spent_vectors: { ids: number[]; hex: string }[];
  fingerprint_vectors: { width: number; keys: string[]; hex: string; values: string[] }[];
  invalid_spent_vectors: { hex: string; count: number; error: string }[];
  invalid_fingerprint_vectors: { hex: string; width: number; count: number; error: string }[];
}
const base = new URL('../../../../../tests/fixtures/shared-v1/', import.meta.url);
const oracle: Contract = JSON.parse(readFileSync(new URL('expectations.json', base), 'utf8'));
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, base)));
const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));

function check(bytes: Uint8Array, expected: ExpectedBlock): void {
  // Assert the complete decoder result, including byte order, anchors, counts,
  // original output counts and the exact packed codec payloads.
  const block = decodeLightBlock(bytes);
  expect(block).toEqual({
    height: expected.height,
    block_hash: expected.block_hash,
    previous_block_hash: expected.previous_block_hash,
    first_tid: expected.first_tid,
    p2tr_output_count: expected.p2tr_output_count,
    tweaks: packTweakEntries(expected.tweaks),
    truncated_output_hash_bytes: expected.fingerprint_hex.length / 2,
    truncated_output_hashes: fromHex(expected.fingerprint_hex),
    spent_count: expected.spent_ids.length,
    spent_id_bytes: expected.spent_hex.length / 2,
    spent_ids: new Uint8Array(Buffer.from(expected.spent_hex, 'hex')),
  });
  expect(block.spent_ids.buffer.byteLength).toBe(block.spent_ids.byteLength);
  expect(block.spent_ids.buffer).not.toBe(bytes.buffer);
  expect(block.spent_ids.buffer).not.toBe(block.truncated_output_hashes.buffer);
  expect(Array.from(blockSpentTids(block))).toEqual(expected.spent_ids);
  expect(
    decodeFingerprints(block.truncated_output_hashes, 32, expected.fingerprints.length).map((value) =>
      value.toString(16),
    ),
  ).toEqual(expected.fingerprints);
}

describe('shared encoder/server/client contract v1', () => {
  for (const scenario of oracle.cases) {
    it(`decodes production payloads and range frame: ${scenario.name}`, () => {
      const frame = read(`${scenario.name}.range`);
      const messages = parseBinaryRangeFrame(frame).messages;
      expect(messages).toHaveLength(scenario.blocks.length);
      scenario.blocks.forEach((block, index) => {
        const standalone = read(`${scenario.name}-${block.height}.capnp`);
        expect(messages[index]).toEqual(standalone);
        check(messages[index], block);
      });
      // The same production frame is used as the seed for transport failures.
      expect(() => parseBinaryRangeFrame(frame.slice(0, -1))).toThrow('truncated');
      expect(() => parseBinaryRangeFrame(new Uint8Array([...frame, 0]))).toThrow('trailing');
      const wrongMagic = frame.slice();
      wrongMagic[0] ^= 1;
      expect(() => parseBinaryRangeFrame(wrongMagic)).toThrow('magic');
    });
  }
  it('accepts the production empty-range envelope', () => {
    expect(parseBinaryRangeFrame(read('empty.range'))).toEqual({ messages: [] });
  });
  for (const vector of oracle.spent_vectors) {
    it(`decodes shared spent IDs ${JSON.stringify(vector.ids)}`, () => {
      expect(decodeSpentTids(fromHex(vector.hex), vector.ids.length)).toEqual(vector.ids);
    });
  }
  for (const vector of oracle.fingerprint_vectors) {
    it(`decodes and matches independent fingerprints at width ${vector.width}`, () => {
      expect(
        decodeFingerprints(fromHex(vector.hex), vector.width, vector.keys.length).map((value) => value.toString(16)),
      ).toEqual(vector.values);
      if (vector.width !== 32) return;
      const seed = decodeLightBlock(read('baseline-fingerprints-100.capnp'));
      const tweak = tweakEntries(seed.tweaks).next().value!.tweak;
      const block = {
        ...seed,
        tweaks: packTweakEntries(vector.keys.map(() => ({ output_count: 1, tweak }))),
        truncated_output_hashes: fromHex(vector.hex),
        truncated_output_hash_bytes: vector.hex.length / 2,
      };
      for (const key of vector.keys) expect(hasOutputFingerprint(block, `5120${key}`)).toBe(true);
    });
  }
  it('rejects malformed shared codec vectors', () => {
    for (const vector of oracle.invalid_spent_vectors) {
      expect(() => decodeSpentTids(fromHex(vector.hex), vector.count)).toThrow(vector.error);
    }
    for (const vector of oracle.invalid_fingerprint_vectors) {
      expect(() => decodeFingerprints(fromHex(vector.hex), vector.width, vector.count)).toThrow(vector.error);
    }
  });
});
