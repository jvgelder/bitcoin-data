import { crypto as bitcoinCrypto } from 'bitcoinjs-lib';
import { describe, expect, it } from 'vitest';
import { NUMS_H_X_HEX, Point } from 'sp-light-client-core/crypto';
import { concatBytes, hexToBytes } from '@bitcoindata/common';
import { computeReceiveScanPoint } from 'sp-light-client-core/scanning';
import { coinbase } from '../support/block';
import { key, tr, wpkh, pkh, push, inputTx, expectedPoint } from '../support/inputs';
import { TEST_SCAN_POLICY, TestCounter } from '../support/scanPolicy';

describe('BIP352 eligible input extraction', () => {
  it('derives the same point for P2TR, P2WPKH, nested P2WPKH and nonstandard P2PKH', async () => {
    for (const type of ['tr', 'wpkh', 'nested', 'pkh']) {
      const tx = inputTx();
      let script: Uint8Array;
      if (type === 'tr') script = tr();
      else if (type === 'pkh') {
        script = pkh();
        tx.ins[0].script = concatBytes(new Uint8Array([0x75, 76, 33]), key(), new Uint8Array([0x61]));
      } else {
        script = wpkh();
        tx.setWitness(0, [new Uint8Array(64), key()]);
        if (type === 'nested') {
          tx.ins[0].script = push(script);
          script = concatBytes(new Uint8Array([0xa9, 20]), bitcoinCrypto.hash160(script), new Uint8Array([0x87]));
        }
      }
      expect(await computeReceiveScanPoint(tx, [script], TEST_SCAN_POLICY)).toBe(expectedPoint(tx, [key()]));
    }
  });
  it('uses even-Y Taproot output keys, including script paths and annexes', async () => {
    const tx = inputTx(),
      control = concatBytes(new Uint8Array([0xc0]), key(3n).subarray(1));
    for (const witness of [
      [new Uint8Array(64)],
      [new Uint8Array(64), new Uint8Array([0x50])],
      [new Uint8Array([0x51]), control],
      [new Uint8Array([0x51]), control, new Uint8Array([0x50, 7])],
    ]) {
      tx.setWitness(0, witness);
      expect(await computeReceiveScanPoint(tx, [tr(6n)], TEST_SCAN_POLICY)).toBe(
        expectedPoint(tx, [concatBytes(new Uint8Array([2]), key(6n).subarray(1))]),
      );
    }
  });
  it('skips NUMS H script-path inputs, with and without annex, but keeps their outpoint', async () => {
    const tx = inputTx(2),
      control = concatBytes(new Uint8Array([0xc0]), hexToBytes(NUMS_H_X_HEX));
    for (const annex of [false, true]) {
      tx.setWitness(0, [new Uint8Array([0x51]), control, ...(annex ? [new Uint8Array([0x50])] : [])]);
      expect(await computeReceiveScanPoint(tx, [tr(2n), tr()], TEST_SCAN_POLICY)).toBe(expectedPoint(tx, [key()]));
    }
    tx.setWitness(0, [new Uint8Array(64)]);
    expect(await computeReceiveScanPoint(tx, [tr(2n), tr()], TEST_SCAN_POLICY)).toBe(
      expectedPoint(tx, [key(2n), key()]),
    );
  });
  it('includes ineligible inputs in the smallest serialized outpoint hash', async () => {
    const tx = inputTx(2);
    tx.ins[0].hash.fill(0); // Smallest input is not eligible.
    expect(await computeReceiveScanPoint(tx, [new Uint8Array([0x6a]), tr()], TEST_SCAN_POLICY)).toBe(
      expectedPoint(tx, [key()]),
    );
    const reverse = tx.clone();
    reverse.ins.reverse();
    expect(await computeReceiveScanPoint(reverse, [tr(), new Uint8Array([0x6a])], TEST_SCAN_POLICY)).toBe(
      expectedPoint(tx, [key()]),
    );
    const one = inputTx();
    one.ins[0] = tx.ins[1];
    expect(await computeReceiveScanPoint(tx, [new Uint8Array([0x6a]), tr()], TEST_SCAN_POLICY)).not.toBe(
      expectedPoint(one, [key()]),
    );
  });
  it('rejects missing prevouts and skips future witness versions across mixed inputs', async () => {
    const tx = inputTx(2);
    await expect(computeReceiveScanPoint(tx, [tr()], TEST_SCAN_POLICY)).rejects.toThrow('incomplete');
    for (let version = 2; version <= 16; version++)
      expect(
        await computeReceiveScanPoint(tx, [tr(), new Uint8Array([0x50 + version, 2, 1, 2])], TEST_SCAN_POLICY),
      ).toBeNull();
    expect(await computeReceiveScanPoint(tx, [tr(), new Uint8Array([0x52, 3, 1, 2])], TEST_SCAN_POLICY)).not.toBeNull(); // Not a witness program.
  });
  it('does not use wrong-hash, uncompressed or malformed script pushes as keys', async () => {
    const tx = inputTx();
    tx.setWitness(0, [key(2n)]);
    expect(await computeReceiveScanPoint(tx, [wpkh()], TEST_SCAN_POLICY)).toBeNull();
    tx.setWitness(0, [Point.BASE.toBytes(false)]);
    expect(await computeReceiveScanPoint(tx, [wpkh(Point.BASE.toBytes(false))], TEST_SCAN_POLICY)).toBeNull();
    for (const script of [
      new Uint8Array([76]),
      new Uint8Array([77, 33]),
      new Uint8Array([78, 255, 255, 255, 255]),
      concatBytes(new Uint8Array([34]), key()),
    ]) {
      tx.ins[0].script = script;
      expect(await computeReceiveScanPoint(tx, [pkh()], TEST_SCAN_POLICY)).toBeNull();
    }
  });
  it('accepts PUSHDATA2 and PUSHDATA4 and excludes a wrong nested redeem hash', async () => {
    const tx = inputTx();
    for (const prefix of [
      [77, 33, 0],
      [78, 33, 0, 0, 0],
    ]) {
      tx.ins[0].script = concatBytes(new Uint8Array(prefix), key());
      expect(await computeReceiveScanPoint(tx, [pkh()], TEST_SCAN_POLICY)).toBe(expectedPoint(tx, [key()]));
    }
    tx.ins[0].script = push(wpkh());
    tx.setWitness(0, [key()]);
    expect(
      await computeReceiveScanPoint(
        tx,
        [concatBytes(new Uint8Array([0xa9, 20]), new Uint8Array(20), new Uint8Array([0x87]))],
        TEST_SCAN_POLICY,
      ),
    ).toBeNull();
  });
  it('allows intermediate infinity but skips a final infinity', async () => {
    const tx = inputTx(3),
      negative = key().slice();
    negative[0] = 3;
    tx.setWitness(0, [key()]);
    tx.setWitness(1, [negative]);
    tx.setWitness(2, [key(2n)]);
    expect(await computeReceiveScanPoint(tx, [wpkh(), wpkh(negative), wpkh(key(2n))], TEST_SCAN_POLICY)).toBe(
      expectedPoint(tx, [key(2n)]),
    );
    tx.ins.pop();
    expect(await computeReceiveScanPoint(tx, [wpkh(), wpkh(negative)], TEST_SCAN_POLICY)).toBeNull();
    expect(await computeReceiveScanPoint(coinbase(), [tr()], TEST_SCAN_POLICY)).toBeNull();
  });
  it('honors shared work exhaustion and pre-cancellation', async () => {
    await expect(
      computeReceiveScanPoint(inputTx(), [tr()], TEST_SCAN_POLICY, undefined, new TestCounter(0)),
    ).rejects.toThrow('page work');
    const c = new AbortController();
    c.abort(new Error('stop'));
    await expect(computeReceiveScanPoint(inputTx(), [tr()], TEST_SCAN_POLICY, c.signal)).rejects.toThrow('stop');
  });
});
