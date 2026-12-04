import { CLIENT_HEADER_POLICY } from 'sp-light-client/resources';
import {
  saveWalletSnapshot,
  loadWalletSnapshot,
  setupWalletDatabase,
  rawWalletRecord,
  replaceWalletRecord,
  walletStore,
} from './walletTestSupport';
import { HeaderChain, parseHeader } from 'bitcoin-headers';
import { hexToBytes, bytesToHex } from '@bitcoindata/common';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { importWalletKeyMaterial } from '../wallet/keys/walletKeys';
import { verifyFullBlock, recoverMatches } from 'sp-light-client-core/scanning';
import {
  coinbase,
  lightFor,
  makeBlock,
  payment,
  scriptA,
  spend,
} from '../../packages/sp-light-client-core/tests/support/block';
import { summarizeBlock } from 'sp-light-client/client';
import { progressScope } from './persistence';
import { decodeWalletSnapshot } from './walletSnapshotCodec';
import { restoreWalletSnapshot, MAX_WALLET_RECORD_CHARS, verifyRestoredHeaders } from './walletPersistence';
import { applyBlocks, rescanFromHeight, resetLocalSync } from '../sync/syncState';
import { applyReceiveScans } from '../wallet/outputTrackingState';
import { initialLightClientState } from '../wallet/lightClientState';
import { setWalletKey } from '../wallet/walletIdentityState';
import { upsertLabel } from '../wallet/labelState';
import { applyConfirmedWalletBlock } from '@silent-payments/wallet/accounting';
import { markReorgPending } from '../sync/reorg';
import type { LightClientState } from '../wallet/types';

