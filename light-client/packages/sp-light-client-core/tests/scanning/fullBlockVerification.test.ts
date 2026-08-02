import type { Transaction } from 'bitcoinjs-lib';
import { describe, expect, it } from 'vitest';
import { hexToBytes } from '@bitcoindata/common';
import { recoverMatches, verifyFullBlock, p2trOutputScripts } from 'sp-light-client-core/scanning';
import {
  coinbase,
  lightFor,
  makeBlock,
  payment,
  scriptA,
  scriptB,
  scriptC,
  spend,
  witnessBlock,
} from '../support/block';

function checked(txs: Transaction[]) {
  const block = makeBlock(txs);
  return () => verifyFullBlock(lightFor(block), block.toBuffer());
}

describe('full-block structural verification', () => {
  it('extracts Taproot scripts in original output order, preserving duplicates', () => {
    const tx = payment();
    expect(p2trOutputScripts(tx)).toEqual([scriptA, scriptA, scriptB]);
  });
  it('checks amounts in unrelated non-P2TR outputs and transaction totals', () => {
    const tx = payment();
    tx.outs[1].value = 2_100_000_000_000_001n;
    expect(checked([coinbase(), tx])).toThrow('output amount');
    tx.outs[1].value = 2_100_000_000_000_000n;
    expect(checked([coinbase(), tx])).toThrow('output amount');
  });
  it('checks empty output lists and malformed coinbase scripts', () => {
    const tx = payment();
    tx.outs = [];
    expect(checked([coinbase(), tx])).toThrow('empty transaction');
    for (const length of [1, 101]) {
      const cb = coinbase();
      cb.ins[0].script = new Uint8Array(length);
      expect(checked([cb, payment()])).toThrow('coinbase script');
    }
  });
  it('rejects null inputs in a transaction that is not coinbase', () => {
    const tx = payment();
    tx.addInput(new Uint8Array(32), 0xffff_ffff);
    expect(checked([coinbase(), tx])).toThrow('null non-coinbase');
  });
  it('rejects duplicate inputs within a transaction and across transactions', () => {
    const tx = payment();
    tx.addInput(tx.ins[0].hash, tx.ins[0].index);
    expect(checked([coinbase(), tx])).toThrow('duplicate spending outpoint');
    const a = payment();
    const b = payment();
    b.outs[0].value += 1n;
    expect(checked([coinbase(), a, b])).toThrow('duplicate spending outpoint');
  });
  it('rejects reversed same-block dependencies, missing vouts and immature coinbase spends', () => {
    const parent = payment();
    expect(checked([coinbase(), spend(parent), parent])).toThrow('precedes its parent');
    expect(checked([coinbase(), parent, spend(parent, parent.outs.length)])).toThrow('index out of range');
    const cb = coinbase();
    expect(checked([cb, spend(cb)])).toThrow('coinbase spend');
    expect(checked([coinbase(), parent, spend(parent)])).not.toThrow();
  });
  it('uses the highest matching witness commitment output', () => {
    const valid = witnessBlock();
    const cb = valid.transactions![0];
    const wrong = { script: hexToBytes(`6a24aa21a9ed${'00'.repeat(32)}`), value: 0n };
    cb.outs.splice(cb.outs.length - 1, 0, wrong);
    const goodBlock = makeBlock(valid.transactions!);
    expect(() => verifyFullBlock(lightFor(goodBlock), goodBlock.toBuffer())).not.toThrow();
    cb.outs.push(wrong);
    const badBlock = makeBlock(valid.transactions!);
    expect(() => verifyFullBlock(lightFor(badBlock), badBlock.toBuffer())).toThrow('commitment');
  });
  it('rejects witness data with no commitment and malformed reserved values', () => {
    const tx = payment();
    tx.setWitness(0, [new Uint8Array([1])]);
    expect(checked([coinbase(), tx])).toThrow('commitment');
    for (const witness of [[new Uint8Array(31)], [new Uint8Array(32), new Uint8Array(1)]]) {
      const block = witnessBlock();
      block.transactions![0].setWitness(0, witness);
      expect(() => verifyFullBlock(lightFor(block), block.toBuffer())).toThrow('witness reserved');
    }
  });
  it('rejects nonminimal block transaction counts', () => {
    const block = makeBlock([coinbase(), payment()]);
    const raw = block.toBuffer();
    const nonminimal = new Uint8Array([...raw.slice(0, 80), 0xfd, 2, 0, ...raw.slice(81)]);
    expect(() => verifyFullBlock(lightFor(block), nonminimal)).toThrow('noncanonical');
  });
});

describe('canonical all-P2TR tID reconstruction', () => {
  it('counts coinbase, filtered and unrelated outputs in transaction/vout order', () => {
    const cb = coinbase();
    cb.addOutput(hexToBytes(scriptA), 1n);
    const unrelated = payment();
    unrelated.ins[0].hash = new Uint8Array(32).fill(0x22);
    unrelated.outs = [
      { script: hexToBytes(scriptB), value: 1n },
      { script: new Uint8Array([0x6a]), value: 0n },
    ];
    const owned = payment();
    const block = makeBlock([cb, unrelated, owned]);
    // The served candidate order and coverage deliberately differ from full-block order.
    const light = lightFor(block, 42, 1000, [scriptB]);
    const outputs = recoverMatches(light, verifyFullBlock(light, block.toBuffer()), [scriptA, scriptC]);
    expect(outputs.map((o) => [o.tid, o.vout, o.coinbase])).toEqual([
      [1000, 0, true],
      [1001, 1, true],
      [1003, 0, false],
      [1004, 2, false],
    ]);
    expect(light.p2tr_output_count).toBe(6);
  });
  it('supports empty-P2TR blocks and the final valid exclusive u32 anchor', () => {
    const cb = coinbase();
    cb.outs[0].script = new Uint8Array([0x6a]);
    const empty = makeBlock([cb]);
    expect(
      recoverMatches(
        lightFor(empty, 42, 0xffff_ffff, []),
        verifyFullBlock(lightFor(empty, 42, 0xffff_ffff, []), empty.toBuffer()),
        [scriptA],
      ),
    ).toEqual([]);
    const block = makeBlock([coinbase()]);
    const light = lightFor(block, 42, 0xffff_fffe, []);
    expect(recoverMatches(light, verifyFullBlock(light, block.toBuffer()), [scriptC])[0].tid).toBe(0xffff_fffe);
    expect(() => verifyFullBlock({ ...light, first_tid: 0xffff_ffff }, block.toBuffer())).toThrow('anchor');
    expect(() => verifyFullBlock({ ...light, first_tid: -1 }, block.toBuffer())).toThrow('anchor');
    expect(() => verifyFullBlock({ ...light, p2tr_output_count: -1 }, block.toBuffer())).toThrow('anchor');
  });
});
