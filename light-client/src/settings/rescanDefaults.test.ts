import { expect, it } from 'vitest';
import { defaultRescanHeight } from './rescanDefaults';
import { initialLightClientState } from '../wallet/lightClientState';
import { setNetwork } from '../sync/syncState';

it('defaults rescans to Taproot activation without changing explicit sync start', () => {
  expect(initialLightClientState.settings.rescanHeight).toBe(709_632);
  const testnet = setNetwork(initialLightClientState, 'testnet3');
  expect(testnet.settings.rescanHeight).toBe(2_011_968);
  expect(testnet.settings.startHeight).toBe(0);
  for (const network of ['testnet4', 'signet', 'regtest'] as const) expect(defaultRescanHeight(network)).toBe(0);
});
