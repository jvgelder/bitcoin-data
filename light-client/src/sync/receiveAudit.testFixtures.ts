import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { createHash } from 'node:crypto';
import { Transaction } from 'bitcoinjs-lib';
import * as tiny from 'tiny-secp256k1';
import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { testWatchOnlyWallet } from '../../tests/support/wallet';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { coinbase, makeBlock, lightFor, scriptA } from '../../packages/sp-light-client-core/tests/support/block';

const wallet = testWatchOnlyWallet();
export const auditWallet = {
  privateScanKey: wallet.privateScanKey,
  spendPublicKey: wallet.spendPublicKey,
  labels: [] as number[],
};
export function auditFixture(options: { omit?: boolean; forged?: boolean; local?: boolean } = {}) {
  const grandparent = new Transaction();
  grandparent.addInput(new Uint8Array(32).fill(31), 0);
  grandparent.addOutput(new Uint8Array([0x6a]), 0n);
  const parent = new Transaction();
  parent.addInput(grandparent.getHash(), 0);
  parent.addOutput(hexToBytes(scriptA), 10000n);
  const tx = new Transaction();
  tx.addInput(parent.getHash(), 0);
  const hash = (tag: string, bytes: Uint8Array) => {
    const t = createHash('sha256').update(tag).digest();
    return createHash('sha256')
      .update(Buffer.concat([t, t, bytes]))
      .digest();
  };
  const outpoint = Buffer.alloc(36);
  outpoint.set(parent.getHash());
  const point = options.forged
    ? Point.BASE.multiply(11n).toBytes(true)
    : tiny.pointMultiply(
        Point.BASE.toBytes(true),
        hash('BIP0352/Inputs', Buffer.concat([outpoint, Point.BASE.toBytes(true)])),
        true,
      )!;
  const shared = tiny.pointMultiply(point, scalarToBytes32(7n), true)!;
  const tweak = hash('BIP0352/SharedSecret', Buffer.concat([shared, Buffer.alloc(4)]));
  const output = tiny.pointAddScalar(hexToBytes(auditWallet.spendPublicKey), tweak, true)!;
  const script = '5120' + bytesToHex(output.subarray(1));
  tx.addOutput(hexToBytes(script), 1000n);
  tx.addOutput(hexToBytes(script), 2000n);
  const block = makeBlock([coinbase(), ...(options.local ? [parent] : []), tx]),
    raw = block.toBuffer();
  const light = lightFor(block, 42, 500, [script, script], []);
  light.tweaks = packTweakEntries([{ tweak: bytesToHex(point), output_count: 2 }]);
  if (options.omit) {
    light.tweaks = packTweakEntries([]);
    light.truncated_output_hashes = new Uint8Array();
    light.truncated_output_hash_bytes = 0;
  }
  const parents = new Map([
    [parent.getId(), parent.toBuffer()],
    [grandparent.getId(), grandparent.toBuffer()],
  ]);
  return {
    parent,
    grandparent,
    tx,
    block,
    raw,
    light,
    scanner: new ReceiveScanner(testWatchOnlyWallet(), CLIENT_SCAN_POLICY),
    expected: { height: 42, blockHash: block.getId() },
    previous: async (txid: string) => {
      const bytes = parents.get(txid);
      if (!bytes) throw new Error('missing fixture parent');
      return bytes;
    },
  };
}
