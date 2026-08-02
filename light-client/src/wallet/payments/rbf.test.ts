import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { testWallet } from '../../../tests/support/wallet';
import {
  saveWalletSnapshot,
  loadWalletSnapshot,
  setupWalletDatabase,
  rawWalletRecord,
  replaceWalletRecord,
} from '../../storage/walletTestSupport';
import { commitWalletIntent } from '../sendAdapter';
import { expect, it, vi } from 'vitest';
import { Block, Transaction, payments } from 'bitcoinjs-lib';
import { progressScope } from '../../storage/persistence';
import { Point, scalarToBytes32, mod, sumPoints, liftXOnlyEven } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { ser32 } from 'sp-light-client-core/crypto';
import { silentPaymentAddressForLabel } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { initialLightClientState } from '../lightClientState';
import { applyReceiveScans } from '../outputTrackingState';
import { rescanFromHeight, applyBlocks } from '../../sync/syncState';
import { restoreWalletSnapshot } from '../../storage/walletPersistence';
import type { LightClientState } from '../types';
import type { WalletTransaction } from '@silent-payments/wallet/accounting';
import { createWalletBip375Plan, prepareBip375Locally } from './bip375Wallet';
import { createFrozenScriptPlan, serializeBip375 } from '@silent-payments/wallet/spending';
import { signPsbtLocallyOrThrow, reserveSignedSend } from './localSigning';
import {
  createRbfPlan,
  signRbfLocally,
  validateRbfPlan,
  verifyRbfTransaction,
  extractSignedRbf,
  reserveRbfSend,
  restoreRbfPlan,
} from './rbf';
import { parsePsbtEnvelope } from '@silent-payments/wallet/spending';
import { computeInputHash } from 'sp-light-client-core/crypto';
import { verifyFullBlock, ReceiveScanner, scanReceiveBlock } from 'sp-light-client-core/scanning';
import { coinbase, makeBlock, lightFor } from '../../../packages/sp-light-client-core/tests/support/block';
import { trackPendingWallet, applyPendingWalletBlock } from '../../sync/pendingWallet';
import { summarizeBlock } from 'sp-light-client/client';
import { applyConfirmedWalletBlock } from '@silent-payments/wallet/accounting';
import { rollbackLifecycleChain } from '../../sync/mempoolLifecycle';
import { markReorgPending } from '../../sync/reorg';

