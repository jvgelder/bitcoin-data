import { CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY, ProcessingBudget } from 'sp-light-client/resources';
import type { Block } from 'bitcoinjs-lib';
import { Transaction } from 'bitcoinjs-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRUSTED_CHECKPOINTS,
  bootstrapRollingHeaderChain,
  prepareHeaderBranch,
  type HeaderSource,
} from 'sp-light-client/headers';
import { HeaderChain, RollingHeaderChain, parseHeader, commonAncestor, selectHeaderBranch } from 'bitcoin-headers';
import { markReorgPending, replayWalletBranch, rollbackForReplay, sameReplayInputs } from './reorg';
import { collectReservations } from '@silent-payments/wallet/accounting';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { prepareWalletPage } from './walletPage';
import { initialLightClientState } from '../wallet/lightClientState';
import { setSpendableUtxos } from '../wallet/walletAccountingState';
import { setNetwork } from './syncState';
import { reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { testWatchOnlyWallet } from '../../tests/support/wallet';
import { Point } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import {
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
  spend,
  scriptC,
} from '../../packages/sp-light-client-core/tests/support/block';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import type { ArchiveIdentity } from 'sp-light-client/client';
import { headerProvider } from '../../tests/support/headerProvider';
import { setupWalletDatabase, saveWalletSnapshot, loadWalletSnapshot } from '../storage/walletTestSupport';
import { restoreWalletSnapshot } from '../storage/walletPersistence';
import { progressScope } from '../storage/persistence';
import { verifyWalletHeaders } from './rollingWalletHeaders';

afterEach(() => vi.unstubAllGlobals());

const genesis = hexToBytes(
  '01000000' +
    '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    'dae5494dffff7f2002000000',
);
const key = testWatchOnlyWallet();
function receiver(scanner: ReceiveScanner, multiplier: bigint, value: bigint) {
  const point = bytesToHex(Point.BASE.multiply(multiplier).toBytes(true));
  const tweak = BigInt(
    '0x' + bytesToHex(taggedHash('BIP0352/SharedSecret', scanner.sharedSecret(point), new Uint8Array(4))),
  );
  const script = `5120${bytesToHex(Point.BASE.multiply(13n).add(Point.BASE.multiply(tweak)).toBytes(true).slice(1))}`;
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32).fill(Number(multiplier)), 0);
  tx.addOutput(hexToBytes(script), value);
  return { point, script, tx };
}
function mined(txs: Transaction[], previous: string, height: number, extra = 0): Block {
  const block = makeBlock(txs, previous, height);
  block.version = 4;
  block.timestamp = 1700000000 + height * 600 + extra;
  for (let nonce = 0; nonce < 1000; nonce++) {
    block.nonce = nonce;
    if (BigInt('0x' + block.getId()) <= 0x7fffffn << 232n) return block;
  }
  throw new Error('mining failed');
}
function branch(blocks: Block[]): HeaderChain {
  const chain = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
  chain.append(genesis);
  blocks.forEach((block) => chain.append(block.toBuffer().slice(0, 80)));
  return chain;
}
function source(blocks: Block[]): HeaderSource {
  const raws = [genesis, ...blocks.map((block) => block.toBuffer().slice(0, 80))];
  return {
    getBlockHashByHeight: vi.fn(async (height) => parseHeader(raws[height]).hash),
    getHeadersEndingAt: vi.fn(async (end: number) =>
      raws
        .slice(Math.max(0, end - 9), end + 1)
        .map((raw, i) => ({ height: Math.max(0, end - 9) + i, hash: parseHeader(raw).hash, raw })),
    ),
  };
}
function fixture() {
  const scanner = new ReceiveScanner(key, CLIENT_SCAN_POLICY),
    parent = receiver(scanner, 11n, 1000n),
    orphan = receiver(scanner, 17n, 2000n);
  const common = mined([coinbase(1), parent.tx], parseHeader(genesis).hash, 1);
  const localSend = spend(parent.tx);
  const old2 = mined([coinbase(2), localSend], common.getId(), 2);
  const old3 = mined([coinbase(3), orphan.tx], old2.getId(), 3);
  const unrelated = new Transaction();
  unrelated.addInput(new Uint8Array(32).fill(22), 0);
  unrelated.addOutput(hexToBytes(scriptC), 1n);
  unrelated.addOutput(hexToBytes(scriptC), 2n);
  const new2 = mined([coinbase(4), unrelated], common.getId(), 2, 1);
  const new3 = mined([coinbase(5), orphan.tx], new2.getId(), 3, 1);
  const new4 = mined([coinbase(6)], new3.getId(), 4, 1);
  const receiveLight = (block: Block, height: number, first: number, match: ReturnType<typeof receiver>) => {
    const light = lightFor(block, height, first, [match.script], []);
    light.tweaks = packTweakEntries([{ output_count: 1, tweak: match.point }]);
    return light;
  };
  const oldBlocks = [common, old2, old3],
    newBlocks = [common, new2, new3, new4];
  const oldLight = [
    receiveLight(common, 1, 0, parent),
    lightFor(old2, 2, 2, [], [1]),
    receiveLight(old3, 3, 3, orphan),
  ];
  const newLight = [
    receiveLight(common, 1, 0, parent),
    lightFor(new2, 2, 2, []),
    receiveLight(new3, 3, 5, orphan),
    lightFor(new4, 4, 7, []),
  ];
  const archive: ArchiveIdentity = { network: 'regtest', startHeight: 1, startBlockHash: common.getId(), firstTid: 0 };
  const tip = { height: 4, block_hash: new4.getId() };
  const fetchPage = vi.fn(async (request: RangeRequest): Promise<DecodedLightBlockRange> => {
    // Exercise server pagination: one block per page until the tip.
    const complete = request.start === tip.height;
    return {
      start: request.start,
      end: request.start,
      count: 1,
      complete,
      next_start: complete ? null : request.start + 1,
      tip_height: tip.height,
      tip_hash: tip.block_hash,
      blocks: [newLight[request.start - 1]],
    };
  });
  const fetchRaw = vi.fn(async (light: DecodedLightBlock) => newBlocks[light.height - 1].toBuffer());
  return {
    scanner,
    parent,
    orphan,
    localSend,
    oldBlocks,
    newBlocks,
    oldLight,
    newLight,
    archive,
    tip,
    fetchPage,
    fetchRaw,
  };
}
async function oldWallet(f: ReturnType<typeof fixture>, replacement?: Transaction) {
  const state = {
    ...initialLightClientState,
    network: 'regtest' as const,
    walletKey: key,
    archiveIdentity: f.archive,
    tip: { height: f.oldBlocks.length, block_hash: f.oldBlocks.at(-1)!.getId() },
    transactions: [
      {
        id: 'local-send',
        txid: f.localSend.getId(),
        direction: 'sent' as const,
        amountSat: 1000,
        dateTime: '2026-01-01',
        labelId: 0,
        rawTxHex: f.localSend.toHex(),
        note: 'local note',
        replacementAttemptTxid: replacement?.getId(),
      },
      ...(replacement
        ? [
            {
              id: 'replacement',
              txid: replacement.getId(),
              direction: 'sent' as const,
              amountSat: 1000,
              dateTime: '2026-01-02',
              labelId: 0,
              rawTxHex: replacement.toHex(),
              replacesTxid: f.localSend.getId(),
              note: 'replacement note',
              rbfChangeOutputIndex: 0,
              rbfIncrementalRelayFeeSatVb: 1,
            },
          ]
        : []),
    ],
  };
  return prepareWalletPage(
    state,
    f.oldLight,
    f.scanner,
    verifiedBlockFetcher(async (light) => f.oldBlocks[light.height - 1].toBuffer()),
    new AbortController().signal,
  );
}

