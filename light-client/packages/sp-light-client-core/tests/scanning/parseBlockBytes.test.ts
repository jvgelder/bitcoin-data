import { describe, expect, it } from 'vitest';
import { Block, Transaction } from 'bitcoinjs-lib';
import { parseBlockBytes, assertVerifiedBlock, verifyFullBlock } from 'sp-light-client-core/scanning';
import {
  BLOCK_HEADER_BYTES as HEADER,
  COMPACT_SIZE_U16_MARKER,
  COMPACT_SIZE_U32_MARKER,
} from 'sp-light-client-core/encoding';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { coinbase, lightFor, makeBlock, payment, spend } from '../support/block';

// Exercise a large body without making wall-clock timing a correctness requirement.
const MANY_TRANSACTIONS = 3000;

function sample(): Block {
  const cb = coinbase();
  cb.setWitness(0, [new Uint8Array(32)]);
  const pay = payment();
  const witnessed = Transaction.fromBuffer(spend(pay, 2).toBuffer());
  witnessed.setWitness(0, [new Uint8Array(64).fill(3)]);
  const txs = [cb, pay, spend(pay), witnessed];
  cb.addOutput(hexToBytes(`6a24aa21a9ed${bytesToHex(Block.calculateMerkleRoot(txs, true))}`), 0n);
  return makeBlock(txs);
}

describe('parseBlockBytes', () => {
  it('matches Block.fromBuffer, including witness data', () => {
    const raw = sample().toBuffer();
    const parsed = parseBlockBytes(raw);
    const reference = Block.fromBuffer(raw);
    expect(parsed.getId()).toBe(reference.getId());
    expect(parsed.toBuffer()).toEqual(raw);
    expect(parsed.transactions!.map((tx) => tx.getId())).toEqual(reference.transactions!.map((tx) => tx.getId()));
    expect(parsed.transactions![3].ins[0].witness).toEqual(reference.transactions![3].ins[0].witness);
    expect(parsed.checkTxRoots()).toBe(true);
  });

  it('rejects trailing, truncated and malformed bodies', () => {
    const raw = sample().toBuffer();
    expect(() => parseBlockBytes(Uint8Array.from([...raw, 0]))).toThrow(/trailing/);
    expect(() => parseBlockBytes(raw.subarray(0, raw.length - 1))).toThrow();
    expect(() => parseBlockBytes(raw.subarray(0, HEADER))).toThrow(/length/);
    // A one-byte count re-encoded with the 3-byte CompactSize form.
    const nonMinimal = Uint8Array.from([
      ...raw.subarray(0, HEADER),
      COMPACT_SIZE_U16_MARKER,
      raw[HEADER],
      0,
      ...raw.subarray(HEADER + 1),
    ]);
    expect(() => parseBlockBytes(nonMinimal)).toThrow(/non-minimal/);
    // 0x00ffffff transactions cannot fit in the remaining bytes.
    const huge = Uint8Array.from([
      ...raw.subarray(0, HEADER),
      COMPACT_SIZE_U32_MARKER,
      0xff,
      0xff,
      0xff,
      0x00,
      ...raw.subarray(HEADER + 1),
    ]);
    expect(() => parseBlockBytes(huge)).toThrow(/exceeds block size/);
  });

  it('binds cached transaction IDs and provenance to the verified block context', () => {
    const block = sample();
    const raw = block.toBuffer();
    const light = lightFor(block, 42, 500, []);
    const verified = verifyFullBlock(light, raw);
    expect(verified.txids).toEqual(block.transactions!.map((tx) => tx.getId()));
    expect(verified.raw).toEqual(raw);
    expect(verified.raw).not.toBe(raw);
    expect(() => assertVerifiedBlock(light, verified)).not.toThrow();
    expect(() => assertVerifiedBlock(light, { ...verified })).toThrow(/not verified/);
    for (const mismatch of [
      { height: light.height + 1 },
      { first_tid: light.first_tid + 1 },
      { p2tr_output_count: light.p2tr_output_count + 1 },
      { block_hash: '11'.repeat(32) },
      { previous_block_hash: '22'.repeat(32) },
    ])
      expect(() => assertVerifiedBlock({ ...light, ...mismatch }, verified)).toThrow(/context mismatch/);
  });

  it('parses every transaction in a large block', () => {
    const parent = payment();
    const txs = [coinbase()];
    for (let i = 0; i < MANY_TRANSACTIONS; i += 1) {
      const tx = spend(parent, i % parent.outs.length);
      tx.locktime = i;
      txs.push(tx);
    }
    const raw = makeBlock(txs).toBuffer();
    expect(parseBlockBytes(raw).transactions).toHaveLength(MANY_TRANSACTIONS + 1);
  });
});
