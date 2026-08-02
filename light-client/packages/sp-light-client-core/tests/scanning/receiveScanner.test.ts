import { describe, expect, it, vi } from 'vitest';
import * as tinysecp from 'tiny-secp256k1';
import vectors from '../../../../tests/fixtures/bip352ReceiveVectors.json';
import { Point, mod, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import {
  emptyReceiveProbeProfile,
  ReceiveScanner,
  scanReceiveBlock,
  type ReceiveBatchBackend,
} from 'sp-light-client-core/scanning';
import { BIP352_K_MAX, bip352LabelTweak } from 'sp-light-client-core/crypto';
import {
  verifiedScanFetcher,
  coinbase,
  fingerprint,
  lightFor,
  makeBlock,
  packFingerprints,
  scriptA,
  scriptB,
} from '../support/block';

import { fixture, output, receiveKeys, scanPoint, scanSecret, ser32, transaction, wallet } from '../support/receive';
import { TEST_SCAN_POLICY, TestCounter } from '../support/scanPolicy';

describe('allocation refactor semantic boundaries', () => {
  it('matches batched rows, label order, later counters and failures against the reference', async () => {
    const labels = [0, 1, 2, 42];
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY, labels);
    const pointB = bytesToHex(Point.BASE.multiply(12n).toBytes(true));
    const pointC = bytesToHex(Point.BASE.multiply(13n).toBytes(true));
    const scripts = [output(0, 42).script, output(1, 0).script, scriptA, output(0, 1, pointC).script];
    const { light } = fixture(scripts);
    light.tweaks = packTweakEntries([
      { tweak: scanPoint, output_count: 2 },
      { tweak: pointB, output_count: 1 },
      { tweak: pointC, output_count: 1 },
    ]);
    const calls: number[][] = [];
    const secrets: Uint8Array[] = [];
    let fail = false;
    let prepares = 0;
    const clear = vi.fn(() => {
      secrets.length = 0;
    });
    const backend = scanner.createBatchBackend((points): ReceiveBatchBackend => {
      const labelCount = points.length / 33;
      expect(labelCount).toBe(labels.length + 1);
      const spendingScalar = (row: number, k: number) => taggedHash('BIP0352/SharedSecret', secrets[row], ser32(k));
      return {
        capacity: 2,
        labelCount,
        prepare: (packed) => {
          prepares++;
          for (let i = 0; i < packed.length; i += 33)
            secrets.push(tinysecp.pointMultiply(packed.subarray(i, i + 33), scanSecret, true)!);
        },
        derive: (rows, counters) => {
          calls.push(Array.from(rows));
          if (fail) throw new Error('forced native failure');
          const packed = new Uint8Array(rows.length * points.length);
          for (const [index, row] of rows.entries()) {
            for (let label = 0; label < labelCount; label++) {
              const key = tinysecp.pointAddScalar(
                points.subarray(label * 33, (label + 1) * 33),
                spendingScalar(row, counters[index]),
                true,
              )!;
              packed.set(key, (index * labelCount + label) * 33);
            }
          }
          return packed;
        },
        spendingScalar,
        clear,
        destroy: clear,
      };
    });
    const referenceProfile = emptyReceiveProbeProfile();
    const reference = await scanner.probe(light, undefined, undefined, { profile: referenceProfile });
    const profile = emptyReceiveProbeProfile();
    const plan = await scanner.probe(light, undefined, undefined, { batchBackend: backend, profile });
    expect(plan).toEqual(reference);
    expect(plan.groups.flatMap((group) => group.candidates).map((candidate) => candidate.label)).toEqual([42, 0, 1]);
    expect(calls).toEqual([[0, 1], [0], [0]]);
    expect(prepares).toBe(2);
    expect(clear).toHaveBeenCalledTimes(2);
    expect([profile.tweaks, profile.derivations, profile.fingerprints]).toEqual([
      referenceProfile.tweaks,
      referenceProfile.derivations,
      referenceProfile.fingerprints,
    ]);
    const filter = vi.fn<NonNullable<ReceiveBatchBackend['deriveMatches']>>((rows, counters, hash, values) => {
      const packed = backend.derive(rows, counters);
      const matches = [];
      for (let index = 0; index < packed.length / 33; index++) {
        const key = packed.slice(index * 33, (index + 1) * 33);
        const digest = taggedHash('bitcoindata/light-truncated-output-hash/v1', hash, key.subarray(1));
        const value = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0);
        if (values[Math.floor(index / backend.labelCount)].includes(value))
          matches.push({ index, fingerprint: value, key });
      }
      return { matches, fingerprintMs: 0 };
    });
    const filteredBackend = { ...backend, maxFingerprintValues: 8, deriveMatches: filter };
    const filteredProfile = emptyReceiveProbeProfile();
    await expect(
      scanner.probe(light, undefined, undefined, { batchBackend: filteredBackend, profile: filteredProfile }),
    ).resolves.toEqual(reference);
    expect(filteredProfile.nativeFilteredDerivations).toBe(referenceProfile.derivations);
    expect(filteredProfile.fingerprints).toBe(referenceProfile.fingerprints);
    expect(filter).toHaveBeenCalled();
    // Large output groups retain the existing Set-based matcher.
    filter.mockClear();
    const large = fixture(Array.from({ length: 9 }, (_, k) => output(k).script)).light;
    await expect(scanner.probe(large, undefined, undefined, { batchBackend: filteredBackend })).resolves.toEqual(
      await scanner.probe(large),
    );
    expect(filter).not.toHaveBeenCalled();
    fail = true;
    await expect(scanner.probe(light, undefined, undefined, { batchBackend: filteredBackend })).rejects.toThrow(
      'forced native failure',
    );
    await expect(scanner.probe(light, undefined, undefined, { batchBackend: backend })).rejects.toThrow(
      'forced native failure',
    );
    expect(secrets).toHaveLength(0);
    fail = false;
    await expect(scanner.probe(light, undefined, undefined, { batchBackend: backend })).resolves.toEqual(reference);
    await expect(
      scanner.probe(light, undefined, new TestCounter(scanner.labelCount - 1), { batchBackend: backend }),
    ).rejects.toThrow('work budget');
    expect(secrets).toHaveLength(0);
  });

  it('charges the same label work to the shared page budget before deriving', async () => {
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY, [3]),
      { light } = fixture([output(0).script]);
    const short = new TestCounter(scanner.labelCount - 1);
    await expect(scanner.probe(light, undefined, short)).rejects.toThrow('work budget');
    const exact = new TestCounter(scanner.labelCount);
    await expect(scanner.probe(light, undefined, exact)).resolves.toMatchObject({ candidateCount: 1 });
    await expect(scanner.scanScripts(scanPoint, [output(0).script], undefined, exact)).rejects.toThrow('work budget');
  });
  it('matches high fingerprint bits at the fixed 32-bit width', async () => {
    const script = output(0, 3).script,
      { light } = fixture([script]);
    const plan = await new ReceiveScanner(wallet, TEST_SCAN_POLICY, [3]).probe(light);
    expect(plan.groups.flatMap((g) => g.candidates).some((c) => c.scriptPubKey === script && c.label === 3)).toBe(true);
  });
  it('profiles raw-byte confirmed scanning without changing the candidate plan', async () => {
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY, [3]);
    const { light } = fixture([output(0, 3).script]);
    const profile = emptyReceiveProbeProfile();
    const plan = await scanner.probe(light, undefined, undefined, { profile, yieldToHost: false });
    expect(plan).toEqual(await scanner.probe(light));
    expect(profile.tweaks).toBe(1);
    expect(profile.derivations).toBe(scanner.labelCount);
    expect(profile.fingerprints).toBe(scanner.labelCount);
    expect(profile.yieldMs).toBe(0);
  });
  it('keeps base, change and every configured receiving label in the optimized scanner', async () => {
    const labels = [0, 1, 2, 3, 42];
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY, labels);
    expect(scanner.labelCount).toBe(labels.length + 1);
    for (const label of [undefined, ...labels]) {
      const script = output(0, label).script;
      const { light } = fixture([script]);
      const plan = await scanner.probe(light, undefined, undefined, { yieldToHost: false });
      const matches = plan.groups.flatMap((group) => group.candidates);
      expect(matches.some((candidate) => candidate.label === label && candidate.scriptPubKey === script)).toBe(true);
    }
  });
  it('preserves input-script precedence and exact keys sharing a byte prefix', async () => {
    const base = output(0).script,
      labeled = output(0, 3).script;
    const decoy = base.slice(0, -2) + (base.endsWith('00') ? '01' : '00');
    expect(
      (await new ReceiveScanner(wallet, TEST_SCAN_POLICY, [3]).scanScripts(scanPoint, [decoy, labeled, base, base]))[0]
        .scriptPubKey,
    ).toBe(labeled);
    expect(await new ReceiveScanner(wallet, TEST_SCAN_POLICY).scanScripts(scanPoint, [decoy])).toEqual([]);
  });
  it('isolates concurrent probes and exact scans across cooperative yields', async () => {
    const scanner = new ReceiveScanner(
      wallet,
      TEST_SCAN_POLICY,
      Array.from({ length: 130 }, (_, i) => i),
    );
    const { light } = fixture([output(0, 3).script]);
    const expected = await scanner.probe(light);
    const controller = new AbortController();
    const cancelled = scanner.probe(light, controller.signal);
    const checked = expect(cancelled).rejects.toThrow();
    controller.abort();
    const [a, b] = await Promise.all([scanner.probe(light), scanner.scanScripts(scanPoint, [output(0).script])]);
    await checked;
    expect(a).toEqual(expected);
    expect(b[0].scriptPubKey).toBe(output(0).script);
    expect(await scanner.probe(light)).toEqual(expected);
  });
  it('continues validating later label points after an earlier exact match', async () => {
    // Choose the shared-secret hash t = -(b_spend + l_change): the unlabeled key is then
    // -l_change*G (matched below) and the change label key b_spend*G + l_change*G + t*G is infinity.
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY);
    const change = bip352LabelTweak(scanSecret, 0);
    const t = mod(-(13n + change));
    const script = `5120${bytesToHex(Point.BASE.multiply(change).toBytes(true).slice(1))}`;
    const resources = await import('sp-light-client-core/hash');
    const hash = vi.spyOn(resources, 'taggedHash').mockReturnValueOnce(scalarToBytes32(t));
    try {
      await expect(scanner.scanScripts(scanPoint, [script])).rejects.toThrow('infinity');
    } finally {
      hash.mockRestore();
    }
  });
});

