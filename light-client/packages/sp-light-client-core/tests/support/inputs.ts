import { createHash } from 'node:crypto';
import { Transaction, crypto as bitcoinCrypto } from 'bitcoinjs-lib';
import * as tiny from 'tiny-secp256k1';
import { Point } from 'sp-light-client-core/crypto';
import { bytesToHex, concatBytes } from '@bitcoindata/common';

export const key = (n = 1n) => Point.BASE.multiply(n).toBytes(true);
export const tr = (n = 1n) => concatBytes(new Uint8Array([0x51, 32]), key(n).subarray(1));
export const wpkh = (pub = key()) => concatBytes(new Uint8Array([0, 20]), bitcoinCrypto.hash160(pub));
export const pkh = (pub = key()) =>
  concatBytes(new Uint8Array([0x76, 0xa9, 20]), bitcoinCrypto.hash160(pub), new Uint8Array([0x88, 0xac]));
export const push = (bytes: Uint8Array) => concatBytes(new Uint8Array([bytes.length]), bytes);
export function inputTx(count = 1) {
  const tx = new Transaction();
  for (let i = 0; i < count; i++) tx.addInput(new Uint8Array(32).fill(i + 1), 256 - i);
  tx.addOutput(new Uint8Array([0x6a]), 0n);
  return tx;
}
// Independent hash and curve implementations; no production input-hash helper.
export function expectedPoint(tx: Transaction, publicKeys: Uint8Array[]) {
  let sum = publicKeys[0];
  for (const point of publicKeys.slice(1)) sum = tiny.pointAdd(sum, point, true)!;
  const outpoints = tx.ins
    .map((i) => {
      const b = Buffer.alloc(36);
      b.set(i.hash);
      b.writeUInt32LE(i.index, 32);
      return b;
    })
    .sort((a, b) => Buffer.compare(a, b));
  const tag = createHash('sha256').update('BIP0352/Inputs').digest();
  const scalar = createHash('sha256')
    .update(Buffer.concat([tag, tag, outpoints[0], sum]))
    .digest();
  return bytesToHex(tiny.pointMultiply(sum, scalar, true)!);
}
