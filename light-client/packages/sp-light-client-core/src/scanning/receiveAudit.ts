import { isHash32Hex, bytesToHex, type WorkCounter, assertNotAborted, awaitAbortable } from '@bitcoindata/common';
import { MAX_BLOCK_WEIGHT } from '../encoding/index.js';
import type { DecodedLightBlock } from '../types.js';
import { ReceiveInputVerifier, type PreviousTransactionFetcher } from './receiveInputs.js';
import { scanReceiveBlock } from './receiveScan.js';
import type { ReceiveScanner } from './receiveScanner.js';
import { verifyFullBlock, p2trOutputScripts, assertVerifiedBlock, type VerifiedBlock } from './recovery.js';

interface AuditOutpoint {
  txid: string;
  vout: number;
  valueSat: number;
  scriptPubKey: string;
}
interface ReceiveAuditReport {
  format: 'receive-block-audit';
  height: number;
  blockHash: string;
  scope: 'one-block-configured-wallet-labels';
  headerTrust: 'caller-supplied-pin-not-chain-validation';
  retentionPolicy: 'not-evaluated';
  completenessProven: false;
  spendabilityProven: false;
  labelCount: number;
  transactionsScanned: number;
  ineligibleTransactions: number;
  parentLookups: number;
  parentBytes: number;
  fullScan: AuditOutpoint[];
  filteredScan: AuditOutpoint[];
  missingFromFilteredScan: AuditOutpoint[];
  unexpectedFromFilteredScan: AuditOutpoint[];
}

/** Always scan the supplied body, even when the filter yields no candidate.
 * Diagnostic only: never updates a wallet, tID/cursor, history or spendability.
 * The independent expected hash/height are caller pins, not a chain-work proof.
 */
export function auditReceiveBlock(
  light: DecodedLightBlock,
  expected: { height: number; blockHash: string },
  raw: Uint8Array,
  scanner: ReceiveScanner,
  fetchPrevious?: PreviousTransactionFetcher,
  parentSignal?: AbortSignal,
  sharedWork?: WorkCounter,
): Promise<ReceiveAuditReport> {
  return auditBlock(
    light,
    expected,
    raw.length,
    () => verifyFullBlock(light, raw),
    scanner,
    fetchPrevious,
    parentSignal,
    sharedWork,
  );
}

/** Audit an already verified body without repeating body verification. */
export function auditVerifiedReceiveBlock(
  light: DecodedLightBlock,
  expected: { height: number; blockHash: string },
  verified: VerifiedBlock,
  scanner: ReceiveScanner,
  fetchPrevious?: PreviousTransactionFetcher,
  parentSignal?: AbortSignal,
  sharedWork?: WorkCounter,
): Promise<ReceiveAuditReport> {
  return auditBlock(
    light,
    expected,
    verified.raw.length,
    () => verified,
    scanner,
    fetchPrevious,
    parentSignal,
    sharedWork,
  );
}