describe('BIP352 receive vectors, supplied computed input scan points', () => {
  for (const vector of vectors.cases)
    it(
      vector.name,
      async () => {
        const keys = receiveKeys(vector.keys.scan_priv_key, vector.keys.spend_priv_key);
        const scanner = await ReceiveScanner.create(
          { privateScanKey: keys.privateScanKey, spendPublicKey: keys.spendPublicKey },
          TEST_SCAN_POLICY,
          vector.labels,
        );
        expect(bytesToHex(scanner.sharedSecret(vector.scanPoint))).toBe(vector.sharedSecret);
        const matches = await scanner.scanScripts(
          vector.scanPoint,
          vector.outputs.map((key) => `5120${key}`),
        );
        if (vector.expectedCount != null) expect(matches).toHaveLength(vector.expectedCount);
        else
          expect(
            matches
              .map((match) => ({ pub_key: match.scriptPubKey.slice(4), priv_key_tweak: match.spendTweak }))
              .sort((a, b) => a.pub_key.localeCompare(b.pub_key)),
          ).toEqual([...vector.expected].sort((a, b) => a.pub_key.localeCompare(b.pub_key)));
        for (const match of matches) {
          const key = mod(BigInt(`0x${keys.privateSpendKey}`) + BigInt(`0x${match.spendTweak}`));
          expect(bytesToHex(tinysecp.pointFromScalar(scalarToBytes32(key), true)!).slice(2)).toBe(
            match.scriptPubKey.slice(4),
          );
        }
      },
      60_000,
    );
});

