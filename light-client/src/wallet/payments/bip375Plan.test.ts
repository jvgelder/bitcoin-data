import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { testWallet } from '../../../tests/support/wallet';
import { expect, it, vi } from 'vitest';
import { address as bitcoinAddress, Block, Transaction, networks, payments } from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
import * as secp from 'sp-light-client-core/crypto';
import * as resources from 'sp-light-client-core/hash';
import { Point, scalarToBytes32, mod } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { ser32 } from 'sp-light-client-core/crypto';
import { silentPaymentAddressForLabel } from 'sp-light-client-core/crypto';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { initialLightClientState } from '../lightClientState';
import { progressScope } from '../../storage/persistence';
import type { LightClientState } from '../types';
import { ReceiveScanner, scanReceiveBlock } from 'sp-light-client-core/scanning';
import {
  verifiedScanFetcher,
  coinbase,
  lightFor,
  makeBlock,
} from '../../../packages/sp-light-client-core/tests/support/block';
import { createWalletBip375Plan, prepareBip375Locally } from './bip375Wallet';
import {
  acceptCompletedBip375,
  bip375Transaction,
  checkedBip375Envelope,
  serializeBip375,
  uintLE,
} from '@silent-payments/wallet/spending';
import { signPsbtLocallyOrThrow, verifyLocalSignedTransaction, reserveSignedSend } from './localSigning';
import { parsePsbtEnvelope } from '@silent-payments/wallet/spending';
import { validateBip375Psbt } from '@silent-payments/wallet/spending';
import { deriveOutputScriptsForScanKey } from '@silent-payments/wallet/spending';
import { computeInputHash } from 'sp-light-client-core/crypto';
import { generateDleqProof } from '@silent-payments/wallet/spending';
import { deriveSigningSecret } from '@silent-payments/wallet/spending';

