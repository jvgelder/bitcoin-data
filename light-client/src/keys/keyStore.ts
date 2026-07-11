/**
 * Optional encrypted at-rest storage for wallet key material.
 *
 * The user chooses the scope explicitly: 'scan-only' stores the private scan
 * key with the public spend key (the wallet reloads as watch-only and can
 * never spend from this browser), 'full' also stores the private spend key.
 * The payload is encrypted with the same PBKDF2-600k + AES-GCM scheme as
 * wallet backups; nothing is written without a passphrase.
 */
import { decryptBackupText, encryptBackupText } from './backup';
import { importWalletKeyMaterial, type WalletKeyMaterial } from './walletKeys';
import type { WalletSetupKind } from '../state/types';

export type StoredKeyScope = 'scan-only' | 'full';

const KEY_STORE_KEY = 'sp-light-client.encrypted-key.v1';

interface StoredKeyEnvelope {
  version: 1;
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

export function loadStoredKeyInfo(): StoredKeyInfo | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(KEY_STORE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as StoredKeyEnvelope;
    if (parsed.version !== 1 || typeof parsed.backup !== 'string') return undefined;
    if (parsed.scope !== 'scan-only' && parsed.scope !== 'full') return undefined;
    return { scope: parsed.scope, setupKind: parsed.setupKind, createdAt: parsed.createdAt };
  } catch {
    return undefined;
  }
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
    version: 1,
    scope,
    setupKind,
    createdAt: new Date().toISOString(),
    backup,
  };
  const storage = globalThis.localStorage;
  if (!storage) throw new Error('This browser does not expose local storage; the key cannot be stored.');
  storage.setItem(KEY_STORE_KEY, JSON.stringify(envelope));
}

export async function unlockStoredKeyMaterial(passphrase: string): Promise<{ material: WalletKeyMaterial; info: StoredKeyInfo }> {
  const raw = globalThis.localStorage?.getItem(KEY_STORE_KEY);
  if (!raw) throw new Error('No encrypted key is stored in this browser.');
  const envelope = JSON.parse(raw) as StoredKeyEnvelope;
  const plainText = await decryptBackupText(JSON.parse(envelope.backup) as Record<string, unknown>, passphrase);
  const payload = JSON.parse(plainText) as { privateScanKey: string; privateSpendKey?: string; spendPublicKey?: string };
  const material = importWalletKeyMaterial(payload);
  return { material, info: { scope: envelope.scope, setupKind: envelope.setupKind, createdAt: envelope.createdAt } };
}

export function clearStoredKeyMaterial(): void {
  try {
    globalThis.localStorage?.removeItem(KEY_STORE_KEY);
  } catch {
    // Nothing left to do if storage is unavailable.
  }
}
