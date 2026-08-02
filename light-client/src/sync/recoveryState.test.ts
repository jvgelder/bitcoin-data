import { expect, it } from 'vitest';
import { applyBlocks } from './syncState';
import { confirmRecoveredSpend, trackRecoveredOutputs, trackUid } from '../wallet/outputTrackingState';
import { initialLightClientState } from '../wallet/lightClientState';
import { summarizeBlock } from 'sp-light-client/client';
import {
  coinbase,
  lightFor,
  makeBlock,
  payment,
  scriptA,
  spend,
} from '../../packages/sp-light-client-core/tests/support/block';

it('requires an exact recovered outpoint to confirm a spend', () => {
  const parent = payment();
  const first = makeBlock([coinbase(), parent]);
  const second = makeBlock([coinbase(43), spend(parent)], first.getId(), 2);
  const light = lightFor(second, 43, 504, [], [501]);
  const watched = trackUid(initialLightClientState, 501);
  expect(() => confirmRecoveredSpend(watched, 501, light, second.toBuffer())).toThrow('exact outpoint');
  const recovered = trackRecoveredOutputs(watched, lightFor(first), first.toBuffer(), [scriptA]);
  const confirmed = confirmRecoveredSpend(recovered, 501, light, second.toBuffer());
  expect(confirmed.walletOutputs.find((output) => output.uid === 501)?.status).toBe('confirmed-spent');
  expect(confirmed.walletOutputs.find((output) => output.uid === 501)?.confirmedSpendingBlock?.hash).toBe(
    second.getId(),
  );
  expect(() => confirmRecoveredSpend(recovered, 502, light, second.toBuffer())).toThrow('does not spend');
});

it('keeps recovery and light spent signals out of spendable balance', () => {
  const block = makeBlock([coinbase(), payment()]);
  const light = lightFor(block);
  const recovered = trackRecoveredOutputs(initialLightClientState, light, block.toBuffer(), [scriptA]);
  expect(recovered.walletOutputs.map((output) => output.uid)).toEqual([501, 502]);
  expect(recovered.spendableUtxos).toEqual(initialLightClientState.spendableUtxos);
  expect(recovered.wallet.balanceSat).toBe(initialLightClientState.wallet.balanceSat);
  const signalled = applyBlocks(recovered, [summarizeBlock(light)], [{ height: 42, spentIds: [501] }]);
  expect(signalled.walletOutputs[0].status).toBe('spend-signal');
  expect(signalled.walletOutputs[0].confirmedSpendingBlock).toBeUndefined();
  expect(signalled.spendableUtxos).toEqual(recovered.spendableUtxos);
});

it('handles same-block spends and rejects rebinding a canonical tID', () => {
  const parent = payment();
  const block = makeBlock([coinbase(), parent, spend(parent)]);
  const light = lightFor(block);
  const recovered = trackRecoveredOutputs(initialLightClientState, light, block.toBuffer(), [scriptA]);
  expect(recovered.walletOutputs[0].status).toBe('confirmed-spent');
  const conflicting = makeBlock([coinbase(43), payment()], '00'.repeat(32), 2);
  expect(() => trackRecoveredOutputs(recovered, lightFor(conflicting), conflicting.toBuffer(), [scriptA])).toThrow(
    'already bound',
  );
});
