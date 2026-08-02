import { ProcessingBudget } from 'sp-light-client/resources';
import { expect, it, vi, afterEach } from 'vitest';
import { importWalletKeyMaterial } from './keys/walletKeys';
import { archiveKey, createSyncSession, runSyncSession } from 'sp-light-client/client';
import { progressScope } from '../storage/persistence';
import { initialLightClientState } from './lightClientState';
import { setNetwork } from '../sync/syncState';
import { setWalletKey, clearWalletKey } from './walletIdentityState';
import { configureRecovery, recoveryProfile, verifyRecoveryBoundary } from '../sync/recoveryPlan';
import {
  exportStateShare,
  importStateShare,
  parseStateShare,
  shareQrFrames,
  StateShareCollector,
  SHARE_BYTES,
} from './stateShare';
import { saveWalletSnapshot, loadWalletSnapshot, setupWalletDatabase } from '../storage/walletTestSupport';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { collectReservations } from '@silent-payments/wallet/accounting';
import type { HeaderChain } from 'bitcoin-headers';
const hash = 'ab'.repeat(32),
  otherHash = 'cd'.repeat(32);
const key = importWalletKeyMaterial({ privateScanKey: '11'.repeat(32), privateSpendKey: '22'.repeat(32) });
const archive = { network: 'regtest' as const, startHeight: 10, startBlockHash: hash, firstTid: 0 };
const state = () => ({
  ...setWalletKey(initialLightClientState, key),
  network: 'regtest' as const,
  archiveIdentity: archive,
  progressScope: progressScope(archive, key),
  tip: { height: 100, block_hash: hash },
});
afterEach(() => vi.unstubAllGlobals());
it('exports an explicit public subset without keys, balances, observations or derived secrets', () => {
  const s = state(),
    d = exportStateShare(s, { labels: [2], birthday: true, checkpoint: true });
  expect(d.labels?.map((l) => l.id)).toEqual([2]);
  expect(d.reservations).toBeUndefined();
  const raw = JSON.stringify(d);
  for (const secret of [
    'privateScanKey',
    'privateSpendKey',
    'descriptor',
    'walletOutputs',
    'balanceSat',
    key.privateScanKey,
    key.privateSpendKey!,
  ])
    expect(raw).not.toContain(secret);
  expect(() => exportStateShare(s, { labels: [99] })).toThrow('existing labels');
});
it('round trips out-of-order QR frames with duplicate scan tolerance and intact public identity', () => {
  const d = exportStateShare(state(), { labels: [1, 2, 3] });
  d.labels = d.labels!.map((l) => ({ ...l, path: [...l.path, 'x'.repeat(64)] }));
  const frames = shareQrFrames(d),
    c = new StateShareCollector();
  expect(frames.length).toBeGreaterThan(1);
  expect(c.add(frames.at(-1)!)).toBeUndefined();
  expect(c.add(frames.at(-1)!)).toBeUndefined();
  let result;
  for (const frame of frames.slice(0, -1).reverse()) result = c.add(frame);
  expect(result).toEqual(d);
  expect(c.count).toBe(frames.length);
});
it('rejects mixed QR sets, checksum tampering, malformed bounds and oversized frames', () => {
  const d = exportStateShare(state(), { labels: [1, 2, 3] }),
    frames = shareQrFrames(d),
    c = new StateShareCollector();
  c.add(frames[0]);
  const different = shareQrFrames({ ...d, labels: [] });
  expect(() => c.add(different[0])).toThrow('mixed');
  const corrupt = [...frames];
  corrupt[corrupt.length - 1] = corrupt.at(-1)!.slice(0, -1) + (corrupt.at(-1)!.endsWith('A') ? 'B' : 'A');
  const changed = new StateShareCollector();
  expect(() => corrupt.forEach((f) => changed.add(f))).toThrow();
  for (const f of ['x'.repeat(900), `spstate1:${hash}:33/33:A`, `spstate1:${hash}:2/1:A`, `spstate1:${hash}:1/2:A`])
    expect(() => new StateShareCollector().add(f)).toThrow();
});
it('rejects unknown fields, duplicated identities, invalid amounts-of-data and corrupted public metadata', () => {
  const d = exportStateShare(state(), { labels: [1] });
  for (const bad of [
    { ...d, privateScanKey: key.privateScanKey },
    { ...d, labels: [...d.labels!, ...d.labels!] },
    { ...d, reservations: [[`${hash}:65536`, hash]] },
    { ...d, birthday: { height: NaN } },
    { ...d, archive: { ...archive, extra: 1 } },
    { ...d, checkpoint: { height: 1, hash: 'invalid' } },
  ])
    expect(() => parseStateShare(JSON.stringify(bad))).toThrow();
  expect(() => parseStateShare(' '.repeat(SHARE_BYTES + 1))).toThrow('byte limit');
});
it('binds shared state to exact wallet, network and archive namespace', () => {
  const s = state(),
    d = exportStateShare(s, { labels: [1] });
  for (const different of [
    { ...s, network: 'signet' as const },
    { ...s, archiveIdentity: { ...archive, startBlockHash: otherHash } },
    setWalletKey(s, importWalletKeyMaterial({ privateScanKey: '33'.repeat(32), privateSpendKey: key.privateSpendKey })),
  ])
    expect(() => importStateShare(different, d)).toThrow('mismatch');
  expect(archiveKey(archive)).toBe(archiveKey(d.archive));
});
it('advisory shared checkpoints never advance a cursor, accounting head or wallet balance', () => {
  const s = state(),
    d = { ...exportStateShare(s, {}), checkpoint: { height: 99, hash } };
  const merged = importStateShare(s, d);
  expect(merged.local.lastHeight).toBeUndefined();
  expect(merged.walletAccountingHead).toBeUndefined();
  expect(merged.wallet.balanceSat).toBe(0);
  expect(() => configureRecovery(merged, 'offline-gap')).toThrow('verified local checkpoint');
});
it('merges new labels through rescan and rejects renamed-label conflicts atomically', () => {
  const s = state(),
    d = exportStateShare(s, {}),
    newLabel = { id: 4, path: ['shared'] };
  const merged = importStateShare(s, { ...d, labels: [newLabel] });
  expect(merged.labels.at(-1)?.id).toBe(4);
  expect(merged.settings.startHeight).toBe(10);
  expect(merged.local.lastHeight).toBeUndefined();
  expect(() => importStateShare(s, { ...d, labels: [{ id: 1, path: ['conflict'] }] })).toThrow('conflicts');
  expect(s.labels).toHaveLength(3);
});
it('retains unknown exact-outpoint reservations and applies them when verified receipts later appear', () => {
  const s = state(),
    outpoint = `${hash}:0`,
    d = { ...exportStateShare(s, {}), reservations: [[outpoint, otherHash] as [string, string]] };
  const merged = importStateShare(s, d);
  expect(collectReservations(merged, new ProcessingBudget()).get(outpoint)).toBe(otherHash);
  expect(exportStateShare(merged, { reservations: true }).reservations).toEqual(d.reservations);
  const claimed = {
    ...merged,
    tip: { height: 20, block_hash: hash },
    local: { ...merged.local, lastHeight: 20, lastBlockHash: hash },
    walletAccountingHead: { height: 20, hash, nextTid: 1 },
    walletOutputs: [
      {
        uid: 0,
        status: 'tracked' as const,
        addedAt: 'now',
        verifiedThroughHeight: 20,
        confirmedOutput: {
          tid: 0,
          txid: hash,
          vout: 0,
          valueSat: 1000,
          scriptPubKey: `5120${hash}`,
          creationHeight: 10,
          creationBlockHash: hash,
          coinbase: false,
        },
        silentPayment: {
          scanPoint: key.scanPublicKey!,
          k: 0,
          isChange: false,
          spendTweak: hash,
          outputPublicKey: key.spendPublicKey,
        },
      },
    ],
  };
  const accounted = reconcileWalletAccounting(claimed);
  expect(accounted.spendableUtxos[0].reservedByTxid).toBe(otherHash);
  expect(accounted.wallet.balanceSat).toBe(0);
  expect(() => importStateShare(merged, { ...d, reservations: [[outpoint, hash]] })).toThrow('conflicting reservation');
  expect(importStateShare(merged, { ...d, reservations: [] }).recovery?.reservations).toEqual(d.reservations);
});
it('uses the earliest birthday and rejects equal-height hash conflicts', () => {
  const s = configureRecovery(state(), 'birthday', { height: 50, hash });
  const d = exportStateShare(s, {});
  const earlier = importStateShare(s, { ...d, birthday: { height: 40, hash } });
  expect(earlier.recovery?.birthday?.height).toBe(40);
  expect(earlier.settings.startHeight).toBe(10);
  expect(() => importStateShare(s, { ...d, birthday: { height: 50, hash: otherHash } })).toThrow(
    'conflicting birthday',
  );
  expect(() => importStateShare(s, { ...d, birthday: { height: 1 } })).toThrow('predates archive');
});
it('selects full and birthday profiles without amount/reuse filters or implicit unknown birthday', () => {
  const full = configureRecovery(state(), 'full');
  expect(full.settings.startHeight).toBe(10);
  expect(recoveryProfile(full)).toMatchObject({ cutthrough: false });
  const birthday = configureRecovery(state(), 'birthday', { height: 50 });
  expect(birthday.settings.startHeight).toBe(50);
  expect(recoveryProfile(birthday)).toMatchObject({ cutthrough: true, cutthroughStart: 50 });
  for (const b of [undefined, { height: 1 }, { height: 101 }, { height: 20.5 }])
    expect(() => configureRecovery(state(), 'birthday', b)).toThrow();
});
it('resumes only matching local head/cursor and does not erase already verified observations', () => {
  const s = {
    ...state(),
    local: { ...state().local, lastHeight: 20, lastBlockHash: hash },
    walletAccountingHead: { height: 20, hash, nextTid: 100 },
  };
  const resumed = configureRecovery(s, 'offline-gap', { height: 10 });
  expect(resumed.local).toBe(s.local);
  expect(resumed.walletAccountingHead).toBe(s.walletAccountingHead);
  expect(() =>
    configureRecovery({ ...s, walletAccountingHead: { ...s.walletAccountingHead, hash: otherHash } }, 'offline-gap'),
  ).toThrow();
});
it('checks birthday hash against the verified chain before any wallet page', () => {
  const s = configureRecovery(state(), 'birthday', { height: 50, hash });
  const chain = { height: 100, hashAt: () => hash } as unknown as HeaderChain;
  expect(() => verifyRecoveryBoundary(s, chain)).not.toThrow();
  expect(() => verifyRecoveryBoundary(s, { height: 100, hashAt: () => otherHash } as unknown as HeaderChain)).toThrow(
    'verified chain',
  );
});
it('sends the birthday cut-through boundary with every server-sized page', async () => {
  // The server applies cut-through only to blocks at or above the boundary.
  const h = (n: number) => n.toString(16).padStart(64, '0');
  const session = createSyncSession(1, 6, { fullOutputKeys: false, cutthrough: true, cutthroughStart: 4 });
  const requests: any[] = [];
  await runSyncSession(
    session,
    new AbortController().signal,
    async (r) => {
      requests.push(r);
      const end = Math.min(r.start + 3, 6),
        count = end - r.start + 1;
      return {
        start: r.start,
        end,
        count,
        complete: end === 6,
        next_start: end === 6 ? null : end + 1,
        blocks: Array.from({ length: count }, (_, i) => ({
          height: r.start + i,
          previous_block_hash: h(r.start + i - 1),
          block_hash: h(r.start + i),
        })),
      } as any;
    },
    () => {},
  );
  expect(requests.map((r) => [r.start, r.cutthroughStart])).toEqual([
    [1, 4],
    [5, 4],
  ]);
});
it('persists recovery plans/reservations and clears them on wallet/network changes', async () => {
  setupWalletDatabase();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => values.get(k),
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
  const s = configureRecovery(state(), 'birthday', { height: 50, hash });
  expect(await saveWalletSnapshot(s)).toBe(true);
  expect((await loadWalletSnapshot(s.progressScope!))?.recovery).toEqual(s.recovery);
  expect(setNetwork(s, 'signet').recovery).toBeUndefined();
  expect(clearWalletKey(s).recovery).toBeUndefined();
});

it('starting public-state recovery cannot silently retain a previously filtered cursor', () => {
  const s = {
    ...state(),
    local: { ...state().local, lastHeight: 20, lastBlockHash: hash },
    walletAccountingHead: { height: 20, hash, nextTid: 100 },
  };
  const merged = importStateShare(s, exportStateShare(s, {}));
  expect(merged.local.lastHeight).toBeUndefined();
  expect(merged.recovery?.mode).toBe('full');
  expect(merged.settings.startHeight).toBe(10);
});
