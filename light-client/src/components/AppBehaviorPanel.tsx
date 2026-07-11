import { useState } from 'react';
import { ensureNotificationPermission, notificationsSupported } from '../notifications';
import { clearStoredKeyMaterial, loadStoredKeyInfo } from '../keys/keyStore';
import { useLightClientActions, useLightClientState } from '../state/LightClientProvider';
import { Button, Card, DangerButton, Field } from './ui';

function ToggleRow({
  label,
  hint,
  enabled,
  onChange,
  disabledReason,
}: {
  label: string;
  hint: string;
  enabled: boolean;
  onChange(next: boolean): void | Promise<void>;
  disabledReason?: string;
}) {
  return (
    <Field label={label} hint={disabledReason ?? hint}>
      <div className="grid gap-2 sm:grid-cols-2">
        <Button
          className={enabled ? 'border-emerald-500 bg-emerald-950 text-emerald-100' : ''}
          disabled={Boolean(disabledReason)}
          onClick={() => void onChange(true)}
        >
          Enabled
        </Button>
        <Button
          className={!enabled ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : ''}
          disabled={Boolean(disabledReason)}
          onClick={() => void onChange(false)}
        >
          Disabled
        </Button>
      </div>
    </Field>
  );
}

export function AppBehaviorPanel() {
  const state = useLightClientState();
  const actions = useLightClientActions();
  const [storedKey, setStoredKey] = useState(loadStoredKeyInfo());
  const [notice, setNotice] = useState<string>();

  async function toggleNotifications(next: boolean) {
    if (!next) {
      actions.setAppSettings({ notificationsEnabled: false });
      return;
    }
    const granted = await ensureNotificationPermission();
    if (!granted) {
      setNotice('Notification permission was not granted by the browser.');
      return;
    }
    setNotice(undefined);
    actions.setAppSettings({ notificationsEnabled: true });
  }

  return (
    <Card
      title="App behavior"
      subtitle="Background scanning, notifications, and what this browser remembers between sessions. Scan progress (latest scanned block) is always saved locally so the next session resumes where this one stopped."
    >
      <div className="grid gap-4">
        <ToggleRow
          label="Background scan"
          hint="While the app is open, automatically pull new blocks from the light server every minute."
          enabled={state.appSettings.backgroundScanEnabled}
          onChange={(next) => actions.setAppSettings({ backgroundScanEnabled: next })}
          disabledReason={state.demo.enabled ? 'Disabled in demo mode (no real server).' : undefined}
        />
        <ToggleRow
          label="New transaction notifications"
          hint="Show a system notification when an incoming transaction is recorded."
          enabled={state.appSettings.notificationsEnabled}
          onChange={toggleNotifications}
          disabledReason={notificationsSupported() ? undefined : 'This browser does not support notifications.'}
        />
        {notice ? <p className="text-sm text-amber-200">{notice}</p> : null}

        <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4 text-sm text-slate-300">
          <div className="text-xs uppercase tracking-wide text-slate-500">Session</div>
          <p className="mt-2">This session started {new Date(state.session.startedAt).toLocaleString()}.</p>
          <p className="mt-1">
            {state.session.previousLastActiveAt
              ? `Previous session was last active ${new Date(state.session.previousLastActiveAt).toLocaleString()}.`
              : 'No previous session recorded in this browser.'}
          </p>
          <p className="mt-1 text-slate-400">
            Latest scanned block: {state.local.lastHeight != null ? `#${state.local.lastHeight}` : 'none yet'} · restored automatically on the next start.
          </p>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4">
          <div className="text-xs uppercase tracking-wide text-slate-500">Encrypted key storage</div>
          {storedKey ? (
            <div className="mt-2 space-y-3 text-sm text-slate-300">
              <p>
                An encrypted {storedKey.scope === 'full' ? 'scan + spend' : 'scan-only (watch-only)'} key is stored in this
                browser (saved {new Date(storedKey.createdAt).toLocaleString()}). It can be unlocked with its passphrase on the
                start screen.
              </p>
              <DangerButton
                onClick={() => {
                  clearStoredKeyMaterial();
                  setStoredKey(undefined);
                }}
              >
                Remove stored key
              </DangerButton>
            </div>
          ) : (
            <p className="mt-2 text-sm text-slate-400">
              No key is stored in this browser. You are offered encrypted storage when generating or importing a key.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}
