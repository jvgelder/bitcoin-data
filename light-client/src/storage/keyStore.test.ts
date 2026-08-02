import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearStoredKeyMaterial,
  getStoredKeySnapshot,
  subscribeStoredKey,
  storeEncryptedKeyMaterial,
  unlockStoredKeyMaterial,
} from './keyStore';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';
import { beginSession, loadAppSettings, recordSessionHeartbeat, saveAppSettings } from './persistence';

const SCAN_PRIV = '0f694e068028a717f8af6b9411f9a133dd3565258714cc226594b34db90c1f2c';
const SPEND_PRIV = '9d6ad855ce3417ef84e836892e5a56392bfba05fa5d97ccea30e266f540e08b3';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

beforeEach(() => {
  (globalThis as { localStorage?: Storage }).localStorage = new MemoryStorage();
});
afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('encrypted key store', () => {
  it('stores and unlocks a full key, and clears', async () => {
    const material = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    await storeEncryptedKeyMaterial(material, 'correct horse', 'full', 'generated');

    const info = getStoredKeySnapshot();
    expect(info?.scope).toBe('full');
    expect(info?.setupKind).toBe('generated');

    const unlocked = await unlockStoredKeyMaterial('correct horse');
    expect(unlocked.material.mode).toBe('full-private');
    expect(unlocked.material.privateScanKey).toBe(material.privateScanKey);
    expect(unlocked.material.privateSpendKey).toBe(material.privateSpendKey);

    clearStoredKeyMaterial();
    expect(getStoredKeySnapshot()).toBeUndefined();
    await expect(unlockStoredKeyMaterial('correct horse')).rejects.toThrow(/No encrypted key/);
  });

  it('publishes stable metadata snapshots on same-tab writes and clears', async () => {
    const material = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    const changes: ReturnType<typeof getStoredKeySnapshot>[] = [];
    const unsubscribe = subscribeStoredKey(() => changes.push(getStoredKeySnapshot()));
    try {
      expect(getStoredKeySnapshot()).toBeUndefined();
      await storeEncryptedKeyMaterial(material, 'correct horse', 'scan-only', 'watch-only');
      const stored = getStoredKeySnapshot();
      expect(stored).toMatchObject({ scope: 'scan-only', setupKind: 'watch-only' });
      expect(getStoredKeySnapshot()).toBe(stored);
      expect(changes).toEqual([stored]);
      expect(JSON.stringify(stored)).not.toContain(SCAN_PRIV);
      expect(JSON.stringify(stored)).not.toContain('backup');
      clearStoredKeyMaterial();
      expect(changes).toEqual([stored, undefined]);
      expect(getStoredKeySnapshot()).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('scan-only scope restores a watch-only wallet without the spend key', async () => {
    const material = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    await storeEncryptedKeyMaterial(material, 'watch only!', 'scan-only', 'watch-only');
    const raw = globalThis.localStorage.getItem('sp-light-client.encrypted-key.v1')!;
    expect(raw).not.toContain(SPEND_PRIV);

    const unlocked = await unlockStoredKeyMaterial('watch only!');
    expect(unlocked.material.mode).not.toBe('full-private');
    expect(unlocked.material.privateSpendKey).toBeUndefined();
    expect(unlocked.material.spendPublicKey).toBe(material.spendPublicKey);
  });

  it('rejects wrong passphrases, short passphrases, and impossible scopes', async () => {
    const full = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, privateSpendKey: SPEND_PRIV });
    await expect(storeEncryptedKeyMaterial(full, 'short', 'full')).rejects.toThrow(/8 characters/);

    const watchOnly = importWalletKeyMaterial({ privateScanKey: SCAN_PRIV, spendPublicKey: full.spendPublicKey });
    await expect(storeEncryptedKeyMaterial(watchOnly, 'long enough', 'full')).rejects.toThrow(/no private spend key/);

    await storeEncryptedKeyMaterial(full, 'correct horse', 'full');
    await expect(unlockStoredKeyMaterial('wrong horse')).rejects.toThrow();
  });
});

describe('persistence helpers', () => {
  it('round-trips small app settings', () => {
    expect(loadAppSettings()).toEqual({
      backgroundScanEnabled: false,
      notificationsEnabled: false,
      notificationAmounts: false,
      backgroundBlockCheck: false,
    });
    saveAppSettings({
      backgroundScanEnabled: true,
      notificationsEnabled: true,
      notificationAmounts: true,
      backgroundBlockCheck: true,
    });
    expect(loadAppSettings()).toEqual({
      backgroundScanEnabled: true,
      notificationsEnabled: true,
      notificationAmounts: true,
      backgroundBlockCheck: true,
    });
  });

  it('session heartbeat exposes the previous session on the next start', () => {
    const first = beginSession('2026-07-10T10:00:00.000Z');
    expect(first.previousLastActiveAt).toBeUndefined();
    recordSessionHeartbeat(first.startedAt, '2026-07-10T10:05:00.000Z');

    const second = beginSession('2026-07-10T12:00:00.000Z');
    expect(second.previousLastActiveAt).toBe('2026-07-10T10:05:00.000Z');
  });

  it('degrades to defaults when storage is unavailable', () => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
    expect(loadAppSettings()).toEqual({
      backgroundScanEnabled: false,
      notificationsEnabled: false,
      notificationAmounts: false,
      backgroundBlockCheck: false,
    });
    expect(() =>
      saveAppSettings({
        backgroundScanEnabled: true,
        notificationsEnabled: false,
        notificationAmounts: false,
        backgroundBlockCheck: false,
      }),
    ).not.toThrow();
    expect(() => beginSession()).not.toThrow();
  });
});
