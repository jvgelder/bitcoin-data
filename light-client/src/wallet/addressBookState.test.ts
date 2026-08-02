import { describe, expect, it } from 'vitest';
import {
  addAddressBookEntry,
  findAddressBookEntry,
  removeAddressBookEntry,
  searchAddressBook,
} from './addressBookState';
import { initialLightClientState } from './lightClientState';
import { importWalletKeyMaterial } from './keys/walletKeys';
import { silentPaymentAddressForLabel } from 'sp-light-client-core/crypto';

it('does not offer or add the same Silent Payment address with different casing', () => {
  const key = importWalletKeyMaterial({
    privateScanKey: '01'.padStart(64, '0'),
    privateSpendKey: '02'.padStart(64, '0'),
  });
  const address = silentPaymentAddressForLabel(key, 2, 'mainnet');
  const entry = {
    id: 'existing',
    name: 'Alice',
    address,
    detectedType: 'silent-payment' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  expect(findAddressBookEntry([entry], address.toUpperCase())).toBe(entry);
  expect(findAddressBookEntry([entry], silentPaymentAddressForLabel(key, 3, 'mainnet'))).toBeUndefined();
  expect(() =>
    addAddressBookEntry(
      { ...initialLightClientState, addressBook: [entry] },
      { name: 'Different', address: address.toUpperCase(), detectedType: 'silent-payment' },
    ),
  ).toThrow('already in the address book');
});

const P2WPKH_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const SP_ADDRESS =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv';

describe('address book state', () => {
  it('adds, sorts, searches, and removes entries', () => {
    let state = initialLightClientState;
    state = addAddressBookEntry(state, { name: 'Zed', address: P2WPKH_ADDRESS, detectedType: 'p2wpkh' });
    state = addAddressBookEntry(state, { name: 'Alice', address: SP_ADDRESS, detectedType: 'silent-payment' });
    expect(state.addressBook.map((entry) => entry.name)).toEqual(['Alice', 'Zed']);

    expect(searchAddressBook(state.addressBook, 'ali').map((entry) => entry.name)).toEqual(['Alice']);
    expect(searchAddressBook(state.addressBook, 'BC1QW').map((entry) => entry.name)).toEqual(['Zed']);
    expect(searchAddressBook(state.addressBook, '')).toHaveLength(2);

    state = removeAddressBookEntry(state, state.addressBook[0].id);
    expect(state.addressBook.map((entry) => entry.name)).toEqual(['Zed']);
  });

  it('rejects duplicate addresses, duplicate names, and blank fields', () => {
    let state = initialLightClientState;
    state = addAddressBookEntry(state, { name: 'Alice', address: SP_ADDRESS });
    expect(() => addAddressBookEntry(state, { name: 'Other', address: SP_ADDRESS })).toThrow(/already/);
    expect(() => addAddressBookEntry(state, { name: 'alice', address: P2WPKH_ADDRESS })).toThrow(/name/);
    expect(() => addAddressBookEntry(state, { name: '  ', address: P2WPKH_ADDRESS })).toThrow(/name/i);
    expect(() => addAddressBookEntry(state, { name: 'Bob', address: '  ' })).toThrow(/address/i);
  });
});
