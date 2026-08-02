import { expect, it } from 'vitest';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { ReceiveScanner, scanReceiveBlock } from 'sp-light-client-core/scanning';
import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { summarizeBlock } from 'sp-light-client/client';
import {
  verifiedScanFetcher,
  coinbase,
  lightFor,
  makeBlock,
  spend,
} from '../../packages/sp-light-client-core/tests/support/block';
import { fixture, output, scanPoint, wallet } from '../../packages/sp-light-client-core/tests/support/receive';
import { applyReceiveScans } from '../wallet/outputTrackingState';
import { initialLightClientState } from '../wallet/lightClientState';
import { applyBlocks } from './syncState';

it('continues past a dust match and records same-block spends without creating spendable balance', async () => {
  const scripts = [output(0).script, output(1, 3).script];
  const { tx } = fixture(scripts);
  const block = makeBlock([coinbase(), tx, spend(tx)]);
  const light = lightFor(block, 42, 500, scripts, [501]);
  light.tweaks = packTweakEntries([{ output_count: 2, tweak: scanPoint }]);
  const result = await scanReceiveBlock(
    light,
    new ReceiveScanner(wallet, CLIENT_SCAN_POLICY, [3]),
    verifiedScanFetcher(light, async () => block.toBuffer()),
  );
  expect(result.outputs.map((o) => o.silentPayment.k)).toEqual([0, 1]);
  const state = applyBlocks(
    applyReceiveScans(initialLightClientState, [result]),
    [summarizeBlock(light)],
    [{ height: 42, spentIds: [501] }],
  );
  expect(state.walletOutputs.map((o) => o.status)).toEqual(['confirmed-spent', 'tracked']);
  expect(state.wallet.balanceSat).toBe(initialLightClientState.wallet.balanceSat);
  expect(state.spendableUtxos).toEqual(initialLightClientState.spendableUtxos);
  expect(applyReceiveScans(state, [result]).walletOutputs).toEqual(state.walletOutputs);
  const conflicting = { ...result, outputs: [{ ...result.outputs[0], txid: 'ab'.repeat(32) }] };
  expect(() => applyReceiveScans(state, [conflicting])).toThrow('already bound');
});
