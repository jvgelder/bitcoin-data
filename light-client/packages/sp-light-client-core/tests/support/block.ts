import { Block, Transaction } from 'bitcoinjs-lib';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { verifyFullBlock } from 'sp-light-client-core/scanning';
import { Point } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';

export const scriptA = `5120${bytesToHex(Point.BASE.toBytes(true).subarray(1))}`;
export const scriptB = `5120${bytesToHex(Point.BASE.multiply(2n).toBytes(true).subarray(1))}`;
export const scriptC = `5120${bytesToHex(Point.BASE.multiply(3n).toBytes(true).subarray(1))}`;

export function coinbase(seed = 42): Transaction {
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32), 0xffff_ffff, undefined, new Uint8Array([1, seed]));
  tx.addOutput(hexToBytes(scriptC), 5_000_000_000n);
  return tx;
}

export function payment(): Transaction {
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32).fill(0x11), 0);
  tx.addOutput(hexToBytes(scriptA), 1000n);
  tx.addOutput(new Uint8Array([0x6a]), 0n);
  tx.addOutput(hexToBytes(scriptA), 2000n);
  tx.addOutput(hexToBytes(scriptB), 3000n);
  return tx;
}

export function spend(parent: Transaction, vout = 0): Transaction {
  const tx = new Transaction();
  tx.addInput(parent.getHash(), vout);
  tx.addOutput(new Uint8Array([0x6a]), 0n);
  return tx;
}

export function makeBlock(txs: Transaction[], previous = '00'.repeat(32), nonce = 1): Block {
  const block = new Block();
  block.prevHash = hexToBytes(previous).reverse();
  block.transactions = txs;
  block.merkleRoot = Block.calculateMerkleRoot(txs);
  block.timestamp = 1_700_000_000 + nonce;
  block.bits = 0x207fffff;
  block.nonce = nonce;
  return block;
}

export function fingerprint(blockHash: string, script: string, width: number): bigint {
  const hash = taggedHash(
    'bitcoindata/light-truncated-output-hash/v1',
    hexToBytes(blockHash).reverse(),
    hexToBytes(script).subarray(2),
  );
  return BigInt(`0x${bytesToHex(hash)}`) >> BigInt(256 - width);
}

export function packFingerprints(values: bigint[], width: number): Uint8Array<ArrayBuffer> {
  const bits = values.map((value) => value.toString(2).padStart(width, '0')).join('');
  return hexToBytes(packBits(bits));
}

function packBits(bits: string): string {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Array.from({ length: padded.length / 8 }, (_, i) =>
    Number.parseInt(padded.slice(i * 8, i * 8 + 8), 2)
      .toString(16)
      .padStart(2, '0'),
  ).join('');
}

export function lightFor(
  block: Block,
  height = 42,
  firstTid = 500,
  scripts: string[] = [scriptA],
  spentIds: number[] = [],
): DecodedLightBlock {
  const hashes = packFingerprints(
    scripts.map((script) => fingerprint(block.getId(), script, 32)),
    32,
  );
  let previous = -1;
  const spentBits = spentIds
    .map((tid) => {
      const delta = (tid - previous).toString(2);
      previous = tid;
      const width = delta.length.toString(2);
      return '0'.repeat(width.length - 1) + width + delta.slice(1);
    })
    .join('');
  const spentHex = packBits(spentBits);
  return {
    height,
    first_tid: firstTid,
    block_hash: block.getId(),
    previous_block_hash: bytesToHex(block.prevHash!.slice().reverse()),
    p2tr_output_count: block.transactions!.reduce(
      (sum, tx) =>
        sum +
        tx.outs.filter(
          (output) => output.script.length === 34 && output.script[0] === 0x51 && output.script[1] === 0x20,
        ).length,
      0,
    ),
    tweaks: packTweakEntries(scripts.map(() => ({ output_count: 1, tweak: bytesToHex(Point.BASE.toBytes(true)) }))),
    truncated_output_hashes: hashes,
    truncated_output_hash_bytes: hashes.length,
    spent_count: spentIds.length,
    spent_id_bytes: spentHex.length / 2,
    spent_ids: new Uint8Array(Buffer.from(spentHex, 'hex')),
  };
}

export function witnessBlock(): Block {
  const cb = coinbase();
  cb.setWitness(0, [new Uint8Array(32)]);
  const tx = payment();
  tx.setWitness(0, [new Uint8Array([1, 2, 3])]);
  const commit = Block.calculateMerkleRoot([cb, tx], true);
  cb.addOutput(hexToBytes(`6a24aa21a9ed${bytesToHex(commit)}`), 0n);
  return makeBlock([cb, tx]);
}

/** Test/benchmark boundary for raw fixture bodies. The production consumer only
 * receives verified blocks; a negative probe never invokes this callback. */
export function verifiedBlockFetcher(fetchRaw: (light: DecodedLightBlock, signal: AbortSignal) => Promise<Uint8Array>) {
  return async (light: DecodedLightBlock, signal: AbortSignal) => verifyFullBlock(light, await fetchRaw(light, signal));
}

export function verifiedScanFetcher(light: DecodedLightBlock, fetchRaw: () => Promise<Uint8Array>) {
  return async () => verifyFullBlock(light, await fetchRaw());
}
