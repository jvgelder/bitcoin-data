import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { GENESIS_HASHES } from 'bitcoin-headers';
import { Point } from 'sp-light-client-core/crypto';

const run = (example, ...args) =>
  spawnSync(process.execPath, [fileURLToPath(new URL(example, import.meta.url)), ...args], { encoding: 'utf8' });
const inspect = '../packages/sp-light-client/examples/inspect-light-block.mjs';
const check = '../packages/sp-light-client/examples/check-light-block.mjs';
const fixture = fileURLToPath(new URL('../../tests/fixtures/light-block.capnp', import.meta.url));

test('inspect-light-block CLI decodes the existing wire fixture', () => {
  const result = run(inspect, fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).height, 42);
});

test('check-light-block CLI accepts an anchored genesis block and rejects an unverified fixture', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sp-client-example-'));
  try {
    const keys = join(directory, 'keys.json'),
      headers = join(directory, 'headers.bin'),
      light = join(directory, 'light.bin');
    writeFileSync(keys, JSON.stringify({ privateScanKey: '00'.repeat(31) + '01', spendPublicKey: Point.BASE.toHex() }));
    writeFileSync(
      headers,
      Buffer.from(
        '01000000' +
          '00'.repeat(32) +
          '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
          'dae5494dffff7f2002000000',
        'hex',
      ),
    );
    const message = new Message(),
      block = message.initRoot(LightBlock);
    block._initBlockHash(32).toUint8Array().set(Buffer.from(GENESIS_HASHES.regtest, 'hex').reverse());
    block._initPreviousBlockHash(32).toUint8Array().fill(0);
    block._initTruncatedOutputHashes(0);
    block._initSpentTids(0);
    block._initFullOutputKeys(0);
    block._initTweakOutputCounts(0);
    block._initTweaks(0);
    block._initTweakParity(0);
    writeFileSync(light, new Uint8Array(message.toPackedArrayBuffer()));
    const result = run(check, 'regtest', keys, headers, light);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      height: 0,
      blockHash: GENESIS_HASHES.regtest,
      candidateCount: 0,
      downloadFullBlock: false,
    });
    const rejected = run(check, 'regtest', keys, headers, fixture);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /not verified/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('offline-psbt CLI reports usage before opening files', () => {
  const result = run('../packages/wallet/examples/offline-psbt.mjs');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: offline-psbt/);
});
