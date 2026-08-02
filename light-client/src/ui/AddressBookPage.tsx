import { useMemo, useState } from 'react';
import { scriptTypeLabel } from '../wallet/payments/paymentRequest';
import { useLightClientActions, useLightClientSelector } from './LightClientProvider';
import type { AddressBookEntry } from '../wallet/types';
import { searchAddressBook } from '../wallet/addressBookState';
import { Badge, Button, Card, EmptyState, Field, GhostButton, Input } from './ui';
import { CopyIcon, TrashIcon } from './icons';
import { AddAddressForm } from './AddAddressForm';

export function AddressBookPage() {
  const state = {
    addressBook: useLightClientSelector((s) => s.addressBook),
  };
  const actions = useLightClientActions();
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string>();

  const filtered = useMemo(() => searchAddressBook(state.addressBook, search), [state.addressBook, search]);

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
      <Card
        title="Address book"
        subtitle="Save Silent Payment (and standard) addresses under a name. Saved addresses are selectable and searchable from the send flow, and persist in this browser only."
      >
        <AddAddressForm />
      </Card>

      <Card title={`Saved addresses (${state.addressBook.length})`}>
        {state.addressBook.length === 0 ? (
          <EmptyState>No saved addresses yet. Add one above to reuse it when sending.</EmptyState>
        ) : (
          <div className="space-y-3">
            <Field label="Search">
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by name or address"
              />
            </Field>
            {filtered.length === 0 ? (
              <EmptyState>No saved addresses match “{search}”.</EmptyState>
            ) : (
              <ul className="space-y-2">
                {filtered.map((entry) => (
                  <SavedAddressRow
                    key={entry.id}
                    entry={entry}
                    copied={copiedId === entry.id}
                    onCopy={() => copy(entry.id, entry.address)}
                    onDelete={() => actions.removeAddressBookEntry(entry.id)}
                  />
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}

function SavedAddressRow({
  entry,
  copied,
  onCopy,
  onDelete,
}: {
  entry: AddressBookEntry;
  copied: boolean;
  onCopy: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="rounded-2xl border border-slate-800 bg-slate-950/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-slate-100">{entry.name}</span>
          <Badge tone={entry.detectedType === 'silent-payment' ? 'green' : 'slate'}>
            {scriptTypeLabel(entry.detectedType)}
          </Badge>
        </div>
        <div className="flex gap-2">
          <GhostButton className="inline-flex items-center gap-2" onClick={onCopy}>
            <CopyIcon />
            {copied ? 'Copied!' : 'Copy'}
          </GhostButton>
          <Button
            className="inline-flex items-center gap-2 border-rose-900 text-rose-200 hover:bg-rose-950"
            onClick={onDelete}
          >
            <TrashIcon />
            Delete
          </Button>
        </div>
      </div>
      <div className="mt-2 break-all font-mono text-xs text-slate-400">{entry.address}</div>
    </li>
  );
}
