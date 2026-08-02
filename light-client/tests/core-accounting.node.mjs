import { verifyFullBlock } from 'sp-light-client-core/scanning';
import { ProcessingBudget } from 'sp-light-client/resources';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  applyConfirmedWalletBlock,
  reconcileWalletAccounting,
  collectReservations,
  restoreReservations,
  rewindWalletAccounting,
} from '@silent-payments/wallet/accounting';
import { hexToBytes } from '@bitcoindata/common';
const fixture = JSON.parse(
  readFileSync(process.argv[2] ?? new URL('./fixtures/accounting-observation.json', import.meta.url), 'utf8'),
);
const observedAt = '2026-10-21T12:00:00.000Z';
function initial() {
  return {
    walletOutputs: fixture.outputs.map(({ silentPayment, ...confirmedOutput }) => ({
      uid: confirmedOutput.tid,
      status: 'tracked',
      addedAt: observedAt,
      silentPayment,
      confirmedOutput,
    })),
    spendableUtxos: [],
    transactions: [],
    wallet: { balanceSat: 0 },
    local: {},
    tip: { height: fixture.light.height, block_hash: fixture.light.block_hash },
    hostMetadata: { name: 'independent host' },
  };
}
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('public accounting consumes minimal preverified observations, preserves host fields and keeps reservations authoritative', () => {
  const before = freeze(initial());
  const accounted = applyConfirmedWalletBlock(
    before,
    fixture.light,
    verifyFullBlock(fixture.light, hexToBytes(fixture.raw)),
    observedAt,
  );
  assert.equal(before.wallet.balanceSat, 0);
  assert.equal(accounted.hostMetadata, before.hostMetadata);
  assert.equal(accounted.wallet.balanceSat, 3000);
  assert.deepEqual(
    accounted.spendableUtxos.map((u) => u.valueSat),
    [1000, 2000],
  );
  assert.equal(accounted.transactions.length, 1);
  const id = accounted.spendableUtxos[0].id;
  const reserved = reconcileWalletAccounting({ ...accounted, recovery: { reservations: [[id, '11'.repeat(32)]] } });
  assert.equal(reserved.wallet.balanceSat, 2000);
  assert.equal(reserved.spendableUtxos[0].reservedByTxid, '11'.repeat(32));
  const gated = reconcileWalletAccounting({
    ...reserved,
    reorgPending: { ancestor: 41, height: 43, hash: '22'.repeat(32), reservations: [] },
  });
  assert.equal(gated.wallet.balanceSat, 0);
  assert.equal(gated.spendableUtxos.length, 0);
  const reservations = collectReservations(reserved, new ProcessingBudget());
  assert.equal(reservations.get(id), '11'.repeat(32));
  const reset = rewindWalletAccounting(
    reserved,
    {
      startHeight: fixture.light.height,
      ancestor: fixture.light.height - 1,
      hashAt: () => fixture.light.block_hash,
    },
    new ProcessingBudget(),
  );
  assert.equal(reset.walletOutputs.length, 0);
  assert.equal(reset.spendableUtxos.length, 0);
  assert.equal(reset.transactions.length, 0);
  const restored = restoreReservations(accounted, reservations);
  assert.equal(restored.wallet.balanceSat, 2000);
  assert.equal(restored.walletOutputs[0].reservedByTxid, '11'.repeat(32));
});

test('public accounting replays deterministically and a missing body or failed proof never creates spendability', () => {
  const before = freeze(initial()),
    raw = hexToBytes(fixture.raw),
    verified = verifyFullBlock(fixture.light, raw);
  const apply = () => applyConfirmedWalletBlock(before, fixture.light, verified, observedAt);
  assert.deepEqual(apply(), apply());
  assert.equal(apply().wallet.lastOnlineAt, observedAt);
  const skipped = applyConfirmedWalletBlock(before, fixture.light, undefined, observedAt);
  assert.equal(skipped.wallet.balanceSat, 0);
  assert.equal(skipped.walletOutputs[0].verifiedThroughHeight, undefined);
  const bad = raw.slice();
  bad[bad.length - 1] ^= 1;
  assert.throws(() => verifyFullBlock(fixture.light, bad));
  assert.throws(() => applyConfirmedWalletBlock(before, fixture.light, { ...verified }, observedAt), /not verified/);
  assert.throws(
    () =>
      applyConfirmedWalletBlock(
        before,
        { ...fixture.light, first_tid: fixture.light.first_tid + 1 },
        verified,
        observedAt,
      ),
    /context mismatch/,
  );
  assert.throws(() => applyConfirmedWalletBlock(before, fixture.light, verified, 'bad clock'), /observation time/);
  const next = apply();
  assert.throws(() => applyConfirmedWalletBlock(next, fixture.light, verified, observedAt), /continuity/);
  assert.deepEqual(before, initial());
});