let values: Map<string, string>;
beforeEach(() => {
  setupWalletDatabase();
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());
const hash = 'ab'.repeat(32);
const wallet = importWalletKeyMaterial({ privateScanKey: '11'.repeat(32), privateSpendKey: '22'.repeat(32) });
function received() {
  const block = makeBlock([coinbase(), payment()]);
  const light = lightFor(block);
  const archive = { network: 'signet' as const, startHeight: 42, startBlockHash: block.getId(), firstTid: 500 };
  const initial = {
    ...setWalletKey(initialLightClientState, wallet),
    network: 'signet' as const,
    archiveIdentity: archive,
    progressScope: progressScope(archive, wallet),
  };
  const outputs = recoverMatches(light, verifyFullBlock(light, block.toBuffer()), [scriptA]).map((output) => ({
    ...output,
    silentPayment: {
      scanPoint: bytesToHex(Point.BASE.toBytes(true)),
      k: 0,
      isChange: false,
      spendTweak: bytesToHex(scalarToBytes32(1n)),
      outputPublicKey: bytesToHex(Point.BASE.toBytes(true)),
    },
  }));
  let state = applyConfirmedWalletBlock(
    applyReceiveScans(initial, [
      { height: 42, blockHash: block.getId(), candidateCount: 1, downloaded: true, outputs },
    ]),
    light,
    verifyFullBlock(light, block.toBuffer()),
    '2026-10-21T12:00:00.000Z',
  );
  state = applyBlocks(state, [summarizeBlock(light)], [{ height: 42, spentIds: [] }]);
  state = { ...state, headerCheckpoint: { height: 42, hash: block.getId(), work: '100' } };
  return { state, block, archive };
}
async function reload(state: LightClientState) {
  expect(await saveWalletSnapshot(state)).toBe(true);
  const data = (await loadWalletSnapshot(state.progressScope!))!;
  expect(data).toBeDefined();
  return restoreWalletSnapshot(
    { ...setWalletKey(initialLightClientState, wallet), network: state.network, tip: state.tip },
    state.archiveIdentity!,
    data,
  );
}
it('round trips exact confirmed observations, cursor, tID head, balance and history together', async () => {
  const { state } = received();
  const restored = await reload(state);
  expect(restored.local.lastHeight).toBe(42);
  expect(restored.walletAccountingHead).toEqual(state.walletAccountingHead);
  expect(restored.walletOutputs).toEqual(state.walletOutputs);
  expect(restored.wallet.balanceSat).toBe(3000);
  expect(restored.transactions).toEqual(state.transactions);
  expect(restored.local.recentBlocks).toEqual([]);
});
it('retains the sampled disagreement warning across reload until a rescan or reset', async () => {
  const { state } = received();
  const warning = 'No responding independent provider agreed with the light server at sampled height 42.';
  const restored = await reload({ ...state, sampledHeaderDisagreement: warning });
  expect(restored.sampledHeaderDisagreement).toBe(warning);
  expect(rescanFromHeight(restored, 42).sampledHeaderDisagreement).toBeUndefined();
  expect(resetLocalSync(restored).sampledHeaderDisagreement).toBeUndefined();
});
it('resumes the next exact full block without dropping restored receipts', async () => {
  const { state, block } = received();
  const restored = await reload(state);
  const next = makeBlock([coinbase(43), spend(block.transactions![1])], block.getId(), 43);
  const light = lightFor(next, 43, restored.walletAccountingHead!.nextTid);
  const applied = applyConfirmedWalletBlock(
    restored,
    light,
    verifyFullBlock(light, next.toBuffer()),
    '2026-10-21T12:00:00.000Z',
  );
  expect(applied.wallet.balanceSat).toBe(2000);
  expect(applied.walletOutputs[0].status).toBe('confirmed-spent');
  expect(applied.transactions).toHaveLength(2);
});
it('retains exact reservations and pending recovery across reload', async () => {
  const { state } = received();
  const reserved = { ...state, walletOutputs: state.walletOutputs.map((o) => ({ ...o, reservedByTxid: hash })) };
  const pending = markReorgPending(reserved, 41, { height: 43, block_hash: hash });
  const restored = await reload(pending);
  expect(restored.reorgPending).toEqual(pending.reorgPending);
  expect(restored.wallet.balanceSat).toBe(0);
  expect(restored.spendableUtxos).toEqual([]);
  expect(restored.walletOutputs.every((o) => o.reservedByTxid === hash)).toBe(true);
});
it('serializes public observations only, strips keys, credentials, descriptors and derived private keys', async () => {
  const { state } = received();
  const dirty = {
    ...state,
    spendableUtxos: state.spendableUtxos.map((u) => ({ ...u, derivedPrivateKey: 'secret-derived' })),
  };
  expect(await saveWalletSnapshot(dirty)).toBe(true);
  const raw = (await rawWalletRecord(state.progressScope!))!;
  for (const secret of [
    'privateScanKey',
    'privateSpendKey',
    'derivedPrivateKey',
    'descriptor',
    'secret-derived',
    'apiKey',
  ])
    expect(raw).not.toContain(secret);
  expect(raw).not.toContain(wallet.privateScanKey);
  expect(raw).not.toContain(wallet.privateSpendKey);
});
it('rejects corrupt records, inconsistent cursor/head, duplicates and injected secrets', async () => {
  const { state } = received();
  await saveWalletSnapshot(state);
  const original = (await rawWalletRecord(state.progressScope!))!;
  const changes = [
    (x: any) => (x.scope = 'other'),
    (x: any) => (x.extra = 0),
    (x: any) => x.data.local.lastHeight++,
    (x: any) => x.data.walletOutputs.push(x.data.walletOutputs[0]),
    (x: any) => (x.data.walletOutputs[0].confirmedOutput.valueSat = -1),
    (x: any) => (x.data.walletOutputs[0].privateSpendKey = 'secret'),
    (x: any) => (x.data.reorgPending = { ancestor: 5, height: 4, hash, reservations: [] }),
  ];
  for (const change of changes) {
    const x = JSON.parse(original);
    change(x);
    await replaceWalletRecord(state.progressScope!, JSON.stringify(x));
    expect(await loadWalletSnapshot(state.progressScope!)).toBeUndefined();
  }
  await replaceWalletRecord(state.progressScope!, '{broken');
  expect(await loadWalletSnapshot(state.progressScope!)).toBeUndefined();
  await expect(replaceWalletRecord(state.progressScope!, ' '.repeat(MAX_WALLET_RECORD_CHARS + 1))).rejects.toThrow(
    'bounds',
  );
});
it('isolates wallet, archive, network and diagnostic records', async () => {
  const { state, archive } = received();
  await saveWalletSnapshot(state);
  expect(await loadWalletSnapshot(progressScope(archive))).toBeUndefined();
  expect(await loadWalletSnapshot(progressScope({ ...archive, network: 'regtest' }, wallet))).toBeUndefined();
  expect(await loadWalletSnapshot(progressScope({ ...archive, startBlockHash: hash }, wallet))).toBeUndefined();
  const other = importWalletKeyMaterial({
    privateScanKey: '03'.padStart(64, '0'),
    privateSpendKey: wallet.privateSpendKey,
  });
  expect(await loadWalletSnapshot(progressScope(archive, other))).toBeUndefined();
});
it('quota failure leaves the previous complete record intact, never a new cursor alone', async () => {
  const { state } = received();
  await saveWalletSnapshot(state);
  const previous = await rawWalletRecord(state.progressScope!);
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('quota', 'QuotaExceededError');
  });
  expect(await saveWalletSnapshot({ ...state, transactions: [] })).toBe(false);
  vi.restoreAllMocks();
  expect(await rawWalletRecord(state.progressScope!)).toBe(previous);
  expect((await loadWalletSnapshot(state.progressScope!))?.transactions).toHaveLength(1);
});
it('reset deletes only the active record and a later connect cannot restore its old cursor', async () => {
  const { state } = received();
  await saveWalletSnapshot(state);
  const otherScope = progressScope({ ...state.archiveIdentity!, network: 'regtest' }, wallet);
  const other = {
    ...state,
    network: 'regtest' as const,
    archiveIdentity: { ...state.archiveIdentity!, network: 'regtest' as const },
    progressScope: otherScope,
  };
  await saveWalletSnapshot(other);
  await loadWalletSnapshot(state.progressScope!);
  expect(await walletStore().clear(state.progressScope!)).toBe(true);
  const reset = resetLocalSync(state);
  expect(reset.progressScope).toBeUndefined();
  expect(await loadWalletSnapshot(state.progressScope!)).toBeUndefined();
  expect(await loadWalletSnapshot(otherScope)).toBeDefined();
});
it('rescan rewinds spend verdicts/history at its boundary and retains earlier creations and reservations', async () => {
  const { state, block } = received();
  const next = makeBlock([coinbase(43), spend(block.transactions![1])], block.getId(), 43);
  const light = lightFor(next, 43, state.walletAccountingHead!.nextTid);
  let spent = applyConfirmedWalletBlock(
    state,
    light,
    verifyFullBlock(light, next.toBuffer()),
    '2026-10-21T12:00:00.000Z',
  );
  spent = applyBlocks(spent, [summarizeBlock(light)], [{ height: 43, spentIds: [] }]);
  spent = {
    ...spent,
    headerCheckpoint: { height: 43, hash: next.getId(), work: '102' },
    walletOutputs: spent.walletOutputs.map((o) => ({ ...o, reservedByTxid: hash })),
  };
  await saveWalletSnapshot(spent);
  const rescanned = rescanFromHeight(spent, 43);
  // The reducer has no storage side effects; rescan replaces the full snapshot atomically.
  expect((await loadWalletSnapshot(spent.progressScope!))?.local.lastHeight).toBe(43);
  expect(rescanned.walletOutputs[0]).toMatchObject({
    status: 'tracked',
    verifiedThroughHeight: 42,
    reservedByTxid: hash,
  });
  expect(rescanned.walletOutputs[0].confirmedSpendingBlock).toBeUndefined();
  expect(rescanned.transactions).toHaveLength(1);
  expect(rescanned.wallet.balanceSat).toBe(0);
  expect(await saveWalletSnapshot(rescanned)).toBe(true);
  const resumed = applyConfirmedWalletBlock(
    await reload(rescanned),
    light,
    verifyFullBlock(light, next.toBuffer()),
    '2026-10-21T12:00:00.000Z',
  );
  expect(resumed.walletOutputs[0].status).toBe('confirmed-spent');
  expect(resumed.transactions).toHaveLength(2);
});
it('new receive labels require archive-origin rescan; invalid heights fail closed', async () => {
  const { state } = received();
  const labelled = upsertLabel(state, { id: 4, path: ['new'] });
  expect(labelled.local.lastHeight).toBeUndefined();
  expect(labelled.walletAccountingHead).toBeUndefined();
  expect(labelled.settings.startHeight).toBe(42);
  expect(labelled.wallet.balanceSat).toBe(0);
  for (const height of [NaN, Infinity, -1, 42.5])
    expect(() => rescanFromHeight(state, height)).toThrow('invalid rescan');
  expect(rescanFromHeight(state, 0).settings.startHeight).toBe(42);
});
it('clears a recovery marker when another wallet is loaded', async () => {
  const { state } = received();
  const pending = markReorgPending(state, 41, { height: 43, block_hash: hash });
  const other = importWalletKeyMaterial({
    privateScanKey: '03'.padStart(64, '0'),
    privateSpendKey: wallet.privateSpendKey,
  });
  expect(setWalletKey(pending, other).reorgPending).toBeUndefined();
});

