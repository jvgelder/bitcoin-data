import { useState } from 'react';
import { DEFAULT_HEADER_CHECK_INTERVAL, validHeaderCheckInterval } from '../settings/headerSettings';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Button, Card, Field, Input, Toggle } from './ui';

export function HeaderVerificationSettings() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    appSettings: useLightClientSelector((s) => s.appSettings),
  };
  const actions = useLightClientActions();
  const busy = state.status === 'syncing' || state.status === 'connecting';
  const full = state.appSettings.fullHeaderVerification === true;
  const saved = state.appSettings.headerCheckInterval ?? DEFAULT_HEADER_CHECK_INTERVAL;
  const [interval, setInterval] = useState(String(saved));
  const parsed = Number(interval);
  const valid = interval.trim() !== '' && validHeaderCheckInterval(parsed);
  return (
    <Card title="Header verification" subtitle="Choose how often to independently verify Bitcoin proof of work.">
      <div className="space-y-3">
        <Toggle
          label="Full header-chain verification"
          checked={full}
          disabled={busy}
          onChange={(enabled) => actions.setAppSettings({ fullHeaderVerification: enabled })}
        />
        <p className="text-xs text-slate-400">
          Full verification checks contextual difficulty and linkage from a trusted checkpoint. It can require many
          requests; enabling it for a scanned wallet requires replay before its funds become available again.
        </p>
        {!full && (
          <>
            <Field
              label="Check a header every X scanned blocks"
              hint="Default: 100,000. Boundary hash checks and matched-block proof checks are always performed."
            >
              <Input
                type="number"
                min={1}
                max={7_999_999}
                step={1}
                value={interval}
                disabled={busy}
                onChange={(event) => setInterval(event.target.value)}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={busy || !valid || parsed === saved}
                onClick={() => actions.setAppSettings({ headerCheckInterval: parsed })}
              >
                Save interval
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setInterval(String(DEFAULT_HEADER_CHECK_INTERVAL));
                  actions.setAppSettings({ headerCheckInterval: DEFAULT_HEADER_CHECK_INTERVAL });
                }}
              >
                Use default
              </Button>
            </div>
            <p className="text-xs text-slate-400">
              Current interval: {saved.toLocaleString()} blocks. Sampled verification does not establish contextual
              difficulty or cumulative work.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