const wallet = testWallet();
const recipient = testWallet(19n, 29n);
const hash = (n: number) => n.toString(16).padStart(64, '0');
async function fixture() {
  let state: LightClientState = {
    ...initialLightClientState,
    walletKey: wallet,
    tip: { height: 42, block_hash: hash(42) },
    headerCheckpoint: { height: 42, hash: hash(42), work: 'ff' },
    archiveIdentity: { network: 'mainnet', startHeight: 1, startBlockHash: hash(1), firstTid: 0 },
    walletAccountingHead: { height: 42, hash: hash(42), nextTid: 1000 },
    local: { ...initialLightClientState.local, lastHeight: 42, lastBlockHash: hash(42) },
    spendableUtxos: [],
    walletOutputs: [],
    transactions: [],
  };
  state.progressScope = progressScope(state.archiveIdentity!, wallet);
  for (let i = 0; i < 4; i++) {
    const point = Point.BASE.multiply(BigInt(i + 3)),
      shared = point.multiply(7n).toBytes(true);
    const tweak = BigInt('0x' + bytesToHex(taggedHash('BIP0352/SharedSecret', shared, ser32(i)))),
      key = Point.BASE.multiply(mod(13n + tweak)).toBytes(true);
    const silentPayment = {
      scanPoint: bytesToHex(point.toBytes(true)),
      k: i,
      isChange: false,
      spendTweak: bytesToHex(scalarToBytes32(tweak)),
      outputPublicKey: bytesToHex(key),
    };
    const c = {
      id: hash(i + 100) + ':0',
      txid: hash(i + 100),
      vout: 0,
      valueSat: 30000,
      scriptPubKey: '5120' + bytesToHex(key.subarray(1)),
      confirmed: true,
      source: 'scanner' as const,
      labelId: 0,
      tid: i,
      creationHeight: 40,
      creationBlockHash: hash(40),
      silentPayment,
    };
    state.spendableUtxos.push(c);
    state.walletOutputs.push({
      uid: i,
      status: 'tracked',
      addedAt: '2026-10-11',
      silentPayment,
      verifiedThroughHeight: 42,
      confirmedOutput: { ...c, coinbase: false },
    });
  }
  const other = silentPaymentAddressForLabel(recipient, 0),
    own = silentPaymentAddressForLabel(wallet, 4);
  const ordinary = payments.p2wpkh({ pubkey: Point.BASE.multiply(23n).toBytes(true) }).address!;
  const draft = createWalletBip375Plan(
    {
      payments: [other, own, ordinary].map((address, i) => ({
        address,
        amountSat: i === 1 ? 1000 : 30000,
        source: 'manual-address',
        original: address,
      })),
      utxos: state.spendableUtxos,
      feeRateSatVb: 2,
    },
    state,
  );
  const plan = await prepareBip375Locally(draft, state),
    raw = await signPsbtLocallyOrThrow(plan, state),
    tx = Transaction.fromHex(raw);
  const original: WalletTransaction = {
    id: tx.getId(),
    txid: tx.getId(),
    direction: 'sent',
    amountSat: 61000,
    feeSat: plan.feeSat,
    labelId: 0,
    dateTime: '2026-10-11',
    rawTxHex: raw,
    rbfChangeOutputIndex: 3,
  };
  state = reserveSignedSend(state, plan, original);
  return { state, original, plan, tx };
}
function replacementRecord(original: WalletTransaction, feeSat: number, rawTxHex: string): WalletTransaction {
  const txid = Transaction.fromHex(rawTxHex).getId();
  return {
    ...original,
    id: txid,
    txid,
    feeSat,
    rawTxHex,
    rbfIncrementalRelayFeeSatVb: 1,
    replacesTxid: original.txid,
    replacementAttemptTxid: undefined,
  };
}
function blockFor(state: LightClientState, tx: Transaction) {
  const cb = coinbase();
  cb.setWitness(0, [new Uint8Array(32)]);
  cb.addOutput(hexToBytes('6a24aa21a9ed' + bytesToHex(Block.calculateMerkleRoot([cb, tx], true))), 0n);
  const block = makeBlock([cb, tx], state.walletAccountingHead!.hash, 43),
    scripts = tx.outs.filter((o) => o.script.length === 34).map((o) => bytesToHex(o.script));
  const light = lightFor(block, 43, state.walletAccountingHead!.nextTid, scripts, []);
  const sum = sumPoints(
    state.spendableUtxos
      .filter((c) => tx.ins.some((i) => bytesToHex(i.hash.slice().reverse()) === c.txid && i.index === c.vout))
      .map((c) => liftXOnlyEven(hexToBytes(c.scriptPubKey).subarray(2))),
  );
  const point = sum
    .multiply(
      computeInputHash(
        tx.ins.map((i) => ({ txid: bytesToHex(i.hash.slice().reverse()), vout: i.index })),
        sum,
      ),
    )
    .toBytes(true);
  light.tweaks = packTweakEntries([{ output_count: scripts.length, tweak: bytesToHex(point) }]);
  return { block, light };
}
it('builds a frozen unsigned replacement and re-signs ALL while preserving mixed recipients, scripts, order and inputs', async () => {
  const { state, original, tx } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    envelope = parsePsbtEnvelope(plan.psbtBase64);
  expect(envelope.version).toBe(2);
  expect(envelope.inputMaps.every((m) => !m.entries.some((e) => [8, 0x13].includes(e.keyType)))).toBe(true);
  expect(plan.feeSat).toBe(original.feeSat! + 500);
  expect(plan.changeSat).toBe(Number(tx.outs[3].value) - 500);
  const raw = await signRbfLocally(plan, state),
    next = verifyRbfTransaction(raw, plan, state);
  expect(next.getId()).not.toBe(original.txid);
  expect(next.ins.map((i) => [bytesToHex(i.hash), i.index, i.sequence])).toEqual(
    tx.ins.map((i) => [bytesToHex(i.hash), i.index, i.sequence]),
  );
  expect(next.outs.map((o) => bytesToHex(o.script))).toEqual(tx.outs.map((o) => bytesToHex(o.script)));
  expect(next.outs.slice(0, 3)).toEqual(tx.outs.slice(0, 3));
  expect(next.ins.every((i) => i.witness[0].length === 65 && i.witness[0][64] === 1)).toBe(true);
  const oldWitness = next.clone();
  oldWitness.ins.forEach((_, i) => oldWitness.setWitness(i, tx.ins[i].witness));
  expect(() => verifyRbfTransaction(oldWitness.toHex(), plan, state)).toThrow('signature');
  expect(state.transactions).toHaveLength(1);
  expect(state.spendableUtxos.every((c, i) => (i === 3 ? !c.reservedByTxid : c.reservedByTxid === original.txid))).toBe(
    true,
  );
});
it('re-derives change ownership and refuses recipient indices, missing metadata and insufficient or dust change', async () => {
  const { state, original, tx } = await fixture();
  const wrong = { ...state, transactions: [{ ...original, rbfChangeOutputIndex: 0 }] };
  expect(() => createRbfPlan(wrong, original.txid, 500)).toThrow('label-0');
  expect(() =>
    createRbfPlan({ ...state, transactions: [{ ...original, rbfChangeOutputIndex: undefined }] }, original.txid, 500),
  ).toThrow('metadata');
  for (const extra of [Number(tx.outs[3].value), Number(tx.outs[3].value) - 545])
    expect(() => createRbfPlan(state, original.txid, extra)).toThrow('change');
  for (const extra of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER])
    expect(() => createRbfPlan(state, original.txid, extra)).toThrow();
});
it('enforces incremental relay bandwidth with measured ALL witness size and strictly increased fees', async () => {
  const { state, original } = await fixture();
  expect(() => createRbfPlan(state, original.txid, 1)).toThrow('additional sats');
  const plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    vsize = Transaction.fromHex(raw).virtualSize();
  expect(() => createRbfPlan(state, original.txid, vsize - 1, 1)).toThrow();
  expect(createRbfPlan(state, original.txid, vsize, 1).feeSat).toBe(original.feeSat! + vsize);
  expect(() => createRbfPlan(state, original.txid, 500, 10)).toThrow('additional sats');
  for (const rate of [0, 0.01, NaN, 10001])
    expect(() => createRbfPlan(state, original.txid, 500, rate)).toThrow('policy');
  const noIncrease = {
    ...plan,
    feeSat: original.feeSat!,
    changeSat: plan.changeSat + 500,
    expectedOutputs: plan.expectedOutputs.map((o, i) => (i === 3 ? { ...o, amountSat: o.amountSat + 500 } : o)),
  };
  expect(() => validateRbfPlan(noIncrease, state)).toThrow();
});
it('fails on stale/confirmed/conflicted sends, reorgs and reservation changes', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500);
  const changedStates = [
    { ...state, transactions: [{ ...original, confirmedConflict: { height: 42, hash: hash(42), txid: hash(999) } }] },
    { ...state, transactions: [{ ...original, confirmations: 1 }] },
    { ...state, transactions: [{ ...original, blockHeight: 43 }] },
    { ...state, transactions: [{ ...original, rawTxHex: original.rawTxHex!.slice(0, -2) + 'ff' }] },
    { ...state, transactions: [{ ...original, feeSat: original.feeSat! + 1 }] },
    { ...state, reorgPending: { ancestor: 41, height: 43, hash: hash(43), reservations: [] } },
    { ...state, spendableUtxos: state.spendableUtxos.map((c) => ({ ...c, reservedByTxid: hash(999) })) },
    { ...state, walletOutputs: state.walletOutputs.map((o) => ({ ...o, verifiedThroughHeight: 41 })) },
  ];
  for (const changed of changedStates) await expect(signRbfLocally(plan, changed)).rejects.toThrow();
});
it('rejects signed/unsigned tampering, added or reordered inputs, removed outputs and recipient changes', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state);
  for (const type of [1, 3, 0x0e, 0x0f, 0x10]) {
    const e = parsePsbtEnvelope(plan.psbtBase64);
    e.inputMaps[0].entries.find((x) => x.keyType === type)!.value[0] ^= 1;
    await expect(signRbfLocally({ ...plan, psbtBase64: serializeBip375(e) }, state)).rejects.toThrow();
  }
  const bad = Transaction.fromHex(raw);
  bad.outs[0].value -= 1n;
  bad.outs[3].value += 1n;
  const changed = createFrozenScriptPlan(bad, plan.selectedUtxos, state.network);
  changed.changeSat = Number(bad.outs[3].value);
  changed.replacement = plan.replacement;
  expect(() => validateRbfPlan(changed, state)).toThrow('recipient');
  const reorder = Transaction.fromHex(raw);
  [reorder.ins[0], reorder.ins[1]] = [reorder.ins[1], reorder.ins[0]];
  const reordered = createFrozenScriptPlan(
    reorder,
    [plan.selectedUtxos[1], plan.selectedUtxos[0], plan.selectedUtxos[2]],
    state.network,
  );
  expect(() =>
    validateRbfPlan({ ...reordered, changeSat: plan.changeSat, replacement: plan.replacement }, state),
  ).toThrow('inputs');
  const added = Transaction.fromHex(raw);
  added.addInput(hexToBytes(state.spendableUtxos[3].txid).reverse(), 0, 0xfffffffd);
  const addedPlan = createFrozenScriptPlan(added, [...plan.selectedUtxos, state.spendableUtxos[3]], state.network);
  expect(() =>
    validateRbfPlan({ ...addedPlan, replacement: plan.replacement, changeSat: plan.changeSat }, state),
  ).toThrow();
  const removed = Transaction.fromHex(raw);
  removed.outs.splice(3, 1);
  const less = createFrozenScriptPlan(removed, plan.selectedUtxos, state.network);
  expect(() => validateRbfPlan({ ...less, replacement: plan.replacement, changeSat: 0 }, state)).toThrow('count');
  const signature = Transaction.fromHex(raw);
  signature.ins[0].witness[0][0] ^= 1;
  expect(() => verifyRbfTransaction(signature.toHex(), plan, state)).toThrow('signature');
});
it('supports watch-only offline signing and refuses altered offline outputs or DEFAULT signatures', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    tx = Transaction.fromHex(raw);
  const watch = { ...state, walletKey: { ...wallet, mode: 'watch-only' as const, privateSpendKey: undefined } },
    e = parsePsbtEnvelope(plan.psbtBase64);
  e.inputMaps.forEach((m, i) =>
    m.entries.push({ keyType: 0x13, keyData: new Uint8Array(), value: tx.ins[i].witness[0] }),
  );
  expect(extractSignedRbf(serializeBip375(e), plan, watch).rawTxHex).toBe(raw);
  await expect(signRbfLocally(plan, watch)).rejects.toThrow('private spend');
  e.outputMaps[0].entries.find((x) => x.keyType === 3)!.value[0] ^= 1;
  expect(() => extractSignedRbf(serializeBip375(e), plan, watch)).toThrow();
  const defaultTx = tx.clone();
  defaultTx.ins[0].witness[0] = defaultTx.ins[0].witness[0].slice(0, 64);
  expect(() => verifyRbfTransaction(defaultTx.toHex(), plan, watch)).toThrow('signature');
});
it('atomically transfers only selected reservations, retains both raw intents and supports identical retry plus a second bump', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    record = replacementRecord(original, plan.feeSat, raw);
  const saved = reserveRbfSend(state, plan, record);
  expect(saved.transactions).toHaveLength(2);
  expect(saved.transactions.find((t) => t.txid === original.txid)!.replacementAttemptTxid).toBe(record.txid);
  expect(saved.transactions.find((t) => t.txid === record.txid)!.replacesTxid).toBe(original.txid);
  expect(saved.spendableUtxos.filter((c) => c.reservedByTxid === record.txid)).toHaveLength(3);
  expect(saved.spendableUtxos[3].reservedByTxid).toBeUndefined();
  expect(reserveRbfSend(saved, plan, record).transactions).toHaveLength(2);
  expect(() => createRbfPlan(saved, original.txid, 1000)).toThrow('already');
  const next = createRbfPlan(saved, record.txid, 600),
    secondRaw = await signRbfLocally(next, saved),
    second = replacementRecord(record, next.feeSat, secondRaw);
  const twice = reserveRbfSend(saved, next, second);
  expect(twice.transactions).toHaveLength(3);
  expect(twice.spendableUtxos.filter((c) => c.reservedByTxid === second.txid)).toHaveLength(3);
  expect(() => reserveRbfSend(saved, plan, { ...record, amountSat: 1 })).toThrow('metadata');
});
it('persists replacement lineage and reserves no unconfirmed change after reload', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    record = replacementRecord(original, plan.feeSat, raw),
    saved = reserveRbfSend(state, plan, record);
  setupWalletDatabase();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    setItem: (k: string, v: string) => values.set(k, v),
    getItem: (k: string) => values.get(k) ?? null,
  });
  try {
    expect(await saveWalletSnapshot(saved)).toBe(true);
    const data = (await loadWalletSnapshot(saved.progressScope!))!;
    expect(data).toBeDefined();
    const restored = restoreWalletSnapshot(state, state.archiveIdentity!, data);
    expect(restored.transactions.find((t) => t.txid === original.txid)!.replacementAttemptTxid).toBe(record.txid);
    expect(restored.transactions.find((t) => t.txid === record.txid)!.replacesTxid).toBe(original.txid);
    expect(verifyRbfTransaction(raw, restoreRbfPlan(restored, record.txid), restored, record.txid).getId()).toBe(
      record.txid,
    );
    expect(restored.spendableUtxos).toHaveLength(4);
    expect(restored.wallet.balanceSat).toBe(30000);
    expect(() => createRbfPlan(restored, record.txid, 600)).not.toThrow();
    expect(await rawWalletRecord(saved.progressScope!)).not.toContain(wallet.privateSpendKey!);
    const obj = JSON.parse((await rawWalletRecord(saved.progressScope!))!);
    obj.data.transactions[0].replacesTxid = 'invalid';
    await replaceWalletRecord(saved.progressScope!, JSON.stringify(obj));
    expect(await loadWalletSnapshot(saved.progressScope!)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
it('rejects known descendants and other competing spends without assuming mempool absence unlocks coins', async () => {
  const { state, original } = await fixture(),
    child = new Transaction();
  child.addInput(Transaction.fromHex(original.rawTxHex!).getHash(), 3);
  child.addOutput(new Uint8Array([0x6a]), 0n);
  const withChild = {
    ...state,
    transactions: [
      ...state.transactions,
      { ...original, id: child.getId(), txid: child.getId(), rawTxHex: child.toHex() },
    ],
  };
  expect(() => createRbfPlan(withChild, original.txid, 500)).toThrow('descendants');
  const other = new Transaction();
  other.addInput(hexToBytes(state.spendableUtxos[0].txid).reverse(), 0);
  other.addOutput(new Uint8Array([0x6a]), 0n);
  const conflict = {
    ...state,
    transactions: [
      ...state.transactions,
      { ...original, id: other.getId(), txid: other.getId(), rawTxHex: other.toHex() },
    ],
  };
  expect(() => createRbfPlan(conflict, original.txid, 500)).toThrow('competing');
  const lost = {
    ...state,
    spendableUtxos: state.spendableUtxos.map((c) => ({ ...c, reservedByTxid: undefined })),
    walletOutputs: state.walletOutputs.map((o) => ({ ...o, reservedByTxid: undefined })),
  };
  expect(() => createRbfPlan(lost, original.txid, 500)).toThrow('ownership');
});
it('detects original or replacement mining, recovers unchanged SP destinations and never credits pending change', async () => {
  const { state, original, tx } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    record = replacementRecord(original, plan.feeSat, raw),
    saved = reserveRbfSend(state, plan, record);
  for (const winner of [tx, Transaction.fromHex(raw)]) {
    const tracked = trackPendingWallet(saved),
      { block, light } = blockFor(saved, winner),
      verified = verifyFullBlock(light, block.toBuffer());
    const ours = await scanReceiveBlock(
        light,
        new ReceiveScanner(wallet, CLIENT_SCAN_POLICY, [3]),
        async () => verified,
      ),
      theirs = await scanReceiveBlock(light, new ReceiveScanner(recipient, CLIENT_SCAN_POLICY), async () => verified);
    expect(theirs.outputs.map((o) => o.vout)).toEqual([0]);
    expect(ours.outputs.map((o) => o.vout)).toEqual([1, 3]);
    const applied = applyPendingWalletBlock(
      applyConfirmedWalletBlock(applyReceiveScans(tracked, [ours]), light, verified, '2026-10-21T12:00:00.000Z'),
      light,
      verified,
    );
    expect(applied.mempoolLifecycle!.tracked[winner.getId()].status).toBe('confirmed');
    const loser = winner.getId() === original.txid ? record.txid : original.txid;
    expect(applied.mempoolLifecycle!.tracked[loser].status).toBe('confirmed-conflict');
    expect(() => createRbfPlan(applied, loser, 1000)).toThrow();
    expect(applied.walletOutputs.filter((o) => o.confirmedOutput?.txid === winner.getId())).toHaveLength(2);
    const complete = applyBlocks(
      {
        ...applied,
        tip: { height: 43, block_hash: light.block_hash },
        headerCheckpoint: { height: 43, hash: light.block_hash, work: '100' },
      },
      [summarizeBlock(light)],
      [{ height: 43, spentIds: [] }],
    );
    expect(complete.spendableUtxos.filter((c) => c.txid === winner.getId()).map((c) => [c.vout, c.tid])).toEqual([
      [1, 1002],
      [3, 1003],
    ]);
    expect(complete.wallet.balanceSat).toBe(30000 + 1000 + Number(winner.outs[3].value));
    expect(complete.spendableUtxos.some((c) => c.txid === loser)).toBe(false);
    const rolled = rollbackLifecycleChain(applied.mempoolLifecycle!, {
      height: 42,
      hash: saved.walletAccountingHead!.hash,
    });
    expect(rolled.tracked[loser].confirmation).toBeUndefined();
  }
  expect(saved.spendableUtxos.some((c) => c.txid === record.txid)).toBe(false);
});
it('preserves both uncertain intents and exact replacement reservations during a reorg', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    record = replacementRecord(original, plan.feeSat, raw),
    saved = reserveRbfSend(state, plan, record);
  const pending = markReorgPending(saved, 41, { height: 43, block_hash: hash(43) }),
    rolled = rescanFromHeight(pending, 1);
  expect(rolled.transactions.map((t) => t.txid)).toEqual(saved.transactions.map((t) => t.txid));
  expect(pending.reorgPending!.reservations.filter(([, owner]) => owner === record.txid)).toHaveLength(3);
  await expect(signRbfLocally(plan, pending)).rejects.toThrow();
});
it('honors cancellation and entropy failure without producing an intent or transferring reservations', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    abort = new AbortController();
  abort.abort();
  await expect(signRbfLocally(plan, state, abort.signal)).rejects.toThrow();
  vi.stubGlobal('crypto', {
    getRandomValues: () => {
      throw new Error('entropy unavailable');
    },
  });
  try {
    await expect(signRbfLocally(plan, state)).rejects.toThrow('entropy');
  } finally {
    vi.unstubAllGlobals();
  }
  expect(state.transactions).toHaveLength(1);
  expect(state.spendableUtxos.filter((c) => c.reservedByTxid === original.txid)).toHaveLength(3);
});
it('fails the durable pre-broadcast gate on missing storage or quota errors and transfers shared reservation owners only on success', async () => {
  const { state, original } = await fixture(),
    plan = createRbfPlan(state, original.txid, 500),
    raw = await signRbfLocally(plan, state),
    record = replacementRecord(original, plan.feeSat, raw);
  const shared = {
    ...state,
    recovery: {
      mode: 'full' as const,
      reservations: plan.selectedUtxos.map((c) => [`${c.txid}:${c.vout}`, original.txid] as [string, string]),
    },
  };
  let current: LightClientState = shared;
  const reserve = (s: LightClientState) => reserveRbfSend(s, plan, record);
  vi.stubGlobal('indexedDB', undefined);
  setupWalletDatabase(false);
  const publish = async (update: (s: LightClientState) => LightClientState) => {
    current = update(current);
    return saveWalletSnapshot(current);
  };
  await expect(commitWalletIntent(() => current, publish, reserve)).rejects.toThrow('could not be saved');
  setupWalletDatabase();
  current = shared;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('quota', 'QuotaExceededError');
  });
  await expect(commitWalletIntent(() => current, publish, reserve)).rejects.toThrow('could not be saved');
  put.mockRestore();
  setupWalletDatabase();
  current = shared;
  await commitWalletIntent(() => current, publish, reserve);
  expect(current.recovery!.reservations.every(([, owner]) => owner === record.txid)).toBe(true);
  expect(
    (await loadWalletSnapshot(current.progressScope!))!.transactions.find((t) => t.txid === record.txid)!.rawTxHex,
  ).toBe(raw);
  vi.unstubAllGlobals();
  expect(shared.transactions).toHaveLength(1);
  expect(shared.recovery.reservations.every(([, owner]) => owner === original.txid)).toBe(true);
});