const genesis = hexToBytes(
  '01000000' +
    '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    'dae5494dffff7f2002000000',
);
function headerProof() {
  const chain = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
  chain.append(genesis);
  for (let height = 1; height <= 2; height++) {
    const block = makeBlock([coinbase(height)], chain.hashAt(chain.height), height);
    block.version = 4;
    block.timestamp = 1700000000 + height * 600;
    for (let nonce = 0; nonce < 1000; nonce++) {
      block.nonce = nonce;
      if (BigInt('0x' + block.getId()) <= 0x7fffffn << 232n) break;
    }
    chain.append(block.toBuffer().slice(0, 80));
  }
  return chain;
}
it('revalidates persisted checkpoints against actual genesis-verified headers before resuming', async () => {
  const chain = headerProof();
  const archive = {
    network: 'regtest' as const,
    startHeight: 0,
    startBlockHash: parseHeader(genesis).hash,
    firstTid: 0,
  };
  const local = { ...initialLightClientState.local, lastHeight: 1, lastBlockHash: chain.hashAt(1) };
  const checkpoint = { height: 1, hash: chain.hashAt(1), work: '4' };
  expect(verifyRestoredHeaders(chain, archive, { local, headerCheckpoint: checkpoint })).toBe(false);
  expect(() =>
    verifyRestoredHeaders(chain, { ...archive, startBlockHash: hash }, { local, headerCheckpoint: checkpoint }),
  ).toThrow();
  expect(() =>
    verifyRestoredHeaders(chain, { ...archive, network: 'mainnet' }, { local, headerCheckpoint: checkpoint }),
  ).toThrow('network');
});
it('rejects equal/lower saved-work forks and requests replay for a stronger changed checkpoint', async () => {
  const chain = headerProof();
  const archive = {
    network: 'regtest' as const,
    startHeight: 0,
    startBlockHash: parseHeader(genesis).hash,
    firstTid: 0,
  };
  const local = { ...initialLightClientState.local, lastHeight: 1, lastBlockHash: hash };
  for (const work of [chain.chainWork.toString(16), (chain.chainWork + 2n).toString(16)])
    expect(() => verifyRestoredHeaders(chain, archive, { local, headerCheckpoint: { height: 1, hash, work } })).toThrow(
      'accumulated work',
    );
  expect(verifyRestoredHeaders(chain, archive, { local, headerCheckpoint: { height: 1, hash, work: '4' } })).toBe(true);
});
it('refuses unknown fields that could overwrite network, wallet or balance on restore', async () => {
  const { state } = received();
  await saveWalletSnapshot(state);
  const original = (await rawWalletRecord(state.progressScope!))!;
  for (const field of ['network', 'wallet', 'walletKey', 'tip', 'progressScope']) {
    const x = JSON.parse(original);
    x.data[field] = { balanceSat: 999 };
    await replaceWalletRecord(state.progressScope!, JSON.stringify(x));
    expect(await loadWalletSnapshot(state.progressScope!)).toBeUndefined();
  }
});

