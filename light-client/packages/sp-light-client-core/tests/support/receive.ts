import * as tinysecp from 'tiny-secp256k1';
import { Transaction } from 'bitcoinjs-lib';
import { Point, mod, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { coinbase, lightFor, makeBlock } from './block';

export const scanSecret = scalarToBytes32(7n);
export function receiveKeys(privateScanKey: string, privateSpendKey: string) {
  return {
    privateScanKey,
    privateSpendKey,
    scanPublicKey: bytesToHex(tinysecp.pointFromScalar(hexToBytes(privateScanKey), true)!),
    spendPublicKey: bytesToHex(tinysecp.pointFromScalar(hexToBytes(privateSpendKey), true)!),
  };
}
export const wallet = receiveKeys(bytesToHex(scanSecret), bytesToHex(scalarToBytes32(13n)));
export const scanPoint = bytesToHex(Point.BASE.multiply(11n).toBytes(true));
export function ser32(k: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, k, false);
  return bytes;
}
// Independent tiny-secp arithmetic for synthetic senders; official vectors supply the external oracle.
export function output(k: number, label?: number, point = scanPoint) {
  const shared = tinysecp.pointMultiply(hexToBytes(point), scanSecret, true)!;
  const t = BigInt(`0x${bytesToHex(taggedHash('BIP0352/SharedSecret', shared, ser32(k)))}`);
  const l = label == null ? 0n : BigInt(`0x${bytesToHex(taggedHash('BIP0352/Label', scanSecret, ser32(label)))}`);
  const tweak = scalarToBytes32(mod(t + l));
  const key = tinysecp.pointAddScalar(hexToBytes(wallet.spendPublicKey), tweak, true)!;
  return { script: `5120${bytesToHex(key.slice(1))}`, key: bytesToHex(key), tweak: bytesToHex(tweak) };
}
export function transaction(scripts: string[]) {
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32).fill(17), 0);
  scripts.forEach((script, i) => tx.addOutput(hexToBytes(script), BigInt(i === 0 ? 1 : 1000 + i)));
  return tx;
}
export function fixture(scripts: string[], point = scanPoint) {
  const tx = transaction(scripts);
  const block = makeBlock([coinbase(), tx]);
  const light = lightFor(block, 42, 500, scripts, []);
  light.tweaks = packTweakEntries([{ output_count: scripts.length, tweak: point }]);
  return { tx, block, light };
}
