import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { Block, Transaction } from 'bitcoinjs-lib';
import { describe, expect, it, vi } from 'vitest';
import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { testWatchOnlyWallet } from '../../tests/support/wallet';
import { verifyFullBlock, recoverMatches, ReceiveScanner, type ReceiveScanResult } from 'sp-light-client-core/scanning';
import { prepareWalletPage } from '../sync/walletPage';
import {
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
  payment,
  scriptA,
  scriptB,
  scriptC,
  spend,
} from '../../packages/sp-light-client-core/tests/support/block';
import { applyBlocks, rescanFromHeight, resetLocalSync, setNetwork, setTip } from '../sync/syncState';
import { applyReceiveScans, confirmRecoveredSpend, untrackUid } from './outputTrackingState';
import { initialLightClientState } from './lightClientState';
import { setSpendableUtxos } from './walletAccountingState';
import { applyConfirmedWalletBlock, reconcileWalletAccounting } from '@silent-payments/wallet/accounting';
import { summarizeBlock } from 'sp-light-client/client';
import type { LightClientState } from './types';
import { computeInputHash } from 'sp-light-client-core/crypto';

function observations(block: Block, height = 42, first = 500, scripts = [scriptA]): ReceiveScanResult {
  const light = lightFor(block, height, first);
  return {
    height,
    blockHash: block.getId(),
    candidateCount: scripts.length,
    downloaded: true,
    outputs: recoverMatches(light, verifyFullBlock(light, block.toBuffer()), scripts).map((output) => ({
      ...output,
      silentPayment: {
        scanPoint: bytesToHex(Point.BASE.toBytes(true)),
        k: 0,
        isChange: false,
        spendTweak: bytesToHex(scalarToBytes32(1n)),
        outputPublicKey: bytesToHex(Point.BASE.toBytes(true)),
      },
    })),
  };
}
function received(block = makeBlock([coinbase(), payment()])) {
  const light = lightFor(block);
  const state = applyReceiveScans(initialLightClientState, [observations(block)]);
  return {
    block,
    light,
    state: applyConfirmedWalletBlock(
      state,
      light,
      verifyFullBlock(light, block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    ),
  };
}
function advance(state: LightClientState, previous: Block, txs = [coinbase(43)], signals: number[] = [], raw = true) {
  const height = state.walletAccountingHead!.height + 1;
  const block = makeBlock(txs, previous.getId(), height);
  const light = lightFor(block, height, state.walletAccountingHead!.nextTid, [], signals);
  return {
    block,
    light,
    state: applyConfirmedWalletBlock(
      state,
      light,
      raw ? verifyFullBlock(light, block.toBuffer()) : undefined,
      '2026-10-21T12:00:00.000Z',
    ),
  };
}

describe('confirmed wallet accounting', () => {
  it('withholds scanner funds until the browser confirmation threshold is reached', () => {
    const receivedBlock = received();
    const pending = reconcileWalletAccounting({ ...receivedBlock.state, minimumConfirmations: 3 });
    expect(pending.wallet.balanceSat).toBe(0);
    expect(pending.transactions[0].confirmations).toBe(1);
    const second = advance(pending, receivedBlock.block, [coinbase(43)], [], false);
    expect(second.state.wallet.balanceSat).toBe(0);
    expect(second.state.transactions[0].confirmations).toBe(2);
    const third = advance(second.state, second.block, [coinbase(44)], [], false);
    expect(third.state.wallet.balanceSat).toBe(3000);
    expect(third.state.transactions[0].confirmations).toBe(3);
  });
  it('credits distinct duplicate outpoints only after exact-body coverage', () => {
    const block = makeBlock([coinbase(), payment()]);
    const observation = applyReceiveScans(initialLightClientState, [observations(block)]);
    expect(observation.wallet.balanceSat).toBe(0);
    const { state } = received(block);
    expect(state.wallet.balanceSat).toBe(3000);
    expect(setTip(state, { height: 43, block_hash: '11'.repeat(32) }).wallet.balanceSat).toBe(0);
    expect(state.spendableUtxos.map((o) => [o.tid, o.vout, o.labelId])).toEqual([
      [501, 0, 0],
      [502, 2, 0],
    ]);
    expect(state.transactions).toHaveLength(1);
    expect(state.transactions[0]).toMatchObject({
      direction: 'received',
      amountSat: 3000,
      blockHeight: 42,
      confirmations: 1,
    });
    expect(state.spendableUtxos.every((o) => !o.derivedPrivateKey)).toBe(true);
    expect(reconcileWalletAccounting(applyReceiveScans(state, [observations(block)])).wallet.balanceSat).toBe(3000);
    expect(untrackUid(state, 501)).toBe(state);
  });
  it('retains labels independently for multiple outputs in one transaction', () => {
    const block = makeBlock([coinbase(), payment()]);
    const scan = observations(block);
    scan.outputs[0].silentPayment.label = 0;
    scan.outputs[0].silentPayment.isChange = true;
    scan.outputs[1].silentPayment.label = 3;
    const state = applyConfirmedWalletBlock(
      applyReceiveScans(initialLightClientState, [scan]),
      lightFor(block),
      verifyFullBlock(lightFor(block), block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(state.spendableUtxos.map((o) => o.labelId)).toEqual([1, 4]);
    expect(state.wallet.balanceSat).toBe(3000);
  });
  it('verifies omitted spends and keeps received history after removing the UTXO', () => {
    const parent = payment();
    const first = received(makeBlock([coinbase(), parent]));
    const child = spend(parent);
    const next = advance(first.state, first.block, [coinbase(43), child]);
    expect(next.state.wallet.balanceSat).toBe(2000);
    expect(next.state.spendableUtxos.map((o) => o.vout)).toEqual([2]);
    expect(next.state.walletOutputs[0].confirmedSpendingBlock?.txid).toBe(child.getId());
    expect(next.state.transactions.find((tx) => tx.direction === 'received')?.confirmations).toBe(2);
    expect(next.state.transactions.find((tx) => tx.direction === 'sent')).toMatchObject({
      walletInputSat: 1000,
      feeSat: 1000,
      amountSat: 0,
    });
  });
  it('registers creations before same-block spends without transient spendable balance', () => {
    const parent = payment();
    const block = makeBlock([coinbase(), parent, spend(parent)]);
    const { state } = received(block);
    expect(state.wallet.balanceSat).toBe(2000);
    expect(state.transactions.filter((tx) => tx.direction === 'received')).toHaveLength(1);
    expect(state.transactions.filter((tx) => tx.direction === 'sent')).toHaveLength(1);
    expect(state.walletOutputs[0].status).toBe('confirmed-spent');
  });
  it('advances coverage across contiguous light-only blocks', () => {
    const first = received();
    const gap = advance(first.state, first.block, undefined, [], false);
    expect(gap.state.wallet.balanceSat).toBe(3000);
    const later = advance(gap.state, gap.block, [coinbase(44)]);
    expect(later.state.wallet.balanceSat).toBe(3000);
    expect(later.state.walletOutputs.every((o) => o.verifiedThroughHeight === 44)).toBe(true);
  });
  it('holds availability until accounting reaches the known tip', () => {
    const first = received();
    const block = makeBlock([coinbase(43)], first.block.getId(), 2);
    const lagging = setTip(first.state, { height: 43, block_hash: block.getId() });
    expect(lagging.wallet.balanceSat).toBe(0);
    const state = applyConfirmedWalletBlock(
      lagging,
      lightFor(block, 43, 504, []),
      verifyFullBlock(lightFor(block, 43, 504, []), block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(state.wallet.balanceSat).toBe(3000);
    expect(setTip(state, { height: 43, block_hash: '22'.repeat(32) }).wallet.balanceSat).toBe(0);
  });
  it('blocks unresolved spend signals and rejects false signals in a verified body', () => {
    const first = received();
    expect(() => advance(first.state, first.block, undefined, [501])).toThrow('disagrees');
    const signal = advance(first.state, first.block, undefined, [501], false);
    const later = advance(signal.state, signal.block, [coinbase(44)]);
    expect(later.state.wallet.balanceSat).toBe(2000);
    expect(later.state.walletOutputs[0].status).toBe('spend-signal');
    const lightOnly = applyBlocks(first.state, [summarizeBlock(first.light)], [{ height: 42, spentIds: [501] }]);
    expect(lightOnly.wallet.balanceSat).toBe(2000);
    const second = makeBlock([coinbase(43)], first.block.getId(), 2);
    const newLightOnly = applyBlocks(first.state, [summarizeBlock(lightFor(second, 43, 504, []))], []);
    expect(newLightOnly.wallet.balanceSat).toBe(0);
  });
  it('preserves reservations through verification and deduplicates imported outpoints', () => {
    const first = received();
    const reserved = setSpendableUtxos(
      first.state,
      first.state.spendableUtxos.map((o) => ({ ...o, reservedByTxid: 'pending' })),
    );
    const next = advance(reserved, first.block);
    expect(next.state.wallet.balanceSat).toBe(0);
    expect(next.state.spendableUtxos.every((o) => o.reservedByTxid === 'pending')).toBe(true);
    const imported = reconcileWalletAccounting({
      ...first.state,
      spendableUtxos: [
        ...first.state.spendableUtxos,
        { ...first.state.spendableUtxos[0], source: 'history-import', valueSat: 9999 },
      ],
    });
    expect(imported.wallet.balanceSat).toBe(3000);
    expect(imported.spendableUtxos).toHaveLength(2);
    const rescan = rescanFromHeight(reserved, 42);
    const replayed = applyConfirmedWalletBlock(
      applyReceiveScans(rescan, [observations(first.block)]),
      first.light,
      verifyFullBlock(first.light, first.block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(replayed.wallet.balanceSat).toBe(0);
    expect(replayed.spendableUtxos.every((o) => o.reservedByTxid === 'pending')).toBe(true);
  });
  it('confirms a local send, credits change and avoids a duplicate receive row', () => {
    const parent = payment();
    const first = received(makeBlock([coinbase(), parent]));
    const child = spend(parent);
    child.outs = [];
    child.addOutput(hexToBytes(scriptA), 200n);
    child.addOutput(hexToBytes(scriptB), 700n);
    const nextBlock = makeBlock([coinbase(43), child], first.block.getId(), 2);
    const nextLight = lightFor(nextBlock, 43, 504);
    const prior = {
      ...first.state,
      transactions: [
        {
          id: 'local-send',
          txid: child.getId(),
          direction: 'sent' as const,
          amountSat: 700,
          feeSat: 100,
          dateTime: '',
          labelId: 0,
          confirmations: 0,
        },
        ...first.state.transactions,
      ],
    };
    const scan = observations(nextBlock, 43, 504);
    scan.outputs[0].silentPayment.label = 0;
    scan.outputs[0].silentPayment.isChange = true;
    const state = applyConfirmedWalletBlock(
      applyReceiveScans(prior, [scan]),
      nextLight,
      verifyFullBlock(nextLight, nextBlock.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(state.wallet.balanceSat).toBe(2200);
    expect(state.transactions.filter((tx) => tx.txid === child.getId())).toHaveLength(1);
    expect(state.transactions.find((tx) => tx.id === 'local-send')).toMatchObject({
      amountSat: 700,
      feeSat: 100,
      confirmations: 1,
    });
    expect(state.spendableUtxos.find((o) => o.txid === child.getId())?.labelId).toBe(1);
  });
  it('does not invent a total fee for transactions with external inputs', () => {
    const parent = payment();
    const first = received(makeBlock([coinbase(), parent]));
    const child = spend(parent);
    child.addInput(new Uint8Array(32).fill(33), 1);
    const next = advance(first.state, first.block, [coinbase(43), child]);
    expect(next.state.transactions[0]).toMatchObject({ direction: 'sent', amountSat: 1000, amountIncludesFee: true });
    expect(next.state.transactions[0].feeSat).toBeUndefined();
  });
  it('records a net incoming transfer when external inputs fund more wallet outputs', () => {
    const parent = payment();
    const first = received(makeBlock([coinbase(), parent]));
    const child = spend(parent);
    child.addInput(new Uint8Array(32).fill(33), 1);
    child.addOutput(hexToBytes(scriptA), 1500n);
    const block = makeBlock([coinbase(43), child], first.block.getId(), 2);
    const scan = observations(block, 43, 504);
    const state = applyConfirmedWalletBlock(
      applyReceiveScans(first.state, [scan]),
      lightFor(block, 43, 504),
      verifyFullBlock(lightFor(block, 43, 504), block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(state.transactions[0]).toMatchObject({
      direction: 'received',
      amountSat: 500,
      walletInputSat: 1000,
      walletOutputSat: 1500,
    });
    expect(state.transactions[0].feeSat).toBeUndefined();
    expect(state.wallet.balanceSat).toBe(3500);
  });
  it('checks confirmations and waits 100 confirmations before selecting coinbase', () => {
    const block = makeBlock([coinbase()]);
    const scan = observations(block, 42, 500, [scriptC]);
    let state = applyConfirmedWalletBlock(
      applyReceiveScans(initialLightClientState, [scan]),
      lightFor(block),
      verifyFullBlock(lightFor(block), block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(state.wallet.balanceSat).toBe(0);
    let previous = block;
    for (let i = 1; i <= 99; i++) {
      const next = advance(state, previous, [coinbase(42 + i)]);
      state = next.state;
      previous = next.block;
    }
    expect(state.spendableUtxos[0]).toMatchObject({ coinbase: true, confirmations: 100 });
    expect(state.wallet.balanceSat).toBe(5_000_000_000);
  });
  it('rejects immature owned coinbase spends, changed anchors and creation claims', () => {
    const block = makeBlock([coinbase()]);
    const cb = block.transactions![0];
    const initial = applyReceiveScans(initialLightClientState, [observations(block, 42, 500, [scriptC])]);
    const state = applyConfirmedWalletBlock(
      initial,
      lightFor(block),
      verifyFullBlock(lightFor(block), block.toBuffer()),
      '2026-10-21T12:00:00.000Z',
    );
    expect(() => advance(state, block, [coinbase(43), spend(cb)])).toThrow('immature');
    const next = makeBlock([coinbase(43)], block.getId(), 2);
    expect(() =>
      applyConfirmedWalletBlock(
        state,
        lightFor(next, 43, 999),
        verifyFullBlock(lightFor(next, 43, 999), next.toBuffer()),
        '2026-10-21T12:00:00.000Z',
      ),
    ).toThrow('continuity');
    const wrong = {
      ...initial,
      walletOutputs: initial.walletOutputs.map((o) => ({
        ...o,
        confirmedOutput: { ...o.confirmedOutput!, valueSat: 1 },
      })),
    };
    expect(() =>
      applyConfirmedWalletBlock(
        wrong,
        lightFor(block),
        verifyFullBlock(lightFor(block), block.toBuffer()),
        '2026-10-21T12:00:00.000Z',
      ),
    ).toThrow('creation disagrees');
  });
  it('invalidates scanned availability on reset, rescan and network change', () => {
    const { state } = received();
    for (const reset of [resetLocalSync(state), rescanFromHeight(state, 42), setNetwork(state, 'regtest')]) {
      expect(reset.walletAccountingHead).toBeUndefined();
      expect(reset.wallet.balanceSat).toBe(0);
      expect(reset.spendableUtxos).toEqual([]);
    }
  });
  it('removes availability immediately on independently confirmed spend', () => {
    const parent = payment();
    const first = received(makeBlock([coinbase(), parent]));
    const child = spend(parent);
    const block = makeBlock([coinbase(43), child], first.block.getId(), 2);
    const state = confirmRecoveredSpend(first.state, 501, lightFor(block, 43, 504), block.toBuffer());
    expect(state.wallet.balanceSat).toBe(2000);
  });
});

describe('atomic confirmed wallet pages', () => {
  const key = testWatchOnlyWallet();
  function pageFixture() {
    const scanner = new ReceiveScanner(key, CLIENT_SCAN_POLICY);
    const previous = payment();
    const point = bytesToHex(
      Point.BASE.multiply(computeInputHash([{ txid: previous.getId(), vout: 0 }], Point.BASE)).toBytes(true),
    );
    const tweak = BigInt(
      `0x${bytesToHex(taggedHash('BIP0352/SharedSecret', scanner.sharedSecret(point), new Uint8Array(4)))}`,
    );
    const candidate = {
      scriptPubKey: `5120${bytesToHex(Point.BASE.multiply(13n).add(Point.BASE.multiply(tweak)).toBytes(true).slice(1))}`,
    };
    const tx = new Transaction();
    tx.addInput(previous.getHash(), 0);
    tx.addOutput(hexToBytes(candidate.scriptPubKey), 1000n);
    const first = makeBlock([coinbase(), tx]);
    const firstLight = lightFor(first, 42, 500, [candidate.scriptPubKey], []);
    firstLight.tweaks = packTweakEntries([{ output_count: 1, tweak: point }]);
    const second = makeBlock([coinbase(43), spend(tx)], first.getId(), 2);
    return { scanner, first, firstLight, second, previous, secondLight: lightFor(second, 43, 502, [], [501]) };
  }
  it('downloads and verifies once per block and fetches a tracked spend match in watch-only mode', async () => {
    const f = pageFixture();
    const fetch = vi.fn(async (light) => (light.height === 42 ? f.first.toBuffer() : f.second.toBuffer()));
    const checkRoots = vi.spyOn(Block.prototype, 'checkTxRoots');
    let state: LightClientState;
    try {
      state = await prepareWalletPage(
        { ...initialLightClientState, walletKey: key },
        [f.firstLight, f.secondLight],
        f.scanner,
        verifiedBlockFetcher(fetch),
        new AbortController().signal,
      );
      expect(checkRoots).toHaveBeenCalledTimes(2);
    } finally {
      checkRoots.mockRestore();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state.wallet.balanceSat).toBe(0);
    expect(state.walletOutputs[0].status).toBe('confirmed-spent');
    expect(state.transactions).toHaveLength(2);
    expect(state.local.lastHeight).toBe(43);
  });
  it('keeps an existing receive spendable without downloading a negative light block', async () => {
    const f = pageFixture();
    const second = makeBlock([coinbase(43)], f.first.getId(), 2);
    const fetch = vi.fn(async () => f.first.toBuffer());
    const state = await prepareWalletPage(
      { ...initialLightClientState, walletKey: key },
      [f.firstLight, lightFor(second, 43, 502, [])],
      f.scanner,
      verifiedBlockFetcher(fetch),
      new AbortController().signal,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(state.wallet.balanceSat).toBe(1000);
    expect(state.walletOutputs[0].verifiedThroughHeight).toBe(43);
  });
  it('does not mutate the input state when a later download fails or cancellation occurs', async () => {
    const f = pageFixture();
    const initial = { ...initialLightClientState, walletKey: key };
    const fetch = vi.fn(async (light) => {
      if (light.height === 43) throw new Error('offline');
      return f.first.toBuffer();
    });
    await expect(
      prepareWalletPage(
        initial,
        [f.firstLight, f.secondLight],
        f.scanner,
        verifiedBlockFetcher(fetch),
        new AbortController().signal,
      ),
    ).rejects.toThrow('offline');
    expect(initial.wallet.balanceSat).toBe(0);
    expect(initial.walletOutputs).toEqual([]);
    expect(initial.local.lastHeight).toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    await expect(
      prepareWalletPage(initial, [f.firstLight], f.scanner, verifiedBlockFetcher(fetch), controller.signal),
    ).rejects.toThrow();
  });
  it('keeps no-match empty-wallet pages light-only', async () => {
    const block = makeBlock([coinbase()]);
    const fetch = vi.fn();
    const state = await prepareWalletPage(
      initialLightClientState,
      [lightFor(block, 42, 500, [])],
      undefined,
      verifiedBlockFetcher(fetch),
      new AbortController().signal,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(state.wallet.balanceSat).toBe(0);
  });
});
