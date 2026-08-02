import { verifyFullBlock } from 'sp-light-client-core/scanning';
import { ProcessingBudget } from 'sp-light-client/resources';
import { expect, it } from 'vitest';
import { initialLightClientState } from '../wallet/lightClientState';
import { rescanFromHeight, resetLocalSync } from './syncState';
import {
  pendingWalletReview,
  PENDING_REVIEW_AFTER_SECONDS,
  trackPendingWallet,
  applyPendingWalletBlock,
  needsPendingBody,
  pendingSyncProfile,
} from './pendingWallet';
import { createLifecycleState, pruneFinalizedLifecycle } from './mempoolLifecycle';
import { collectReservations, rewindWalletAccounting } from '@silent-payments/wallet/accounting';
import { bytesToHex } from '@bitcoindata/common';
import {
  verifiedBlockFetcher,
  payment,
  spend,
  coinbase,
  makeBlock,
  lightFor,
} from '../../packages/sp-light-client-core/tests/support/block';
import type { LightClientState } from '../wallet/types';

const start = Date.parse('2026-01-01T00:00:00Z') / 1000;
function intent(): LightClientState {
  const tx = spend(payment());
  return {
    ...initialLightClientState,
    network: 'regtest',
    transactions: [
      {
        id: 'intent',
        txid: tx.getId(),
        direction: 'sent',
        amountSat: 1000,
        labelId: 0,
        dateTime: new Date(start * 1000).toISOString(),
        rawTxHex: bytesToHex(tx.toBuffer()),
      },
    ],
    spendableUtxos: [
      {
        id: 'reserved',
        txid: payment().getId(),
        vout: 0,
        valueSat: 1000,
        scriptPubKey: '5120' + '11'.repeat(32),
        confirmed: true,
        labelId: 0,
        reservedByTxid: tx.getId(),
      },
    ],
  };
}
it('expires review at the exact boundary without dropping intent, reservations or confirmation monitoring', () => {
  const state = trackPendingWallet(intent()),
    deadline = start + PENDING_REVIEW_AFTER_SECONDS;
  expect(pendingWalletReview(state, deadline - 1)[0].status).toBe('unknown');
  expect(pendingWalletReview(state, deadline)[0].status).toBe('expired');
  expect(needsPendingBody(state)).toBe(true);
  expect(pendingSyncProfile(state, { ...state.profile, cutthrough: true }).cutthrough).toBe(false);
  expect(state.transactions[0].rawTxHex).toBeTruthy();
  expect(state.spendableUtxos[0].reservedByTxid).toBe(state.transactions[0].txid);
  expect(() => pendingWalletReview(state, NaN)).toThrow();
});
it('persists exact block conflict evidence in history and invalidates it on rescan, reset and replay', () => {
  const state = trackPendingWallet(intent()),
    replacement = spend(payment());
  replacement.locktime = 1;
  const block = makeBlock([coinbase(), replacement]);
  const applied = applyPendingWalletBlock(
    state,
    lightFor(block, 42, 500, []),
    verifyFullBlock(lightFor(block, 42, 500, []), block.toBuffer()),
  );
  // In a wallet page the accounting head reaches the block before pending conflicts are applied.
  const next = { ...applied, walletAccountingHead: { height: 42, hash: block.getId(), nextTid: 501 } };
  expect(next.transactions[0].confirmedConflict).toEqual({
    height: 42,
    hash: block.getId(),
    txid: replacement.getId(),
  });
  expect(pendingWalletReview(next, start + PENDING_REVIEW_AFTER_SECONDS)[0].status).toBe('confirmed-conflict');
  expect(next.spendableUtxos[0].reservedByTxid).toBe(state.transactions[0].txid);
  expect(needsPendingBody({ ...next, mempoolLifecycle: undefined })).toBe(false);
  expect(rescanFromHeight(next, 42).transactions[0].confirmedConflict).toBeUndefined();
  expect(resetLocalSync(next).transactions[0].confirmedConflict).toBeUndefined();
  const rolled = rewindWalletAccounting(
    next,
    { startHeight: 1, ancestor: 41, hashAt: () => '00'.repeat(32) },
    new ProcessingBudget(),
  );
  expect(rolled.transactions[0].confirmedConflict).toBeUndefined();
  expect(collectReservations(next, new ProcessingBudget())).toEqual(collectReservations(state, new ProcessingBudget()));
});
it('retires finalized observation rows after 144 blocks while retaining unresolved and undo-referenced rows', () => {
  const row = {
    txid: '11'.repeat(32),
    inputs: [],
    status: 'confirmed-conflict' as const,
    confirmation: { height: 42, hash: '33'.repeat(32), txid: '44'.repeat(32) },
  };
  let state = {
    ...createLifecycleState('regtest'),
    chain: { height: 185, hash: '55'.repeat(32) },
    tracked: {
      [row.txid]: row,
      other: { ...row, txid: '66'.repeat(32), status: 'unknown' as const, confirmation: undefined },
    },
  };
  expect(pruneFinalizedLifecycle(state)).toBe(state);
  state = { ...state, chain: { ...state.chain, height: 186 } };
  expect(Object.keys(pruneFinalizedLifecycle(state).tracked)).toEqual(['other']);
  const anchored = {
    ...state,
    undo: [
      {
        previous: { height: 41, hash: '00'.repeat(32) },
        block: { height: 42, hash: '33'.repeat(32) },
        changes: { [row.txid]: { status: 'unknown' as const } },
      },
    ],
  };
  expect(pruneFinalizedLifecycle(anchored).tracked[row.txid]).toBeDefined();
});

it('admits exact pending discoveries without previous-transaction lookups', async () => {
  const { auditFixture, auditWallet } = await import('./receiveAudit.testFixtures');
  const { importWalletKeyMaterial } = await import('../wallet/keys/walletKeys');
  const { prepareWalletPage } = await import('./walletPage');
  for (const forged of [false, true]) {
    const f = auditFixture({ forged });
    const state = {
      ...initialLightClientState,
      network: 'regtest' as const,
      walletKey: importWalletKeyMaterial(auditWallet),
      transactions: [
        {
          id: 'observed',
          txid: f.tx.getId(),
          direction: 'received' as const,
          amountSat: 3000,
          labelId: 0,
          dateTime: '2026-01-01',
          rawTxHex: bytesToHex(f.tx.toBuffer()),
        },
      ],
    };
    const run = prepareWalletPage(
      state,
      [f.light],
      f.scanner,
      verifiedBlockFetcher(async () => f.raw),
      new AbortController().signal,
    );
    const next = await run;
    expect(next.wallet.balanceSat).toBe(3000);
    expect(next.transactions.find((tx) => tx.txid === f.tx.getId())?.blockHeight).toBe(42);
    expect(state.walletOutputs).toEqual([]);
  }
});

it('does not finalize a local send or conflict when confirmation data is missing', () => {
  const state = intent(),
    tx = state.transactions[0];
  expect(pendingWalletReview({ ...state, transactions: [{ ...tx, blockHeight: 1 }] })[0].status).toBe(
    'pending-confirmations',
  );
  expect(
    pendingWalletReview({
      ...state,
      transactions: [{ ...tx, confirmedConflict: { height: 0, hash: '11'.repeat(32), txid: '22'.repeat(32) } }],
    })[0].status,
  ).toBe('pending-conflict');
});
