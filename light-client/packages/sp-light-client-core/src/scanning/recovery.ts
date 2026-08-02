import { Block, Transaction } from 'bitcoinjs-lib';
import { type ChainTip, bytesEqual, bytesToHex, hexToBytes, isHash32Hex } from '@bitcoindata/common';
import type { DecodedLightBlock } from '../types.js';
import { taggedHash } from '../crypto/hash.js';
import { matchBlockSpentTids, tweakOutputCount } from '../encoding/index.js';
import {
  BLOCK_HEADER_BYTES,
  COINBASE_PREVOUT_INDEX,
  COMPACT_SIZE_U16_BYTES,
  COMPACT_SIZE_U16_MARKER,
  COMPACT_SIZE_U32_BYTES,
  COMPACT_SIZE_U32_MARKER,
  MAX_BLOCK_WEIGHT,
  MAX_COINBASE_SCRIPT_BYTES,
  MAX_MONEY_SAT,
  MAX_U16,
  MIN_BLOCK_BYTES,
  MIN_COINBASE_SCRIPT_BYTES,
  MIN_TRANSACTION_BYTES,
  OP_1,
  P2TR_SCRIPT_BYTES,
  PUSH_32,
  WITNESS_COMMITMENT_PREFIX,
  WITNESS_COMMITMENT_SCRIPT_BYTES,
  WITNESS_RESERVED_VALUE_BYTES,
} from '../encoding/index.js';
import { decodeFingerprints32, fingerprint32 } from './fingerprints.js';

/** Largest canonical output ID (tIDs are UInt32 on the wire). */
const MAX_TID = 0xffff_ffff;

export interface ConfirmedOutput {
  tid: number;
  txid: string;
  vout: number;
  scriptPubKey: string;
  valueSat: number;
  creationHeight: number;
  creationBlockHash: string;
  coinbase: boolean;
  sameBlockSpendingTxid?: string;
}

export type RecoverySpentness = 'spentness-unverified' | 'spend-signal' | 'confirmed-spent' | 'confirmed-unspent';

export interface RecoveredOutput extends ConfirmedOutput {
  spentness: RecoverySpentness;
  /** Contiguous light-block spend coverage after creation; relies on complete spent IDs. */
  verifiedThroughHeight: number;
  spendSignalHeight?: number;
  spendingHeight?: number;
  spendingBlockHash?: string;
  spendingTxid?: string;
}

export interface RecoverySession {
  startHeight: number;
  snapshotTip: number;
  snapshotTipHash: string;
  lastHeight?: number;
  lastBlockHash?: string;
  nextTid?: number;
  outputs: RecoveredOutput[];
}

function isP2tr(script: Uint8Array): boolean {
  return script.length === P2TR_SCRIPT_BYTES && script[0] === OP_1 && script[1] === PUSH_32;
}

/** Native Taproot output scripts in original transaction output order, including duplicates. */
export function p2trOutputScripts(tx: Transaction): string[] {
  return tx.outs.filter((output) => isP2tr(output.script)).map((output) => bytesToHex(output.script));
}

function normalizeP2trScript(script: string): string {
  const bytes = hexToBytes(script);
  if (!isP2tr(bytes)) throw new Error('recovery candidate must be a native P2TR script');
  return bytesToHex(bytes);
}

function rawHash(displayHash: string): Uint8Array {
  if (!isHash32Hex(displayHash)) throw new Error('invalid block hash (expected lowercase hex)');
  return hexToBytes(displayHash).reverse();
}

function validateAnchor(light: DecodedLightBlock): number {
  const count = light.p2tr_output_count;
  if (
    !Number.isSafeInteger(light.height) ||
    light.height < 0 ||
    !Number.isInteger(light.first_tid) ||
    light.first_tid < 0 ||
    light.first_tid > MAX_TID ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > MAX_TID ||
    light.first_tid + count > MAX_TID
  )
    throw new Error('invalid canonical tID anchor');
  return count;
}

/** A positive result is only a download trigger; fingerprint slots are never tIDs. */
export function hasOutputFingerprint(light: DecodedLightBlock, candidateScript: string): boolean {
  const script = hexToBytes(normalizeP2trScript(candidateScript));
  const count = tweakOutputCount(light.tweaks);
  if (light.full_output_keys !== undefined) return false;
  const fingerprints = decodeFingerprints32(light.truncated_output_hashes, count);
  const digest = taggedHash(
    'bitcoindata/light-truncated-output-hash/v1',
    rawHash(light.block_hash),
    script.subarray(2),
  );
  return fingerprints.includes(fingerprint32(digest));
}

const verifiedBlockBrand: unique symbol = Symbol('VerifiedBlock');

