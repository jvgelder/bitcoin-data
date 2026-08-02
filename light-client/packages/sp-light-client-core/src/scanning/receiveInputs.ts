import { isHash32Hex, bytesToHex, type WorkCounter, assertNotAborted, awaitAbortable } from '@bitcoindata/common';
import { MAX_BLOCK_WEIGHT } from '../encoding/index.js';
import type { ScanPolicy } from './policy.js';
import { Transaction, crypto as bitcoinCrypto } from 'bitcoinjs-lib';
import { NUMS_H_X_HEX, type Point, liftXOnlyEven, pointFromCompressed } from '../crypto/secp.js';
import { Bip352InputKeySum } from '../crypto/bip352.js';
import type { Outpoint } from '../crypto/inputHash.js';
import type { DecodedLightBlock } from '../types.js';
import type { ReceiveScanResult } from './types.js';
import { verifyFullBlock } from './recovery.js';

export type PreviousTransactionFetcher = (
  txid: string,
  signal?: AbortSignal,
  accountAttempt?: (bytes: number) => void,
) => Promise<Uint8Array>;

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const isWitness = (s: Uint8Array) =>
  s.length >= 4 && s.length <= 42 && s[1] === s.length - 2 && (s[0] === 0 || (s[0] >= 0x51 && s[0] <= 0x60));
const isWpkh = (s: Uint8Array) => s.length === 22 && s[0] === 0 && s[1] === 20;

// Follow script instruction boundaries, including non-minimal pushes and opcodes
// between pushes. Stop at a malformed instruction rather than interpreting its data.
function* pushes(script: Uint8Array): Generator<Uint8Array> {
  const view = new DataView(script.buffer, script.byteOffset, script.byteLength);
  for (let offset = 0; offset < script.length; ) {
    const op = script[offset++];
    let length: number;
    if (op <= 75) length = op;
    else if (op >= 76 && op <= 78) {
      const width = 1 << (op - 76);
      if (offset + width > script.length) return;
      length = width === 1 ? script[offset] : width === 2 ? view.getUint16(offset, true) : view.getUint32(offset, true);
      offset += width;
    } else continue;
    if (length > script.length - offset) return;
    yield script.subarray(offset, offset + length);
    offset += length;
  }
}

function matchingKey(bytes: Uint8Array | undefined, hash: Uint8Array): Point | undefined {
  if (bytes?.length !== 33 || (bytes[0] !== 2 && bytes[0] !== 3) || !equal(bitcoinCrypto.hash160(bytes), hash)) return;
  return pointFromCompressed(bytes);
}

function inputKey(input: Transaction['ins'][number], prevout: Uint8Array): Point | undefined {
  if (prevout.length === 34 && prevout[0] === 0x51 && prevout[1] === 32) {
    let count = input.witness.length;
    if (count >= 2 && input.witness[count - 1][0] === 0x50) count--;
    if (count >= 2) {
      const control = input.witness[count - 1];
      // BIP341 control block shape; malformed proofs are not accepted as a
      // NUMS exemption. Full script/consensus validation is outside this check.
      if (
        control.length >= 33 &&
        control.length <= 4129 &&
        (control.length - 33) % 32 === 0 &&
        (control[0] & 0xfe) !== 0x50 &&
        bytesToHex(control.subarray(1, 33)) === NUMS_H_X_HEX
      )
        return;
    }
    return liftXOnlyEven(prevout.subarray(2));
  }
  if (isWpkh(prevout)) return matchingKey(input.witness.at(-1), prevout.subarray(2));
  if (prevout.length === 23 && prevout[0] === 0xa9 && prevout[1] === 20 && prevout[22] === 0x87) {
    let redeem: Uint8Array | undefined;
    for (const push of pushes(input.script)) if (isWpkh(push)) redeem = push;
    if (redeem && equal(bitcoinCrypto.hash160(redeem), prevout.subarray(2, 22)))
      return matchingKey(input.witness.at(-1), redeem.subarray(2));
    return;
  }
  if (
    prevout.length === 25 &&
    prevout[0] === 0x76 &&
    prevout[1] === 0xa9 &&
    prevout[2] === 20 &&
    prevout[23] === 0x88 &&
    prevout[24] === 0xac
  ) {
    let key: Point | undefined;
    for (const push of pushes(input.script)) key = matchingKey(push, prevout.subarray(3, 23)) ?? key;
    return key;
  }
}

/** All prevout scripts must already be bound to the transaction's input txids.
 * Returns null for BIP352-ineligible transactions; missing data is always an error.
 */
export async function computeReceiveScanPoint(
  tx: Transaction,
  prevouts: readonly Uint8Array[],
  policy: ScanPolicy,
  signal?: AbortSignal,
  shared?: WorkCounter,
): Promise<string | null> {
  assertNotAborted(signal);
  if (prevouts.length !== tx.ins.length) throw new Error('incomplete receive prevouts');
  if (tx.isCoinbase() || !tx.ins.length) return null;
  const budget = policy.createScannerBudget(signal, shared);
  const eligibleKeys = new Bip352InputKeySum();
  let futureWitness = false;
  const outpoints: Outpoint[] = [];
  for (let i = 0; i < tx.ins.length; i++) {
    const input = tx.ins[i],
      prevout = prevouts[i];
    await budget.step(1 + input.witness.length);
    await budget.step(
      Math.ceil((prevout.length + input.script.length + input.witness.reduce((s, w) => s + w.length, 0)) / 32),
    );
    if (isWitness(prevout) && prevout[0] >= 0x52) futureWitness = true;
    const key = inputKey(input, prevout);
    if (key) eligibleKeys.add(key);
    outpoints.push({ txid: bytesToHex(input.hash.slice().reverse()), vout: input.index });
  }
  if (futureWitness) return null;
  const scanPoint = eligibleKeys.calculate(outpoints);
  return scanPoint ? bytesToHex(scanPoint) : null;
}

