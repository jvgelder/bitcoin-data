import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { mempoolNetwork } from 'sp-light-client-core/scanning';
import { expect, it, vi } from 'vitest';
import { Transaction } from 'bitcoinjs-lib';
import { initialLightClientState } from '../wallet/lightClientState';
import { recordMempoolSnapshot } from './syncState';
import {
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
  payment,
  spend,
} from '../../packages/sp-light-client-core/tests/support/block';
import { bytesToHex } from '@bitcoindata/common';
import { trackPendingWallet, needsPendingBody, pendingSyncProfile, samePendingInputs } from './pendingWallet';
import { prepareWalletPage } from './walletPage';
import { markReorgPending } from './reorg';
import type { LightClientState } from '../wallet/types';
const hash = (n: number) => n.toString(16).padStart(64, '0');
function local(tx = payment()): LightClientState {
  return {
    ...initialLightClientState,
    network: 'regtest',
    walletOutputs: [{ uid: 499, status: 'tracked', addedAt: '' }],
    transactions: [
      {
        id: 'local',
        txid: tx.getId(),
        direction: 'sent',
        amountSat: 1000,
        dateTime: '2026-10-11',
        labelId: 0,
        rawTxHex: bytesToHex(tx.toBuffer()),
        note: 'retain me',
      },
    ],
    spendableUtxos: [
      {
        id: 'reserved',
        txid: hash(17),
        vout: 0,
        valueSat: 9000,
        scriptPubKey: '5120' + '11'.repeat(32),
        confirmed: true,
        labelId: 0,
        reservedByTxid: tx.getId(),
      },
    ],
  };
}
it('tracks intent without treating it as mempool acceptance or releasing reserved inputs', () => {
  const state = local();
  const next = trackPendingWallet(state);
  const tx = payment();
  expect(next.mempoolLifecycle!.tracked[tx.getId()].status).toBe('unknown');
  expect(next.spendableUtxos).toBe(state.spendableUtxos);
  expect(next.spendableUtxos[0].reservedByTxid).toBe(tx.getId());
});
it('forces full creation hints for pending sends and receipts, including expired receipts', () => {
  const state = local();
  const profile = { ...state.profile, cutthrough: true, cutthroughStart: 0 };
  expect(pendingSyncProfile(state, profile)).toMatchObject({ cutthrough: false, cutthroughStart: undefined });
  const receipt = recordMempoolSnapshot(
    { ...state, transactions: [] },
    {
      observedAt: Date.now() / 1000,
      expiresAt: Date.now() / 1000 + 30,
      rpcTipHash: hash(99),
      matches: [
        {
          id: 'local-observation:0',
          groupId: 'local-observation',
          valueSat: 1000,
          scriptPubKey: '5120' + '11'.repeat(32),
          confirmed: false,
        },
      ],
    },
  );
  expect(pendingSyncProfile(receipt, profile).cutthrough).toBe(false);
  expect(
    pendingSyncProfile({ ...receipt, unconfirmedMempool: { ...receipt.unconfirmedMempool!, expiresAt: 0 } }, profile)
      .cutthrough,
  ).toBe(false);
  expect(receipt.wallet).toBe(state.wallet);
  expect(receipt.spendableUtxos).toBe(state.spendableUtxos);
});
it('confirms local sends from exact full bodies on a tracked spend hint', async () => {
  const tx = payment(),
    block = makeBlock([coinbase(), tx]);
  const light = lightFor(block, 42, 500, [], [499]);
  const state = local(tx);
  const fetch = vi.fn(async () => block.toBuffer());
  const next = await prepareWalletPage(
    state,
    [light],
    undefined,
    verifiedBlockFetcher(fetch),
    new AbortController().signal,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(next.transactions[0]).toMatchObject({
    id: 'local',
    note: 'retain me',
    blockHeight: 42,
    blockHash: block.getId(),
    confirmations: 1,
  });
  expect(next.mempoolLifecycle!.tracked[tx.getId()].status).toBe('confirmed');
  expect(next.spendableUtxos[0].reservedByTxid).toBe(tx.getId());
  const second = makeBlock([coinbase(43)], block.getId(), 2);
  const later = await prepareWalletPage(
    next,
    [lightFor(second, 43, light.first_tid + light.p2tr_output_count, [])],
    undefined,
    verifiedBlockFetcher(async () => {
      throw Error('no pending body needed');
    }),
    new AbortController().signal,
  );
  expect(later.transactions[0].confirmations).toBe(2);
  expect(needsPendingBody(later)).toBe(false);
});
it('does not fetch an unmatched block just because a local transaction is pending', async () => {
  const state = local();
  const block = makeBlock([coinbase(), payment()]);
  const fetch = vi.fn(async () => block.toBuffer());
  const next = await prepareWalletPage(
    state,
    [lightFor(block, 42, 500, [])],
    undefined,
    verifiedBlockFetcher(fetch),
    new AbortController().signal,
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(next.transactions[0].blockHeight).toBeUndefined();
  expect(next.spendableUtxos[0].reservedByTxid).toBe(state.transactions[0].txid);
});
it('body-verifies a no-change replacement and a mined parent/child conflict without confirming the original', async () => {
  const tx = payment(),
    child = spend(tx);
  const replacement = Transaction.fromBuffer(tx.toBuffer());
  replacement.outs = [];
  replacement.addOutput(new Uint8Array([0x6a]), 0n);
  const state = local(tx);
  state.transactions.push({
    ...state.transactions[0],
    id: 'child',
    txid: child.getId(),
    rawTxHex: bytesToHex(child.toBuffer()),
  });
  const block = makeBlock([coinbase(), replacement]);
  const next = await prepareWalletPage(
    state,
    [lightFor(block, 42, 500, [], [499])],
    undefined,
    verifiedBlockFetcher(async () => block.toBuffer()),
    new AbortController().signal,
  );
  expect(next.mempoolLifecycle!.tracked[tx.getId()].status).toBe('confirmed-conflict');
  expect(next.mempoolLifecycle!.tracked[child.getId()].status).toBe('confirmed-conflict');
  expect(next.transactions.every((tx) => tx.blockHeight === undefined)).toBe(true);
  expect(next.spendableUtxos[0].reservedByTxid).toBe(tx.getId());
});
it('keeps pending state atomic on body failure, cancellation and discontinuity', async () => {
  const state = local(),
    block = makeBlock([coinbase(), payment()]);
  const light = lightFor(block, 42, 500, [], [499]);
  const bad = block.toBuffer().slice();
  bad[bad.length - 1] ^= 1;
  await expect(
    prepareWalletPage(
      state,
      [light],
      undefined,
      verifiedBlockFetcher(async () => bad),
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  const controller = new AbortController();
  controller.abort();
  await expect(
    prepareWalletPage(
      state,
      [light],
      undefined,
      verifiedBlockFetcher(async () => block.toBuffer()),
      controller.signal,
    ),
  ).rejects.toThrow();
  const skipped = lightFor(makeBlock([coinbase()], block.getId(), 2), 44, 504, []);
  await expect(
    prepareWalletPage(
      state,
      [light, skipped],
      undefined,
      verifiedBlockFetcher(async () => block.toBuffer()),
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(state.mempoolLifecycle).toBeUndefined();
  expect(state.transactions[0].blockHeight).toBeUndefined();
});
it('invalidates observations during reorg while keeping exact reservations and local raw intent', () => {
  const state = trackPendingWallet(local());
  const pending = markReorgPending(state, 0, { height: 42, block_hash: hash(77) });
  expect(pending.mempoolLifecycle).toBeUndefined();
  expect(pending.reorgPending!.reservations[0][1]).toBe(payment().getId());
});
it('rejects local raw identity mismatch and stale wallet/provider inputs', () => {
  const state = local();
  expect(() => trackPendingWallet({ ...state, transactions: [{ ...state.transactions[0], txid: hash(1) }] })).toThrow(
    'identity',
  );
  expect(samePendingInputs({ ...state, transactions: [] }, state)).toBe(false);
  expect(
    samePendingInputs({ ...state, providers: { ...state.providers, activeLightServerId: 'fallback' } }, state),
  ).toBe(true);
  expect(samePendingInputs({ ...state, providers: { ...state.providers, lightServers: [] } }, state)).toBe(false);
});

it('maps archive networks to the current Core mempool names', () => {
  expect(mempoolNetwork('mainnet')).toBe('main');
  expect(mempoolNetwork('testnet3')).toBe('test');
  expect(trackPendingWallet({ ...local(), network: 'mainnet' }).mempoolLifecycle!.network).toBe('main');
  expect(trackPendingWallet({ ...local(), network: 'testnet3' }).mempoolLifecycle!.network).toBe('test');
});

it('atomically replaces the remote snapshot without changing local reservations', async () => {
  const { prepareMempoolRefresh } = await import('./pendingMempool');
  const { ReceiveScanner } = await import('sp-light-client-core/scanning');
  const { importWalletKeyMaterial } = await import('../wallet/keys/walletKeys');
  const scanner = new ReceiveScanner(
    importWalletKeyMaterial({ privateScanKey: '11'.repeat(32), privateSpendKey: '22'.repeat(32) }),
    CLIENT_SCAN_POLICY,
  );
  const tx = payment();
  const tip = hash(99);
  const initial = {
    ...local(tx),
    tip: { height: 41, block_hash: tip },
    headerCheckpoint: { height: 41, hash: tip, work: '1' },
  };
  const snapshot = {
    rpcTipHash: tip,
    observedAt: Date.now() / 1000,
    expiresAt: Date.now() / 1000 + 30,
    groups: [],
    pendingSpentIds: [17],
  };
  const api = { getMempoolTemplate: vi.fn(async () => snapshot) };
  const signal = new AbortController().signal;
  const next = await prepareMempoolRefresh(initial, 'source1', scanner, api, signal);
  expect(next.mempoolLifecycle!.tracked[tx.getId()].status).toBe('unknown');
  expect(initial.mempoolLifecycle).toBeUndefined();
  expect(next.mempoolTemplate?.pendingSpentIds).toEqual([17]);
  api.getMempoolTemplate.mockResolvedValue({ ...snapshot, pendingSpentIds: [] });
  const after = await prepareMempoolRefresh(next, 'source1', scanner, api, signal);
  expect(api.getMempoolTemplate).toHaveBeenLastCalledWith(signal);
  expect(after.mempoolTemplate?.pendingSpentIds).toEqual([]);
  expect(after.spendableUtxos[0].reservedByTxid).toBe(tx.getId());
  api.getMempoolTemplate.mockResolvedValue({ ...snapshot, rpcTipHash: hash(100) });
  await expect(prepareMempoolRefresh(initial, 'source1', scanner, api, signal)).rejects.toThrow('tip');
  expect(initial.spendableUtxos[0].reservedByTxid).toBe(tx.getId());
  const abort = new AbortController();
  abort.abort();
  await expect(prepareMempoolRefresh(initial, 'source1', scanner, api, abort.signal)).rejects.toThrow();
});
