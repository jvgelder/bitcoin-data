import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { archiveKey, type ArchiveIdentity, parseManifest } from 'sp-light-client/client';
import { progressScope } from './persistence';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';
import { connectSucceeded, initialLocalState, resetLocalSync, setNetwork } from '../sync/syncState';
import { initialLightClientState } from '../wallet/lightClientState';
import { setWalletKey } from '../wallet/walletIdentityState';

const hash = 'ab'.repeat(32);
const archive: ArchiveIdentity = { network: 'mainnet', startHeight: 100, startBlockHash: hash, firstTid: 0 };
const manifest = parseManifest({ network: 'mainnet', start_height: 100, tip: { height: 200, block_hash: hash } });
const progress = { ...initialLocalState, lastHeight: 123, lastBlockHash: hash, totalBlocks: 24 };
const wallet = importWalletKeyMaterial({
  privateScanKey: '01'.padStart(64, '0'),
  privateSpendKey: '02'.padStart(64, '0'),
});
const otherWallet = importWalletKeyMaterial({
  privateScanKey: '03'.padStart(64, '0'),
  privateSpendKey: '02'.padStart(64, '0'),
});
let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it('scopes progress to exact archive origin and public wallet identity', () => {
  const scope = progressScope(archive, wallet);
  for (const other of [
    { ...archive, network: 'regtest' as const },
    { ...archive, startHeight: 101 },
    { ...archive, startBlockHash: 'cd'.repeat(32) },
  ]) {
    expect(archiveKey(other)).not.toBe(archiveKey(archive));
    expect(progressScope(other, wallet)).not.toBe(scope);
  }
  expect(progressScope(archive, otherWallet)).not.toBe(scope);
  expect(progressScope(archive)).not.toBe(scope);
  expect(scope).not.toContain(wallet.privateScanKey);
  expect(scope).not.toContain(wallet.privateSpendKey);
});
it('restores only after binding and clamps sync settings to archive bounds', () => {
  expect(initialLightClientState.archiveIdentity).toBeUndefined();
  expect(initialLightClientState.local.lastHeight).toBeUndefined();
  const state = setWalletKey(initialLightClientState, wallet);
  const connected = connectSucceeded(state, { ok: true }, manifest, manifest.tip!, archive, progress);
  expect(connected.local.lastHeight).toBe(123);
  expect(connected.settings.startHeight).toBe(100);
  expect(connected.settings.rangeCount).toBe(100);
  expect(connected.progressScope).toBe(progressScope(archive, wallet));
  // Reconnecting the same namespace keeps newer in-memory progress.
  expect(
    connectSucceeded(
      { ...connected, local: { ...progress, lastHeight: 124 } },
      { ok: true },
      manifest,
      manifest.tip!,
      archive,
      progress,
    ).local.lastHeight,
  ).toBe(124);
});
it('invalidates the scope and chain observations when network or wallet changes', () => {
  const connected = connectSucceeded(
    setWalletKey(initialLightClientState, wallet),
    { ok: true },
    manifest,
    manifest.tip!,
    archive,
    progress,
  );
  const changed = setNetwork(connected, 'regtest');
  expect(changed.archiveIdentity).toBeUndefined();
  expect(changed.local.lastHeight).toBeUndefined();
  expect(changed.network).toBe('regtest');
  expect(changed.connectionRevision).toBeGreaterThan(connected.connectionRevision);
  const rekeyed = setWalletKey(connected, otherWallet);
  expect(rekeyed.progressScope).toBeUndefined();
  expect(rekeyed.local.lastHeight).toBeUndefined();
  expect(setWalletKey(connected, { ...wallet, mode: 'watch-only', privateSpendKey: undefined }).progressScope).toBe(
    connected.progressScope,
  );
});
it('reset reducer clears in-memory observations without synchronous storage side effects', () => {
  const connected = connectSucceeded(
    setWalletKey(initialLightClientState, wallet),
    { ok: true },
    manifest,
    manifest.tip!,
    archive,
    progress,
  );
  const reset = resetLocalSync(connected);
  expect(reset.archiveIdentity).toBeUndefined();
  expect(reset.local.lastHeight).toBeUndefined();
  expect(connected.local.lastHeight).toBe(123);
  expect(values.size).toBe(0);
});