/** Strict parsing also rejects trailing bytes and noncanonical serializations. */
export function parsePreviousTransaction(raw: Uint8Array, txid: string): Transaction {
  if (!isHash32Hex(txid) || !raw.length || raw.length > MAX_BLOCK_WEIGHT)
    throw new Error('invalid previous transaction bounds');
  const tx = Transaction.fromBuffer(raw);
  if (!equal(tx.toBuffer(), raw) || tx.getId() !== txid) throw new Error('previous transaction identity mismatch');
  return tx;
}

/** One page owns the bounded cache, request allowance and shared work budget.
 * No persistent provider-supplied script cache and no skipped checks on failure.
 */
export class ReceiveInputVerifier {
  private readonly previous = new Map<string, Uint8Array>();
  private bytes = 0;
  private requests = 0;
  private receivedBytes = 0;

  constructor(
    private readonly fetchPrevious: PreviousTransactionFetcher | undefined,
    private readonly policy: ScanPolicy,
    private readonly signal?: AbortSignal,
    private readonly work = policy.createProcessingBudget(),
  ) {}

  private async previousTransaction(txid: string): Promise<Transaction> {
    assertNotAborted(this.signal);
    let raw = this.previous.get(txid);
    if (!raw) {
      if (!this.fetchPrevious) throw new Error('receive input verification requires a previous-transaction provider');
      if (++this.requests > this.policy.previousTransactions)
        throw new Error('receive previous transaction request limit; reduce range count');
      raw = await awaitAbortable(
        () =>
          this.fetchPrevious!(txid, this.signal, (bytes) => {
            if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.policy.previousBytes - this.receivedBytes)
              throw new Error('receive previous transaction attempt byte limit; reduce range count');
            this.receivedBytes += bytes;
            this.work.consume(1 + Math.ceil(bytes / 64));
          }),
        this.signal,
      );
      assertNotAborted(this.signal);
      if (raw.length > this.policy.previousBytes - this.bytes || raw.length > MAX_BLOCK_WEIGHT)
        throw new Error('receive previous transaction byte limit; reduce range count');
      this.bytes += raw.length;
      // Cache privately owned raw bytes, not amplified parsed transaction objects.
      raw = new Uint8Array(raw);
      this.previous.set(txid, raw);
    }
    this.work.consume(1 + Math.ceil(raw.length / 64));
    return parsePreviousTransaction(raw, txid);
  }

  private async transactionPoint(
    tx: Transaction,
    local?: (txid: string) => Transaction | undefined,
    budget = this.policy.createScannerBudget(this.signal, this.work),
  ): Promise<string | null> {
    const scripts: Uint8Array[] = [];
    for (const input of tx.ins) {
      await budget.step();
      const txid = bytesToHex(input.hash.slice().reverse());
      const parent = local?.(txid) ?? (await this.previousTransaction(txid));
      const prevout = parent.outs[input.index] as (typeof parent.outs)[number] | undefined;
      if (!prevout) throw new Error('receive previous output does not exist');
      scripts.push(prevout.script);
    }
    return computeReceiveScanPoint(tx, scripts, this.policy, this.signal, this.work);
  }

  /** The caller must first bind the spending transaction to its claimed txid
   * AND wtxid. Unconfirmed bytes do not prove consensus validity or propagation. */
  async resolveTransactionPoint(
    tx: Transaction,
    local?: (txid: string) => Transaction | undefined,
  ): Promise<string | null> {
    assertNotAborted(this.signal);
    const point = await this.transactionPoint(tx, local);
    assertNotAborted(this.signal);
    return point;
  }

  async verifyTransaction(tx: Transaction, scanPoint: string): Promise<void> {
    assertNotAborted(this.signal);
    if (tx.isCoinbase() || (await this.resolveTransactionPoint(tx)) !== scanPoint)
      throw new Error('receive input tweak mismatch');
    assertNotAborted(this.signal);
  }

  async verify(light: DecodedLightBlock, raw: Uint8Array, scan: ReceiveScanResult): Promise<void> {
    assertNotAborted(this.signal);
    if (!scan.outputs.length) return;
    if (scan.height !== light.height || scan.blockHash !== light.block_hash)
      throw new Error('receive input scan context mismatch');
    this.work.consume(Math.ceil(raw.length / 64));
    const { block, txids } = verifyFullBlock(light, raw);
    const transactions = new Map<string, { tx: Transaction; index: number }>();
    const budget = this.policy.createScannerBudget(this.signal, this.work);
    for (const [index, tx] of block.transactions!.entries()) {
      await budget.step(tx.ins.length + tx.outs.length + 1);
      transactions.set(txids[index], { tx, index });
    }
    const points = new Map<string, string | null>();
    for (const output of scan.outputs) {
      await budget.step();
      const current = transactions.get(output.txid);
      if (!current?.tx.outs[output.vout] || bytesToHex(current.tx.outs[output.vout].script) !== output.scriptPubKey)
        throw new Error('receive input output context mismatch');
      if (!points.has(output.txid)) {
        points.set(
          output.txid,
          await this.transactionPoint(
            current.tx,
            (txid) => {
              const local = transactions.get(txid);
              if (local && local.index >= current.index)
                throw new Error('receive input references a nonpreceding transaction');
              return local?.tx;
            },
            budget,
          ),
        );
      }
      if (points.get(output.txid) !== output.silentPayment.scanPoint) throw new Error('receive input tweak mismatch');
    }
    assertNotAborted(this.signal);
  }
}
