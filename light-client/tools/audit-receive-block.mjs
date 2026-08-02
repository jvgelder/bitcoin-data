import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { openSync, closeSync, fstatSync, readSync, writeFileSync, fsyncSync, linkSync, unlinkSync } from 'node:fs';
import { dirname, basename, resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { decodeLightBlock } from 'sp-light-client/codec';
import { importWalletKeyMaterial } from '../src/wallet/keys/walletKeys.ts';
import { ReceiveScanner, auditReceiveBlock } from 'sp-light-client-core/scanning';

function readBounded(path, limit) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('audit file bound');
    const bytes = Buffer.alloc(Math.min(limit, stat.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    // Fixed-size reads: reject growth/shrink rather than reallocating.
    if (offset !== stat.size) throw new Error('audit file changed');
    return new Uint8Array(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}
function fields(value, keys) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  )
    throw new Error('invalid audit fields');
}
function filename(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0'))
    throw new Error('invalid audit filename');
  return value;
}
function json(path, bound) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readBounded(path, bound)));
  } catch {
    throw new Error('invalid or unavailable audit JSON');
  } // Never echo a scan-secret parse fragment.
}
function publish(path, report) {
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  if (bytes.length > 32 * 1024 * 1024) throw new Error('audit report byte limit');
  const temporary = join(dirname(path), `.${basename(path)}.audit-${randomBytes(8).toString('hex')}`);
  let fd,
    created = false,
    cleanupError;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    created = true;
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    // Atomic no-replace publication in the same directory. Never overwrite a
    // prior report, input manifest, wallet key file or raw transaction.
    linkSync(temporary, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    // Record cleanup failures instead of throwing here, which would replace an
    // error already propagating from the publish step.
    if (created)
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') cleanupError = error;
      }
  }
  if (cleanupError) throw cleanupError;
}

/** Offline only. File paths are explicitly selected by this local manifest.
 * Nothing is fetched over the network, discovered in directories or uploaded. */
export async function runAuditManifest(manifestPath, outputPath, signal) {
  const manifest = json(manifestPath, 4 * 1024 * 1024),
    base = dirname(resolve(manifestPath));
  fields(manifest, ['expected', 'lightBlockFile', 'rawBlockFile', 'walletFile', 'previousTransactions']);
  fields(manifest.expected, ['height', 'blockHash']);
  if (!Array.isArray(manifest.previousTransactions) || manifest.previousTransactions.length > 16384)
    throw new Error('audit parent manifest limit');
  const parents = new Map();
  for (const entry of manifest.previousTransactions) {
    fields(entry, ['txid', 'file']);
    if (typeof entry.txid !== 'string' || !/^[0-9a-f]{64}$/.test(entry.txid) || parents.has(entry.txid))
      throw new Error('invalid audit parent entry');
    parents.set(entry.txid, resolve(base, filename(entry.file)));
  }
  const wallet = json(resolve(base, filename(manifest.walletFile)), 16384);
  fields(wallet, ['privateScanKey', 'spendPublicKey', 'labels']);
  if (
    !Array.isArray(wallet.labels) ||
    wallet.labels.length > 1000 ||
    wallet.labels.some((label) => !Number.isInteger(label) || label < 0 || label > 0xffffffff)
  )
    throw new Error('invalid audit labels');
  if (
    typeof wallet.privateScanKey !== 'string' ||
    !/^[0-9a-f]{64}$/.test(wallet.privateScanKey) ||
    typeof wallet.spendPublicKey !== 'string' ||
    !/^(02|03)[0-9a-f]{64}$/.test(wallet.spendPublicKey)
  )
    throw new Error('invalid audit key shape');
  const scanner = await ReceiveScanner.create(
    importWalletKeyMaterial({ privateScanKey: wallet.privateScanKey, spendPublicKey: wallet.spendPublicKey }),
    CLIENT_SCAN_POLICY,
    wallet.labels,
    signal,
  );
  const light = decodeLightBlock(readBounded(resolve(base, filename(manifest.lightBlockFile)), 4 * 1024 * 1024));
  const raw = readBounded(resolve(base, filename(manifest.rawBlockFile)), 4_000_000);
  const report = await auditReceiveBlock(
    light,
    manifest.expected,
    raw,
    scanner,
    async (txid) => {
      const file = parents.get(txid);
      if (!file) throw new Error('missing audit parent file');
      return readBounded(file, 4_000_000);
    },
    signal,
  );
  publish(resolve(outputPath), report);
  return {
    fullScan: report.fullScan.length,
    filteredScan: report.filteredScan.length,
    missing: report.missingFromFilteredScan.length,
    unexpected: report.unexpectedFromFilteredScan.length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--manifest' || args[2] !== '--output') {
    console.error(
      'Usage: pnpm --dir light-client audit:receive-block --manifest /path/input.json --output /path/new-report.json',
    );
    process.exitCode = 1;
  } else {
    const controller = new AbortController(),
      stop = () => controller.abort(new Error('audit interrupted'));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      console.log(JSON.stringify(await runAuditManifest(args[1], args[3], controller.signal)));
    } catch {
      console.error(
        'Receive audit failed; no successful result. Check the manifest, block pin, parent files, output path and local resource limits.',
      );
      process.exitCode = 1;
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}
