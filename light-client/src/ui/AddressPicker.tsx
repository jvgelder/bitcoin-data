import { useMemo, useState } from 'react';
import { scriptTypeLabel } from '../wallet/payments/paymentRequest';
import { findAddressBookEntry, searchAddressBook } from '../wallet/addressBookState';
import type { AddressBookEntry } from '../wallet/types';
import { Input } from './ui';

/**
 * A free-text address input with a searchable dropdown over the address
 * book. Typing filters saved entries by name or address; picking one fills
 * the input. Arbitrary addresses can still be typed or pasted directly.
 */
export function AddressPicker({
  value,
  onChange,
  addressBook,
  placeholder,
}: {
  value: string;
  onChange: (next: string) => void;
  addressBook: AddressBookEntry[];
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const matches = useMemo(() => searchAddressBook(addressBook, value).slice(0, 8), [addressBook, value]);
  const selected = useMemo(() => findAddressBookEntry(addressBook, value), [addressBook, value]);

  return (
    <div className="relative">
      <Input
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        placeholder={placeholder ?? 'Search saved addresses or enter one: sp1..., bc1p..., bc1q...'}
        autoComplete="off"
        spellCheck={false}
      />
      {selected ? <p className="mt-1 text-xs text-emerald-300">Saved as “{selected.name}”</p> : null}
      {open && matches.length > 0 && !selected ? (
        <ul className="absolute z-20 mt-1 max-h-64 w-full overflow-auto rounded-2xl border border-slate-700 bg-slate-950 shadow-2xl shadow-black/40">
          {matches.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className="block w-full px-3 py-2 text-left hover:bg-slate-800"
                // onMouseDown fires before the input's blur closes the list.
                onMouseDown={(event) => {
                  event.preventDefault();
                  onChange(entry.address);
                  setOpen(false);
                }}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium text-slate-100">{entry.name}</span>
                  <span className="text-xs text-slate-500">{scriptTypeLabel(entry.detectedType)}</span>
                </span>
                <span className="mt-0.5 block truncate font-mono text-xs text-slate-400">{entry.address}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