it('requires fork replay even when a pending rescan has already cleared the local cursor', async () => {
  const chain = headerProof();
  const archive = {
    network: 'regtest' as const,
    startHeight: 0,
    startBlockHash: parseHeader(genesis).hash,
    firstTid: 0,
  };
  expect(
    verifyRestoredHeaders(chain, archive, {
      local: initialLightClientState.local,
      headerCheckpoint: { height: 1, hash, work: '4' },
    }),
  ).toBe(true);
});

it('round trips body-verified pending conflicts and re-arms intent after rescan', async () => {
  const { Transaction } = await import('bitcoinjs-lib');
  const { trackPendingWallet, applyPendingWalletBlock, pendingWalletReview, needsPendingBody } = await import(
    '../sync/pendingWallet'
  );
  const { state, block } = received();
  const original = Transaction.fromBuffer(block.transactions![1].toBuffer());
  original.locktime = 1;
  const pending = {
    ...state,
    transactions: [
      ...state.transactions,
      {
        id: 'pending-original',
        txid: original.getId(),
        direction: 'sent' as const,
        amountSat: 1000,
        labelId: 0,
        dateTime: '2026-01-01',
        rawTxHex: bytesToHex(original.toBuffer()),
      },
    ],
  };
  const next = applyPendingWalletBlock(
    trackPendingWallet(pending),
    lightFor(block),
    verifyFullBlock(lightFor(block), block.toBuffer()),
  );
  const restored = await reload(next);
  expect(restored.mempoolLifecycle).toBeUndefined();
  expect(restored.transactions.find((tx) => tx.txid === original.getId())?.confirmedConflict).toEqual({
    height: 42,
    hash: block.getId(),
    txid: block.transactions![1].getId(),
  });
  expect(pendingWalletReview(restored).find((row) => row.txid === original.getId())?.status).toBe('confirmed-conflict');
  expect(needsPendingBody(rescanFromHeight(restored, 42))).toBe(true);
  const scope = next.progressScope!;
  const saved = (await rawWalletRecord(scope))!;
  for (const proof of [
    { height: 42, hash: block.getId(), txid: original.getId() },
    { height: 43, hash: block.getId(), txid: block.transactions![1].getId() },
  ]) {
    const invalid = {
      ...next,
      transactions: next.transactions.map((tx) =>
        tx.txid === original.getId() ? { ...tx, confirmedConflict: proof } : tx,
      ),
    };
    expect(await saveWalletSnapshot(invalid)).toBe(false);
    expect(await rawWalletRecord(scope)).toBe(saved);
    // Reload clears the write-failure barrier so each invalid proof is tested independently.
    expect(
      (await loadWalletSnapshot(scope))?.transactions.find((tx) => tx.txid === original.getId())?.confirmedConflict,
    ).toEqual(restored.transactions.find((tx) => tx.txid === original.getId())?.confirmedConflict);
    const corrupt = JSON.parse(saved);
    corrupt.data.transactions.find((tx: { txid: string }) => tx.txid === original.getId()).confirmedConflict = proof;
    expect(decodeWalletSnapshot(scope, JSON.stringify(corrupt))).toBeUndefined();
  }
});

