import { CLIENT_HEADER_POLICY } from 'sp-light-client/resources';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_TRUSTED_CHECKPOINTS } from 'sp-light-client/headers';
import { RollingHeaderChain, parseHeader, type RollingHeaderSnapshot } from 'bitcoin-headers';
import { sequence } from '../../packages/bitcoin-headers/tests/support/headers';
import { coinbase, lightFor, makeBlock } from '../../packages/sp-light-client-core/tests/support/block';
import { headerProvider } from '../../tests/support/headerProvider';
import { verifyWalletHeaders } from './rollingWalletHeaders';
import { setupWalletDatabase, saveWalletSnapshot, loadWalletSnapshot } from '../storage/walletTestSupport';
import { restoreWalletSnapshot } from '../storage/walletPersistence';
import { initialLightClientState } from '../wallet/lightClientState';
import { progressScope } from '../storage/persistence';
import { parseCoreAnchor } from '../settings/trustedAnchor';

const trusted = DEFAULT_TRUSTED_CHECKPOINTS.regtest;
const providers = [{ name: 'independent', url: 'https://headers.example' }];
afterEach(() => vi.unstubAllGlobals());

it('persists and resumes an interrupted header-only gap without advancing accounting', async () => {
  setupWalletDatabase();
  const raws = sequence(132);
  const hash = (height: number) => parseHeader(raws[height]).hash;
  const archive = { network: 'regtest' as const, startHeight: 131, startBlockHash: hash(131), firstTid: 0 };
  const light = {
    ...lightFor(makeBlock([coinbase()])),
    height: 131,
    block_hash: hash(131),
    previous_block_hash: hash(130),
  };
  const state = {
    ...initialLightClientState,
    network: archive.network,
    archiveIdentity: archive,
    progressScope: progressScope(archive),
    settings: { ...initialLightClientState.settings, startHeight: 131, rescanHeight: 131 },
    trustedAnchor: trusted,
  };
  const controller = new AbortController();
  const saved: RollingHeaderSnapshot[] = [];
  vi.stubGlobal('fetch', headerProvider(raws));
  await expect(
    verifyWalletHeaders(archive, undefined, [light], providers, [], controller.signal, trusted, async (snapshot) => {
      saved.push(snapshot);
      const chain = RollingHeaderChain.restore('regtest', CLIENT_HEADER_POLICY, trusted, snapshot);
      expect(
        await saveWalletSnapshot({
          ...state,
          headerVerification: snapshot,
          headerCheckpoint: {
            height: chain.height,
            hash: chain.hashAt(chain.height),
            work: chain.chainWork.toString(16),
          },
        }),
      ).toBe(true);
      controller.abort(new Error('interrupted'));
    }),
  ).rejects.toThrow('interrupted');
  expect(saved).toHaveLength(1);
  const restored = restoreWalletSnapshot(state, archive, (await loadWalletSnapshot(state.progressScope))!);
  expect(restored.local.lastHeight).toBeUndefined();
  expect(restored.walletAccountingHead).toBeUndefined();
  expect(restored.headerVerification).toEqual(saved[0]);
  const batches: number[] = [];
  vi.stubGlobal(
    'fetch',
    headerProvider(raws, (height) => batches.push(height)),
  );
  const resumed = await verifyWalletHeaders(
    archive,
    restored.headerVerification,
    [light],
    providers,
    [],
    new AbortController().signal,
    trusted,
    async () => undefined,
  );
  expect(Math.min(...batches)).toBe(110);
  expect(RollingHeaderChain.restore('regtest', CLIENT_HEADER_POLICY, trusted, resumed!).hashAt(131)).toBe(hash(131));
});

it('accepts explicit Core retarget anchors and rejects non-boundary heights', () => {
  const raw = sequence(145)[144],
    h = parseHeader(raw);
  const json = {
    height: 144,
    hash: h.hash,
    bits: h.bits.toString(16).padStart(8, '0'),
    time: h.time,
    chainwork: 290n.toString(16).padStart(64, '0'),
  };
  expect(parseCoreAnchor('regtest', JSON.stringify(json))).toMatchObject({ height: 144, hash: h.hash, work: '122' });
  expect(() => parseCoreAnchor('regtest', JSON.stringify({ ...json, height: 145 }))).toThrow('retarget-boundary');
});
