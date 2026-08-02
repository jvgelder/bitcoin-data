import { afterEach, expect, it, vi } from 'vitest';
import { auditReceiveBlock, ReceiveScanner } from 'sp-light-client-core/scanning';
import { CLIENT_SCAN_POLICY, AUDIT_PARENT_BYTES } from 'sp-light-client/resources';
import { auditFixture, auditWallet } from './receiveAudit.testFixtures';
import { WALLET_BLOCK_TIMEOUT_MS } from 'sp-light-client/resources';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';

afterEach(() => vi.useRealTimers());
it('scans the body despite complete filter suppression and reports exact duplicate-script outpoints', async () => {
  const f = auditFixture({ omit: true }),
    before = JSON.stringify(f.light),
    previous = vi.fn(f.previous);
  const report = await auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, previous);
  expect(report.fullScan.map((o) => [o.txid, o.vout, o.valueSat])).toEqual([
    [f.tx.getId(), 0, 1000],
    [f.tx.getId(), 1, 2000],
  ]);
  expect(report.missingFromFilteredScan).toEqual(report.fullScan);
  expect(report.filteredScan).toEqual([]);
  expect(previous).toHaveBeenCalledOnce();
  expect(report.parentLookups).toBe(1);
  expect(report).toMatchObject({
    completenessProven: false,
    spendabilityProven: false,
    retentionPolicy: 'not-evaluated',
  });
  expect(JSON.stringify(report)).not.toContain(auditWallet.privateScanKey);
  expect(JSON.stringify(report)).not.toContain('spendTweak');
  expect(JSON.stringify(report)).not.toContain('tid');
  expect(JSON.stringify(f.light)).toBe(before);
});
it('agrees with an honest unpruned filter without claiming general completeness', async () => {
  const f = auditFixture(),
    report = await auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, f.previous);
  expect(report.fullScan).toEqual(report.filteredScan);
  expect(report.missingFromFilteredScan).toEqual([]);
  expect(report.unexpectedFromFilteredScan).toEqual([]);
  expect(report.scope).toBe('one-block-configured-wallet-labels');
  expect(report.completenessProven).toBe(false);
});
it('accepts borrowed Node Buffer views without mutating block or parent bytes', async () => {
  const f = auditFixture({ omit: true }),
    backing = Buffer.alloc(f.raw.length + 32, 23);
  backing.set(f.raw, 16);
  const raw = backing.subarray(16, 16 + f.raw.length),
    before = Buffer.from(backing);
  const parent = Buffer.from(f.parent.toBuffer()),
    parentBefore = Buffer.from(parent);
  const report = await auditReceiveBlock(f.light, f.expected, raw, f.scanner, async () => parent);
  expect(report.fullScan).toHaveLength(2);
  expect(backing).toEqual(before);
  expect(parent).toEqual(parentBefore);
});
it('detects exact funded filtered matches which do not follow canonical input derivation', async () => {
  const f = auditFixture({ forged: true }),
    report = await auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, f.previous);
  expect(report.fullScan).toEqual([]);
  expect(report.filteredScan).toHaveLength(2);
  expect(report.unexpectedFromFilteredScan).toEqual(report.filteredScan);
});
it('uses preceding same-block parents while checking the other eligible transactions too', async () => {
  const f = auditFixture({ local: true }),
    previous = vi.fn(f.previous),
    report = await auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, previous);
  expect(report.fullScan).toHaveLength(2);
  expect(report.transactionsScanned).toBe(2);
  expect(report.ineligibleTransactions).toBe(1);
  expect(previous).toHaveBeenCalledExactlyOnceWith(
    f.grandparent.getId(),
    expect.any(AbortSignal),
    expect.any(Function),
  );
});
it('requires external parent bytes and rejects incorrect txids without a partial report', async () => {
  const f = auditFixture({ omit: true });
  await expect(auditReceiveBlock(f.light, f.expected, f.raw, f.scanner)).rejects.toThrow('requires previous');
  await expect(
    auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, async () => f.grandparent.toBuffer()),
  ).rejects.toThrow('identity');
});
it('rejects changed pins, bad bodies and contradictory output-count metadata', async () => {
  const f = auditFixture(),
    previous = vi.fn(f.previous);
  await expect(
    auditReceiveBlock(f.light, { ...f.expected, blockHash: '00'.repeat(32) }, f.raw, f.scanner, previous),
  ).rejects.toThrow('pin');
  const raw = f.raw.slice();
  raw[raw.length - 1] ^= 1;
  await expect(auditReceiveBlock(f.light, f.expected, raw, f.scanner, previous)).rejects.toThrow();
  await expect(
    auditReceiveBlock({ ...f.light, p2tr_output_count: 0 }, f.expected, f.raw, f.scanner, previous),
  ).rejects.toThrow('count mismatch');
  expect(previous).not.toHaveBeenCalled();
});
it('does not treat another wallet or omitted label scope as a coverage proof', async () => {
  const f = auditFixture({ omit: true }),
    scanner = new ReceiveScanner(
      importWalletKeyMaterial({ privateScanKey: '11'.repeat(32), privateSpendKey: '22'.repeat(32) }),
      CLIENT_SCAN_POLICY,
    );
  const report = await auditReceiveBlock(f.light, f.expected, f.raw, scanner, f.previous);
  expect(report.fullScan).toEqual([]);
  expect(report.labelCount).toBe(2);
  expect(report.completenessProven).toBe(false);
});
it('charges completed parent attempts to a block-wide cap', async () => {
  const f = auditFixture();
  await expect(
    auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, async (_id, _signal, account) => {
      account!(AUDIT_PARENT_BYTES + 1);
      return f.parent.toBuffer();
    }),
  ).rejects.toThrow('audit parent byte limit');
});
it('cancels an uncooperative parent callback without mutating scan inputs', async () => {
  const f = auditFixture(),
    c = new AbortController();
  let started!: () => void;
  const reached = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = auditReceiveBlock(
    f.light,
    f.expected,
    f.raw,
    f.scanner,
    () => {
      started();
      return new Promise(() => {});
    },
    c.signal,
  );
  const rejection = expect(pending).rejects.toThrow('stop');
  await reached;
  c.abort(new Error('stop'));
  await rejection;
});
it('expires stalled audits and cleans up its deadline', async () => {
  const f = auditFixture();
  vi.useFakeTimers();
  const pending = auditReceiveBlock(f.light, f.expected, f.raw, f.scanner, () => new Promise(() => {}));
  const rejection = expect(pending).rejects.toThrow('audit timeout');
  await vi.advanceTimersByTimeAsync(WALLET_BLOCK_TIMEOUT_MS + 1);
  await rejection;
  expect(vi.getTimerCount()).toBe(0);
});
