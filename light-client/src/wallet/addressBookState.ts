import { randomId } from '../utils/environment';
import { addressBookRecord } from '../storage/addressBookStorage';
import type { AddressBookEntry, LightClientState } from './types';
import { addEvent } from './eventState';

/** Silent Payment Bech32m addresses are case-insensitive; legacy addresses are not. */
export function findAddressBookEntry(entries: AddressBookEntry[], address: string): AddressBookEntry | undefined {
  const clean = address.trim();
  return entries.find(
    (entry) =>
      entry.address === clean || (/^(?:sp|tsp)1/i.test(clean) && entry.address.toLowerCase() === clean.toLowerCase()),
  );
}

/** Invalid or unavailable address books use a fresh empty list. */
export function loadAddressBook(): AddressBookEntry[] {
  return addressBookRecord.read().value;
}

function persistAddressBook(state: LightClientState, addressBook: AddressBookEntry[]): LightClientState {
  const saved = addressBookRecord.write(addressBook);
  if (!saved.ok && saved.reason === 'invalid') throw new Error('Address book data is invalid or exceeds its limits.');
  const next = { ...state, addressBook };
  return saved.ok
    ? next
    : {
        ...next,
        events: addEvent(
          next.events,
          'warning',
          'Address book changes are only in memory; browser storage did not save them.',
        ),
      };
}

export function addAddressBookEntry(
  state: LightClientState,
  entry: Pick<AddressBookEntry, 'name' | 'address' | 'detectedType'>,
): LightClientState {
  const name = entry.name.trim();
  const address = entry.address.trim();
  if (!name) throw new Error('Give the address a name.');
  if (!address) throw new Error('Enter an address.');
  if (findAddressBookEntry(state.addressBook, address)) {
    throw new Error('This address is already in the address book.');
  }
  if (state.addressBook.some((existing) => existing.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('An address with this name already exists.');
  }
  const addressBook = [
    ...state.addressBook,
    {
      id: randomId('ab'),
      name,
      address,
      detectedType: entry.detectedType,
      createdAt: new Date().toISOString(),
    },
  ].sort((left, right) => left.name.localeCompare(right.name));
  return persistAddressBook(state, addressBook);
}

export function removeAddressBookEntry(state: LightClientState, id: string): LightClientState {
  const addressBook = state.addressBook.filter((entry) => entry.id !== id);
  return persistAddressBook(state, addressBook);
}

/** Case-insensitive name/address search used by the address book and send picker. */
export function searchAddressBook(entries: AddressBookEntry[], query: string): AddressBookEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter(
    (entry) => entry.name.toLowerCase().includes(needle) || entry.address.toLowerCase().includes(needle),
  );
}