/** A verified body and its cached transaction IDs. Treat raw and the parsed
 * BitcoinJS block (including nested arrays) as read-only after verification.
 * This establishes body commitments, not chain consensus or tID authenticity. */
export interface VerifiedBlock {
  readonly [verifiedBlockBrand]: true;
  readonly raw: Uint8Array;
  readonly block: Block;
  readonly txids: readonly string[];
}

const verifiedData = new WeakMap<
  VerifiedBlock,
  {
    height: number;
    hash: string;
    previous: string;
    firstTid: number;
    count: number;
    spends: ReadonlyMap<string, string>;
  }
>();

/** Check provenance and the original light-block context without rehashing the body. */
export function assertVerifiedBlock(light: DecodedLightBlock, verified: VerifiedBlock): void {
  const data = verifiedData.get(verified);
  if (!data) throw new Error('block was not verified by verifyFullBlock');
  if (
    data.height !== light.height ||
    data.hash !== light.block_hash.toLowerCase() ||
    data.previous !== light.previous_block_hash.toLowerCase() ||
    data.firstTid !== light.first_tid ||
    data.count !== light.p2tr_output_count
  )
    throw new Error('verified full block context mismatch');
}

/** Lookup an outpoint in the spend index already constructed during verification. */
export function verifiedSpendingTxid(verified: VerifiedBlock, outpoint: string): string | undefined {
  const data = verifiedData.get(verified);
  if (!data) throw new Error('block was not verified by verifyFullBlock');
  return data.spends.get(outpoint);
}

/**
 * Block.fromBuffer equivalent without its per-transaction copy of the remaining block
 * (bitcoinjs-lib 7 uses Uint8Array.slice, O(n^2) in block size). Transactions are read from
 * subarray views; trailing bytes are rejected.
 */
export function parseBlockBytes(raw: Uint8Array): Block {
  if (raw.length < MIN_BLOCK_BYTES) throw new Error('invalid full block length');
  const block = Block.fromBuffer(raw.subarray(0, BLOCK_HEADER_BYTES));
  let offset = BLOCK_HEADER_BYTES,
    count: number;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const first = raw[offset];
  if (first < COMPACT_SIZE_U16_MARKER) {
    count = first;
    offset += 1;
  } else if (first === COMPACT_SIZE_U16_MARKER && raw.length >= offset + COMPACT_SIZE_U16_BYTES) {
    count = view.getUint16(offset + 1, true);
    offset += COMPACT_SIZE_U16_BYTES;
    if (count < COMPACT_SIZE_U16_MARKER) throw new Error('noncanonical non-minimal transaction count');
  } else if (first === COMPACT_SIZE_U32_MARKER && raw.length >= offset + COMPACT_SIZE_U32_BYTES) {
    count = view.getUint32(offset + 1, true);
    offset += COMPACT_SIZE_U32_BYTES;
    if (count <= MAX_U16) throw new Error('noncanonical non-minimal transaction count');
  } else throw new Error('invalid transaction count');
  // Bounds the loop before parsing: every transaction takes at least MIN_TRANSACTION_BYTES.
  if (count * MIN_TRANSACTION_BYTES > raw.length - offset) throw new Error('transaction count exceeds block size');
  const transactions: Transaction[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset >= raw.length) throw new Error('truncated full block');
    const tx = Transaction.fromBuffer(raw.subarray(offset), true);
    offset += tx.byteLength();
    transactions.push(tx);
  }
  if (offset !== raw.length) throw new Error('noncanonical or trailing full block bytes');
  block.transactions = transactions;
  const commit = block.getWitnessCommit();
  if (commit) block.witnessCommit = commit;
  return block;
}