async function auditBlock(
  light: DecodedLightBlock,
  expected: { height: number; blockHash: string },
  rawLength: number,
  getVerified: () => VerifiedBlock,
  scanner: ReceiveScanner,
  fetchPrevious?: PreviousTransactionFetcher,
  parentSignal?: AbortSignal,
  sharedWork?: WorkCounter,
): Promise<ReceiveAuditReport> {
  assertNotAborted(parentSignal);
  if (
    !Number.isSafeInteger(expected.height) ||
    expected.height < 0 ||
    !isHash32Hex(expected.blockHash) ||
    light.height !== expected.height ||
    light.block_hash !== expected.blockHash
  )
    throw new Error('audit block pin mismatch');
  const controller = new AbortController(),
    signal = controller.signal;
  const abort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('receive block audit timeout')),
    scanner.policy.auditTimeoutMs,
  );
  try {
    const work = sharedWork ?? scanner.policy.createProcessingBudget(),
      budget = scanner.policy.createScannerBudget(signal, work);
    if (rawLength < 81 || rawLength > MAX_BLOCK_WEIGHT) throw new Error('invalid audit body length');
    work.consume(Math.ceil(rawLength / 64));
    const verified = getVerified();
    assertVerifiedBlock(light, verified);
    const { block, txids } = verified;
    const positions = new Map<string, number>();
    for (const [index, tx] of block.transactions!.entries()) {
      await budget.step(tx.ins.length + tx.outs.length + 1);
      positions.set(txids[index], index);
    }
    const requests = scanner.policy.createCounter(scanner.policy.auditParentLookups, 'audit parent lookup limit');
    const bytes = scanner.policy.createCounter(scanner.policy.auditParentBytes, 'audit parent byte limit');
    const previous: PreviousTransactionFetcher = async (txid, fetchSignal, account) => {
      requests.consume(1);
      if (!fetchPrevious) throw new Error('audit requires previous transaction bytes');
      const value = await awaitAbortable(
        () =>
          fetchPrevious(txid, fetchSignal, (size) => {
            bytes.consume(size);
            account?.(size);
          }),
        fetchSignal,
      );
      bytes.consume(value.length); // Conservative returned-byte charge, including custom offline readers.
      return value;
    };
    const fullScan: AuditOutpoint[] = [];
    let transactionsScanned = 0,
      ineligibleTransactions = 0;
    for (const [index, tx] of block.transactions!.entries()) {
      await budget.step(tx.ins.length + tx.outs.length + 1);
      if (tx.isCoinbase()) continue;
      const scripts = p2trOutputScripts(tx);
      if (!scripts.length) continue;
      transactionsScanned++;
      // A fresh bounded parent cache per transaction keeps full-block diagnostics
      // from retaining an unbounded ancestor graph. All work/IO remains shared.
      const inputs = new ReceiveInputVerifier(previous, scanner.policy, signal, work);
      const point = await inputs.resolveTransactionPoint(tx, (txid) => {
        const parentIndex = positions.get(txid);
        if (parentIndex == null) return;
        if (parentIndex >= index) throw new Error('audit parent is not preceding');
        return block.transactions![parentIndex];
      });
      if (point == null) {
        ineligibleTransactions++;
        continue;
      }
      const matches = await scanner.scanScripts(point, scripts, signal, work);
      const keys = new Set(matches.map((match) => match.scriptPubKey));
      const txid = txids[index];
      for (const [vout, output] of tx.outs.entries()) {
        await budget.step();
        const scriptPubKey = bytesToHex(output.script);
        if (keys.has(scriptPubKey)) fullScan.push({ txid, vout, valueSat: Number(output.value), scriptPubKey });
      }
    }
    const filtered = await scanReceiveBlock(light, scanner, () => Promise.resolve(verified), signal, work);
    const filteredScan = filtered.outputs.map(({ txid, vout, valueSat, scriptPubKey }) => ({
      txid,
      vout,
      valueSat,
      scriptPubKey,
    }));
    const id = (out: AuditOutpoint) => `${out.txid}:${out.vout}`;
    const fullIds = new Set(fullScan.map(id)),
      filteredIds = new Set(filteredScan.map(id));
    assertNotAborted(signal);
    return {
      format: 'receive-block-audit',
      height: expected.height,
      blockHash: expected.blockHash,
      scope: 'one-block-configured-wallet-labels',
      headerTrust: 'caller-supplied-pin-not-chain-validation',
      retentionPolicy: 'not-evaluated',
      completenessProven: false,
      spendabilityProven: false,
      labelCount: scanner.labelCount,
      transactionsScanned,
      ineligibleTransactions,
      parentLookups: requests.consumed,
      parentBytes: bytes.consumed,
      fullScan,
      filteredScan,
      missingFromFilteredScan: fullScan.filter((out) => !filteredIds.has(id(out))),
      unexpectedFromFilteredScan: filteredScan.filter((out) => !fullIds.has(id(out))),
    };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abort);
  }
}
