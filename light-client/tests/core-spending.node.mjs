import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as ecc from 'tiny-secp256k1';
import { planOfflineSpend, acceptOfflinePsbt } from '../packages/wallet/examples/offline-psbt.mjs';
import {
  initializeSpendingEcc,
  parsePsbtEnvelope,
  serializeBip375,
  psbtEntry,
  computeEcdhShare,
  completeBip375Plan,
  signKeyPathPlan,
  readReplacementTransaction,
  createChangeOnlyReplacement,
  commitSignedIntent,
  broadcastCommittedTransaction,
} from '@silent-payments/wallet/spending';
import { Point, scalarToBytes32, bech32mEncode, convertBits } from 'sp-light-client-core/crypto';
import { generateDleqProof } from '@silent-payments/wallet/spending';
import { bytesToHex, concatBytes } from '@bitcoindata/common';
initializeSpendingEcc(ecc);
const inputKey = scalarToBytes32(1n),
  inputPub = Point.BASE.toBytes(true);
const scan = Point.BASE.multiply(3n).toBytes(true),
  spend = Point.BASE.multiply(5n).toBytes(true);
const change = Point.BASE.multiply(7n).toBytes(true);
const address = bech32mEncode('tsp', [0, ...convertBits([...scan, ...spend], 8, 5, true)]);
const coin = {
  id: 'coin',
  txid: '11'.repeat(32),
  vout: 0,
  valueSat: 100000,
  scriptPubKey: '5120' + bytesToHex(inputPub.subarray(1)),
  confirmed: true,
  labelId: 0,
  derivedPrivateKey: 'host-secret-must-not-be-exported',
};
const request = {
  args: { payments: [{ address, amountSat: 20000 }], utxos: [coin], feeRateSatVb: 2 },
  context: { network: 'regtest', change: { scanPublicKey: bytesToHex(scan), spendPublicKey: bytesToHex(change) } },
};
const signer = {
  verified: 0,
  verifySchnorr(hash, key, signature) {
    this.verified++;
    return ecc.verifySchnorr(hash, key, signature);
  },
  sign(hash, coin) {
    assert.deepEqual(Object.keys(coin).sort(), ['scriptPubKey', 'txid', 'valueSat', 'vout']);
    return ecc.signSchnorr(hash, inputKey, new Uint8Array(32).fill(17));
  },
};
async function complete(plan, signal) {
  return completeBip375Plan(
    plan,
    (scanKey) => ({
      share: computeEcdhShare(inputKey, scanKey),
      proof: generateDleqProof({ secret: inputKey, basePoint: scanKey, auxRand: new Uint8Array(32).fill(9) }),
    }),
    signal,
  );
}
async function completedResponse(plan) {
  const completed = await complete(plan),
    raw = await signKeyPathPlan(completed, completed.selectedUtxos, signer);
  const envelope = parsePsbtEnvelope(completed.psbtBase64),
    tx = readReplacementTransaction(raw);
  envelope.inputMaps[0].entries.push(psbtEntry(0x13, tx.ins[0].witness[0]));
  return serializeBip375(envelope);
}

test('public watch-only BIP375 planning exports no host key material and binds recipient/change amounts', () => {
  const plan = planOfflineSpend(request);
  assert.equal(plan.psbtVersion, 2);
  assert.equal(plan.expectedOutputs.length, 2);
  assert.equal(plan.expectedOutputs[1].silentPaymentLabel, 0);
  assert.equal(plan.expectedOutputs[0].silentPaymentInfo, bytesToHex(concatBytes(scan, spend)));
  assert.ok(!JSON.stringify(plan).includes(coin.derivedPrivateKey));
  assert.equal(plan.expectedOutputs.reduce((s, o) => s + o.amountSat, 0) + plan.feeSat, coin.valueSat);
  assert.throws(
    () =>
      planOfflineSpend({
        ...request,
        args: { ...request.args, utxos: [{ ...coin, reservedByTxid: '22'.repeat(32) }] },
      }),
    /unavailable/,
  );
});

test('offline signer response verifies DLEQ, frozen intent and Schnorr signatures before emitting a transaction', async () => {
  const plan = planOfflineSpend(request),
    response = await completedResponse(plan);
  const result = acceptOfflinePsbt(plan, response, ecc.verifySchnorr);
  assert.match(result.txid, /^[0-9a-f]{64}$/);
  assert.equal(result.feeSat, plan.feeSat);
  const changed = structuredClone(plan);
  changed.expectedOutputs[0].amountSat++;
  assert.throws(() => acceptOfflinePsbt(changed, response, ecc.verifySchnorr), /changed/);
  const bad = parsePsbtEnvelope(response);
  bad.inputMaps[0].entries.find((e) => e.keyType === 0x13).value[0] ^= 1;
  assert.throws(() => acceptOfflinePsbt(plan, serializeBip375(bad), ecc.verifySchnorr), /Schnorr/);
});