describe('light receive scanning and exact block recovery', () => {
  it('documents a public-address induced fetch and the unauthenticated omission boundary', async () => {
    // An attacker chooses a=11 and uses only the advertised public scan/spend keys.
    const shared = Point.fromBytes(hexToBytes(wallet.scanPublicKey)).multiply(11n).toBytes(true);
    const tweak = BigInt(`0x${bytesToHex(taggedHash('BIP0352/SharedSecret', shared, ser32(0)))}`);
    const key = Point.fromBytes(hexToBytes(wallet.spendPublicKey)).add(Point.BASE.multiply(mod(tweak)));
    const inducedScript = `5120${bytesToHex(key.toBytes(true).subarray(1))}`;
    const { block, light } = fixture([scriptA]);
    light.truncated_output_hashes = packFingerprints([fingerprint(light.block_hash, inducedScript, 32)], 32);
    const fetch = vi.fn(async () => block.toBuffer());
    const result = await scanReceiveBlock(
      light,
      new ReceiveScanner(wallet, TEST_SCAN_POLICY),
      verifiedScanFetcher(light, fetch),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.outputs).toEqual([]);
    // A valid body/header cannot authenticate the data that suppressed this fetch.
    const honest = fixture([output(0).script]);
    honest.light.truncated_output_hashes = packFingerprints([fingerprint(honest.light.block_hash, scriptA, 32)], 32);
    const omitted = vi.fn(async () => honest.block.toBuffer());
    expect(
      (
        await scanReceiveBlock(
          honest.light,
          new ReceiveScanner(wallet, TEST_SCAN_POLICY),
          verifiedScanFetcher(honest.light, omitted),
        )
      ).outputs,
    ).toEqual([]);
    expect(omitted).not.toHaveBeenCalled();
  });

  it('finds base, labeled and change outputs in reordered outputs, preserving duplicates and canonical tID gaps', async () => {
    const scripts = [output(2, 0).script, output(0).script, output(0).script, output(1, 3).script];
    const { tx } = fixture(scripts);
    const unrelated = transaction([scriptB]);
    unrelated.ins[0].hash = new Uint8Array(32).fill(18);
    const block = makeBlock([coinbase(), unrelated, tx]);
    const light = lightFor(block, 42, 500, scripts, []);
    light.tweaks = packTweakEntries([{ output_count: scripts.length, tweak: scanPoint }]);
    const fetch = vi.fn(async () => block.toBuffer());
    const result = await scanReceiveBlock(
      light,
      new ReceiveScanner(wallet, TEST_SCAN_POLICY, [3]),
      verifiedScanFetcher(light, fetch),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.outputs.map((o) => [o.tid, o.vout, o.silentPayment.k, o.silentPayment.label])).toEqual([
      [502, 0, 2, 0],
      [503, 1, 0, undefined],
      [504, 2, 0, undefined],
      [505, 3, 1, 3],
    ]);
    expect(result.outputs[0].silentPayment.isChange).toBe(true);
    for (const match of result.outputs)
      expect(match.silentPayment.spendTweak).toBe(output(match.silentPayment.k, match.silentPayment.label).tweak);
  });
  it('uses restored odd parity and scan-only keys, without requiring or deriving a spend private key', async () => {
    const oddPoint = bytesToHex(Point.BASE.multiply(11n).negate().toBytes(true));
    const script = output(0, 0, oddPoint).script;
    const { block, light } = fixture([script], oddPoint);
    const watch = { privateScanKey: wallet.privateScanKey, spendPublicKey: wallet.spendPublicKey };
    const result = await scanReceiveBlock(
      light,
      new ReceiveScanner(watch, TEST_SCAN_POLICY),
      verifiedScanFetcher(light, async () => block.toBuffer()),
    );
    expect(result.outputs).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(wallet.privateSpendKey);
    expect(result.outputs[0].silentPayment.isChange).toBe(true);
  });
  it('does not download when the first k has no fingerprint match', async () => {
    const { light } = fixture([scriptA]);
    const fetch = vi.fn();
    const result = await scanReceiveBlock(
      light,
      new ReceiveScanner(wallet, TEST_SCAN_POLICY),
      verifiedScanFetcher(light, fetch),
    );
    expect(result.outputs).toEqual([]);
    expect(result.downloaded).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('uses transaction-local fingerprints rather than another group or decoded cache', async () => {
    const script = output(0).script;
    const { light } = fixture([script, scriptB]);
    light.tweaks = packTweakEntries([
      { output_count: 1, tweak: scanPoint },
      { output_count: 1, tweak: bytesToHex(Point.BASE.multiply(9n).toBytes(true)) },
    ]);
    light.truncated_output_hashes = packFingerprints(
      [fingerprint(light.block_hash, scriptB, 32), fingerprint(light.block_hash, script, 32)],
      32,
    );
    expect((await new ReceiveScanner(wallet, TEST_SCAN_POLICY).probe(light)).candidateCount).toBe(0);
  });
  it('rejects a false-positive download as ownership and keeps exact k continuity', async () => {
    const scripts = [scriptA, output(1).script];
    const { block, light } = fixture(scripts);
    light.truncated_output_hashes = packFingerprints(
      [fingerprint(light.block_hash, output(0).script, 32), fingerprint(light.block_hash, scripts[1], 32)],
      32,
    );
    const result = await scanReceiveBlock(
      light,
      new ReceiveScanner(wallet, TEST_SCAN_POLICY),
      verifiedScanFetcher(light, async () => block.toBuffer()),
    );
    expect(result.downloaded).toBe(true);
    expect(result.outputs).toEqual([]);
  });
  it('rejects bad full blocks and cancellation before state application', async () => {
    const { light, block } = fixture([output(0).script]);
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY);
    await expect(
      scanReceiveBlock(
        light,
        scanner,
        verifiedScanFetcher(light, async () => makeBlock([coinbase(55)]).toBuffer()),
      ),
    ).rejects.toThrow('hash mismatch');
    const controller = new AbortController();
    await expect(
      scanReceiveBlock(
        light,
        scanner,
        verifiedScanFetcher(light, async () => {
          controller.abort();
          return block.toBuffer();
        }),
        controller.signal,
      ),
    ).rejects.toThrow();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(scanner.probe(light, cancelled.signal)).rejects.toThrow();
  });
  it('rejects invalid keys, points, counts, fingerprint coverage and labels', async () => {
    expect(() => new ReceiveScanner({ ...wallet, privateScanKey: '00'.repeat(32) }, TEST_SCAN_POLICY)).toThrow();
    expect(() => new ReceiveScanner({ ...wallet, spendPublicKey: '02' + 'ff'.repeat(32) }, TEST_SCAN_POLICY)).toThrow();
    for (const label of [-1, 2 ** 32, 1.5]) expect(() => bip352LabelTweak(scanSecret, label)).toThrow();
    const { light } = fixture([output(0).script]);
    const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY);
    await expect(
      scanner.probe({ ...light, tweaks: packTweakEntries([{ output_count: 0, tweak: scanPoint }]) }),
    ).rejects.toThrow();
    await expect(
      scanner.probe({ ...light, tweaks: packTweakEntries([{ output_count: 1, tweak: '02' + 'ff'.repeat(32) }]) }),
    ).rejects.toThrow();
    await expect(scanner.probe({ ...light, truncated_output_hashes: new Uint8Array() })).rejects.toThrow('coverage');
    await expect(scanner.probe({ ...light, truncated_output_hashes: new Uint8Array(1) })).rejects.toThrow('length');
    expect(BIP352_K_MAX).toBe(2323);
  });
});