describe('work-based competing branch selection', () => {
  it('finds the common ancestor and only accepts a strictly greater-work fork', async () => {
    const f = fixture(),
      active = branch(f.oldBlocks),
      equal = branch(f.newBlocks.slice(0, 3)),
      lower = branch(f.newBlocks.slice(0, 2));
    expect(commonAncestor(active, equal)).toBe(1);
    expect(() => selectHeaderBranch(active, equal)).toThrow('accumulated work');
    expect(() => selectHeaderBranch(active, lower)).toThrow('accumulated work');
    const selected = await prepareHeaderBranch(
      active,
      'regtest',
      CLIENT_HEADER_POLICY,
      f.tip,
      [source(f.newBlocks)],
      new AbortController().signal,
    );
    expect(selected.reorg).toBe(true);
    expect(selected.ancestor).toBe(1);
    expect(selected.chain.chainWork).toBe(10n);
    expect(active.chainWork).toBe(8n);
    expect(active.hashAt(3)).toBe(f.oldBlocks[2].getId());
  });
  it('clones an extension without modifying active hash chunks or context', async () => {
    const f = fixture(),
      active = branch([f.newBlocks[0]]),
      clone = active.clone();
    clone.append(f.newBlocks[1].toBuffer().slice(0, 80));
    expect(active.height).toBe(1);
    expect(active.chainWork).toBe(4n);
    const selected = await prepareHeaderBranch(
      active,
      'regtest',
      CLIENT_HEADER_POLICY,
      f.tip,
      [source(f.newBlocks)],
      new AbortController().signal,
    );
    expect(selected.reorg).toBe(false);
    expect(selected.ancestor).toBe(1);
    expect(active.height).toBe(1);
    expect(selectHeaderBranch(selected.chain, selected.chain.clone()).chain).toBe(selected.chain);
  });
  it('retains active state on invalid proof, snapshot, cancellation or a regressive snapshot', async () => {
    const f = fixture(),
      active = branch(f.oldBlocks),
      snapshot = active.hashAt(3);
    const bad = source(f.newBlocks);
    bad.getBlockHashByHeight = vi.fn(async () => 'ff'.repeat(32));
    await expect(
      prepareHeaderBranch(active, 'regtest', CLIENT_HEADER_POLICY, f.tip, [bad], new AbortController().signal),
    ).rejects.toThrow();
    const cancelled = new AbortController();
    cancelled.abort(new Error('cancelled'));
    await expect(
      prepareHeaderBranch(active, 'regtest', CLIENT_HEADER_POLICY, f.tip, [source(f.newBlocks)], cancelled.signal),
    ).rejects.toThrow('cancelled');
    await expect(
      prepareHeaderBranch(
        active,
        'regtest',
        CLIENT_HEADER_POLICY,
        { height: 1, block_hash: active.hashAt(1) },
        [source(f.oldBlocks)],
        new AbortController().signal,
      ),
    ).rejects.toThrow('behind');
    expect(active.hashAt(3)).toBe(snapshot);
    expect(active.chainWork).toBe(8n);
  });
  it('rejects branches of a different network', () => {
    const f = fixture();
    expect(() => commonAncestor(branch(f.oldBlocks), new HeaderChain('mainnet', CLIENT_HEADER_POLICY))).toThrow(
      'checkpoint',
    );
  });
});

