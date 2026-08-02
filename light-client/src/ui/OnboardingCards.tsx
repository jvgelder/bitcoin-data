import { errorMessage } from '@bitcoindata/common';
import { useState } from 'react';
import { downloadWalletBackup, parseWalletHistoryImportAsync } from '../wallet/keys/backup';
import {
  generateFullPrivateKeyMaterial,
  importDescriptor,
  importWalletKeyMaterial,
  parseWalletKeyText,
  type WalletKeyMaterial,
} from '../wallet/keys/walletKeys';
import { useLightClientActions } from './LightClientProvider';
import { Badge, Button, Card, Field, Input, PrimaryButton, Textarea, Toggle } from './ui';

export function ChoiceButton({
  active,
  title,
  badge,
  description,
  onClick,
}: {
  active: boolean;
  title: string;
  badge: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-2xl border p-4 text-left transition ${active ? 'border-indigo-400 bg-indigo-950/50' : 'border-slate-800 bg-slate-950/40 hover:border-slate-600'}`}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="font-semibold text-slate-100">{title}</h3>
        <Badge tone="indigo">{badge}</Badge>
      </div>
      <p className="text-sm leading-6 text-slate-400">{description}</p>
    </button>
  );
}

export function GenerateCard({ onGenerated }: { onGenerated: (keyMaterial: WalletKeyMaterial) => void }) {
  const [encryptBackup, setEncryptBackup] = useState(true);
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string>();

  async function generate() {
    if (encryptBackup && !password) {
      setMessage('Enter a backup passphrase or disable encryption.');
      return;
    }
    try {
      const keyMaterial = generateFullPrivateKeyMaterial();
      await downloadWalletBackup(keyMaterial, encryptBackup ? password : undefined);
      onGenerated(keyMaterial);
    } catch (error) {
      setMessage(errorMessage(error));
    }
  }

  return (
    <Card
      title="Generate new Silent Payment wallet"
      subtitle="Creates private scan + private spend. A backup is downloaded before the wallet opens."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Toggle checked={encryptBackup} onChange={setEncryptBackup} label="Encrypt downloaded backup" />
        <Field label="Backup passphrase" hint="Required when encrypted backup is enabled.">
          <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
      </div>
      <div className="mt-5 flex justify-end">
        <PrimaryButton onClick={() => void generate()}>Generate and download backup</PrimaryButton>
      </div>
      {message ? <p className="mt-4 text-sm text-rose-200">{message}</p> : null}
    </Card>
  );
}

export function WatchOnlyCard({ onLoaded }: { onLoaded: (keyMaterial: WalletKeyMaterial) => void }) {
  const [privateScanKey, setPrivateScanKey] = useState('');
  const [spendPublicKey, setSpendPublicKey] = useState('');
  const [message, setMessage] = useState<string>();

  function load() {
    try {
      onLoaded(importWalletKeyMaterial({ privateScanKey, spendPublicKey }));
    } catch (error) {
      setMessage(errorMessage(error));
    }
  }

  return (
    <Card
      title="Import watch-only key material"
      subtitle="This mode can scan and show balances. It cannot sign because the private spend key is absent."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Private scan key">
          <Input
            value={privateScanKey}
            onChange={(event) => setPrivateScanKey(event.target.value)}
            placeholder="32-byte hex"
          />
        </Field>
        <Field label="Public spend key">
          <Input
            value={spendPublicKey}
            onChange={(event) => setSpendPublicKey(event.target.value)}
            placeholder="x-only or compressed hex"
          />
        </Field>
      </div>
      <div className="mt-5 flex justify-end">
        <PrimaryButton onClick={load}>Continue</PrimaryButton>
      </div>
      {message ? <p className="mt-4 text-sm text-rose-200">{message}</p> : null}
    </Card>
  );
}

export function DescriptorCard({ onLoaded }: { onLoaded: (keyMaterial: WalletKeyMaterial) => void }) {
  const actions = useLightClientActions();
  const [descriptor, setDescriptor] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [message, setMessage] = useState<string>();

  async function load() {
    try {
      const trimmed = descriptor.trim();
      if (trimmed.startsWith('sp(')) {
        onLoaded(importDescriptor(trimmed));
        return;
      }
      const imported = await parseWalletHistoryImportAsync(trimmed, passphrase || undefined);
      if (imported.labels || imported.transactions || imported.wallet) {
        actions.importWalletHistory(imported);
      }
      if (imported.keyMaterial) {
        onLoaded(imported.keyMaterial);
        return;
      }
      onLoaded(importWalletKeyMaterial(parseWalletKeyText(trimmed)));
    } catch (error) {
      setMessage(errorMessage(error));
    }
  }

  return (
    <Card
      title="Import backup, descriptor, or private SP key"
      subtitle="Generated backups from the start screen can be pasted here, including encrypted backups with their passphrase."
    >
      <div className="space-y-4">
        <Textarea
          rows={7}
          value={descriptor}
          onChange={(event) => setDescriptor(event.target.value)}
          placeholder={'Paste generated backup text, encrypted backup JSON, sp(spspend1q...), or private_scan_key=...'}
        />
        <Field label="Backup passphrase" hint="Only required when the pasted generated backup is encrypted.">
          <Input
            type="password"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            placeholder="Optional"
          />
        </Field>
        <div className="flex justify-end">
          <PrimaryButton onClick={() => void load()}>Continue</PrimaryButton>
        </div>
        {message ? <p className="text-sm text-rose-200">{message}</p> : null}
      </div>
    </Card>
  );
}

export function HistoryImportCard({
  onImported,
  onOpenImportPage,
}: {
  onImported: (requiresOfflineDate: boolean) => void;
  onOpenImportPage: () => void;
}) {
  const actions = useLightClientActions();
  const [text, setText] = useState('');
  const [message, setMessage] = useState<string>();

  async function importHistory() {
    try {
      const imported = await parseWalletHistoryImportAsync(text);
      actions.importWalletHistory(imported);
      const lastOnlineHeight = imported.wallet?.lastOnlineHeight;
      onImported(lastOnlineHeight == null);
    } catch (error) {
      setMessage(errorMessage(error));
    }
  }

  return (
    <Card
      title="Import existing wallet with history"
      subtitle="Paste a JSON backup with transactions, labels, optional key material, and optional last online height."
    >
      <Textarea
        rows={8}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          '{\n  "format": "bitcoindata-sp-light-wallet-backup",\n  "wallet": { "last_online_height": 840000 },\n  "transactions": []\n}'
        }
      />
      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:justify-end">
        <Button onClick={onOpenImportPage}>Open full import page</Button>
        <PrimaryButton onClick={() => void importHistory()}>Import wallet history</PrimaryButton>
      </div>
      {message ? <p className="mt-4 text-sm text-rose-200">{message}</p> : null}
    </Card>
  );
}

export function CutthroughChoice({
  keyMaterial,
  onBack,
  onContinue,
}: {
  keyMaterial: WalletKeyMaterial;
  onBack: () => void;
  onContinue: (applyCutthrough: boolean) => void;
}) {
  const [enabled, setEnabled] = useState(true);
  return (
    <Card title="Apply cut-through?" subtitle="Choose this after importing existing scan key material.">
      <div className="space-y-4">
        <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-4 text-sm text-slate-400">
          Loaded <span className="font-medium text-slate-100">{keyMaterial.mode}</span> key material. Cut-through can
          save bandwidth by ignoring wallet outputs created and spent inside the selected sync window.
        </div>
        <Toggle
          checked={enabled}
          onChange={setEnabled}
          label="Apply cut-through"
          tooltip="When enabled, the light request can omit outputs that were created and spent inside the selected window. Use it when you do not need historical short-lived outputs from before the chosen scan start."
        />
        <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
          <Button onClick={onBack}>Back</Button>
          <PrimaryButton onClick={() => onContinue(enabled)}>Open wallet</PrimaryButton>
        </div>
      </div>
    </Card>
  );
}

export function OfflineDateStep({ onBack, onContinue }: { onBack: () => void; onContinue: () => void }) {
  const actions = useLightClientActions();
  const [dateTime, setDateTime] = useState('');
  const [message, setMessage] = useState<string>();

  function continueFromDate() {
    if (!dateTime) {
      setMessage('Choose the last date/time the wallet was online.');
      return;
    }
    const iso = new Date(dateTime).toISOString();
    const estimatedHeight = estimateHeightFromDate(iso);
    actions.setSettings({ startHeight: estimatedHeight, rescanHeight: estimatedHeight });
    actions.setProfile({ cutthrough: true, cutthroughStart: estimatedHeight });
    actions.importWalletHistory({ wallet: { lastOnlineAt: iso, lastOnlineHeight: undefined } });
    onContinue();
  }

  return (
    <Card
      title="When was this wallet last online?"
      subtitle="The backup did not contain a last online height. Choose the last time you know it was synced."
    >
      <Field
        label="Last online date and time"
        hint="The app estimates a block height near this time and applies cut-through automatically."
      >
        <Input type="datetime-local" value={dateTime} onChange={(event) => setDateTime(event.target.value)} />
      </Field>
      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:justify-end">
        <Button onClick={onBack}>Back</Button>
        <PrimaryButton onClick={continueFromDate}>Continue with cut-through</PrimaryButton>
      </div>
      {message ? <p className="mt-4 text-sm text-rose-200">{message}</p> : null}
    </Card>
  );
}

function estimateHeightFromDate(iso: string): number {
  const genesis = Date.UTC(2009, 0, 3, 18, 15, 5);
  const target = new Date(iso).getTime();
  const tenMinutes = 10 * 60 * 1000;
  return Math.max(0, Math.floor((target - genesis) / tenMinutes));
}
