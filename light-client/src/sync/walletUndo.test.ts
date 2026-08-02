import { CLIENT_HEADER_POLICY } from 'sp-light-client/resources';
import { expect, it } from 'vitest';
import { DEFAULT_TRUSTED_CHECKPOINTS, bootstrapRollingHeaderChain } from 'sp-light-client/headers';
import { parseHeader } from 'bitcoin-headers';
import { sequence } from '../../packages/bitcoin-headers/tests/support/headers';
import { initialLightClientState } from '../wallet/lightClientState';
import type { LightClientState } from '../wallet/types';
import { rememberWalletBoundary, rollbackWalletTail } from './walletUndo';

it('restores an orphaned spend from retained ownership data without a scan key', async () => {
  const raws = sequence(13);
  const hashAt = (height: number) => parseHeader(raws[height]).hash;
  const chain = await bootstrapRollingHeaderChain(
    'regtest',
    CLIENT_HEADER_POLICY,
    DEFAULT_TRUSTED_CHECKPOINTS.regtest,
    [
      {
        getBlockHashByHeight: async (height) => hashAt(height),
        getHeadersEndingAt: async () => [{ height: 0, hash: hashAt(0), raw: raws[0] }],
      },
    ],
    new AbortController().signal,
  );
  const ancestor = 11;
  for (const raw of raws.slice(1, ancestor + 1)) chain.append(raw);
  const point = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  const state: LightClientState = {
    ...initialLightClientState,
    network: 'regtest',
    walletKey: undefined,
    minimumConfirmations: 3,
    tip: { height: ancestor, block_hash: hashAt(ancestor) },
    local: { ...initialLightClientState.local, lastHeight: ancestor, lastBlockHash: hashAt(ancestor) },
    walletAccountingHead: { height: ancestor, hash: hashAt(ancestor), nextTid: 2 },
    walletOutputs: [
      {
        uid: 1,
        status: 'tracked',
        addedAt: '2026-01-01T00:00:00Z',
        verifiedThroughHeight: ancestor,
        confirmedOutput: {
          tid: 1,
          txid: '11'.repeat(32),
          vout: 0,
          valueSat: 1000,
          scriptPubKey: `5120${point.slice(2)}`,
          creationHeight: 2,
          creationBlockHash: hashAt(2),
          coinbase: false,
        },
        silentPayment: {
          scanPoint: point,
          k: 0,
          isChange: false,
          spendTweak: '01'.padStart(64, '0'),
          outputPublicKey: point,
        },
      },
    ],
    headerVerification: chain.snapshot(),
  };
  const undo = rememberWalletBoundary(state);
  chain.append(raws[12]);
  const spent: LightClientState = {
    ...state,
    local: { ...state.local, lastHeight: 12, lastBlockHash: hashAt(12) },
    walletAccountingHead: { height: 12, hash: hashAt(12), nextTid: 3 },
    headerVerification: chain.snapshot(),
    walletUndo: undo,
    walletOutputs: [
      {
        ...state.walletOutputs[0],
        status: 'confirmed-spent',
        spendSignalHeight: 12,
        lastSeenSpentIdHeight: 12,
        confirmedSpendingBlock: { height: 12, hash: hashAt(12), txid: '22'.repeat(32) },
      },
    ],
  };
  const restored = rollbackWalletTail(spent, ancestor, hashAt(ancestor));
  expect(restored?.wallet.balanceSat).toBe(1000);
  expect(restored?.walletOutputs[0].status).toBe('tracked');
  expect(restored?.walletOutputs[0].confirmedSpendingBlock).toBeUndefined();
  expect(restored?.walletAccountingHead?.nextTid).toBe(2);
  expect(rollbackWalletTail(spent, 10, hashAt(10))).toBeUndefined();
});