test('public replacement/signing workflow waits for the durable ACK and keeps original inputs/scripts', async () => {
  const original = await complete(planOfflineSpend(request));
  const raw = await signKeyPathPlan(original, original.selectedUtxos, signer);
  const replacement = createChangeOnlyReplacement(raw, original.selectedUtxos, 1, 1000, 'regtest');
  assert.equal(replacement.feeSat, original.feeSat + 1000);
  assert.deepEqual(
    replacement.expectedOutputs.map((o) => o.scriptPubKey),
    original.expectedOutputs.map((o) => o.scriptPubKey),
  );
  assert.equal(replacement.expectedOutputs[0].amountSat, original.expectedOutputs[0].amountSat);
  const signed = await signKeyPathPlan(replacement, replacement.selectedUtxos, signer);
  const mutable = structuredClone(replacement);
  let signatureEntered, releaseSignature;
  const signingStarted = new Promise((resolve) => {
    signatureEntered = resolve;
  });
  const ownedJob = signKeyPathPlan(mutable, mutable.selectedUtxos, {
    verifySchnorr: ecc.verifySchnorr,
    sign(hash) {
      signatureEntered();
      return new Promise((resolve) => {
        releaseSignature = () => resolve(ecc.signSchnorr(hash, inputKey, new Uint8Array(32).fill(19)));
      });
    },
  });
  await signingStarted;
  mutable.expectedOutputs[0].amountSat++;
  releaseSignature();
  const isolated = readReplacementTransaction(await ownedJob);
  assert.equal(Number(isolated.outs[0].value), replacement.expectedOutputs[0].amountSat);
  let state = { revision: 0, raw: undefined },
    ack,
    started,
    posted = 0;
  const writing = new Promise((resolve) => {
    started = resolve;
  });
  const durable = new Promise((resolve) => {
    ack = resolve;
  });
  const store = {
    current: () => state,
    validateScope() {},
    isCurrent: (saved, latest) => saved === latest,
    async persist(next) {
      state = next;
      started();
      return durable;
    },
  };
  const pending = broadcastCommittedTransaction(signed, {
    commit: (_id, bytes) => commitSignedIntent(store, (before) => ({ ...before, raw: bytes })),
    async broadcast(bytes) {
      posted++;
      assert.equal(bytes, signed);
      return { txid: readReplacementTransaction(bytes).getId() };
    },
  });
  await writing;
  assert.equal(posted, 0);
  ack(true);
  assert.equal((await pending).txid, readReplacementTransaction(signed).getId());
  assert.equal(posted, 1);
});

test('failed or stale commits cannot relay, and cancellation cannot publish stalled signer/share results', async () => {
  const plan = await complete(planOfflineSpend(request)),
    raw = await signKeyPathPlan(plan, plan.selectedUtxos, signer);
  for (const mode of ['failed', 'stale']) {
    let state = { revision: 0 },
      posted = false;
    const store = {
      current: () => state,
      validateScope() {},
      isCurrent: (saved, latest) => saved === latest,
      async persist(next) {
        state = mode === 'stale' ? { revision: 1 } : next;
        return mode !== 'failed';
      },
    };
    await assert.rejects(
      broadcastCommittedTransaction(raw, {
        commit: () => commitSignedIntent(store, (s) => ({ ...s })),
        async broadcast() {
          posted = true;
          return { txid: readReplacementTransaction(raw).getId() };
        },
      }),
      mode === 'failed' ? /could not be saved/ : /changed/,
    );
    assert.equal(posted, false);
  }
  let reserved;
  const uncertain = {
    current: () => reserved,
    validateScope() {},
    isCurrent: (saved, latest) => saved === latest,
    async persist(next) {
      reserved = next;
      return true;
    },
  };
  await assert.rejects(
    broadcastCommittedTransaction(raw, {
      commit: () => commitSignedIntent(uncertain, () => ({ raw })),
      async broadcast() {
        return { txid: '00'.repeat(32) };
      },
    }),
    /identity mismatch/,
  );
  assert.equal(reserved.raw, raw); // An uncertain relay never unlocks the saved intent.
  const controller = new AbortController();
  let entered;
  const signing = new Promise((resolve) => {
    entered = resolve;
  });
  const stalled = signKeyPathPlan(
    plan,
    plan.selectedUtxos,
    {
      verifySchnorr: ecc.verifySchnorr,
      sign: () => {
        entered();
        return new Promise(() => {});
      },
    },
    controller.signal,
  );
  const rejected = assert.rejects(stalled);
  await signing;
  controller.abort();
  await rejected;
  const shareController = new AbortController();
  let shareEntered;
  const sharing = new Promise((resolve) => {
    shareEntered = resolve;
  });
  const share = completeBip375Plan(
    planOfflineSpend(request),
    () => {
      shareEntered();
      return new Promise(() => {});
    },
    shareController.signal,
  );
  const shareRejected = assert.rejects(share);
  await sharing;
  shareController.abort();
  await shareRejected;
});
