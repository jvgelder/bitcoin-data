import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { emptyReceiveProbeProfile, ReceiveScanner, type ReceiveScanPlan } from 'sp-light-client-core/scanning';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { prepareTaggedHash } from 'sp-light-client-core/hash';
import { importWalletKeyMaterial } from '../src/wallet/keys/walletKeys';
import type { ReceiveBackend } from '../src/sync/receiveWorkerProtocol';
import { ReceiveWorkerPool } from '../src/sync/receiveWorkerPool';
import vectors from './fixtures/bip352ReceiveVectors.json';

/** Deterministic decoded pages with real vector matches and unrelated groups. */
function makeBenchmarkPage(decoyCounts: readonly number[]) {
  const vector = vectors.cases[0];
  const keys = importWalletKeyMaterial({
    privateScanKey: vector.keys.scan_priv_key,
    privateSpendKey: vector.keys.spend_priv_key,
  });
  const labels = [...new Set([0, 1, 2, ...vector.labels])];
  const decoyPoints = vectors.cases.map((entry) => entry.scanPoint);
  let firstTid = 0;
  const blocks: DecodedLightBlock[] = decoyCounts.map((decoys, index) => {
    const height = 100 + index;
    const hash = (n: number) => n.toString(16).padStart(64, '0');
    const blockHash = hash(height);
    const fingerprint = prepareTaggedHash(
      'bitcoindata/light-truncated-output-hash/v1',
      hexToBytes(blockHash).reverse(),
    );
    const outputs = [...vector.outputs, ...Array.from({ length: decoys }, () => '00'.repeat(32))];
    const tweaks = packTweakEntries([
      { tweak: vector.scanPoint, output_count: vector.outputs.length },
      ...Array.from({ length: decoys }, (_, n) => ({
        tweak: decoyPoints[(index + n) % decoyPoints.length],
        output_count: 1,
      })),
    ]);
    const hashes = outputs.map((key) => bytesToHex(fingerprint(hexToBytes(key)).subarray(0, 4))).join('');
    const startTid = firstTid;
    firstTid += outputs.length;
    return {
      height,
      block_hash: blockHash,
      previous_block_hash: hash(height - 1),
      first_tid: startTid,
      p2tr_output_count: outputs.length,
      tweaks,
      truncated_output_hashes: hexToBytes(hashes),
      truncated_output_hash_bytes: hashes.length / 2,
      spent_count: 0,
      spent_id_bytes: 0,
      spent_ids: new Uint8Array(),
    };
  });
  return { vector, keys, labels, blocks };
}

