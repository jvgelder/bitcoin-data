import { recoveryProfile } from '../sync/recoveryPlan';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Card, Field, Input, Toggle } from './ui';

export function ProfilePanel() {
  const state = {
    status: useLightClientSelector((s) => s.status),
    recovery: useLightClientSelector((s) => s.recovery),
    profile: useLightClientSelector((s) => s.profile),
  };
  const { status } = state;
  const profile = recoveryProfile(state);
  const actions = useLightClientActions();
  const busy = status === 'syncing' || status === 'connecting';

  return (
    <Card
      title="Request profile"
      subtitle="These are public bandwidth/filter parameters, not wallet labels or addresses."
    >
      {state.recovery ? (
        <p className="mb-4 text-sm text-slate-400">
          Recovery mode controls creation filters. Change the mode in Backup → Recovery; the selected scan mode still
          applies.
        </p>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Toggle
          disabled={busy}
          label="Return full output keys"
          checked={profile.fullOutputKeys}
          onChange={(fullOutputKeys) => actions.setProfile({ fullOutputKeys })}
        />
        <Toggle
          disabled={busy}
          label="Cut-through"
          checked={profile.cutthrough}
          onChange={(cutthrough) => actions.setProfile({ cutthrough })}
        />
        {profile.cutthrough && (
          <>
            <Field label="Cut-through start">
              <Input
                type="number"
                min={0}
                value={profile.cutthroughStart ?? ''}
                disabled={busy}
                placeholder="range start"
                onChange={(event) =>
                  actions.setProfile({
                    cutthroughStart: event.target.value ? Number(event.target.value) : undefined,
                  })
                }
              />
            </Field>
          </>
        )}
      </div>
    </Card>
  );
}
