import { blockSpentTids, tweakEntries } from 'sp-light-client-core/encoding';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { decodeFingerprints } from 'sp-light-client-core/fingerprints';
import { decodeLightBlock, decodeSpentTids, validatePackedMessage } from 'sp-light-client/codec';
import { parseBinaryRangeFrame } from 'sp-light-client/codec';

const fixture = new Uint8Array(
  readFileSync(new URL('../../../../../tests/fixtures/light-block.capnp', import.meta.url)),
);
function altered(change: (block: LightBlock) => void): Uint8Array {
  const message = new Message();
  message.setRoot(new Message(fixture.slice().buffer).getRoot(LightBlock));
  change(message.getRoot(LightBlock));
  return new Uint8Array(message.toPackedArrayBuffer());
}

describe('packed server contract', () => {
  it('decodes an independently generated fixture, bucket ordering and both parities', () => {
    const block = decodeLightBlock(fixture);
    expect(block.height).toBe(42);
    expect(block.first_tid).toBe(100);
    expect(block.p2tr_output_count).toBe(7);
    expect(Array.from(tweakEntries(block.tweaks), (tx) => [tx.output_count, tx.tweak.slice(0, 2)])).toEqual([
      [1, '02'],
      [1, '03'],
      [2, '03'],
    ]);
    expect(Array.from(blockSpentTids(block))).toEqual([0, 99, 102]);
    expect(block.block_hash.startsWith('1f1e1d')).toBe(true);
    expect(block.truncated_output_hashes).toHaveLength(4 * 4);
  });
  it('parses the exact eight-byte Rust range envelope', () => {
    const bytes = new Uint8Array(readFileSync(new URL('../../../../../tests/fixtures/range.bin', import.meta.url)));
    expect(decodeLightBlock(parseBinaryRangeFrame(bytes).messages[0]).height).toBe(42);
    expect(() => parseBinaryRangeFrame(bytes.slice(0, -1))).toThrow('truncated');
    expect(() => parseBinaryRangeFrame(new Uint8Array([...bytes, 0]))).toThrow('trailing');
  });
  it('bounds the frame count and rejects missing lengths and empty messages', () => {
    // 262,145 = RANGE_MESSAGES + 1: the count is bounded by range bytes / 64.
    const frame = new Uint8Array([66, 68, 83, 82, 1, 0, 4, 0]);
    expect(() => parseBinaryRangeFrame(frame)).toThrow('limit');
    frame[4] = 1;
    frame[5] = 0;
    frame[6] = 0;
    expect(() => parseBinaryRangeFrame(frame)).toThrow('length');
    expect(() => parseBinaryRangeFrame(new Uint8Array([...frame, 0, 0, 0, 0]))).toThrow('empty');
  });
  it('rejects invalid parity padding and lengths', () => {
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b.tweakParity.toUint8Array()[0] |= 1;
        }),
      ),
    ).toThrow('padding');
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b._disownTweakParity();
          b._initTweakParity(0);
        }),
      ),
    ).toThrow('parity length');
  });
  it('rejects invalid bucket order, output totals and tID arithmetic', () => {
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b.outputCount = 1;
        }),
      ),
    ).toThrow('coverage');
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b.p2trOutputCount = 1;
        }),
      ),
    ).toThrow('overflow');
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b.firstTid = 0xffff_ffff;
        }),
      ),
    ).toThrow('overflow');
    expect(
      decodeLightBlock(
        altered((b) => {
          b.height = 0xffff_ffff;
        }),
      ).height,
    ).toBe(0xffff_ffff);
  });
  it('rejects malformed hashes and fingerprints', () => {
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b._initBlockHash(31);
        }),
      ),
    ).toThrow();
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b._initTruncatedOutputHashes(0);
        }),
      ),
    ).toThrow('representation');
    expect(() =>
      decodeLightBlock(
        altered((b) => {
          b._initTruncatedOutputHashes(17);
        }),
      ),
    ).toThrow('representation');
  });
  it('decodes MSB-first fingerprints at byte boundaries and wide widths', () => {
    expect(decodeFingerprints(new Uint8Array([0xa0]), 3, 2)).toEqual([5n, 0n]);
    expect(decodeFingerprints(new Uint8Array([0x80, 0, 0, 0, 0, 0, 0, 0, 0]), 65, 1)).toEqual([1n << 64n]);
    expect(decodeFingerprints(new Uint8Array(), 0, 0)).toEqual([]);
    expect(() => decodeFingerprints(new Uint8Array([0xa1]), 3, 2)).toThrow('padding');
  });
  it('rejects truncated, surplus and overflowing spent streams', () => {
    expect(decodeSpentTids(new Uint8Array([0x80]), 1)).toEqual([0]);
    expect(() => decodeSpentTids(new Uint8Array([0x81]), 1)).toThrow('padding');
    expect(() => decodeSpentTids(new Uint8Array([0x80, 0]), 1)).toThrow('length');
    expect(() => decodeSpentTids(new Uint8Array(), 1)).toThrow('truncated');
    expect(decodeSpentTids(new Uint8Array([4, 32, 0, 0, 0, 0]), 1)).toEqual([0xffff_ffff]);
    expect(() => decodeSpentTids(new Uint8Array([4, 32, 0, 0, 0, 16]), 2)).toThrow('overflow');
  });
  it('rejects packed truncation and extra segments before parser allocation', () => {
    expect(() => validatePackedMessage(fixture.slice(0, -1))).toThrow();
    expect(() => validatePackedMessage(new Uint8Array([...fixture, 0, 0]))).toThrow('length');
    expect(() => validatePackedMessage(new Uint8Array([255]))).toThrow('truncated');
    expect(() => validatePackedMessage(new Uint8Array([1, 128]))).toThrow('segments');
  });
});

it('independent width boundaries preserve UInt32 anchors and UInt16 counters', () => {
  const bytes = new Uint8Array(
    readFileSync(new URL('../../../../../tests/fixtures/light-widths.capnp', import.meta.url)),
  );
  const block = new Message(bytes.slice().buffer).getRoot(LightBlock);
  expect(block.height).toBe(0xffff_ffff);
  expect(block.firstTid).toBe(0x1234_5678);
  expect(block.p2trOutputCount).toBe(0xffff);
  // tests/generate-fixed-fingerprint-fixtures.mjs writes a consistent empty spend stream.
  expect(block.spentTidCount).toBe(0);
  expect(decodeLightBlock(bytes).height).toBe(0xffff_ffff);
});
