import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { Point } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY, ProcessingBudget } from 'sp-light-client/resources';
import { HeaderChain, GENESIS_HASHES } from 'bitcoin-headers';
import { scanWatchOnly } from '../packages/sp-light-client/examples/watch-only.mjs';
import { scanSuppliedBlock } from '../packages/sp-light-client-core/examples/scan-supplied-block.mjs';
import { scanBlock } from 'sp-light-client/client';
const vectors = JSON.parse(
  readFileSync(process.argv[2] ?? new URL('./fixtures/bip352ReceiveVectors.json', import.meta.url), 'utf8'),
);

test('public header verifier anchors genesis and watch-only example rejects an unverified height before scanning', async () => {
  const raw = hexToBytes(
    '01000000' +
      '00'.repeat(32) +
      '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
      'dae5494dffff7f2002000000',
  );
  const chain = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
  chain.append(raw);
  assert.equal(chain.hashAt(0), GENESIS_HASHES.regtest);
  assert.equal(chain.chainWork, 2n);
  let fetched = false;
  await assert.rejects(
    scanWatchOnly({
      chain,
      light: { height: 1, block_hash: '00'.repeat(32) },
      keys: {},
      fetchRawBlock: async () => {
        fetched = true;
        throw new Error('unreachable');
      },
    }),
    /not verified/,
  );
  assert.equal(fetched, false);
});

test('full-output-key probe agrees with exact-script scanning, including labels and cancellation', async () => {
  for (const vector of vectors.cases) {
    const scanner = await ReceiveScanner.create(
      {
        privateScanKey: vector.keys.scan_priv_key,
        spendPublicKey: bytesToHex(Point.BASE.multiply(BigInt('0x' + vector.keys.spend_priv_key)).toBytes(true)),
      },
      CLIENT_SCAN_POLICY,
      vector.labels,
    );
    const light = {
      height: 1,
      block_hash: '01'.repeat(32),
      first_tid: 0,
      p2tr_output_count: vector.outputs.length,
      tweaks: packTweakEntries(
        vector.outputs.length ? [{ output_count: vector.outputs.length, tweak: vector.scanPoint }] : [],
      ),
      truncated_output_hashes: new Uint8Array(),
      full_output_keys: Uint8Array.from(Buffer.from(vector.outputs.join(''), 'hex')),
    };
    if (vector.outputs.length > 100) {
      await assert.rejects(scanner.probe(light, undefined, new ProcessingBudget(1)), /work budget/);
    }
    const exact = await scanner.scanScripts(
      vector.scanPoint,
      vector.outputs.map((k) => '5120' + k),
    );
    const full = (await scanner.probe(light)).groups.flatMap((g) => g.candidates);
    const canonical = (rows) =>
      rows.map((c) => [c.k, c.scriptPubKey, c.spendTweak, c.label]).sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepEqual(canonical(full), canonical(exact));
    if (vector.outputs.length < 100) {
      const invalid = {
        ...light,
        p2tr_output_count: light.p2tr_output_count + 1,
        tweaks: packTweakEntries([{ output_count: vector.outputs.length + 1, tweak: vector.scanPoint }]),
        full_output_keys: Uint8Array.from([...light.full_output_keys, ...new Uint8Array(32).fill(255)]),
      };
      assert.deepEqual(canonical((await scanner.probe(invalid)).groups.flatMap((g) => g.candidates)), canonical(exact));
    }
    await assert.rejects(
      scanner.probe({ ...light, full_output_keys: Uint8Array.from([...light.full_output_keys, 0]) }),
      /coverage/,
    );
    await assert.rejects(scanner.probe(light, AbortSignal.abort()));
  }
});

test('watch-only example skips full-block fetching when the LightBlock has no candidate', async () => {
  const vector = vectors.cases[0];
  const keys = {
    privateScanKey: vector.keys.scan_priv_key,
    spendPublicKey: bytesToHex(Point.BASE.multiply(BigInt(`0x${vector.keys.spend_priv_key}`)).toBytes(true)),
  };
  let fetches = 0;
  const scan = await scanWatchOnly({
    chain: { assertBlockIdentities: () => {} },
    light: {
      height: 1,
      block_hash: '00'.repeat(32),
      tweaks: packTweakEntries([]),
      p2tr_output_count: 0,
      truncated_output_hashes: new Uint8Array(),
    },
    keys,
    fetchRawBlock: async () => {
      fetches += 1;
      throw new Error('must not download');
    },
  });
  assert.equal(scan.candidateCount, 0);
  assert.equal(scan.downloaded, false);
  assert.equal(fetches, 0);
});

test('standalone core and HTTP scanner share verified observation logic', async () => {
  const vector = vectors.cases[0];
  const keys = {
    privateScanKey: vector.keys.scan_priv_key,
    spendPublicKey: bytesToHex(Point.BASE.multiply(BigInt(`0x${vector.keys.spend_priv_key}`)).toBytes(true)),
  };
  const chain = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
  chain.append(
    hexToBytes(
      '01000000' +
        '00'.repeat(32) +
        '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
        'dae5494dffff7f2002000000',
    ),
  );
  const light = {
    height: 0,
    block_hash: GENESIS_HASHES.regtest,
    previous_block_hash: '00'.repeat(32),
    tweaks: packTweakEntries([]),
    p2tr_output_count: 0,
    truncated_output_hashes: new Uint8Array(),
  };
  const unexpected = async () => {
    throw new Error('no candidate must not fetch Bitcoin evidence');
  };
  const local = await scanSuppliedBlock({ policy: CLIENT_SCAN_POLICY, chain, light, keys, fetchRawBlock: unexpected });
  const scanner = await ReceiveScanner.create(keys, CLIENT_SCAN_POLICY);
  const blockSource = { getRawBlockByHash: unexpected };
  const lightSource = { getBlock: async () => light };
  assert.deepEqual(await scanBlock({ lightSource, blockSource, chain, scanner, height: 0 }), local);
  await assert.rejects(scanBlock({ lightSource, blockSource, chain, scanner, height: 1 }), /height mismatch/);
});
