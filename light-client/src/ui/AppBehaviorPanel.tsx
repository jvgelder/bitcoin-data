import type { LightClientState } from '../wallet/types';
import { useState } from 'react';
import { ensureNotificationPermission, notificationsSupported } from '../wallet/notifications';
import {
  disablePeriodicBlockCheck,
  enablePeriodicBlockCheck,
  periodicBlockCheckSupported,
  type BlockCheckStatus,
} from '../sync/backgroundCheck';
import type { StoredKeyInfo } from '../storage/keyStore';
import { useStoredKey } from './useStoredKey';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Card, DangerButton, Toggle } from './ui';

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
  onChange: (next: boolean) => void | Promise<void>;
  disabledReason?: string;
}) {
  return (
    <div>
      <Toggle
        label={label}
        checked={enabled}
        onChange={(next) => void onChange(next)}
        disabled={Boolean(disabledReason)}
      />
      <p className="mt-1 text-xs text-slate-400">{disabledReason ?? hint}</p>
    </div>
  );
}

const BLOCK_CHECK_NOTICES: Record<Exclude<BlockCheckStatus, 'enabled'>, string> = {
  unsupported:
    'Not available in this browser (Firefox and Safari have no periodic background sync). The wallet catches up when you open it.',
  'no-service-worker': 'Background checks need the installed production app (the service worker is not running here).',
  'not-permitted': 'The browser did not allow periodic background checks. In Chrome this requires installing the app.',
};

export function AppBehaviorPanel() {
  const state = {
    appSettings: useLightClientSelector((s) => s.appSettings),
    demo: useLightClientSelector((s) => s.demo),
    local: useLightClientSelector((s) => s.local),
    session: useLightClientSelector((s) => s.session),
  };
  const actions = useLightClientActions();
  const storedKey = useStoredKey();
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

  async function toggleBlockCheck(next: boolean) {
    if (!next) {
      await disablePeriodicBlockCheck();
      actions.setAppSettings({ backgroundBlockCheck: false });
      return;
    }
    if (!(await ensureNotificationPermission())) {
      setNotice('Notification permission was not granted by the browser.');
      return;
    }
    const status = await enablePeriodicBlockCheck();
    if (status !== 'enabled') {
      setNotice(BLOCK_CHECK_NOTICES[status]);
      return;
    }
    setNotice(undefined);
    actions.setAppSettings({ backgroundBlockCheck: true });
  }

  function removeStoredKey() {
    const result = actions.clearStoredKey();
    if (result.ok) {
      setNotice(undefined);
    } else setNotice('The stored key could not be removed. Browser storage is unavailable or rejected the change.');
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
          label="Payment notifications"
          hint="Notify when an incoming payment is discovered in the mempool and when it confirms. While on, pending payments are also checked when the app is in the background."
          enabled={state.appSettings.notificationsEnabled}
          onChange={toggleNotifications}
          disabledReason={notificationsSupported() ? undefined : 'This browser does not support notifications.'}
        />
        <ToggleRow
          label="Show amounts in notifications"
          hint="Notifications can appear on the lock screen. When disabled they only say a payment arrived."
          enabled={state.appSettings.notificationAmounts}
          onChange={(next) => actions.setAppSettings({ notificationAmounts: next })}
          disabledReason={state.appSettings.notificationsEnabled ? undefined : 'Enable payment notifications first.'}
        />
        <ToggleRow
          label="Check for new blocks while closed"
          hint="Every few hours, as the browser allows, ask the light server whether new blocks exist and post one reminder to open the wallet. Nothing is scanned in the background and no keys are used."
          enabled={state.appSettings.backgroundBlockCheck}
          onChange={toggleBlockCheck}
          disabledReason={
            state.demo.enabled
              ? 'Disabled in demo mode (no real server).'
              : periodicBlockCheckSupported()
                ? undefined
                : BLOCK_CHECK_NOTICES.unsupported
          }
        />
        {notice ? <p className="text-sm text-amber-200">{notice}</p> : null}

        <SessionSummary session={state.session} lastHeight={state.local.lastHeight} />

        <EncryptedKeyStorage storedKey={storedKey} onRemove={removeStoredKey} />
      </div>
    </Card>
  );
}

function SessionSummary({
  session,
  lastHeight,
}: {
  session: LightClientState['session'];
  lastHeight: number | undefined;
}) {
  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4 text-sm text-slate-300">
      <div className="text-xs uppercase tracking-wide text-slate-500">Session</div>
      <p className="mt-2">This session started {new Date(session.startedAt).toLocaleString()}.</p>
      <p className="mt-1">
        {session.previousLastActiveAt
          ? `Previous session was last active ${new Date(session.previousLastActiveAt).toLocaleString()}.`
          : 'No previous session recorded in this browser.'}
      </p>
      <p className="mt-1 text-slate-400">
        Latest scanned block: {lastHeight != null ? `#${lastHeight}` : 'none yet'} · restored automatically on the next
        start.
      </p>
    </div>
  );
}

function EncryptedKeyStorage({ storedKey, onRemove }: { storedKey: StoredKeyInfo | undefined; onRemove: () => void }) {
  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4">
      <div className="text-xs uppercase tracking-wide text-slate-500">Encrypted key storage</div>
      {storedKey ? (
        <div className="mt-2 space-y-3 text-sm text-slate-300">
          <p>
            An encrypted {storedKey.scope === 'full' ? 'scan + spend' : 'scan-only (watch-only)'} key is stored in this
            browser (saved {new Date(storedKey.createdAt).toLocaleString()}). It can be unlocked with its passphrase on
            the start screen.
          </p>
          <DangerButton onClick={onRemove}>Remove stored key</DangerButton>
        </div>
      ) : (
        <p className="mt-2 text-sm text-slate-400">
          No key is stored in this browser. You are offered encrypted storage when generating or importing a key.
        </p>
      )}
    </div>
  );
}