it('retains expired raw intent and exact reservations across reload without resetting its review age', async () => {
  const { pendingWalletReview, needsPendingBody } = await import('../sync/pendingWallet');
  const { state, block } = received();
  const original = spend(block.transactions![1]);
  const pending = {
    ...state,
    transactions: [
      ...state.transactions,
      {
        id: 'expired-local',
        txid: original.getId(),
        direction: 'sent' as const,
        amountSat: 1000,
        labelId: 0,
        dateTime: '2026-01-01',
        rawTxHex: bytesToHex(original.toBuffer()),
      },
    ],
    walletOutputs: state.walletOutputs.map((row, i) => (i === 0 ? { ...row, reservedByTxid: original.getId() } : row)),
    spendableUtxos: state.spendableUtxos.map((row, i) =>
      i === 0 ? { ...row, reservedByTxid: original.getId() } : row,
    ),
  };
  const restored = await reload(pending);
  expect(
    pendingWalletReview(restored, Date.parse('2026-02-01') / 1000).find((row) => row.txid === original.getId())?.status,
  ).toBe('expired');
  expect(restored.transactions.find((row) => row.txid === original.getId())?.rawTxHex).toBe(
    bytesToHex(original.toBuffer()),
  );
  expect(restored.spendableUtxos.find((row) => row.vout === 0)?.reservedByTxid).toBe(original.getId());
  expect(needsPendingBody(restored)).toBe(true);
});

it('rejects restoring a saved wallet into a different network', async () => {
  const { state, archive } = received();
  expect(await saveWalletSnapshot(state)).toBe(true);
  const data = (await loadWalletSnapshot(state.progressScope!))!;
  expect(() => restoreWalletSnapshot({ ...state, network: 'regtest' }, archive, data)).toThrow('network mismatch');
});