/** Verify the body committed to the requested light header, including witness data. */
export function verifyFullBlock(light: DecodedLightBlock, raw: Uint8Array): VerifiedBlock {
  if (raw.length < MIN_BLOCK_BYTES || raw.length > MAX_BLOCK_WEIGHT) throw new Error('invalid full block length');
  // Own the verified bytes, including when a Node Buffer was supplied.
  raw = new Uint8Array(raw);
  const block = parseBlockBytes(raw);
  if (block.getId() !== light.block_hash.toLowerCase()) throw new Error('full block hash mismatch');
  if (!block.prevHash || bytesToHex(block.prevHash.slice().reverse()) !== light.previous_block_hash.toLowerCase()) {
    throw new Error('full block previous hash mismatch');
  }
  if (!bytesEqual(block.toBuffer(), raw)) throw new Error('noncanonical or trailing full block bytes');
  const txs = block.transactions;
  if (!txs?.length || !txs[0].isCoinbase() || txs[0].ins[0].index !== COINBASE_PREVOUT_INDEX)
    throw new Error('missing first coinbase transaction');
  const positions = new Map<string, number>();
  const txids: string[] = [];
  let count = 0;
  for (let i = 0; i < txs.length; i += 1) {
    const txid = txs[i].getId();
    txids.push(txid);
    if (positions.has(txid) || (i > 0 && txs[i].isCoinbase())) throw new Error('duplicate transaction or coinbase');
    positions.set(txid, i);
    const tx = txs[i];
    if (!tx.ins.length || !tx.outs.length) throw new Error('empty transaction inputs or outputs');
    if (
      i === 0 &&
      (tx.ins[0].script.length < MIN_COINBASE_SCRIPT_BYTES || tx.ins[0].script.length > MAX_COINBASE_SCRIPT_BYTES)
    ) {
      throw new Error('invalid coinbase script length');
    }
    let total = 0n;
    for (const output of tx.outs) {
      total += output.value;
      if (isP2tr(output.script)) count++;
      if (output.value < 0n || output.value > MAX_MONEY_SAT || total > MAX_MONEY_SAT)
        throw new Error('invalid transaction output amount');
    }
  }
  // Also checks inputs that do not spend any wallet-owned output.
  const spends = spentOutpoints(block, txids, positions);
  const hasCommitment = txs[0].outs.some(
    (output) =>
      output.script.length >= WITNESS_COMMITMENT_SCRIPT_BYTES &&
      bytesEqual(output.script.subarray(0, WITNESS_COMMITMENT_PREFIX.length), WITNESS_COMMITMENT_PREFIX),
  );
  if (hasCommitment) {
    const witness = txs[0].ins[0].witness;
    if (witness.length !== 1 || witness[0].length !== WITNESS_RESERVED_VALUE_BYTES)
      throw new Error('missing or invalid witness reserved value');
  }
  if (block.weight() > MAX_BLOCK_WEIGHT || !block.checkTxRoots())
    throw new Error('full block transaction or witness commitment mismatch');
  validateAnchor(light);
  if (count !== light.p2tr_output_count) throw new Error('canonical P2TR count mismatch');
  const verified: VerifiedBlock = Object.freeze({
    [verifiedBlockBrand]: true as const,
    raw,
    block,
    txids: Object.freeze(txids),
  });
  verifiedData.set(verified, {
    height: light.height,
    hash: light.block_hash.toLowerCase(),
    previous: light.previous_block_hash.toLowerCase(),
    firstTid: light.first_tid,
    count,
    spends,
  });
  return verified;
}

function spentOutpoints(
  block: Block,
  txids: readonly string[],
  positions: ReadonlyMap<string, number>,
): Map<string, string> {
  const spends = new Map<string, string>();
  const txs = block.transactions!;
  for (let index = 0; index < txs.length; index += 1) {
    const tx = txs[index];
    if (tx.isCoinbase()) continue;
    const spendingTxid = txids[index];
    for (const input of tx.ins) {
      const parentId = bytesToHex(input.hash.slice().reverse());
      if (input.index === COINBASE_PREVOUT_INDEX && input.hash.every((byte) => byte === 0))
        throw new Error('null non-coinbase input');
      const parentIndex = positions.get(parentId);
      if (parentIndex != null) {
        if (parentIndex >= index) throw new Error('same-block spend precedes its parent');
        if (parentIndex === 0) throw new Error('same-block coinbase spend');
        if (input.index >= txs[parentIndex].outs.length) throw new Error('same-block spend output index out of range');
      }
      const key = `${parentId}:${input.index}`;
      if (spends.has(key)) throw new Error('duplicate spending outpoint in full block');
      spends.set(key, spendingTxid);
    }
  }
  return spends;
}

/** Enumerate every exact script match, including duplicate keys at distinct outpoints. */
export function recoverMatches(
  light: DecodedLightBlock,
  verified: VerifiedBlock,
  candidateScripts: string[],
): ConfirmedOutput[] {
  assertVerifiedBlock(light, verified);
  const { block, txids } = verified;
  const scripts = new Set<string>();
  for (const script of candidateScripts) scripts.add(normalizeP2trScript(script));
  const outputs: ConfirmedOutput[] = [];
  let ordinal = 0;
  for (const [index, tx] of block.transactions!.entries()) {
    const txid = txids[index];
    for (let vout = 0; vout < tx.outs.length; vout += 1) {
      const output = tx.outs[vout];
      if (!isP2tr(output.script)) continue;
      const tid = light.first_tid + ordinal++;
      const scriptPubKey = bytesToHex(output.script);
      if (!scripts.has(scriptPubKey)) continue;
      outputs.push({
        tid,
        txid,
        vout,
        scriptPubKey,
        valueSat: Number(output.value),
        creationHeight: light.height,
        creationBlockHash: light.block_hash,
        coinbase: tx.isCoinbase(),
        sameBlockSpendingTxid: verifiedSpendingTxid(verified, `${txid}:${vout}`),
      });
    }
  }
  return outputs;
}

