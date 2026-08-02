import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { auditFixture, auditWallet } from '../src/sync/receiveAudit.testFixtures.ts';
import { runAuditManifest } from '../tools/audit-receive-block.mjs';

const execute = promisify(execFile);
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'receive-audit-')),
    f = auditFixture({ omit: true });
  const message = new Message(),
    root = message.initRoot(LightBlock);
  root.height = f.light.height;
  root.firstTid = f.light.first_tid;
  root.p2trOutputCount = f.light.p2tr_output_count;
  root._initBlockHash(32).toUint8Array().set(Buffer.from(f.light.block_hash, 'hex').reverse());
  root._initPreviousBlockHash(32).toUint8Array().set(Buffer.from(f.light.previous_block_hash, 'hex').reverse());
  root._initTweakOutputCounts(0);
  root._initTweaks(0);
  root._initTweakParity(0);
  root._initTruncatedOutputHashes(0);
  root.spentTidCount = 0;
  root._initSpentTids(0);
  writeFileSync(join(directory, 'light.capnp'), new Uint8Array(message.toPackedArrayBuffer()));
  writeFileSync(join(directory, 'block.raw'), f.raw);
  writeFileSync(join(directory, 'parent.raw'), f.parent.toBuffer());
  writeFileSync(join(directory, 'wallet.json'), JSON.stringify(auditWallet), { mode: 0o600 });
  const manifest = {
    expected: f.expected,
    lightBlockFile: 'light.capnp',
    rawBlockFile: 'block.raw',
    walletFile: 'wallet.json',
    previousTransactions: [{ txid: f.parent.getId(), file: 'parent.raw' }],
  };
  const file = join(directory, 'input.json'),
    output = join(directory, 'report.json');
  const save = () => writeFileSync(file, JSON.stringify(manifest));
  save();
  return {
    directory,
    f,
    manifest,
    file,
    output,
    save,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}
test('actual CLI scans current packed wire/body/parent files and atomically writes a key-free diagnostic report', async () => {
  const f = setup();
  try {
    const { stdout, stderr } = await execute(process.execPath, [
      '--import',
      fileURLToPath(new URL('../bench/register.mjs', import.meta.url)),
      fileURLToPath(new URL('../tools/audit-receive-block.mjs', import.meta.url)),
      '--manifest',
      f.file,
      '--output',
      f.output,
    ]);
    assert.deepEqual(JSON.parse(stdout), { fullScan: 2, filteredScan: 0, missing: 2, unexpected: 0 });
    const bytes = readFileSync(f.output, 'utf8'),
      report = JSON.parse(bytes);
    assert.equal(report.completenessProven, false);
    assert.equal(report.spendabilityProven, false);
    assert.equal(report.missingFromFilteredScan.length, 2);
    assert.ok(!bytes.includes(auditWallet.privateScanKey));
    assert.ok(!stdout.includes(auditWallet.privateScanKey));
    assert.ok(!stderr.includes(auditWallet.privateScanKey));
    assert.equal(statSync(f.output).mode & 0o777, 0o600);
    assert.ok(!readdirSync(f.directory).some((name) => name.includes('.audit-')));
  } finally {
    f.cleanup();
  }
});
test('refuses to overwrite an existing report or an input/key file, with no temporary debris', async () => {
  const f = setup();
  try {
    await runAuditManifest(f.file, f.output);
    const first = readFileSync(f.output);
    await assert.rejects(runAuditManifest(f.file, f.output));
    assert.deepEqual(readFileSync(f.output), first);
    const keyFile = join(f.directory, 'wallet.json'),
      keyBytes = readFileSync(keyFile);
    await assert.rejects(runAuditManifest(f.file, keyFile));
    assert.deepEqual(readFileSync(keyFile), keyBytes);
    assert.ok(!readdirSync(f.directory).some((name) => name.includes('.audit-')));
  } finally {
    f.cleanup();
  }
});
test('bad pins, missing/incorrect parents and duplicate/unknown manifest fields produce no report', async () => {
  for (const mutate of [
    (f) => {
      f.manifest.expected.blockHash = '00'.repeat(32);
    },
    (f) => {
      f.manifest.previousTransactions = [];
    },
    (f) => {
      f.manifest.previousTransactions.push(f.manifest.previousTransactions[0]);
    },
    (f) => {
      f.manifest.extra = true;
    },
    (f) => {
      writeFileSync(join(f.directory, 'parent.raw'), f.f.grandparent.toBuffer());
    },
  ]) {
    const f = setup();
    try {
      mutate(f);
      f.save();
      await assert.rejects(runAuditManifest(f.file, f.output));
      assert.equal(existsSync(f.output), false);
    } finally {
      f.cleanup();
    }
  }
});
test('rejects spend secrets, invalid labels, oversized/nonregular files and oversized parent maps', async () => {
  for (const mutate of [
    (f) =>
      writeFileSync(
        join(f.directory, 'wallet.json'),
        JSON.stringify({ ...auditWallet, privateSpendKey: '11'.repeat(32) }),
      ),
    (f) => writeFileSync(join(f.directory, 'wallet.json'), JSON.stringify({ ...auditWallet, labels: [-1] })),
    (f) => writeFileSync(join(f.directory, 'wallet.json'), ' '.repeat(16385)),
    (f) => {
      f.manifest.rawBlockFile = '.';
      f.save();
    },
    (f) => writeFileSync(join(f.directory, 'block.raw'), new Uint8Array(4_000_001)),
    (f) => {
      f.manifest.previousTransactions = Array(16385).fill(f.manifest.previousTransactions[0]);
      f.save();
    },
  ]) {
    const f = setup();
    try {
      mutate(f);
      await assert.rejects(runAuditManifest(f.file, f.output));
      assert.equal(existsSync(f.output), false);
    } finally {
      f.cleanup();
    }
  }
});
test('CLI failure does not print private key parse fragments or create a success report', async () => {
  const f = setup();
  try {
    writeFileSync(join(f.directory, 'wallet.json'), `{"privateScanKey":"${auditWallet.privateScanKey}",BROKEN`);
    await assert.rejects(
      execute(process.execPath, [
        '--import',
        fileURLToPath(new URL('../bench/register.mjs', import.meta.url)),
        fileURLToPath(new URL('../tools/audit-receive-block.mjs', import.meta.url)),
        '--manifest',
        f.file,
        '--output',
        f.output,
      ]),
      (error) => {
        assert.equal(error.code, 1);
        assert.ok(!error.stdout.includes(auditWallet.privateScanKey));
        assert.ok(!error.stderr.includes(auditWallet.privateScanKey));
        return true;
      },
    );
    assert.equal(existsSync(f.output), false);
  } finally {
    f.cleanup();
  }
});
