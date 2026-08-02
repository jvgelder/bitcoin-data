import { describe, expect, it } from 'vitest';
import type { WalletSpendableUtxo, WalletTransaction } from '@silent-payments/wallet/accounting';
import { hasRetainedIntent } from './planSession';

const signed = { txid: 'signed', rawTxHex: '00' };
const coin: WalletSpendableUtxo = {
  id: 'coin:0',
  txid: 'coin',
  vout: 0,
  valueSat: 10000,
  scriptPubKey: '5120',
  confirmed: true,
  labelId: 0,
  creationBlockHash: 'block',
};
const transaction: WalletTransaction = {
  id: signed.txid,
  ...signed,
  direction: 'sent',
  amountSat: 9000,
  dateTime: '2026-01-01T00:00:00Z',
  labelId: 0,
};
const plan = { selectedUtxos: [coin] };
const reserved = { ...coin, reservedByTxid: signed.txid };
const state = { transactions: [transaction], spendableUtxos: [reserved] };

describe('durable signed plan retry', () => {
  it('retains the exact committed intent and rejects changed reservations, anchors, or bytes', () => {
    expect(hasRetainedIntent(state, plan, signed)).toBe(true);
    expect(hasRetainedIntent({ ...state, spendableUtxos: [coin] }, plan, signed)).toBe(false);
    expect(
      hasRetainedIntent({ ...state, spendableUtxos: [{ ...reserved, creationBlockHash: 'different' }] }, plan, signed),
    ).toBe(false);
    expect(hasRetainedIntent(state, plan, { ...signed, rawTxHex: '01' })).toBe(false);
  });

  it('retains a replacement only when the committed transaction replaces the intended original', () => {
    const replacement = {
      ...plan,
      replacement: {
        originalTxid: 'original',
        originalRawTxHex: '01',
        changeOutputIndex: 0,
        incrementalRelayFeeSatVb: 1,
      },
    };
    expect(hasRetainedIntent(state, replacement, signed)).toBe(false);
    expect(
      hasRetainedIntent(
        { ...state, transactions: [{ ...transaction, replacesTxid: 'original' }] },
        replacement,
        signed,
      ),
    ).toBe(true);
  });
});
