import { describe, expect, it } from 'vitest';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import type { UnconfirmedSnapshot } from 'sp-light-client-core/scanning';
import { initialLightClientState } from './lightClientState';
import type { LightClientState } from './types';
import { newPayments, RECENT_CONFIRMATION_BLOCKS } from './paymentEvents';
import { confirmedPaymentText, pendingPaymentText } from './notifications';

const TIP = 1_000;
const AMOUNT = 21_000;
const txid = (n: number) => n.toString(16).padStart(64, '0');
const received = (n: number, blockHeight?: number): WalletTransaction => ({
  id: `scanner:${txid(n)}`,
  txid: txid(n),
  direction: 'received',
  amountSat: AMOUNT,
  dateTime: '2026-11-02T00:00:00.000Z',
  labelId: 0,
  blockHeight,
});
const mempool = (...ids: number[]): UnconfirmedSnapshot => ({
  observedAt: Date.now() / 1000,
  expiresAt: Date.now() / 1000 + 90,
  rpcTipHash: 'bb'.repeat(32),
  matches: ids.map((n, i) => ({
    id: `mempool:${n}:${i}`,
    groupId: `mempool:${n}`,
    scriptPubKey: '5120' + '00'.repeat(32),
    valueSat: AMOUNT,
    confirmed: false,
  })),
});
const wallet = (transactions: WalletTransaction[], unconfirmedMempool?: UnconfirmedSnapshot): LightClientState => ({
  ...initialLightClientState,
  tip: { height: TIP, block_hash: 'bb'.repeat(32) },
  transactions,
  unconfirmedMempool,
});

describe('payment events', () => {
  it('reports nothing on the first observation (start or restore)', () => {
    const first = newPayments(wallet([received(1, TIP)], mempool(2)), null, null);
    expect(first.pending).toEqual([]);
    expect(first.confirmed).toEqual([]);
  });

  it('reports a mempool payment once as pending, then once as confirmed', () => {
    const start = newPayments(wallet([]), null, null);
    const pending = newPayments(wallet([], mempool(1)), start.seenTransactions, start.seenPending);
    expect(pending.pending).toEqual([{ id: `mempool:1`, amountSat: AMOUNT }]);
    const again = newPayments(wallet([], mempool(1)), pending.seenTransactions, pending.seenPending);
    expect(again.pending).toEqual([]);
    const confirmed = newPayments(wallet([received(1, TIP)]), again.seenTransactions, again.seenPending);
    expect(confirmed.confirmed).toEqual([{ id: txid(1), amountSat: AMOUNT }]);
    expect(confirmed.pending).toEqual([]);
  });

  it('sums advisory groups without pretending to know transaction IDs', () => {
    const start = newPayments(wallet([]), null, null);
    const twoOutputs = mempool(1, 1);
    expect(newPayments(wallet([], twoOutputs), start.seenTransactions, start.seenPending).pending).toEqual([
      { id: `mempool:1`, amountSat: 2 * AMOUNT },
    ]);
    expect(newPayments(wallet([received(1)], twoOutputs), start.seenTransactions, start.seenPending).pending).toEqual([
      { id: txid(1), amountSat: AMOUNT },
      { id: `mempool:1`, amountSat: 2 * AMOUNT },
    ]);
  });

  it('does not report old history found by a rescan', () => {
    const start = newPayments(wallet([]), null, null);
    const old = newPayments(
      wallet([received(1, TIP - RECENT_CONFIRMATION_BLOCKS)]),
      start.seenTransactions,
      start.seenPending,
    );
    expect(old.confirmed).toEqual([]);
    expect(old.pending).toEqual([]);
    const recent = newPayments(
      wallet([received(2, TIP - RECENT_CONFIRMATION_BLOCKS + 1)]),
      start.seenTransactions,
      start.seenPending,
    );
    expect(recent.confirmed).toHaveLength(1);
  });

  it('ignores sends and demo transactions', () => {
    const start = newPayments(wallet([]), null, null);
    const sent: WalletTransaction = { ...received(1, TIP), direction: 'sent' };
    const demo: WalletTransaction = { ...received(2, TIP), demo: true };
    expect(newPayments(wallet([sent, demo]), start.seenTransactions, start.seenPending).confirmed).toEqual([]);
  });
});

describe('notification text', () => {
  const events = [
    { id: txid(1), amountSat: 210_000 },
    { id: txid(2), amountSat: 10_000 },
  ];
  it('is generic unless amounts are enabled', () => {
    expect(pendingPaymentText(events.slice(0, 1), false)).toEqual({
      title: 'Possible incoming payment',
      body: 'Open the wallet for details.',
    });
    expect(confirmedPaymentText(events, false)).toEqual({
      title: '2 payments received',
      body: 'Open the wallet for details.',
    });
    expect(confirmedPaymentText(events, true).body).toBe('0.00220000 BTC confirmed.');
    expect(pendingPaymentText(events, true).body).toBe('0.00220000 BTC, unverified and not yet confirmed.');
  });
});