describe('atomic confirmed wallet reorg replay', () => {
  it('restores an orphaned spend and rediscovers an orphaned receive under its new tID', async () => {
    const f = fixture(),
      old = await oldWallet(f),
      chain = branch(f.newBlocks);
    expect(old.walletOutputs.find((o) => o.confirmedOutput?.txid === f.parent.tx.getId())?.status).toBe(
      'confirmed-spent',
    );
    expect(old.walletOutputs.find((o) => o.confirmedOutput?.txid === f.orphan.tx.getId())?.uid).toBe(4);
    const gated = markReorgPending(old, 1, f.tip);
    expect(gated.wallet.balanceSat).toBe(0);
    expect(gated.spendableUtxos).toEqual([]);
    const replayed = await replayWalletBranch(
      gated,
      chain,
      1,
      f.archive,
      f.tip,
      f.scanner,
      f.fetchPage,
      verifiedBlockFetcher(f.fetchRaw),
      new AbortController().signal,
    );
    expect(replayed.wallet.balanceSat).toBe(3000);
    expect(replayed.local.lastHeight).toBe(4);
    expect(replayed.walletAccountingHead).toMatchObject({ height: 4, hash: f.tip.block_hash, nextTid: 8 });
    expect(replayed.walletOutputs.find((o) => o.confirmedOutput?.txid === f.parent.tx.getId())?.status).toBe('tracked');
    expect(replayed.walletOutputs.find((o) => o.confirmedOutput?.txid === f.orphan.tx.getId())?.uid).toBe(6);
    expect(replayed.walletOutputs.every((o) => o.verifiedThroughHeight === 4)).toBe(true);
    const pending = replayed.transactions.find((tx) => tx.txid === f.localSend.getId())!;
    expect(pending).toMatchObject({
      id: 'local-send',
      confirmations: 0,
      rawTxHex: f.localSend.toHex(),
      note: 'local note',
    });
    expect(pending.blockHeight).toBeUndefined();
    expect(pending.blockHash).toBeUndefined();
    expect(pending.source).toBeUndefined();
    expect(replayed.transactions.filter((tx) => tx.source === 'scanner')).toHaveLength(2);
    expect(
      replayed.transactions
        .filter((tx) => tx.source === 'scanner')
        .every((tx) => tx.blockHash === chain.hashAt(tx.blockHeight!)),
    ).toBe(true);
    expect(f.fetchPage).toHaveBeenCalledTimes(3);
    expect(f.fetchRaw).toHaveBeenCalledTimes(1);
    expect(old.wallet.balanceSat).toBe(2000);
    expect(old.walletOutputs[0].status).toBe('confirmed-spent');
  });
  it('reconfirms a local send mined on the new branch without losing its note or duplicating history', async () => {
    const f = fixture(),
      old = await oldWallet(f);
    const replacement = mined([coinbase(13), f.localSend], f.newBlocks[2].getId(), 4, 2);
    f.newBlocks[3] = replacement;
    f.newLight[3] = lightFor(replacement, 4, 7, [], [1]);
    f.tip.block_hash = replacement.getId();
    const replayed = await replayWalletBranch(
      markReorgPending(old, 1, f.tip),
      branch(f.newBlocks),
      1,
      f.archive,
      f.tip,
      f.scanner,
      f.fetchPage,
      verifiedBlockFetcher(f.fetchRaw),
      new AbortController().signal,
    );
    const rows = replayed.transactions.filter((tx) => tx.txid === f.localSend.getId());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'local-send',
      source: 'scanner',
      blockHeight: 4,
      blockHash: replacement.getId(),
      confirmations: 1,
      note: 'local note',
      rawTxHex: f.localSend.toHex(),
    });
    expect(
      replayed.walletOutputs.find((o) => o.confirmedOutput?.txid === f.parent.tx.getId())?.confirmedSpendingBlock?.hash,
    ).toBe(replacement.getId());
    expect(replayed.wallet.balanceSat).toBe(2000);
  });
  it('replays a retained exact owned output without keeping private scan keys in rollback metadata', async () => {
    const f = fixture(),
      old = { ...(await oldWallet(f)), walletKey: undefined };
    const replayed = await replayWalletBranch(
      markReorgPending(old, 1, f.tip),
      branch(f.newBlocks),
      1,
      f.archive,
      f.tip,
      undefined,
      f.fetchPage,
      verifiedBlockFetcher(f.fetchRaw),
      new AbortController().signal,
    );
    expect(replayed.walletOutputs).toHaveLength(1);
    expect(replayed.walletOutputs[0].confirmedOutput?.txid).toBe(f.parent.tx.getId());
    expect(replayed.wallet.balanceSat).toBe(1000);
    expect(replayed.walletKey).toBeUndefined();
    expect(f.fetchRaw).not.toHaveBeenCalled();
  });
  it('preserves reservations by outpoint through gating, failure and changed tIDs', async () => {
    const f = fixture();
    let old = await oldWallet(f);
    old = setSpendableUtxos(
      old,
      old.spendableUtxos.map((u) => ({ ...u, reservedByTxid: 'pending-spend' })),
    );
    const gated = markReorgPending(old, 1, f.tip);
    expect(collectReservations(gated, new ProcessingBudget()).get(`${f.orphan.tx.getId()}:0`)).toBe('pending-spend');
    const replayed = await replayWalletBranch(
      gated,
      branch(f.newBlocks),
      1,
      f.archive,
      f.tip,
      f.scanner,
      f.fetchPage,
      verifiedBlockFetcher(f.fetchRaw),
      new AbortController().signal,
    );
    const utxo = replayed.spendableUtxos.find((u) => u.txid === f.orphan.tx.getId())!;
    expect(utxo).toMatchObject({ tid: 6, reservedByTxid: 'pending-spend' });
    expect(replayed.wallet.balanceSat).toBe(1000);
    expect(reconcileWalletAccounting(gated).wallet.balanceSat).toBe(0);
  });
  it('leaves observations/cursors intact and spendability withheld if a later replay page fails', async () => {
    const f = fixture(),
      old = await oldWallet(f),
      gated = markReorgPending(old, 1, f.tip);
    const fetch = vi.fn(async (request: RangeRequest) => {
      if (request.start === 3) throw new Error('offline');
      return f.fetchPage(request);
    });
    await expect(
      replayWalletBranch(
        gated,
        branch(f.newBlocks),
        1,
        f.archive,
        f.tip,
        f.scanner,
        fetch,
        verifiedBlockFetcher(f.fetchRaw),
        new AbortController().signal,
      ),
    ).rejects.toThrow('offline');
    expect(gated.walletOutputs).toBe(old.walletOutputs);
    expect(gated.transactions).toEqual(old.transactions);
    expect(gated.local).toBe(old.local);
    expect(gated.walletAccountingHead).toBe(old.walletAccountingHead);
    expect(gated.reorgPending).toMatchObject({ ancestor: 1, hash: f.tip.block_hash });
    expect(gated.wallet.balanceSat).toBe(0);
  });
  it('rejects cancellation and off-branch pages after preparing earlier pages without returning partial results', async () => {
    const f = fixture(),
      gated = markReorgPending(await oldWallet(f), 1, f.tip),
      controller = new AbortController();
    const fetch = async (request: RangeRequest) => {
      if (request.start === 2) controller.abort(new Error('stop'));
      return f.fetchPage(request);
    };
    await expect(
      replayWalletBranch(
        gated,
        branch(f.newBlocks),
        1,
        f.archive,
        f.tip,
        f.scanner,
        fetch,
        verifiedBlockFetcher(f.fetchRaw),
        controller.signal,
      ),
    ).rejects.toThrow('stop');
    // A provider page that leaves the locally verified header branch is never applied.
    const changed = async (request: RangeRequest) => {
      const page = await f.fetchPage(request);
      return request.start === 2
        ? { ...page, blocks: page.blocks.map((b) => ({ ...b, block_hash: 'ff'.repeat(32) })) }
        : page;
    };
    await expect(
      replayWalletBranch(
        gated,
        branch(f.newBlocks),
        1,
        f.archive,
        f.tip,
        f.scanner,
        changed,
        verifiedBlockFetcher(f.fetchRaw),
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(gated.local.lastHeight).toBe(3);
    expect(gated.wallet.balanceSat).toBe(0);
  });
  it('withholds real imported UTXOs, keeps demo rows separate and clears stale mempool evidence', async () => {
    const f = fixture(),
      old = await oldWallet(f);
    const imported = {
      id: 'import',
      txid: 'aa'.repeat(32),
      vout: 0,
      valueSat: 5,
      scriptPubKey: '00',
      confirmed: true,
      labelId: 0,
      source: 'history-import' as const,
    };
    const demo = { ...imported, id: 'demo', txid: 'bb'.repeat(32), source: 'demo' as const };
    const gated = markReorgPending(
      {
        ...old,
        spendableUtxos: [imported, demo, ...old.spendableUtxos],
        unconfirmedMempool: {} as never,
        mempoolLifecycle: {} as never,
      },
      1,
      f.tip,
    );
    expect(gated.wallet.balanceSat).toBe(5);
    expect(gated.spendableUtxos.find((u) => u.id === 'import')?.confirmed).toBe(false);
    expect(gated.unconfirmedMempool).toBeUndefined();
    expect(gated.mempoolLifecycle).toBeUndefined();
    const prepared = rollbackForReplay(gated, branch(f.newBlocks), 1, f.archive, f.tip);
    expect(prepared.spendableUtxos.find((u) => u.id === 'import')?.confirmed).toBe(false);
    expect(setNetwork(gated, 'mainnet').reorgPending).toBeUndefined();
  });
  it('rejects stale wallet, reservation, label, network and scope inputs before replacement', async () => {
    const f = fixture(),
      gated = markReorgPending(await oldWallet(f), 1, f.tip);
    expect(sameReplayInputs({ ...gated, events: [] }, gated)).toBe(true);
    for (const changed of [
      { connectionRevision: gated.connectionRevision + 1 },
      { walletOutputs: [...gated.walletOutputs] },
      { transactions: [...gated.transactions] },
      { spendableUtxos: [...gated.spendableUtxos] },
      { labels: [...gated.labels] },
      { local: { ...gated.local } },
      { profile: { ...gated.profile } },
      { settings: { ...gated.settings } },
      { network: 'mainnet' as const },
      { archiveIdentity: { ...gated.archiveIdentity! } },
    ])
      expect(sameReplayInputs({ ...gated, ...changed }, gated)).toBe(false);
  });
  it('can replay a fork through the archive origin with a validated replacement namespace', async () => {
    const f = fixture(),
      old = await oldWallet(f);
    const new1 = mined([coinbase(9)], parseHeader(genesis).hash, 1, 2),
      new2 = mined([coinbase(10)], new1.getId(), 2, 2);
    const new3 = mined([coinbase(11)], new2.getId(), 3, 2),
      new4 = mined([coinbase(12)], new3.getId(), 4, 2);
    const blocks = [new1, new2, new3, new4],
      chain = branch(blocks),
      tip = { height: 4, block_hash: new4.getId() };
    const selection = selectHeaderBranch(branch(f.oldBlocks), chain);
    expect(selection.ancestor).toBe(0);
    const archive = { ...f.archive, startBlockHash: new1.getId() };
    const lights = blocks.map((b, i) => lightFor(b, i + 1, i, []));
    const fetch = async (request: RangeRequest): Promise<DecodedLightBlockRange> => ({
      start: request.start,
      end: request.start,
      count: 1,
      complete: request.start === tip.height,
      tip_height: tip.height,
      tip_hash: tip.block_hash,
      blocks: [lights[request.start - 1]],
    });
    const replayed = await replayWalletBranch(
      markReorgPending(old, 0, tip),
      chain,
      0,
      archive,
      tip,
      f.scanner,
      fetch,
      verifiedBlockFetcher(vi.fn()),
      new AbortController().signal,
    );
    expect(replayed.walletOutputs).toEqual([]);
    expect(replayed.wallet.balanceSat).toBe(0);
    expect(replayed.archiveIdentity?.startBlockHash).toBe(new1.getId());
    expect(replayed.local.lastBlockHash).toBe(new4.getId());
  });
});