/** Compare identical work on local and one/two/four/eight-worker scanners. */
export async function runReceiveWorkerBenchmark(includeNative = false) {
  const { vector, keys, labels, blocks } = makeBenchmarkPage(
    Array.from({ length: 32 }, (_, index) => [8, 24, 64, 128, 96][index % 5]),
  );
  const scanner = new ReceiveScanner(keys, CLIENT_SCAN_POLICY, labels);
  const baselineStarted = performance.now();
  const baseline = [];
  for (const block of blocks) baseline.push(await scanner.probe(block, undefined, undefined, { yieldToHost: false }));
  const unprofiledLocalMs = performance.now() - baselineStarted;
  const start = performance.now();
  const localProfile = emptyReceiveProbeProfile();
  const serial = [];
  for (const block of blocks)
    serial.push(await scanner.probe(block, undefined, undefined, { profile: localProfile, yieldToHost: false }));
  const localMs = performance.now() - start;
  if (JSON.stringify(baseline) !== JSON.stringify(serial)) throw new Error('profiling changed scanner results');
  if (
    !serial.every((plan) =>
      plan.groups.some((group) =>
        group.candidates.some((candidate) => candidate.scriptPubKey === `5120${vector.outputs[0]}`),
      ),
    )
  )
    throw new Error('vector match missing in benchmark');
  const results: {
    backend: ReceiveBackend;
    workers: number;
    initMs: number;
    ms: number;
    profile: typeof localProfile;
  }[] = [{ backend: 'reference', workers: 0, initMs: 0, ms: localMs, profile: localProfile }];
  const backends: ReceiveBackend[] = includeNative ? ['reference', 'native'] : ['reference'];
  for (const backend of backends) {
    for (const count of [1, 2, 4, 8]) {
      const controller = new AbortController();
      const init = performance.now();
      const pool = new ReceiveWorkerPool(keys, labels, controller.signal, count, undefined, backend);
      try {
        await pool.ready();
        const initMs = performance.now() - init;
        const profile = emptyReceiveProbeProfile();
        const started = performance.now();
        const probe = pool.prepare(blocks, profile);
        for (let i = 0; i < blocks.length; i++) {
          const result = await probe.probe(blocks[i], controller.signal);
          if (JSON.stringify(result) !== JSON.stringify(serial[i]))
            throw new Error(`worker plan mismatch at block ${i}`);
        }
        results.push({ backend, workers: count, initMs, ms: performance.now() - started, profile });
        if (
          profile.tweaks !== localProfile.tweaks ||
          profile.derivations !== localProfile.derivations ||
          profile.yieldMs !== 0
        )
          throw new Error('worker profiling mismatch');
        // Reuse the same workers for a full-key page, then cancel an outstanding page.
        const full = {
          ...blocks[0],
          full_output_keys: hexToBytes(
            [
              ...vector.outputs,
              ...Array.from({ length: blocks[0].p2tr_output_count - vector.outputs.length }, () => '00'.repeat(32)),
            ].join(''),
          ),
          truncated_output_hashes: new Uint8Array(),
          truncated_output_hash_bytes: 0,
        };
        const exact = await scanner.probe(full);
        const workerExact = await pool.prepare([full], emptyReceiveProbeProfile()).probe(full);
        if (JSON.stringify(workerExact) !== JSON.stringify(exact)) throw new Error('worker full-key mismatch');
        const pending = pool.prepare(blocks, emptyReceiveProbeProfile()).probe(blocks[0], controller.signal);
        controller.abort();
        let cancelled = false;
        try {
          await pending;
        } catch {
          cancelled = true;
        }
        if (!cancelled) throw new Error('worker stop did not cancel outstanding work');
      } finally {
        pool.close();
      }
    }
  }
  // Test initialization diagnostics through the actual worker and WASM graph.
  const invalid = new ReceiveWorkerPool(
    { ...keys, privateScanKey: '00'.repeat(32) },
    vector.labels,
    new AbortController().signal,
    1,
  );
  try {
    let failure = '';
    try {
      await invalid.ready();
    } catch (error) {
      failure = String(error);
    }
    if (!failure.includes('initialize scanner'))
      throw new Error('worker initialization diagnostics missing: ' + failure);
  } finally {
    invalid.close();
  }
  return { blocks: blocks.length, tweaks: localProfile.tweaks, unprofiledLocalMs, results };
}

export async function runNativeReceiveVectors() {
  const started = performance.now();
  const { blocks } = makeBenchmarkPage([0]);
  let passed = 0;
  for (const vector of vectors.cases) {
    const keys = importWalletKeyMaterial({
      privateScanKey: vector.keys.scan_priv_key,
      privateSpendKey: vector.keys.spend_priv_key,
    });
    const reference = new ReceiveScanner(keys, CLIENT_SCAN_POLICY, vector.labels);
    const blockHash = blocks[0].block_hash;
    const fingerprint = prepareTaggedHash(
      'bitcoindata/light-truncated-output-hash/v1',
      hexToBytes(blockHash).reverse(),
    );
    const hashes = vector.outputs.map((key) => bytesToHex(fingerprint(hexToBytes(key)).subarray(0, 4))).join('');
    if (!vector.outputs.length) throw new Error(`empty vector: ${vector.name}`);
    const block: DecodedLightBlock = {
      ...blocks[0],
      p2tr_output_count: vector.outputs.length,
      tweaks: packTweakEntries([{ tweak: vector.scanPoint, output_count: vector.outputs.length }]),
      truncated_output_hashes: hexToBytes(hashes),
      truncated_output_hash_bytes: hashes.length / 2,
    };
    const pool = new ReceiveWorkerPool(keys, vector.labels, new AbortController().signal, 1, undefined, 'native');
    try {
      await pool.ready();
      const expected = await reference.probe(block);
      const profile = emptyReceiveProbeProfile();
      const actual = await pool.prepare([block], profile).probe(block);
      if (profile.nativeBatches !== 1) throw new Error(`native vector did not use batch backend: ${vector.name}`);
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`native vector mismatch: ${vector.name}`);
      const exact = await reference.scanScripts(
        vector.scanPoint,
        vector.outputs.map((key) => `5120${key}`),
      );
      const candidates = actual.groups.flatMap((group) => group.candidates);
      for (const match of exact) {
        if (
          !candidates.some(
            (candidate) =>
              candidate.scriptPubKey === match.scriptPubKey &&
              candidate.spendTweak === match.spendTweak &&
              candidate.outputPublicKey === match.outputPublicKey &&
              candidate.k === match.k,
          )
        )
          throw new Error(`native vector missing exact match: ${vector.name}`);
      }
      passed++;
    } finally {
      pool.close();
    }
  }
  return { total: vectors.cases.length, passed, ms: performance.now() - started };
}

