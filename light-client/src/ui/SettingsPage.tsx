import { HeaderVerificationSettings } from './HeaderVerificationSettings';
import { walletAnchor } from '../settings/trustedAnchor';
import { useDemoMode } from './useDemoMode';
import { useState } from 'react';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { defaultRescanHeight } from '../settings/rescanDefaults';
import { FiatSettings } from './FiatSettings';
import { AppBehaviorPanel } from './AppBehaviorPanel';
import { BlockTable } from './BlockTable';
import { EventLog } from './EventLog';
import { ProfilePanel } from './ProfilePanel';
import { ServerPanel } from './ServerPanel';
import { StatsCards } from './StatsCards';
import { SyncPanel } from './SyncPanel';
import { Button, Card, DangerButton, Field, Input, PrimaryButton, Toggle } from './ui';

export function SettingsPage() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    demo: useLightClientSelector((s) => s.demo),
    appSettings: useLightClientSelector((s) => s.appSettings),
    network: useLightClientSelector((s) => s.network),
    trustedAnchor: useLightClientSelector((s) => s.trustedAnchor),
    headerVerification: useLightClientSelector((s) => s.headerVerification),
    settings: useLightClientSelector((s) => s.settings),
  };
  const actions = useLightClientActions();
  const busy = state.status === 'syncing' || state.status === 'connecting';
  const { demoBusy, demoMessage, enableDemoMode } = useDemoMode();

  return (
    <div className="space-y-5">
      <AppBehaviorPanel />
      <ServerPanel />
      <Card
        title="Demo mode"
        subtitle="Loads realistic example transactions plus fake spendable UTXOs so the wallet, transaction detail, PSBT, and RBF screens can be tested without scanner state."
      >
        <Toggle
          label="Demo mode"
          checked={state.demo.enabled}
          disabled={demoBusy || busy}
          onChange={(enabled) => {
            if (enabled) void enableDemoMode();
            else actions.setDemoMode(false);
          }}
        />
        {state.demo.enabled && (
          <Button className="mt-3" disabled={demoBusy || busy} onClick={() => void enableDemoMode()}>
            Reload demo data
          </Button>
        )}
        {demoMessage ? (
          <p className="mt-3 rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-sm text-slate-300">
            {demoMessage}
          </p>
        ) : null}
      </Card>
      <HeaderVerificationSettings />
      {state.appSettings.fullHeaderVerification && (
        <Card
          title="Trusted header checkpoint"
          subtitle="Historical consensus before this point is trusted; later headers are checked locally."
        >
          <p className="text-sm text-slate-300">Initial height {walletAnchor(state).height.toLocaleString()}</p>
          <p className="mt-1 break-all font-mono text-xs text-slate-400">{walletAnchor(state).hash}</p>
          {state.headerVerification && (
            <p className="mt-2 text-sm text-slate-300">
              Rolling checkpoint: {state.headerVerification.base.height.toLocaleString()} · retained headers:{' '}
              {state.headerVerification.tail.length}/10
            </p>
          )}
        </Card>
      )}
      <StatsCards />
      <Card title="Wallet settings" subtitle="Rescan and reset settings.">
        <RescanSettings key={`${state.network}:${state.settings.rescanHeight}`} />
        <div className="mt-4 flex flex-col gap-3 sm:flex-row">
          <DangerButton
            disabled={busy}
            onClick={() => {
              void actions.resetLocalSync();
            }}
          >
            Reset local sync only
          </DangerButton>
          <DangerButton disabled={busy} onClick={() => actions.clearWalletKey()}>
            Clear wallet
          </DangerButton>
        </div>
      </Card>
      <FiatSettings />
      <ProfilePanel />
      <SyncPanel />
      <BlockTable />
      <EventLog />
    </div>
  );
}

function RescanSettings() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    archiveIdentity: useLightClientSelector((s) => s.archiveIdentity),
    appSettings: useLightClientSelector((s) => s.appSettings),
    network: useLightClientSelector((s) => s.network),
    trustedAnchor: useLightClientSelector((s) => s.trustedAnchor),
    settings: useLightClientSelector((s) => s.settings),
  };
  const actions = useLightClientActions();
  const busy = state.status === 'syncing' || state.status === 'connecting';
  const minimum = Math.max(
    state.archiveIdentity?.startHeight ?? 0,
    state.appSettings.fullHeaderVerification ? walletAnchor(state).height : 0,
  );
  const defaultHeight = Math.max(defaultRescanHeight(state.network), minimum);
  const [height, setHeight] = useState(String(state.settings.rescanHeight));
  const parsed = Number(height);
  const valid = height.trim() !== '' && Number.isSafeInteger(parsed) && parsed >= minimum;
  return (
    <div className="space-y-2">
      <Field
        label="Rescan from height"
        hint={`Default: ${defaultHeight.toLocaleString()} (Taproot activation or the available archive start). Earlier heights can be entered manually when available.`}
      >
        <Input
          type="number"
          min={minimum}
          value={height}
          disabled={busy}
          onChange={(event) => setHeight(event.target.value)}
        />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={() => setHeight(String(defaultHeight))}>
          Use default height
        </Button>
        <PrimaryButton type="button" disabled={busy || !valid} onClick={() => actions.rescanFromHeight(parsed)}>
          Prepare rescan
        </PrimaryButton>
      </div>
    </div>
  );
}
