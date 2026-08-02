import { useState } from 'react';
import { errorMessage } from '@bitcoindata/common';
import { detectScriptType, scriptTypeLabel } from '../wallet/payments/paymentRequest';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import { Button, Field, Input, PrimaryButton } from './ui';

export function AddAddressForm({ initialAddress = '', onCancel }: { initialAddress?: string; onCancel?: () => void }) {
  const network = useLightClientSelector((s) => s.network);
  const actions = useLightClientActions();
  const [name, setName] = useState('');
  const [address, setAddress] = useState(initialAddress);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string }>();
  const detectedType = detectScriptType(address, network);

  function handleAdd() {
    try {
      if (detectedType === 'unknown') throw new Error('Enter a valid address for the active Bitcoin network.');
      actions.addAddressBookEntry({ name, address: address.trim(), detectedType });
      setMessage({ tone: 'success', text: `Saved “${name.trim()}”.` });
      setName('');
      setAddress(initialAddress);
    } catch (error) {
      setMessage({ tone: 'error', text: errorMessage(error) });
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        handleAdd();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr_auto]">
        <Field label="Name">
          <Input
            required
            maxLength={200}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Alice donations"
          />
        </Field>
        <Field label="Address">
          <Input
            required
            maxLength={256}
            value={address}
            readOnly={Boolean(initialAddress)}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="sp1..., tsp1..., bc1p..., bc1q..."
          />
        </Field>
        <div className="flex items-end gap-2">
          {onCancel && (
            <Button type="button" onClick={onCancel}>
              Skip
            </Button>
          )}
          <PrimaryButton type="submit" disabled={!name.trim() || detectedType === 'unknown'}>
            Add
          </PrimaryButton>
        </div>
      </div>
      {address.trim() && <p className="mt-2 text-xs text-slate-400">Detected: {scriptTypeLabel(detectedType)}</p>}
      {message && (
        <p role="status" className={`mt-3 text-sm ${message.tone === 'error' ? 'text-rose-200' : 'text-emerald-200'}`}>
          {message.text}
        </p>
      )}
    </form>
  );
}
