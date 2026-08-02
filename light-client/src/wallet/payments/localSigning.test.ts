import { testWallet } from '../../../tests/support/wallet';
import { progressScope } from '../../storage/persistence';
import '../crypto/initBitcoinJs';
import { expect, it, vi } from 'vitest';
import { Psbt, Transaction, payments } from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import { Point, scalarToBytes32, mod } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { bip352LabelTweak, ser32 } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { initialLightClientState } from '../lightClientState';
import type { LightClientState } from '../types';
import type { WalletSpendableUtxo } from '@silent-payments/wallet/accounting';
import { createUnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import {
  signPsbtLocallyOrThrow,
  verifyLocalSignedTransaction,
  reserveSignedSend,
  validateSigningCoins,
} from './localSigning';
const wallet = testWallet();
const hash = (n: number) => n.toString(16).padStart(64, '0');
function fixture() {
  const state: LightClientState = {
    ...initialLightClientState,
    walletKey: wallet,
    tip: { height: 42, block_hash: hash(42) },
    headerCheckpoint: { height: 42, hash: hash(42), work: 'ff' },
    archiveIdentity: { network: 'mainnet', startHeight: 1, startBlockHash: hash(1), firstTid: 0 },
    walletAccountingHead: { height: 42, hash: hash(42), nextTid: 100 },
    local: { ...initialLightClientState.local, lastHeight: 42, lastBlockHash: hash(42) },
    spendableUtxos: [],
    walletOutputs: [],
    transactions: [],
  };
  state.progressScope = progressScope(state.archiveIdentity!, wallet);
  for (let i = 0; i < 3; i++) {
    const k = i,
      label = i === 0 ? undefined : i === 1 ? 0 : 9;
    const derive = (multiplier: bigint) => {
      const scanPoint = bytesToHex(Point.BASE.multiply(multiplier).toBytes(true));
      const shared = Point.fromBytes(hexToBytes(scanPoint)).multiply(7n).toBytes(true);
      const tweak = mod(
        BigInt('0x' + bytesToHex(taggedHash('BIP0352/SharedSecret', shared, ser32(k)))) +
          (label == null ? 0n : bip352LabelTweak(hexToBytes(wallet.privateScanKey), label)),
      );
      return { scanPoint, tweak, point: Point.BASE.multiply(mod(13n + tweak)) };
    };
    let multiplier = BigInt(i + 3),
      derived = derive(multiplier);
    while (i === 1 && derived.point.toBytes(true)[0] !== 3) derived = derive(++multiplier);
    const { scanPoint, tweak, point } = derived;
    const silentPayment = {
      scanPoint,
      k,
      label,
      isChange: label === 0,
      spendTweak: bytesToHex(scalarToBytes32(tweak)),
      outputPublicKey: bytesToHex(point.toBytes(true)),
    };
    const coin: WalletSpendableUtxo = {
      id: hash(i + 100) + ':0',
      txid: hash(i + 100),
      vout: 0,
      valueSat: 20000,
      scriptPubKey: '5120' + bytesToHex(point.toBytes(true).subarray(1)),
      source: 'scanner',
      confirmed: true,
      labelId: label == null ? 0 : label + 1,
      tid: i,
      creationHeight: 40,
      creationBlockHash: hash(40),
      silentPayment,
    };
    state.spendableUtxos.push(coin);
    state.walletOutputs.push({
      uid: i,
      status: 'tracked',
      addedAt: '2026-10-11',
      verifiedThroughHeight: 42,
      silentPayment,
      confirmedOutput: {
        txid: coin.txid,
        vout: 0,
        valueSat: coin.valueSat,
        scriptPubKey: coin.scriptPubKey,
        tid: i,
        creationHeight: 40,
        creationBlockHash: hash(40),
        coinbase: false,
      },
    });
  }
  const address = payments.p2wpkh({ pubkey: Point.BASE.multiply(23n).toBytes(true) }).address!;
  const plan = createUnsignedPsbtPlan({
    payments: [{ address, amountSat: 45000, source: 'manual-address', original: address }],
    utxos: state.spendableUtxos,
    changeAddress: address,
    feeRateSatVb: 2,
    networkName: 'mainnet',
  });
  return { state, plan, address };
}
it('signs base, higher-k, change and labeled BIP352 output keys with verifiable default-sighash witnesses', async () => {
  const { state, plan } = fixture();
  const raw = await signPsbtLocallyOrThrow(plan, state);
  const tx = Transaction.fromHex(raw);
  expect(state.spendableUtxos.some((c) => c.silentPayment!.outputPublicKey.startsWith('03'))).toBe(true);
  expect(tx.ins).toHaveLength(3);
  expect(tx.ins.every((i) => i.witness.length === 1 && i.witness[0].length === 64)).toBe(true);
  for (let i = 0; i < 3; i++) {
    const digest = tx.hashForWitnessV1(
      i,
      state.spendableUtxos.map((c) => hexToBytes(c.scriptPubKey)),
      state.spendableUtxos.map((c) => BigInt(c.valueSat)),
      0,
    );
    expect(
      ecc.verifySchnorr(digest, hexToBytes(state.spendableUtxos[i].scriptPubKey).subarray(2), tx.ins[i].witness[0]),
    ).toBe(true);
  }
  expect(verifyLocalSignedTransaction(raw, plan, state).getId()).toBe(tx.getId());
  expect(state.spendableUtxos.every((c) => c.derivedPrivateKey === undefined && !c.reservedByTxid)).toBe(true);
  expect(Psbt.fromBase64(plan.psbtBase64).data.inputs.every((i) => !i.tapKeySig)).toBe(true);
});
it('rejects watch-only, demo and mismatched private spend keys', async () => {
  const { state, plan } = fixture();
  await expect(
    signPsbtLocallyOrThrow(plan, {
      ...state,
      walletKey: { ...wallet, mode: 'watch-only', privateSpendKey: undefined },
    }),
  ).rejects.toThrow('private spend');
  await expect(signPsbtLocallyOrThrow(plan, { ...state, demo: { enabled: true } })).rejects.toThrow('verified');
  await expect(
    signPsbtLocallyOrThrow(plan, {
      ...state,
      walletKey: { ...wallet, privateSpendKey: bytesToHex(scalarToBytes32(2n)) },
    }),
  ).rejects.toThrow('disagree');
});
it('rejects reorgs, stale heads, missing full-body coverage, reservations and imported keys', async () => {
  const { state, plan } = fixture();
  for (const changed of [
    { ...state, reorgPending: { ancestor: 40, height: 43, hash: hash(43), reservations: [] } },
    { ...state, headerCheckpoint: undefined },
    { ...state, local: { ...state.local, lastHeight: 41 } },
    { ...state, walletOutputs: state.walletOutputs.map((o) => ({ ...o, verifiedThroughHeight: 41 })) },
    { ...state, spendableUtxos: state.spendableUtxos.map((c) => ({ ...c, reservedByTxid: hash(77) })) },
    {
      ...state,
      spendableUtxos: state.spendableUtxos.map((c) => ({
        ...c,
        source: 'history-import' as const,
        derivedPrivateKey: '11'.repeat(32),
      })),
    },
  ])
    await expect(signPsbtLocallyOrThrow(plan, changed)).rejects.toThrow();
});
it('recomputes derivations instead of trusting stored private keys or public tweak metadata', async () => {
  const { state, plan } = fixture();
  for (const field of ['spendTweak', 'scanPoint', 'outputPublicKey', 'k', 'label'] as const) {
    const bad = {
      ...state.spendableUtxos[0].silentPayment!,
      [field]:
        field === 'k'
          ? 2
          : field === 'label'
            ? 3
            : field === 'scanPoint'
              ? bytesToHex(Point.BASE.toBytes(true))
              : hash(99),
    };
    const changed = {
      ...state,
      spendableUtxos: state.spendableUtxos.map((c, i) => (i ? c : { ...c, silentPayment: bad })),
      walletOutputs: state.walletOutputs.map((o, i) => (i ? o : { ...o, silentPayment: bad })),
    };
    await expect(signPsbtLocallyOrThrow({ ...plan, selectedUtxos: changed.spendableUtxos }, changed)).rejects.toThrow();
  }
});
it('rejects PSBT output, fee, input-order metadata and sequence changes before signing', async () => {
  const { state, plan } = fixture();
  const psbt = Psbt.fromBase64(plan.psbtBase64);
  psbt.data.inputs[0].witnessUtxo!.value = 1n;
  await expect(signPsbtLocallyOrThrow({ ...plan, psbtBase64: psbt.toBase64() }, state)).rejects.toThrow('prevout');
  await expect(
    signPsbtLocallyOrThrow(
      { ...plan, expectedOutputs: plan.expectedOutputs.map((o) => ({ ...o, amountSat: o.amountSat + 1 })) },
      state,
    ),
  ).rejects.toThrow('output');
  await expect(signPsbtLocallyOrThrow({ ...plan, feeSat: plan.feeSat + 1 }, state)).rejects.toThrow('fee');
  const p = Psbt.fromBase64(plan.psbtBase64);
  p.setInputSequence(0, 0xffffffff);
  await expect(signPsbtLocallyOrThrow({ ...plan, psbtBase64: p.toBase64() }, state)).rejects.toThrow('input');
  await expect(
    signPsbtLocallyOrThrow({ ...plan, selectedUtxos: [plan.selectedUtxos[0], plan.selectedUtxos[0]] }, state),
  ).rejects.toThrow('Duplicate');
});
it('rejects invalid signatures, non-default sighash, annexes and mutated signed outputs', async () => {
  const { state, plan } = fixture();
  const raw = await signPsbtLocallyOrThrow(plan, state);
  const bad = Transaction.fromHex(raw);
  bad.ins[0].witness[0][0] ^= 1;
  expect(() => verifyLocalSignedTransaction(bad.toHex(), plan, state)).toThrow('signature');
  const annex = Transaction.fromHex(raw);
  annex.ins[0].witness.push(new Uint8Array([0x50]));
  expect(() => verifyLocalSignedTransaction(annex.toHex(), plan, state)).toThrow('signature');
  const flag = Transaction.fromHex(raw);
  flag.ins[0].witness[0] = new Uint8Array([...flag.ins[0].witness[0], 1]);
  expect(() => verifyLocalSignedTransaction(flag.toHex(), plan, state)).toThrow('signature');
  const output = Transaction.fromHex(raw);
  output.outs[0].value += 1n;
  expect(() => verifyLocalSignedTransaction(output.toHex(), plan, state)).toThrow('output');
});
it('reserves exactly selected coins atomically, retains retry intent and leaves unrelated coins open', async () => {
  const { state, address } = fixture();
  const small = createUnsignedPsbtPlan({
    payments: [{ address, amountSat: 10000, source: 'manual-address', original: address }],
    utxos: state.spendableUtxos,
    changeAddress: address,
    feeRateSatVb: 2,
  });
  const raw = await signPsbtLocallyOrThrow(small, state),
    txid = Transaction.fromHex(raw).getId();
  const record = {
    id: txid,
    txid,
    direction: 'sent' as const,
    amountSat: 10000,
    feeSat: small.feeSat,
    labelId: 0,
    dateTime: '2026-10-11',
    rawTxHex: raw,
  };
  const reserved = reserveSignedSend(state, small, record);
  expect(reserved.spendableUtxos.filter((c) => c.reservedByTxid)).toHaveLength(1);
  expect(reserved.walletOutputs.filter((o) => o.reservedByTxid)).toHaveLength(1);
  expect(reserved.transactions[0].rawTxHex).toBe(raw);
  expect(state.transactions).toHaveLength(0);
  expect(reserveSignedSend(reserved, small, record).transactions).toHaveLength(1);
  expect(() => reserveSignedSend(reserved, small, { ...record, txid: hash(9) })).toThrow();
});
it('supports cancellation before any signature is returned', async () => {
  const { state, plan } = fixture();
  const controller = new AbortController();
  controller.abort();
  await expect(signPsbtLocallyOrThrow(plan, state, controller.signal)).rejects.toThrow();
  expect(state.transactions).toHaveLength(0);
});

it('uses fresh auxiliary entropy and does not return a transaction when entropy fails', async () => {
  const { state, plan } = fixture();
  const one = await signPsbtLocallyOrThrow(plan, state),
    two = await signPsbtLocallyOrThrow(plan, state);
  expect(one).not.toBe(two);
  expect(Transaction.fromHex(one).getId()).toBe(Transaction.fromHex(two).getId());
  vi.stubGlobal('crypto', {
    getRandomValues: () => {
      throw new Error('entropy unavailable');
    },
  });
  try {
    await expect(signPsbtLocallyOrThrow(plan, state)).rejects.toThrow('entropy');
  } finally {
    vi.unstubAllGlobals();
  }
  expect(state.transactions).toHaveLength(0);
});

it('binds Schnorr signatures to the actual outputs even if the claimed plan is altered too', async () => {
  const { state, plan } = fixture();
  const raw = await signPsbtLocallyOrThrow(plan, state);
  const tx = Transaction.fromHex(raw);
  tx.outs[0].value += 1n;
  tx.outs[1].value -= 1n;
  const changed = {
    ...plan,
    expectedOutputs: plan.expectedOutputs.map((o, i) => ({ ...o, amountSat: o.amountSat + (i === 0 ? 1 : -1) })),
  };
  expect(() => verifyLocalSignedTransaction(tx.toHex(), changed, state)).toThrow('signature');
});

it('aborts between signing batches without returning a partially signed transaction', async () => {
  const { state, address } = fixture();
  const base = state.spendableUtxos[0],
    creation = state.walletOutputs[0];
  state.spendableUtxos = Array.from({ length: 9 }, (_, i) => ({
    ...base,
    id: hash(500 + i) + ':0',
    txid: hash(500 + i),
    tid: i,
  }));
  state.walletOutputs = state.spendableUtxos.map((c, i) => ({
    ...creation,
    uid: i,
    confirmedOutput: { ...creation.confirmedOutput!, txid: c.txid, tid: i },
  }));
  const plan = createUnsignedPsbtPlan({
    payments: [{ address, amountSat: 175000, source: 'manual-address', original: address }],
    utxos: state.spendableUtxos,
    changeAddress: address,
    feeRateSatVb: 2,
  });
  expect(plan.selectedUtxos).toHaveLength(9);
  const controller = new AbortController();
  const pending = signPsbtLocallyOrThrow(plan, state, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(state.transactions).toHaveLength(0);
});
it('rejects unsafe amounts, unavailable constructor coins and wrong-network plans', async () => {
  const { state, plan, address } = fixture();
  const args = {
    payments: [{ address, amountSat: 10000, source: 'manual-address' as const, original: address }],
    utxos: state.spendableUtxos,
    changeAddress: address,
    feeRateSatVb: 2,
  };
  expect(() => createUnsignedPsbtPlan({ ...args, feeRateSatVb: NaN })).toThrow('fee');
  expect(() => createUnsignedPsbtPlan({ ...args, payments: [{ ...args.payments[0], amountSat: 1.5 }] })).toThrow(
    'amount',
  );
  expect(() =>
    createUnsignedPsbtPlan({ ...args, utxos: [{ ...state.spendableUtxos[0], reservedByTxid: hash(9) }] }),
  ).toThrow('unavailable');
  expect(() => createUnsignedPsbtPlan({ ...args, utxos: [state.spendableUtxos[0], state.spendableUtxos[0]] })).toThrow(
    'duplicate',
  );
  await expect(signPsbtLocallyOrThrow({ ...plan, network: 'regtest' }, state)).rejects.toThrow('verified');
});

it('defers a fresh pending-spend hint without changing confirmed coins or reservations', () => {
  const { state, plan } = fixture();
  const now = Date.now() / 1000;
  const hinted = {
    ...state,
    mempoolTemplate: {
      rpcTipHash: state.tip!.block_hash,
      observedAt: now,
      expiresAt: now + 90,
      pendingSpentIds: [plan.selectedUtxos[0].tid!],
    },
  };
  expect(() => validateSigningCoins(plan, hinted)).toThrow('pending-spend hint');
  expect(hinted.spendableUtxos).toBe(state.spendableUtxos);
  expect(hinted.wallet).toBe(state.wallet);
  expect(
    validateSigningCoins(plan, { ...hinted, mempoolTemplate: { ...hinted.mempoolTemplate, expiresAt: now - 1 } }),
  ).toHaveLength(plan.selectedUtxos.length);
});