const wallet = testWallet();
const recipient = testWallet(19n, 29n);
const hash = (n: number) => n.toString(16).padStart(64, '0');
function stateFixture(): LightClientState {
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
    let scanPoint: string, tweak: bigint, key: Uint8Array;
    for (let multiplier = BigInt(i + 3); ; multiplier++) {
      scanPoint = bytesToHex(Point.BASE.multiply(multiplier).toBytes(true));
      tweak = BigInt(
        '0x' +
          bytesToHex(
            taggedHash(
              'BIP0352/SharedSecret',
              Point.fromBytes(hexToBytes(scanPoint)).multiply(7n).toBytes(true),
              ser32(i),
            ),
          ),
      );
      key = Point.BASE.multiply(mod(13n + tweak)).toBytes(true);
      if (i !== 1 || key[0] === 3) break;
    }
    const silentPayment = {
      scanPoint,
      k: i,
      isChange: false,
      spendTweak: bytesToHex(scalarToBytes32(tweak)),
      outputPublicKey: bytesToHex(key),
    };
    const coin = {
      id: hash(i + 100) + ':0',
      txid: hash(i + 100),
      vout: 0,
      valueSat: 30000,
      scriptPubKey: '5120' + bytesToHex(key.subarray(1)),
      source: 'scanner' as const,
      confirmed: true,
      labelId: 0,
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
      confirmedOutput: { ...coin, coinbase: false },
    });
  }
  return state;
}
async function fixture() {
  const state = stateFixture(),
    base = silentPaymentAddressForLabel(recipient, 0, 'mainnet'),
    labeled = silentPaymentAddressForLabel(recipient, 4, 'mainnet');
  const ordinary = payments.p2wpkh({ pubkey: Point.BASE.multiply(23n).toBytes(true) }).address!;
  const plan = createWalletBip375Plan(
    {
      payments: [base, labeled, base, ordinary].map((address, i) => ({
        address,
        amountSat: i === 0 ? 1 : 20000,
        source: 'manual-address',
        original: address,
      })),
      utxos: state.spendableUtxos,
      feeRateSatVb: 2,
    },
    state,
  );
  return { state, plan, base, ordinary };
}
it('exports bounded current PSBTv2 with pinned codes, amounts, ALL and private label-0 change', async () => {
  const { state, plan } = await fixture(),
    e = parsePsbtEnvelope(plan.psbtBase64),
    result = validateBip375Psbt(plan.psbtBase64);
  expect(e.version).toBe(2);
  expect(e.hasUnsignedTx).toBe(false);
  expect(result.errors).toEqual([]);
  expect(result.inProgress).toBe(true);
  expect(plan.expectedOutputs.map((o) => o.amountSat)).toEqual([1, 20000, 20000, 20000, plan.changeSat]);
  expect(plan.expectedOutputs[4].silentPaymentLabel).toBe(0);
  expect(plan.expectedOutputs[4].address).toBeUndefined();
  expect(e.outputMaps[0].entries.some((x) => x.keyType === 4)).toBe(false);
  expect(e.globalMap.entries.some((x) => x.keyType === 7)).toBe(false);
  expect(JSON.stringify(e)).not.toContain(wallet.privateSpendKey!);
  expect(state.transactions).toHaveLength(0);
  await expect(signPsbtLocallyOrThrow(plan, state)).rejects.toThrow('Incomplete');
});
it('normalizes odd Taproot input keys, proves every scan group and recovers duplicates, labels and change from a full block', async () => {
  const { state, plan } = await fixture();
  expect(state.spendableUtxos[1].silentPayment!.outputPublicKey.startsWith('03')).toBe(true);
  const complete = await prepareBip375Locally(plan, state),
    result = validateBip375Psbt(complete.psbtBase64);
  expect(result.errors).toEqual([]);
  expect(result.inProgress).toBe(false);
  expect(result.verifiedDleqProofs).toBe(2);
  expect(result.verifiedOutputScripts).toBe(4);
  const raw = await signPsbtLocallyOrThrow(complete, state),
    tx = verifyLocalSignedTransaction(raw, complete, state);
  expect(tx.ins.every((i) => i.witness[0].length === 65 && i.witness[0][64] === 1)).toBe(true);
  // Independent tiny-secp input sum and consensus outpoint bytes form the receiver's scan point.
  const keys = state.spendableUtxos.map((c) => hexToBytes('02' + c.scriptPubKey.slice(4)));
  const sum = keys.slice(1).reduce<Uint8Array>((a, b) => ecc.pointAdd(a, b, true)!, keys[0]);
  const outpoints = tx.ins
    .map((i) => new Uint8Array([...i.hash, ...uintLE(i.index, 4)]))
    .sort((a, b) => bytesToHex(a).localeCompare(bytesToHex(b)));
  const inputHash = taggedHash('BIP0352/Inputs', outpoints[0], sum),
    scanPoint = bytesToHex(ecc.pointMultiply(sum, inputHash, true)!);
  const scripts = tx.outs.map((o) => bytesToHex(o.script)).filter((s) => s.startsWith('5120'));
  const cb = coinbase();
  cb.setWitness(0, [new Uint8Array(32)]);
  cb.addOutput(hexToBytes('6a24aa21a9ed' + bytesToHex(Block.calculateMerkleRoot([cb, tx], true))), 0n);
  const block = makeBlock([cb, tx]),
    light = lightFor(block, 43, 1000, scripts, []);
  light.tweaks = packTweakEntries([{ output_count: scripts.length, tweak: scanPoint }]);
  const receives = await scanReceiveBlock(
    light,
    new ReceiveScanner(recipient, CLIENT_SCAN_POLICY, [3]),
    verifiedScanFetcher(light, async () => block.toBuffer()),
  );
  expect(receives.outputs.map((o) => o.vout)).toEqual([0, 1, 2]);
  expect(new Set(receives.outputs.map((o) => o.silentPayment.k)).size).toBe(3);
  const change = await scanReceiveBlock(
    light,
    new ReceiveScanner(wallet, CLIENT_SCAN_POLICY),
    verifiedScanFetcher(light, async () => block.toBuffer()),
  );
  expect(change.outputs.map((o) => [o.vout, o.silentPayment.label, o.silentPayment.isChange])).toEqual([[4, 0, true]]);
  expect(state.spendableUtxos).toHaveLength(3);
  expect(state.transactions).toHaveLength(0);
});
it('allows watch-only export and validates offline completion/signatures without trusting modified output metadata', async () => {
  const { state, plan } = await fixture(),
    complete = await prepareBip375Locally(plan, state),
    raw = await signPsbtLocallyOrThrow(complete, state),
    tx = Transaction.fromHex(raw);
  const watch = { ...state, walletKey: { ...wallet, mode: 'watch-only' as const, privateSpendKey: undefined } };
  const e = checkedBip375Envelope(complete.psbtBase64, plan);
  e.inputMaps.forEach((m, i) =>
    m.entries.push({ keyType: 0x13, keyData: new Uint8Array(), value: tx.ins[i].witness[0] }),
  );
  const text = serializeBip375(e),
    accepted = acceptCompletedBip375(text, plan),
    extracted = bip375Transaction(accepted, true);
  expect(verifyLocalSignedTransaction(extracted.toHex(), accepted, watch).toHex()).toBe(raw);
  const exportPlan = createWalletBip375Plan(
    {
      payments: [{ address: (await fixture()).base, amountSat: 10000, source: 'manual-address', original: '' }],
      utxos: watch.spendableUtxos,
      feeRateSatVb: 2,
    },
    watch,
  );
  await expect(prepareBip375Locally(exportPlan, watch)).rejects.toThrow('private spend');
  for (const type of [0x03, 0x09, 0x0a, 0x04]) {
    const bad = parsePsbtEnvelope(text),
      m = type === 0x0a ? bad.outputMaps[4] : bad.outputMaps[0];
    m.entries.find((e) => e.keyType === type)!.value[0] ^= 1;
    expect(() => acceptCompletedBip375(serializeBip375(bad), plan)).toThrow();
  }
  const proof = parsePsbtEnvelope(text);
  proof.globalMap.entries.find((e) => e.keyType === 8)!.value[0] ^= 1;
  expect(() => acceptCompletedBip375(serializeBip375(proof), plan)).toThrow('DLEQ');
  const signed = parsePsbtEnvelope(text);
  signed.inputMaps[0].entries.find((e) => e.keyType === 0x13)!.value[0] ^= 1;
  const altered = acceptCompletedBip375(serializeBip375(signed), plan);
  expect(() => verifyLocalSignedTransaction(bip375Transaction(altered, true).toHex(), altered, watch)).toThrow(
    'signature',
  );
});
it('rejects missing shares/scripts, duplicate keys, oversized counts, altered inputs, sighashes and modifiable flags', async () => {
  const { state, plan } = await fixture(),
    complete = await prepareBip375Locally(plan, state);
  for (const type of [7, 8]) {
    const e = parsePsbtEnvelope(complete.psbtBase64);
    e.globalMap.entries = e.globalMap.entries.filter((x) => x.keyType !== type);
    expect(() => acceptCompletedBip375(serializeBip375(e), plan)).toThrow();
  }
  for (const [scope, type] of [
    ['input', 0x0e],
    ['input', 0x0f],
    ['input', 0x10],
    ['input', 1],
    ['input', 3],
    ['global', 6],
    ['global', 2],
  ] as const) {
    const e = parsePsbtEnvelope(complete.psbtBase64),
      m = scope === 'input' ? e.inputMaps[0] : e.globalMap;
    m.entries.find((x) => x.keyType === type)!.value[0] ^= 1;
    expect(() => acceptCompletedBip375(serializeBip375(e), plan)).toThrow();
  }
  const e = parsePsbtEnvelope(complete.psbtBase64);
  e.globalMap.entries.find((x) => x.keyType === 4)!.value = new Uint8Array([101]);
  expect(() => acceptCompletedBip375(serializeBip375(e), plan)).toThrow('count');
  const duplicate = parsePsbtEnvelope(complete.psbtBase64);
  duplicate.outputMaps[0].entries.push(duplicate.outputMaps[0].entries[0]);
  expect(() => serializeBip375(duplicate)).toThrow('Duplicate');
  const bytes = new Uint8Array([0x70, 0x73, 0x62, 0x74, 0xff, 1, 0xfb, 4, 2, 0, 0, 0, 1, 0xfb, 4, 2, 0, 0, 0, 0]);
  expect(() => checkedBip375Envelope(btoa(String.fromCharCode(...bytes)), plan)).toThrow();
  expect(() => checkedBip375Envelope('A'.repeat(1000001), plan)).toThrow('byte');
});
it('pins ALL signatures and reserves selected inputs without promoting pending change to a coin', async () => {
  const { state, plan } = await fixture(),
    complete = await prepareBip375Locally(plan, state),
    raw = await signPsbtLocallyOrThrow(complete, state),
    tx = Transaction.fromHex(raw);
  const defaultTx = Transaction.fromHex(raw);
  defaultTx.ins[0].witness[0] = defaultTx.ins[0].witness[0].subarray(0, 64);
  expect(() => verifyLocalSignedTransaction(defaultTx.toHex(), complete, state)).toThrow('signature');
  const flags = Transaction.fromHex(raw);
  flags.ins[0].witness[0][64] = 0x81;
  expect(() => verifyLocalSignedTransaction(flags.toHex(), complete, state)).toThrow('signature');
  const reserved = reserveSignedSend(state, complete, {
    id: tx.getId(),
    txid: tx.getId(),
    direction: 'sent',
    amountSat: 60001,
    feeSat: plan.feeSat,
    labelId: 0,
    dateTime: '2026-10-11',
    rawTxHex: raw,
  });
  expect(reserved.spendableUtxos).toHaveLength(3);
  expect(reserved.spendableUtxos.every((c) => c.reservedByTxid === tx.getId())).toBe(true);
  expect(reserved.transactions[0].confirmations).toBe(0);
  expect(reserved.spendableUtxos.some((c) => c.txid === tx.getId())).toBe(false);
});
it('fails closed on unavailable entropy, cancellation and wrong-network codes', async () => {
  const { state, plan, base } = await fixture(),
    controller = new AbortController();
  controller.abort();
  await expect(prepareBip375Locally(plan, state, controller.signal)).rejects.toThrow();
  const pendingController = new AbortController(),
    pending = prepareBip375Locally(plan, state, pendingController.signal);
  pendingController.abort();
  await expect(pending).rejects.toThrow();
  vi.stubGlobal('crypto', {
    getRandomValues: () => {
      throw new Error('entropy unavailable');
    },
  });
  try {
    await expect(prepareBip375Locally(plan, state)).rejects.toThrow('entropy');
  } finally {
    vi.unstubAllGlobals();
  }
  expect(() =>
    createWalletBip375Plan(
      {
        payments: [{ address: base, amountSat: 1, source: 'manual-address', original: '' }],
        utxos: state.spendableUtxos,
        feeRateSatVb: 1,
      },
      { ...state, network: 'regtest' },
    ),
  ).toThrow('network');
  expect(state.transactions).toHaveLength(0);
});
it('rejects invalid derivation hash scalars instead of reducing them modulo n', () => {
  const scalar = vi.spyOn(resources, 'taggedHash');
  try {
    for (const hash of [0n, secp.SECP256K1_ORDER, secp.SECP256K1_ORDER + 1n]) {
      scalar.mockReturnValue(scalarToBytes32(hash));
      expect(() => computeInputHash([{ txid: '11'.repeat(32), vout: 0 }], Point.BASE)).toThrow('scalar');
      expect(() =>
        deriveOutputScriptsForScanKey(Point.BASE.toBytes(true), 1n, [
          { outputIndex: 0, scanKey: Point.BASE.toBytes(true), spendKey: Point.BASE.toBytes(true) },
        ]),
      ).toThrow('scalar');
    }
  } finally {
    scalar.mockRestore();
  }
});
it('accepts proven per-input offline shares and canonical finalized witnesses, rejects ambiguous/default signatures', async () => {
  const { state, plan } = await fixture(),
    complete = await prepareBip375Locally(plan, state),
    raw = await signPsbtLocallyOrThrow(complete, state),
    tx = Transaction.fromHex(raw);
  const e = parsePsbtEnvelope(complete.psbtBase64),
    scanKeys = e.globalMap.entries.filter((x) => x.keyType === 7).map((x) => x.keyData);
  e.globalMap.entries = e.globalMap.entries.filter((x) => ![7, 8].includes(x.keyType));
  e.inputMaps.forEach((m, i) => {
    const secret = deriveSigningSecret(state.spendableUtxos[i], state.walletKey);
    try {
      if (Point.BASE.multiply(secp.secretToScalar(secret, 'test key')).toBytes(true)[0] === 3)
        secret.set(scalarToBytes32(mod(-secp.secretToScalar(secret, 'test key'))));
      for (const scan of scanKeys)
        m.entries.push(
          { keyType: 0x1d, keyData: scan, value: ecc.pointMultiply(scan, secret, true)! },
          {
            keyType: 0x1e,
            keyData: scan,
            value: generateDleqProof({ secret, basePoint: scan, auxRand: new Uint8Array(32).fill(7) }),
          },
        );
      m.entries.push({
        keyType: 0x08,
        keyData: new Uint8Array(),
        value: new Uint8Array([1, 65, ...tx.ins[i].witness[0]]),
      });
    } finally {
      secret.fill(0);
    }
  });
  const accepted = acceptCompletedBip375(serializeBip375(e), plan);
  expect(validateBip375Psbt(accepted.psbtBase64).verifiedDleqProofs).toBe(6);
  expect(verifyLocalSignedTransaction(bip375Transaction(accepted, true).toHex(), accepted, state).toHex()).toBe(raw);
  e.inputMaps[0].entries.push({ keyType: 0x13, keyData: new Uint8Array(), value: tx.ins[0].witness[0] });
  expect(() => bip375Transaction(acceptCompletedBip375(serializeBip375(e), plan), true)).toThrow('ambiguous');
  e.inputMaps[0].entries = e.inputMaps[0].entries.filter((x) => x.keyType !== 8);
  e.inputMaps[0].entries.find((x) => x.keyType === 0x13)!.value = tx.ins[0].witness[0].subarray(0, 64);
  expect(() => acceptCompletedBip375(serializeBip375(e), plan)).toThrow('SIGHASH_ALL');
});
it('assigns continuous k values when base, labeled recipients and automatic change share the wallet scan key', async () => {
  const state = stateFixture(),
    base = silentPaymentAddressForLabel(wallet, 0),
    label = silentPaymentAddressForLabel(wallet, 4);
  const plan = createWalletBip375Plan(
    {
      payments: [label, base, label].map((address) => ({
        address,
        amountSat: 10000,
        source: 'manual-address',
        original: address,
      })),
      utxos: state.spendableUtxos,
      feeRateSatVb: 2,
    },
    state,
  );
  const complete = await prepareBip375Locally(plan, state),
    sum = secp.sumPoints(complete.selectedUtxos.map((c) => secp.liftXOnlyEven(hexToBytes(c.scriptPubKey).subarray(2)))),
    point = sum.multiply(computeInputHash(complete.selectedUtxos, sum)).toBytes(true);
  const matches = await new ReceiveScanner(wallet, CLIENT_SCAN_POLICY, [3]).scanScripts(
    bytesToHex(point),
    complete.expectedOutputs.map((o) => o.scriptPubKey),
  );
  expect(matches).toHaveLength(4);
  expect(matches.map((m) => m.k).sort()).toEqual([0, 1, 2, 3]);
  expect(matches.filter((m) => m.isChange)).toHaveLength(1);
  expect(validateBip375Psbt(complete.psbtBase64).verifiedDleqProofs).toBe(1);
});
it('uses Silent Payment change for ordinary recipients and supports exact-value sends without change', async () => {
  const { state, base, ordinary } = await fixture();
  const ordinaryPlan = createWalletBip375Plan(
    {
      payments: [{ address: ordinary, amountSat: 10000, source: 'manual-address', original: ordinary }],
      utxos: state.spendableUtxos,
      feeRateSatVb: 2,
    },
    state,
  );
  expect(ordinaryPlan.expectedOutputs[0].silentPaymentInfo).toBeUndefined();
  expect(ordinaryPlan.expectedOutputs[1].silentPaymentLabel).toBe(0);
  const noChange = createWalletBip375Plan(
    {
      payments: [{ address: base, amountSat: 29672, source: 'manual-address', original: base }],
      utxos: state.spendableUtxos,
      feeRateSatVb: 2,
    },
    state,
  );
  expect(noChange.changeSat).toBe(0);
  expect(noChange.expectedOutputs).toHaveLength(1);
  const ready = await prepareBip375Locally(noChange, state);
  expect(verifyLocalSignedTransaction(await signPsbtLocallyOrThrow(ready, state), ready, state).outs).toHaveLength(1);
});

