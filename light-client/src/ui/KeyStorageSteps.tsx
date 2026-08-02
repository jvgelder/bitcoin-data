import { errorMessage } from '@bitcoindata/common';
import { useState } from 'react';
import { type StoredKeyInfo, type StoredKeyScope } from '../storage/keyStore';
import type { WalletKeyMaterial } from '../wallet/keys/walletKeys';
import type { WalletSetupKind } from '../wallet/types';
import { useLightClientActions } from './LightClientProvider';
import { Button, Card, Field, Input, PrimaryButton } from './ui';

/**
 * Shown right after a key is generated or imported: optionally store it
 * encrypted in this browser. Skipping stores nothing.
 */
export function KeySaveStep({
  keyMaterial,
  setupKind,
  onDone,
}: {
  keyMaterial: WalletKeyMaterial;
  setupKind: WalletSetupKind;
  onDone: () => void;
}) {
  const actions = useLightClientActions();
  const canStoreFull = Boolean(keyMaterial.privateSpendKey);
  const [scope, setScope] = useState<StoredKeyScope>(canStoreFull ? 'full' : 'scan-only');
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function save() {
    setBusy(true);
    setError(undefined);
    try {
      if (passphrase !== confirm) throw new Error('Passphrases do not match.');
      await actions.storeEncryptedKey(keyMaterial, passphrase, scope, setupKind);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Store key in this browser?"
      subtitle="Optional. The key is encrypted with your passphrase (PBKDF2 600k + AES-GCM) before it touches local storage, and can be unlocked from the start screen next time. Skipping stores nothing."
    >
      <div className="grid gap-4">
        <Field label="What to store">
          <div className="grid gap-2 sm:grid-cols-2">
            <Button
              className={scope === 'scan-only' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
              onClick={() => setScope('scan-only')}
            >
              Scan key only (watch-only)
            </Button>
            <Button
              className={scope === 'full' ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
              onClick={() => setScope('full')}
              disabled={!canStoreFull}
            >
              Scan + spend keys
            </Button>
          </div>
        </Field>
        <p className="text-xs text-slate-500">
          {scope === 'scan-only'
            ? 'The wallet reloads as watch-only: it can detect payments but never spend from this browser.'
            : 'The wallet reloads fully; anyone who learns the passphrase on this device can spend.'}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Passphrase (min 8 characters)">
            <Input type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
          </Field>
          <Field label="Confirm passphrase">
            <Input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} />
          </Field>
        </div>
        {error ? <p className="text-sm text-rose-200">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onDone} disabled={busy}>
            Skip, keep in memory only
          </Button>
          <PrimaryButton onClick={() => void save()} disabled={busy}>
            {busy ? 'Encrypting…' : 'Store encrypted'}
          </PrimaryButton>
        </div>
      </div>
    </Card>
  );
}

/** Start-screen card: unlock a previously stored encrypted key. */
export function UnlockStoredKeyCard({
  info,
  onUnlocked,
}: {
  info: StoredKeyInfo;
  onUnlocked: (material: WalletKeyMaterial, info: StoredKeyInfo) => void;
}) {
  const actions = useLightClientActions();
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function unlock() {
    setBusy(true);
    setError(undefined);
    try {
      const result = await actions.unlockStoredKey(passphrase);
      onUnlocked(result.material, result.info);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Unlock stored wallet"
      subtitle={`An encrypted ${info.scope === 'full' ? 'scan + spend' : 'scan-only'} key was stored in this browser on ${new Date(info.createdAt).toLocaleString()}.`}
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <Field label="Passphrase">
          <Input
            type="password"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void unlock();
            }}
          />
        </Field>
        <div className="flex items-end">
          <PrimaryButton onClick={() => void unlock()} disabled={busy || !passphrase}>
            {busy ? 'Unlocking…' : 'Unlock'}
          </PrimaryButton>
        </div>
      </div>
      {error ? <p className="mt-3 text-sm text-rose-200">{error}</p> : null}
    </Card>
  );
}
