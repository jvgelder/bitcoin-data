import { removeLocalRecord, type StorageResult } from './storageRecord';
/**
 * Optional encrypted at-rest storage for wallet key material.
 *
 * The user chooses the scope explicitly: 'scan-only' stores the private scan
 * key with the public spend key (the wallet reloads as watch-only and can
 * never spend from this browser), 'full' also stores the private spend key.
 * The payload is encrypted with the same PBKDF2-600k + AES-GCM scheme as
 * wallet backups; nothing is written without a passphrase.
 */
import { decryptBackupText, encryptBackupText } from '../wallet/keys/backup';
import { importWalletKeyMaterial, type WalletKeyMaterial } from '../wallet/keys/walletKeys';
import type { WalletSetupKind } from '../wallet/types';
import { localStorageIfAvailable } from '../utils/environment';
import { asRecord, type Untrusted } from '@bitcoindata/common';

export type StoredKeyScope = 'scan-only' | 'full';

const KEY_STORE_KEY = 'sp-light-client.encrypted-key.v1';

interface StoredKeyEnvelope {
  scope: StoredKeyScope;
  setupKind?: WalletSetupKind;
  createdAt: string;
  /** encryptBackupText JSON envelope (salt, iv, iterations, ciphertext). */
  backup: string;
}

export interface StoredKeyInfo {
  scope: StoredKeyScope;
  setupKind?: WalletSetupKind;
  createdAt: string;
}

/** Stored envelope after field checks; undefined when missing or malformed. */
function parseKeyEnvelope(raw: string | null | undefined): StoredKeyEnvelope | undefined {
  if (!raw) return undefined;
  const parsed: Untrusted<StoredKeyEnvelope> | undefined = asRecord(JSON.parse(raw));
  if (typeof parsed?.backup !== 'string') return undefined;
  if (parsed.scope !== 'scan-only' && parsed.scope !== 'full') return undefined;
  if (typeof parsed.createdAt !== 'string' || (parsed.setupKind != null && typeof parsed.setupKind !== 'string'))
    return undefined;
  // Fields checked above; setupKind is display metadata only.
  return parsed as StoredKeyEnvelope;
}

export async function storeEncryptedKeyMaterial(
  material: WalletKeyMaterial,
  passphrase: string,
  scope: StoredKeyScope,
  setupKind?: WalletSetupKind,
): Promise<void> {
  if (!passphrase || passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters.');
  if (scope === 'full' && !material.privateSpendKey) {
    throw new Error('This wallet has no private spend key; only the scan key can be stored.');
  }
  const payload =
    scope === 'full'
      ? { privateScanKey: material.privateScanKey, privateSpendKey: material.privateSpendKey }
      : { privateScanKey: material.privateScanKey, spendPublicKey: material.spendPublicKey };
  const backup = await encryptBackupText(JSON.stringify(payload), passphrase);
  const envelope: StoredKeyEnvelope = {
    scope,
    setupKind,
    createdAt: new Date().toISOString(),
    backup,
  };
  const storage = localStorageIfAvailable();
  if (!storage) throw new Error('This browser does not expose local storage; the key cannot be stored.');
  storage.setItem(KEY_STORE_KEY, JSON.stringify(envelope));
  notifyKeyStore();
}

export async function unlockStoredKeyMaterial(
  passphrase: string,
): Promise<{ material: WalletKeyMaterial; info: StoredKeyInfo }> {
  const raw = localStorageIfAvailable()?.getItem(KEY_STORE_KEY);
  if (!raw) throw new Error('No encrypted key is stored in this browser.');
  const envelope = parseKeyEnvelope(raw);
  if (!envelope) throw new Error('Stored encrypted key record is invalid.');
  const plainText = await decryptBackupText(JSON.parse(envelope.backup) as Record<string, unknown>, passphrase);
  const payload = JSON.parse(plainText) as {
    privateScanKey: string;
    privateSpendKey?: string;
    spendPublicKey?: string;
  };
  const material = importWalletKeyMaterial(payload);
  return { material, info: { scope: envelope.scope, setupKind: envelope.setupKind, createdAt: envelope.createdAt } };
}

export function clearStoredKeyMaterial(): StorageResult {
  const result = removeLocalRecord('encrypted-key');
  if (result.ok) notifyKeyStore();
  return result;
}

const listeners = new Set<() => void>();
let snapshot: StoredKeyInfo | undefined;
let lastRaw: string | null | undefined;

/** Stable public metadata only; never exposes encrypted or plaintext key material. */
export function getStoredKeySnapshot(): StoredKeyInfo | undefined {
  let raw: string | null;
  try {
    raw = localStorageIfAvailable()?.getItem(KEY_STORE_KEY) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== lastRaw) {
    lastRaw = raw;
    try {
      const envelope = parseKeyEnvelope(raw);
      snapshot = envelope && { scope: envelope.scope, setupKind: envelope.setupKind, createdAt: envelope.createdAt };
    } catch {
      snapshot = undefined;
    }
  }
  return snapshot;
}

function notifyKeyStore(): void {
  for (const listener of listeners) listener();
}

function storageChanged(event: StorageEvent): void {
  if (event.key === KEY_STORE_KEY || event.key === null) notifyKeyStore();
}

export function subscribeStoredKey(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== 'undefined') window.addEventListener('storage', storageChanged);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener('storage', storageChanged);
  };
}
