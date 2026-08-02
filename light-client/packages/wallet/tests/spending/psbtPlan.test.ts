import { describe, expect, it } from 'vitest';
import { createUnsignedPsbtPlan, type PaymentRecipient } from '@silent-payments/wallet/spending';
import type { WalletSpendableUtxo } from '@silent-payments/wallet/accounting';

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

function payment(address: string, amountSat?: number): PaymentRecipient {
  return { address, amountSat };
}

describe('multi-recipient PSBT plans', () => {
  const utxos = [utxo('a', 40_000), utxo('b', 60_000), utxo('c', 80_000)];

  it('creates one output per recipient plus change', () => {
    const plan = createUnsignedPsbtPlan({
      payments: [payment(P2WPKH_ADDRESS, 25_000), payment(P2PKH_ADDRESS, 30_000)],
      utxos,
      changeAddress: P2WPKH_ADDRESS,
      feeRateSatVb: 2,
      networkName: 'mainnet',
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
        networkName: 'mainnet',
      }),
    ).toThrow(/Recipient 2/);
  });

  it('rejects an empty recipient list and silent payment recipients', () => {
    expect(() => createUnsignedPsbtPlan({ payments: [], utxos, feeRateSatVb: 2, networkName: 'mainnet' })).toThrow(
      /at least one recipient/i,
    );
    expect(() =>
      createUnsignedPsbtPlan({
        payments: [payment(P2WPKH_ADDRESS, 25_000), payment(SP_ADDRESS, 10_000)],
        utxos,
        changeAddress: P2WPKH_ADDRESS,
        feeRateSatVb: 2,
        networkName: 'mainnet',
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
        networkName: 'mainnet',
      }),
    ).toThrow(/Insufficient/);
  });
});
