import { useMemo, useState } from 'react';
import { detectPaymentInput, scriptTypeLabel } from '../payments/paymentRequest';
import { useLightClientActions, useLightClientState } from '../state/LightClientProvider';
import { searchAddressBook } from '../state/lightClientState';
import { Badge, Button, Card, EmptyState, Field, GhostButton, Input, PrimaryButton } from './ui';
import { CopyIcon, TrashIcon } from './icons';

export function AddressBookPage() {
  const state = useLightClientState();
  const actions = useLightClientActions();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string }>();
  const [copiedId, setCopiedId] = useState<string>();

  const detection = useMemo(() => detectPaymentInput(address), [address]);
  const filtered = useMemo(() => searchAddressBook(state.addressBook, search), [state.addressBook, search]);

  function handleAdd() {
    try {
      if (detection.kind !== 'silent-payment' && detection.kind !== 'address') {
        throw new Error(`Enter a valid address (Silent Payment or standard). Detected: ${detection.summary}`);
      }
      actions.addAddressBookEntry({ name, address: address.trim(), detectedType: detection.scriptType });
      setMessage({ tone: 'success', text: `Saved “${name.trim()}”.` });
      setName('');
      setAddress('');
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }

  function copy(id: string, value: string) {
    navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedId(id);
        setTimeout(() => setCopiedId((current) => (current === id ? undefined : current)), 1_500);
      })
      .catch(() => setCopiedId(undefined));
  }

  return (
    <div className="space-y-5">
      <Card title="Address book" subtitle="Save Silent Payment (and standard) addresses under a name. Saved addresses are selectable and searchable from the send flow, and persist in this browser only.">
        <div className="grid gap-3 sm:grid-cols-[1fr_2fr_auto]">
          <Field label="Name">
            <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Alice donations" />
          </Field>
          <Field label="Address">
            <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="sp1..., tsp1..., bc1p..., bc1q..." />
          </Field>
          <div className="flex items-end">
            <PrimaryButton onClick={handleAdd}>Add</PrimaryButton>
          </div>
        </div>
        {address.trim() ? <p className="mt-2 text-xs text-slate-500">Detected: {detection.summary}</p> : null}
        {message ? (
          <p className={`mt-3 text-sm ${message.tone === 'error' ? 'text-rose-200' : 'text-emerald-200'}`}>{message.text}</p>
        ) : null}
      </Card>

      <Card title={`Saved addresses (${state.addressBook.length})`}>
        {state.addressBook.length === 0 ? (
          <EmptyState>No saved addresses yet. Add one above to reuse it when sending.</EmptyState>
        ) : (
          <div className="space-y-3">
            <Field label="Search">
              <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by name or address" />
            </Field>
            {filtered.length === 0 ? (
              <EmptyState>No saved addresses match “{search}”.</EmptyState>
            ) : (
              <ul className="space-y-2">
                {filtered.map((entry) => (
                  <li key={entry.id} className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-100">{entry.name}</span>
                        <Badge tone={entry.detectedType === 'silent-payment' ? 'green' : 'slate'}>{scriptTypeLabel(entry.detectedType)}</Badge>
                      </div>
                      <div className="flex gap-2">
                        <GhostButton className="inline-flex items-center gap-2" onClick={() => copy(entry.id, entry.address)}>
                          <CopyIcon />
                          {copiedId === entry.id ? 'Copied!' : 'Copy'}
                        </GhostButton>
                        <Button
                          className="inline-flex items-center gap-2 border-rose-900 text-rose-200 hover:bg-rose-950"
                          onClick={() => actions.removeAddressBookEntry(entry.id)}
                        >
                          <TrashIcon />
                          Delete
                        </Button>
                      </div>
                    </div>
                    <div className="mt-2 break-all font-mono text-xs text-slate-400">{entry.address}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
