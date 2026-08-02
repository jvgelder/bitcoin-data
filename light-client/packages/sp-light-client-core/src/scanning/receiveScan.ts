import { isHash32Hex, bytesToHex, assertNotAborted, type WorkCounter } from '@bitcoindata/common';
import { sha256 } from '../crypto/hash.js';
import { mempoolFingerprint, type MempoolMatchSnapshot, type UnconfirmedSnapshot } from './mempool.js';
import type { DecodedLightBlock } from '../types.js';
import { recoverMatches, assertVerifiedBlock, type VerifiedBlock } from './recovery.js';
import type { ReceiveProbe, ReceiveScanner } from './receiveScanner.js';
import { BIP352_K_MAX } from '../crypto/bip352.js';
import type { ReceiveCandidate, ReceiveScanResult } from './types.js';

/** Verify body commitments, resolve exact scripts and enumerate canonical all-P2TR
 * tIDs. Input tweaks are server-provided; independent ancestry checks are explicit audits. */
export async function scanReceiveBlock(
  light: DecodedLightBlock,
  scanner: ReceiveProbe,
  fetchVerifiedBlock: () => Promise<VerifiedBlock>,
  signal?: AbortSignal,
  shared?: WorkCounter,
): Promise<ReceiveScanResult> {
  assertNotAborted(signal);
  const plan = await scanner.probe(light, signal, shared);
  const result: ReceiveScanResult = {
    height: light.height,
    blockHash: light.block_hash,
    candidateCount: plan.candidateCount,
    downloaded: false,
    outputs: [],
  };
  if (!plan.candidateCount) return result;
  const verified = await fetchVerifiedBlock();
  assertNotAborted(signal);
  assertVerifiedBlock(light, verified);
  const { block, txids } = verified;
  const exact = new Map<string, ReceiveCandidate>();
  const budget = scanner.policy.createScannerBudget(signal, shared);
  const transactions: { txid: string; outputs: [number, string][] }[] = [];
  const byScript = new Map<string, Set<number>>();
  for (const [index, tx] of block.transactions!.entries()) {
    await budget.step(tx.outs.length + tx.ins.length);
    if (tx.isCoinbase()) continue;
    const outputs: [number, string][] = [];
    for (let vout = 0; vout < tx.outs.length; vout++) {
      const script = tx.outs[vout].script;
      if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) outputs.push([vout, bytesToHex(script)]);
    }
    for (const [, script] of outputs) {
      let indexes = byScript.get(script);
      if (!indexes) {
        indexes = new Set();
        byScript.set(script, indexes);
      }
      indexes.add(transactions.length);
    }
    transactions.push({ txid: txids[index], outputs });
  }
  for (const group of plan.groups) {
    const byK = new Map<number, Map<string, ReceiveCandidate>>();
    for (const candidate of group.candidates) {
      if (!byK.has(candidate.k)) byK.set(candidate.k, new Map());
      byK.get(candidate.k)!.set(candidate.scriptPubKey, candidate);
    }
    const matching = new Set<number>();
    for (const script of byK.get(0)?.keys() ?? []) {
      for (const index of byScript.get(script) ?? []) {
        await budget.step(1);
        matching.add(index);
      }
    }
    for (const index of matching) {
      const tx = transactions[index];
      if (tx.outputs.length < group.outputCount) continue;
      await budget.step(tx.outputs.length);
      const remaining = new Map(tx.outputs);
      for (let k = 0; k < Math.min(group.outputCount, BIP352_K_MAX); k += 1) {
        const candidates = byK.get(k);
        if (!candidates) break;
        await budget.step(remaining.size);
        let script: string | undefined;
        for (const value of remaining.values())
          if (candidates.has(value)) {
            script = value;
            break;
          }
        if (script == null) break; // Exact k continuity, independent of false-positive fingerprints.
        const candidate = candidates.get(script)!;
        for (const [vout, outputScript] of remaining) {
          if (outputScript !== script) continue;
          const outpoint = `${tx.txid}:${vout}`;
          const previous = exact.get(outpoint);
          if (previous && previous.spendTweak !== candidate.spendTweak) throw new Error('ambiguous receive derivation');
          exact.set(outpoint, candidate);
          remaining.delete(vout);
        }
      }
    }
  }
  // Recovery uses the same verified body and assigns tIDs;
  // filter to exact transaction-local scans, never to light slot positions.
  const scripts = new Set<string>();
  for (const candidate of exact.values()) scripts.add(candidate.scriptPubKey);
  const recovered = recoverMatches(light, verified, [...scripts]);
  result.downloaded = true;
  result.outputs = recovered.flatMap((output) => {
    const candidate = exact.get(`${output.txid}:${output.vout}`);
    if (!candidate) return [];
    const { scriptPubKey: _script, ...silentPayment } = candidate;
    return [{ ...output, silentPayment }];
  });
  assertNotAborted(signal);
  return result;
}

