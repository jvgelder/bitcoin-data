import { useState } from 'react';
import { errorMessage } from '@bitcoindata/common';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { parseCoreAnchor, walletAnchor } from '../settings/trustedAnchor';
import { Button, Card, Field, Textarea } from './ui';

export function TrustedAnchorCard() {
  const state = {
    network: useLightClientSelector((s) => s.network),
    trustedAnchor: useLightClientSelector((s) => s.trustedAnchor),
  };
  const actions = useLightClientActions();
  const [json, setJson] = useState('');
  const [error, setError] = useState<string>();
  const anchor = walletAnchor(state);
  return (
    <Card
      title="Trusted header checkpoint"
      subtitle="Choose before creating the wallet. Earlier consensus is trusted; a later checkpoint reduces header downloads."
    >
      <p className="text-sm">
        Selected height: {anchor.height.toLocaleString()} ({state.network})
      </p>
      <p className="break-all font-mono text-xs">{anchor.hash}</p>
      <Field
        label="Optional checkpoint from your Bitcoin Core node"
        hint="Paste verbose getblockheader output for a difficulty retarget boundary at or before the archive origin and wallet birthday. Only use data you trust."
      >
        <Textarea value={json} onChange={(event) => setJson(event.target.value)} />
      </Field>
      <div className="flex gap-2">
        <Button
          type="button"
          onClick={() => {
            try {
              actions.setTrustedAnchor(parseCoreAnchor(state.network, json));
              setError(undefined);
            } catch (cause) {
              setError(errorMessage(cause));
            }
          }}
        >
          Trust this checkpoint
        </Button>
        <Button
          type="button"
          onClick={() => {
            actions.setTrustedAnchor(undefined);
            setError(undefined);
          }}
        >
          Use network default
        </Button>
      </div>
      {error && <p className="text-sm text-rose-200">{error}</p>}
    </Card>
  );
}
