import { describe, expect, it } from 'vitest';
import { createUnsignedPsbtPlan } from './psbt';
import {
  addAddressBookEntry,
  initialLightClientState,
  removeAddressBookEntry,
  searchAddressBook,
} from '../state/lightClientState';
import type { PendingPaymentRequest, WalletSpendableUtxo } from '../state/types';

// Valid mainnet addresses (BIP-173 test vector + arbitrary P2TR/P2PKH forms).
const P2WPKH_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const P2PKH_ADDRESS = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2';
const SP_ADDRESS =
  'sp1qqgste7k9hx0qftg6qmwlkqtwuy6cycyavzmzj85c6qdfhjdpdjtdgqjuexzk6murw56suy3e0rd2cgqvycxttddwsvgxe2usfpxumr70xc9pkqwv';

function utxo(id: string, valueSat: number): WalletSpendableUtxo {
  return {
    id,
    txid: id.repeat(64).slice(0, 64),
    vout: 0,
    valueSat,
    scriptPubKey: '0014751e76e8199196d454941c45d1b3a323f1433bd6',
    labelId: 2,
    confirmed: true,
  };
}

function payment(address: string, amountSat?: number): PendingPaymentRequest {
  return { address, amountSat, source: 'manual-address', original: address };
}

describe('multi-recipient PSBT plans', () => {
  const utxos = [utxo('a', 40_000), utxo('b', 60_000), utxo('c', 80_000)];

  it('creates one output per recipient plus change', () => {
    const plan = createUnsignedPsbtPlan({
      payments: [payment(P2WPKH_ADDRESS, 25_000), payment(P2PKH_ADDRESS, 30_000)],
      utxos,
      changeAddress: P2WPKH_ADDRESS,
      feeRateSatVb: 2,
      networkName: 'bitcoin',
    });
    expect(plan.expectedOutputs.length).toBe(3);
    expect(plan.expectedOutputs[0].amountSat).toBe(25_000);
    expect(plan.expectedOutputs[1].amountSat).toBe(30_000);
    const inputTotal = plan.selectedUtxos.reduce((total, entry) => total + entry.valueSat, 0);
    expect(inputTotal).toBe(25_000 + 30_000 + plan.feeSat + plan.changeSat);
  });

  it('requires an amount on every recipient', () => {
    expect(() =>
      createUnsignedPsbtPlan({
        payments: [payment(P2WPKH_ADDRESS, 25_000), payment(P2PKH_ADDRESS)],
        utxos,
        changeAddress: P2WPKH_ADDRESS,
        feeRateSatVb: 2,
        networkName: 'bitcoin',
      }),
    ).toThrow(/Recipient 2/);
  });

  it('rejects an empty recipient list and silent payment recipients', () => {
    expect(() =>
      createUnsignedPsbtPlan({ payments: [], utxos, feeRateSatVb: 2, networkName: 'bitcoin' }),
    ).toThrow(/at least one recipient/i);
    expect(() =>
      createUnsignedPsbtPlan({
        payments: [payment(P2WPKH_ADDRESS, 25_000), payment(SP_ADDRESS, 10_000)],
        utxos,
        changeAddress: P2WPKH_ADDRESS,
        feeRateSatVb: 2,
        networkName: 'bitcoin',
      }),
    ).toThrow(/BIP375/);
  });

  it('fails cleanly when the recipients exceed the spendable balance', () => {
    expect(() =>
      createUnsignedPsbtPlan({
        payments: [payment(P2WPKH_ADDRESS, 120_000), payment(P2PKH_ADDRESS, 100_000)],
        utxos,
        changeAddress: P2WPKH_ADDRESS,
        feeRateSatVb: 2,
        networkName: 'bitcoin',
      }),
    ).toThrow(/Insufficient/);
  });
});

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