/** Same decoded page for both backends; setup and warm-up excluded from measured page time. */
export async function runMainnetSizedReceiveBenchmark() {
  // Match the size of the recorded 301-block, 94,257-tweak mainnet page, not its contents.
  const counts = Array.from({ length: 301 }, (_, index) => [96, 192, 320, 448, 504][index % 5]);
  counts[counts.length - 1] += 94_257 - counts.length - counts.reduce((sum, n) => sum + n, 0);
  const { keys, labels, blocks } = makeBenchmarkPage(counts);
  const labelCount = new ReceiveScanner(keys, CLIENT_SCAN_POLICY, labels).labelCount;
  const tweaks = blocks.reduce((sum, block) => sum + block.tweaks.outputCounts.length, 0);
  if (tweaks !== 94_257 || labelCount !== 4) throw new Error('mainnet-sized fixture dimensions changed');
  const expected: ReceiveScanPlan[] = [];
  const results: {
    trial: number;
    backend: ReceiveBackend;
    workers: number;
    initMs: number;
    pageMs: number;
    tweaksPerSecond: number;
    profile: ReturnType<typeof emptyReceiveProbeProfile>;
  }[] = [];
  for (let trial = 0; trial < 2; trial++) {
    const backends: ReceiveBackend[] = trial === 0 ? ['reference', 'native'] : ['native', 'reference'];
    for (const backend of backends) {
      const controller = new AbortController();
      const started = performance.now();
      const pool = new ReceiveWorkerPool(keys, labels, controller.signal, 4, undefined, backend);
      try {
        await pool.ready();
        const initMs = performance.now() - started;
        // Warm both worker pools with the same four blocks before timing.
        const warmup = blocks.slice(0, 4);
        const warmProbe = pool.prepare(warmup, emptyReceiveProbeProfile());
        for (const block of warmup) await warmProbe.probe(block);
        const profile = emptyReceiveProbeProfile();
        const start = performance.now();
        const probe = pool.prepare(blocks, profile);
        const plans: ReceiveScanPlan[] = [];
        for (const block of blocks) plans.push(await probe.probe(block));
        const pageMs = performance.now() - start;
        if (profile.tweaks !== tweaks) throw new Error('mainnet-sized tweak count mismatch');
        if (profile.nativeBatches > 0 !== (backend === 'native')) throw new Error('benchmark backend mismatch');
        if (backend === 'native' && profile.nativeFilteredDerivations === 0)
          throw new Error('benchmark did not exercise native fingerprint matching');
        if (trial === 0 && backend === 'reference') expected.push(...plans);
        else if (JSON.stringify(plans) !== JSON.stringify(expected))
          throw new Error(`mainnet-sized plan mismatch: ${backend}/${trial}`);
        if (results.length && profile.derivations !== results[0].profile.derivations)
          throw new Error('mainnet-sized derivation count mismatch');
        results.push({
          trial: trial + 1,
          backend,
          workers: 4,
          initMs,
          pageMs,
          tweaksPerSecond: (tweaks * 1000) / pageMs,
          profile,
        });
      } finally {
        pool.close();
      }
    }
  }
  return {
    workload: 'synthetic-mainnet-sized',
    blocks: blocks.length,
    tweaks,
    labels: labelCount,
    results,
  };
}