export function verifySpend(
  light: DecodedLightBlock,
  raw: Uint8Array,
  output: Pick<ConfirmedOutput, 'txid' | 'vout' | 'creationHeight'>,
): string {
  if (light.height < output.creationHeight) throw new Error('spend precedes output creation');
  const spendingTxid = verifiedSpendingTxid(verifyFullBlock(light, raw), `${output.txid}:${output.vout}`);
  if (!spendingTxid) throw new Error('full block does not spend the recovered outpoint');
  return spendingTxid;
}

export function startRecovery(startHeight: number, snapshot: ChainTip): RecoverySession {
  const snapshotTip = snapshot.height;
  if (
    !Number.isSafeInteger(startHeight) ||
    startHeight < 0 ||
    !Number.isSafeInteger(snapshotTip) ||
    snapshotTip < startHeight
  ) {
    throw new Error('invalid recovery snapshot range');
  }
  rawHash(snapshot.block_hash);
  return { startHeight, snapshotTip, snapshotTipHash: snapshot.block_hash.toLowerCase(), outputs: [] };
}

/** Fold creations before spends, including spends in the creation block. */
export function applyRecoveryBlock(
  session: RecoverySession,
  light: DecodedLightBlock,
  options: { verifiedBlock?: VerifiedBlock; candidateScripts?: string[] } = {},
): RecoverySession {
  const expectedHeight = session.lastHeight == null ? session.startHeight : session.lastHeight + 1;
  if (light.height !== expectedHeight || light.height > session.snapshotTip)
    throw new Error('recovery range height mismatch');
  if (light.height === session.snapshotTip && light.block_hash !== session.snapshotTipHash)
    throw new Error('recovery snapshot hash mismatch');
  const count = validateAnchor(light);
  if (
    (session.lastBlockHash != null && light.previous_block_hash !== session.lastBlockHash) ||
    (session.nextTid != null && light.first_tid !== session.nextTid)
  )
    throw new Error('recovery chain or tID continuity mismatch');
  const block = options.verifiedBlock;
  if (block) assertVerifiedBlock(light, block);
  if (options.candidateScripts?.length && !block) throw new Error('full block required to confirm candidates');
  const outputs = session.outputs.map((output) => ({ ...output }));
  const existingTids = new Set(outputs.map((output) => output.tid));
  for (const output of block ? recoverMatches(light, block, options.candidateScripts ?? []) : []) {
    if (existingTids.has(output.tid)) throw new Error('duplicate recovered canonical tID');
    outputs.push({ ...output, spentness: 'spentness-unverified', verifiedThroughHeight: light.height });
    existingTids.add(output.tid);
  }
  const signals = matchBlockSpentTids(
    light,
    outputs.map((output) => output.tid),
  );
  for (const output of outputs) {
    if (output.spentness === 'confirmed-spent') continue;
    const spendingTxid = block && verifiedSpendingTxid(block, `${output.txid}:${output.vout}`);
    if (spendingTxid) {
      output.spentness = 'confirmed-spent';
      output.spendingHeight = light.height;
      output.spendingBlockHash = light.block_hash;
      output.spendingTxid = spendingTxid;
    } else if (signals.has(output.tid)) {
      if (block) throw new Error('light spent signal disagrees with verified full block');
      output.spentness = 'spend-signal';
      output.spendSignalHeight ??= light.height;
    }
    if (output.spentness === 'spentness-unverified' && output.verifiedThroughHeight === light.height - 1)
      output.verifiedThroughHeight = light.height;
  }
  return {
    ...session,
    lastHeight: light.height,
    lastBlockHash: light.block_hash,
    nextTid: light.first_tid + count,
    outputs,
  };
}

/** Unspentness relies on a complete contiguous archive spent-ID stream. */
export function finishRecovery(session: RecoverySession): RecoveredOutput[] {
  if (session.lastHeight !== session.snapshotTip || session.lastBlockHash !== session.snapshotTipHash)
    throw new Error('recovery has not reached its fixed snapshot');
  return session.outputs.map((output) => ({
    ...output,
    spentness:
      output.spentness === 'spentness-unverified' && output.verifiedThroughHeight === session.snapshotTip
        ? 'confirmed-unspent'
        : output.spentness,
  }));
}