// Exercise actual signed recipient scripts rather than just the PSBT metadata.
it.each([
  ['P2PKH', `76a914${'11'.repeat(20)}88ac`],
  ['P2SH', `a914${'22'.repeat(20)}87`],
  ['P2WPKH', `0014${'33'.repeat(20)}`],
  ['P2WSH', `0020${'44'.repeat(32)}`],
  ['P2TR', `5120${bytesToHex(Point.BASE.toBytes(true).subarray(1))}`],
])('signs a standard %s recipient while preserving private change', async (_type, scriptHex) => {
  const state = stateFixture();
  const address = bitcoinAddress.fromOutputScript(hexToBytes(scriptHex), networks.bitcoin);
  const plan = createWalletBip375Plan(
    { payments: [{ address, amountSat: 10000 }], utxos: state.spendableUtxos, feeRateSatVb: 2 },
    state,
  );
  expect(plan.expectedOutputs[0]).toMatchObject({ scriptPubKey: scriptHex, amountSat: 10000 });
  expect(plan.expectedOutputs[0].silentPaymentInfo).toBeUndefined();
  expect(plan.expectedOutputs[1].silentPaymentLabel).toBe(0);
  const completed = await prepareBip375Locally(plan, state);
  const tx = verifyLocalSignedTransaction(await signPsbtLocallyOrThrow(completed, state), completed, state);
  expect(bytesToHex(tx.outs[0].script)).toBe(scriptHex);
  expect(tx.outs[0].value).toBe(10000n);
  expect(tx.outs[1].value).toBe(BigInt(plan.changeSat));
  expect(completed.expectedOutputs[1].scriptPubKey).toMatch(/^5120[0-9a-f]{64}$/);
});

it('signs a standard recipient without change or Silent Payment ECDH shares', async () => {
  const state = stateFixture();
  const address = payments.p2wpkh({ hash: new Uint8Array(20).fill(5) }).address!;
  const plan = createWalletBip375Plan(
    { payments: [{ address, amountSat: 29672 }], utxos: state.spendableUtxos, feeRateSatVb: 2 },
    state,
  );
  expect(plan.changeSat).toBe(0);
  expect(plan.containsSilentPaymentOutputs).toBe(false);
  const completed = await prepareBip375Locally(plan, state);
  expect(validateBip375Psbt(completed.psbtBase64).verifiedDleqProofs).toBe(0);
  const tx = verifyLocalSignedTransaction(await signPsbtLocallyOrThrow(completed, state), completed, state);
  expect(tx.outs).toHaveLength(1);
  expect(bitcoinAddress.fromOutputScript(tx.outs[0].script, networks.bitcoin)).toBe(address);
});
