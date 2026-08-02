import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Card, Field, Input, PrimaryButton, Button } from './ui';

export function SyncPanel() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    local: useLightClientSelector((s) => s.local),
    settings: useLightClientSelector((s) => s.settings),
  };
  const actions = useLightClientActions();
  const busy = state.status === 'syncing' || state.status === 'connecting';
  const nextHeight = state.local.lastHeight == null ? state.settings.startHeight : state.local.lastHeight + 1;

  return (
    <Card
      title="Sync"
      subtitle="Syncs binary light blocks in server-selected pages. The local range limit controls how many blocks to process."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Start height">
          <Input
            type="number"
            min={0}
            value={state.settings.startHeight}
            disabled={busy}
            onChange={(event) => actions.setSettings({ startHeight: Number(event.target.value) })}
          />
        </Field>
        <Field label="Local block limit">
          <Input
            type="number"
            min={1}
            value={state.settings.rangeCount}
            disabled={busy}
            onChange={(event) => actions.setSettings({ rangeCount: Math.max(1, Number(event.target.value)) })}
          />
        </Field>
      </div>

      <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        <PrimaryButton
          disabled={busy}
          onClick={() => void actions.syncRange(state.settings.startHeight, state.settings.rangeCount)}
        >
          Sync bounded range
        </PrimaryButton>
        <Button disabled={busy} onClick={() => void actions.syncRange(nextHeight, state.settings.rangeCount)}>
          Sync next range
        </Button>
      </div>
    </Card>
  );
}