it('replays local raw intents across a birthday without cut-through', async () => {
  const f = fixture();
  const old = await oldWallet(f);
  const recovery = {
    mode: 'birthday' as const,
    birthday: { height: 2, hash: f.newBlocks[1].getId() },
    reservations: [] as [string, string][],
  };
  const requests: RangeRequest[] = [];
  const result = await replayWalletBranch(
    { ...old, recovery },
    branch(f.newBlocks),
    1,
    f.archive,
    f.tip,
    f.scanner,
    async (r) => {
      requests.push(r);
      return f.fetchPage(r);
    },
    verifiedBlockFetcher(f.fetchRaw),
    new AbortController().signal,
  );
  expect(requests.every((r) => !r.cutthrough && r.cutthroughStart === undefined)).toBe(true);
  expect(result.local.lastHeight).toBe(4);
  expect(result.wallet.balanceSat).toBe(3000);
});

// These pre-existing synthetic block fixtures use externally supplied scan points
// and fabricated prevouts. Keep their pruning/accounting/replay contracts isolated;
// receiveInputs.test.ts exercises real input reconstruction and wallet admission.
vi.mock('sp-light-client-core/scanning', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sp-light-client-core/scanning')>();
  return {
    ...actual,
    ReceiveInputVerifier: class {
      async verify() {}
    },
  };
});