/** Optional advisory discovery; no transaction identity or spendability evidence. */
export async function scanReceiveMempool(
  snapshot: MempoolMatchSnapshot,
  scanner: ReceiveScanner,
  signal?: AbortSignal,
  shared = scanner.policy.createProcessingBudget(),
): Promise<UnconfirmedSnapshot> {
  assertNotAborted(signal);
  const now = Date.now() / 1000;
  if (!Number.isFinite(snapshot.expiresAt) || snapshot.expiresAt <= now) throw new Error('snapshot expired');
  if (
    !isHash32Hex(snapshot.rpcTipHash) ||
    !Number.isFinite(snapshot.observedAt) ||
    snapshot.observedAt > now ||
    snapshot.expiresAt - snapshot.observedAt > scanner.policy.mempoolMaxAgeSeconds
  )
    throw new Error('invalid mempool snapshot context');
  if (
    snapshot.pendingSpentIds.length > scanner.policy.mempoolMaxSpends ||
    snapshot.pendingSpentIds.some(
      (tid, i, ids) => !Number.isInteger(tid) || tid < 0 || tid > 0xffffffff || (i > 0 && tid <= ids[i - 1]),
    )
  )
    throw new Error('invalid pending spent IDs');
  const deadline = Math.min(now + scanner.policy.mempoolScanSeconds, snapshot.expiresAt);
  const budget = scanner.policy.createScannerBudget(signal, shared);
  const matches: UnconfirmedSnapshot['matches'] = [];
  const occurrences = new Map<string, number>();
  let count = 0;
  for (const group of snapshot.groups) {
    assertNotAborted(signal);
    if (Date.now() / 1000 >= deadline) throw new Error('snapshot expired while scanning');
    count += group.outputs.length;
    if (count > scanner.policy.mempoolMaxOutputs) throw new Error('mempool output limit exceeded');
    const candidates = await scanner.mempoolCandidates(group, signal, budget);
    if (!candidates.length) continue;
    const scripts = new Map(
      candidates.map((candidate) => [
        mempoolFingerprint(group.scanPoint, candidate.scriptPubKey),
        candidate.scriptPubKey,
      ]),
    );
    const digest = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(group))));
    const occurrence = occurrences.get(digest) ?? 0;
    occurrences.set(digest, occurrence + 1);
    const groupId = `mempool:${digest}:${occurrence}`;
    for (const [index, output] of group.outputs.entries()) {
      const scriptPubKey = scripts.get(output.fingerprint);
      if (scriptPubKey)
        matches.push({ id: `${groupId}:${index}`, groupId, scriptPubKey, valueSat: output.valueSat, confirmed: false });
    }
  }
  assertNotAborted(signal);
  if (Date.now() / 1000 >= deadline) throw new Error('snapshot expired while scanning');
  return { observedAt: snapshot.observedAt, expiresAt: snapshot.expiresAt, rpcTipHash: snapshot.rpcTipHash, matches };
}