it('matches compact mempool groups locally without fetching transaction bodies', async () => {
  const { scanReceiveMempool, mempoolFingerprint } = await import('sp-light-client-core/scanning');
  const scripts = [output(0).script, output(1, 0).script];
  const snapshot = {
    rpcTipHash: '00'.repeat(32),
    observedAt: Date.now() / 1000,
    expiresAt: Date.now() / 1000 + 30,
    pendingSpentIds: [],
    groups: [
      {
        scanPoint,
        outputs: scripts.map((script) => ({ fingerprint: mempoolFingerprint(scanPoint, script), valueSat: 1000 })),
      },
    ],
  };
  const result = await scanReceiveMempool(snapshot, new ReceiveScanner(wallet, TEST_SCAN_POLICY));
  expect(result.matches.map((match) => [match.valueSat, match.confirmed])).toEqual([
    [1000, false],
    [1000, false],
  ]);
  expect(result.matches.every((match) => !('tid' in match) && !('txid' in match))).toBe(true);
  const duplicates = { ...snapshot, groups: [snapshot.groups[0], snapshot.groups[0]] };
  const duplicateResult = await scanReceiveMempool(duplicates, new ReceiveScanner(wallet, TEST_SCAN_POLICY));
  expect(new Set(duplicateResult.matches.map((match) => match.id)).size).toBe(4);
  const abort = new AbortController();
  abort.abort();
  await expect(
    scanReceiveMempool(snapshot, new ReceiveScanner(wallet, TEST_SCAN_POLICY), abort.signal),
  ).rejects.toThrow();
  await expect(
    scanReceiveMempool({ ...snapshot, expiresAt: 0 }, new ReceiveScanner(wallet, TEST_SCAN_POLICY)),
  ).rejects.toThrow('expired');
});

it('rejects invalid hash scalars instead of reducing them modulo n', async () => {
  const secp = await import('sp-light-client-core/crypto');
  const resources = await import('sp-light-client-core/hash');
  for (const scalar of [0n, secp.SECP256K1_ORDER, secp.SECP256K1_ORDER + 1n]) {
    const hash = vi.spyOn(resources, 'taggedHash').mockReturnValueOnce(scalarToBytes32(scalar));
    try {
      expect(() => bip352LabelTweak(scanSecret, 1)).toThrow('valid secp256k1 scalar');
    } finally {
      hash.mockRestore();
    }
  }
  const scanner = new ReceiveScanner(wallet, TEST_SCAN_POLICY);
  const hash = vi.spyOn(resources, 'taggedHash').mockReturnValueOnce(scalarToBytes32(secp.SECP256K1_ORDER));
  try {
    // The hot path validates the hash bytes inside libsecp256k1 point multiplication.
    await expect(scanner.scanScripts(scanPoint, [scriptA])).rejects.toThrow(/out of range|Expected Private/);
  } finally {
    hash.mockRestore();
  }
});