// Exercise the actual rolling verifier, persisted accounting boundaries and replay path,
// rather than passing an already-verified full HeaderChain alone.
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])('replays a saved wallet, deep=%s, full=%s, retaining signed replacement intent', async (deep, full) => {
  setupWalletDatabase();
  const f = fixture();
  if (deep) {
    const extend = (blocks: Block[], lights: DecodedLightBlock[], height: number, extra: number) => {
      while (blocks.length < height) {
        const h = blocks.length + 1,
          previous = lights.at(-1)!;
        const block = mined([coinbase(h + extra)], blocks.at(-1)!.getId(), h, extra);
        blocks.push(block);
        lights.push(lightFor(block, h, previous.first_tid + previous.p2tr_output_count, []));
      }
    };
    extend(f.oldBlocks, f.oldLight, 13, 0);
    extend(f.newBlocks, f.newLight, 14, 20);
    f.tip.height = f.newBlocks.length;
    f.tip.block_hash = f.newBlocks.at(-1)!.getId();
  }
  const replacement = Transaction.fromHex(f.localSend.toHex());
  replacement.locktime = 1;
  const old = await oldWallet(f, replacement);
  const trusted = DEFAULT_TRUSTED_CHECKPOINTS.regtest;
  const signal = new AbortController().signal;
  const rolling = await bootstrapRollingHeaderChain(
    'regtest',
    CLIENT_HEADER_POLICY,
    trusted,
    [source(f.oldBlocks)],
    signal,
  );
  for (const block of f.oldBlocks) rolling.append(block.toBuffer().slice(0, 80));
  const scope = progressScope(f.archive, old.walletKey);
  const state = {
    ...old,
    progressScope: scope,
    settings: { ...old.settings, startHeight: 1, rescanHeight: 1 },
    appSettings: { ...old.appSettings, fullHeaderVerification: full },
    headerVerification: full ? rolling.snapshot() : undefined,
    headerCheckpoint: {
      height: rolling.height,
      hash: rolling.hashAt(rolling.height),
      work: full ? rolling.chainWork.toString(16) : undefined,
    },
  };
  expect(await saveWalletSnapshot(state)).toBe(true);
  const restored = restoreWalletSnapshot(state, f.archive, (await loadWalletSnapshot(scope))!);
  expect(restored.transactions.find((tx) => tx.txid === replacement.getId())?.confirmedConflict?.height).toBe(2);
  vi.stubGlobal('fetch', headerProvider([genesis, ...f.newBlocks.map((block) => block.toBuffer().slice(0, 80))]));
  const replayed = await replayWalletBranch(
    markReorgPending(restored, deep ? 0 : 1, f.tip),
    branch(f.newBlocks),
    deep ? 0 : 1,
    f.archive,
    f.tip,
    f.scanner,
    f.fetchPage,
    verifiedBlockFetcher(f.fetchRaw),
    signal,
    collectReservations(restored, new ProcessingBudget()),
    (current, blocks) =>
      full
        ? verifyWalletHeaders(
            f.archive,
            current.headerVerification,
            blocks,
            [{ name: 'independent', url: 'https://headers.example' }],
            [],
            signal,
          )
        : Promise.resolve(undefined),
  );
  expect(f.fetchPage.mock.calls[0][0].start).toBe(deep ? 1 : 2);
  expect(replayed.local.lastHeight).toBe(f.tip.height);
  expect(replayed.walletOutputs.find((o) => o.confirmedOutput?.txid === f.parent.tx.getId())?.status).toBe('tracked');
  expect(replayed.transactions.find((tx) => tx.txid === f.localSend.getId())).toMatchObject({
    rawTxHex: f.localSend.toHex(),
    note: 'local note',
    dateTime: '2026-01-01',
    replacementAttemptTxid: replacement.getId(),
    confirmations: 0,
  });
  const retry = replayed.transactions.find((tx) => tx.txid === replacement.getId());
  expect(retry).toMatchObject({
    rawTxHex: replacement.toHex(),
    replacesTxid: f.localSend.getId(),
    note: 'replacement note',
    rbfChangeOutputIndex: 0,
    rbfIncrementalRelayFeeSatVb: 1,
  });
  expect(retry?.confirmedConflict).toBeUndefined();
  if (full) {
    const verified = RollingHeaderChain.restore('regtest', CLIENT_HEADER_POLICY, trusted, replayed.headerVerification!);
    expect(verified.chainWork).toBeGreaterThan(rolling.chainWork);
    expect(verified.hashAt(verified.height)).toBe(f.tip.block_hash);
    expect(
      await saveWalletSnapshot({
        ...replayed,
        headerCheckpoint: { height: verified.height, hash: f.tip.block_hash, work: verified.chainWork.toString(16) },
      }),
    ).toBe(true);
  } else {
    expect(replayed.headerVerification).toBeUndefined();
    expect(
      await saveWalletSnapshot({ ...replayed, headerCheckpoint: { height: f.tip.height, hash: f.tip.block_hash } }),
    ).toBe(true);
    const stored = await loadWalletSnapshot(scope);
    expect(stored?.walletUndo).toEqual(replayed.walletUndo);
    expect(stored?.headerVerification).toBeUndefined();
  }
});
