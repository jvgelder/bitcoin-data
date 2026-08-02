import { afterEach, expect, it, vi } from 'vitest';
import { WALLET_BLOCK_TIMEOUT_MS } from 'sp-light-client/resources';
import { Point } from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';
import { prepareWalletPage } from './walletPage';
import { initialLightClientState } from '../wallet/lightClientState';
import {
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
} from '../../packages/sp-light-client-core/tests/support/block';

const point = bytesToHex(Point.BASE.multiply(11n).toBytes(true));
afterEach(() => vi.useRealTimers());

it('enforces the block deadline even when a download callback ignores cancellation', async () => {
  vi.useFakeTimers();
  const output = {
    uid: 501,
    status: 'tracked' as const,
    addedAt: '',
    silentPayment: {
      scanPoint: point,
      k: 0,
      isChange: false,
      spendTweak: '01'.repeat(32),
      outputPublicKey: point,
    },
    confirmedOutput: {
      tid: 501,
      txid: '11'.repeat(32),
      vout: 0,
      valueSat: 1,
      scriptPubKey: `5120${'01'.repeat(32)}`,
      creationHeight: 42,
      creationBlockHash: '22'.repeat(32),
      coinbase: false,
    },
  };
  const state = { ...initialLightClientState, walletOutputs: [output] };
  const block = lightFor(makeBlock([coinbase(43)]), 43, 502, [], [501]);
  const fetch = vi.fn(() => new Promise<Uint8Array>(() => {}));
  const pending = prepareWalletPage(
    state,
    [block],
    undefined,
    verifiedBlockFetcher(fetch),
    new AbortController().signal,
  );
  const rejection = expect(pending).rejects.toThrow('block processing timeout');
  await vi.advanceTimersByTimeAsync(WALLET_BLOCK_TIMEOUT_MS + 1);
  await rejection;
  expect(state.local.lastHeight).toBeUndefined();
});

it('processes a compact confirmed page with more than five million spent IDs', async () => {
  const blocks: ReturnType<typeof lightFor>[] = [];
  let previous = '00'.repeat(32);
  for (let i = 0; i < 81; i++) {
    const height = 42 + i;
    const light = lightFor(makeBlock([coinbase(height)], previous, i + 1), height, 65535 + i, []);
    // Synthetic decoder-valid dense stream; no wallet IDs are tracked.
    light.spent_count = 65535;
    light.spent_ids = new Uint8Array(Buffer.from('ff'.repeat(8191) + 'fe', 'hex'));
    light.spent_id_bytes = 8192;
    blocks.push(light);
    previous = light.block_hash;
  }
  const fetch = vi.fn(() => Promise.reject(new Error('unexpected download')));
  const next = await prepareWalletPage(
    initialLightClientState,
    blocks,
    undefined,
    verifiedBlockFetcher(fetch),
    new AbortController().signal,
  );
  expect(next.local.lastHeight).toBe(122);
  expect(next.local.totalSpentIds).toBe(81 * 65535);
  expect(fetch).not.toHaveBeenCalled();
});
