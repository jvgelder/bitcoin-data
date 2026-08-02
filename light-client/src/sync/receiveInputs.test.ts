import { testWallet } from '../../tests/support/wallet';
import { createHash } from 'node:crypto';
import { Transaction } from 'bitcoinjs-lib';
import * as tiny from 'tiny-secp256k1';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_SCAN_POLICY,
  ProcessingBudget,
  RAW_BLOCK_BYTES,
  WALLET_BLOCK_TIMEOUT_MS,
} from 'sp-light-client/resources';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { scalarToBytes32 } from 'sp-light-client-core/crypto';
import { initialLightClientState } from '../wallet/lightClientState';
import { setNetwork, setTip } from './syncState';
import { setWalletKey } from '../wallet/walletIdentityState';
import { bytesToHex, concatBytes, hexToBytes } from '@bitcoindata/common';
import {
  computeReceiveScanPoint,
  parsePreviousTransaction,
  ReceiveInputVerifier,
  ReceiveScanner,
  scanReceiveBlock,
} from 'sp-light-client-core/scanning';
import { RECEIVE_PREVIOUS_BYTES, RECEIVE_PREVIOUS_TRANSACTIONS } from 'sp-light-client/resources';
import {
  verifiedScanFetcher,
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
} from '../../packages/sp-light-client-core/tests/support/block';
import { prepareWalletPage } from './walletPage';

import { key, tr, inputTx, expectedPoint } from '../../packages/sp-light-client-core/tests/support/inputs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const wallet = testWallet();
async function fixture(local = false, fakePoint?: string) {
  const parent = inputTx();
  parent.outs = [];
  parent.addOutput(tr(), 10000n);
  parent.addOutput(tr(), 10000n);
  const tx = new Transaction();
  tx.addInput(parent.getHash(), 0);
  tx.addInput(parent.getHash(), 1);
  const point = fakePoint ?? expectedPoint(tx, [key(), key()]);
  const shared = tiny.pointMultiply(hexToBytes(point), scalarToBytes32(7n), true)!;
  const tag = createHash('sha256').update('BIP0352/SharedSecret').digest();
  const tweak = createHash('sha256')
    .update(Buffer.concat([tag, tag, shared, Buffer.alloc(4)]))
    .digest();
  const output = tiny.pointAddScalar(hexToBytes(wallet.spendPublicKey), tweak, true)!;
  const script = `5120${bytesToHex(output.subarray(1))}`;
  tx.addOutput(hexToBytes(script), 1000n);
  tx.addOutput(hexToBytes(script), 2000n);
  const block = makeBlock([coinbase(), ...(local ? [parent] : []), tx]);
  const light = lightFor(block, 42, 500, [script, script], []);
  light.tweaks = packTweakEntries([{ tweak: point, output_count: 2 }]);
  const scanner = new ReceiveScanner(wallet, CLIENT_SCAN_POLICY),
    raw = block.toBuffer();
  const scan = await scanReceiveBlock(
    light,
    scanner,
    verifiedScanFetcher(light, async () => raw),
  );
  return { parent, tx, block, light, scanner, raw, scan };
}
const stateFor = (f: Awaited<ReturnType<typeof fixture>>) =>
  setTip(setWalletKey(setNetwork(initialLightClientState, 'regtest'), wallet), {
    height: 42,
    block_hash: f.light.block_hash,
  });

describe('selective wallet receives and diagnostic input verification', () => {
  it('admits exact receives without fetching previous transactions', async () => {
    const f = await fixture();
    expect(f.scan.outputs).toHaveLength(2);
    const next = await prepareWalletPage(
      stateFor(f),
      [f.light],
      f.scanner,
      verifiedBlockFetcher(async () => f.raw),
      new AbortController().signal,
    );
    expect(next.wallet.balanceSat).toBe(3000);
    expect(next.spendableUtxos).toHaveLength(2);
  });
  it('uses preceding parents in a verified body without an external provider', async () => {
    const f = await fixture(true),
      fetch = vi.fn();
    await expect(
      new ReceiveInputVerifier(fetch, CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan),
    ).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    const next = await prepareWalletPage(
      stateFor(f),
      [f.light],
      f.scanner,
      verifiedBlockFetcher(async () => f.raw),
      new AbortController().signal,
    );
    expect(next.wallet.balanceSat).toBe(3000);
  });
  it('trusts the archive scan point for ordinary admission but rejects a forged point in diagnostics', async () => {
    const f = await fixture(false, bytesToHex(key(11n)));
    expect(f.scan.outputs).toHaveLength(2);
    const next = await prepareWalletPage(
      stateFor(f),
      [f.light],
      f.scanner,
      verifiedBlockFetcher(async () => f.raw),
      new AbortController().signal,
    );
    expect(next.wallet.balanceSat).toBe(3000);
    await expect(
      new ReceiveInputVerifier(async () => f.parent.toBuffer(), CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan),
    ).rejects.toThrow('input tweak mismatch');
  });
  it('fails closed without prevout data, on wrong txids, missing vouts and bad scan context', async () => {
    const f = await fixture();
    await expect(
      new ReceiveInputVerifier(undefined, CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan),
    ).rejects.toThrow('requires');
    await expect(
      new ReceiveInputVerifier(async () => coinbase().toBuffer(), CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan),
    ).rejects.toThrow('identity');
    await expect(
      new ReceiveInputVerifier(async () => {
        throw new Error('unavailable');
      }, CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan),
    ).rejects.toThrow('unavailable');
    const changed = { ...f.scan, blockHash: '00'.repeat(32) };
    await expect(
      new ReceiveInputVerifier(undefined, CLIENT_SCAN_POLICY).verify(f.light, f.raw, changed),
    ).rejects.toThrow('context');
    f.tx.ins[0].index = 3;
    const b = makeBlock([coinbase(), f.tx]),
      l = lightFor(b);
    const s = { ...f.scan, blockHash: b.getId(), outputs: f.scan.outputs.map((o) => ({ ...o, txid: f.tx.getId() })) };
    await expect(
      new ReceiveInputVerifier(async () => f.parent.toBuffer(), CLIENT_SCAN_POLICY).verify(l, b.toBuffer(), s),
    ).rejects.toThrow('does not exist');
  });
  it('rejects a parent appearing later in the downloaded block', async () => {
    const f = await fixture(),
      b = makeBlock([coinbase(), f.tx, f.parent]),
      l = lightFor(b);
    await expect(
      new ReceiveInputVerifier(undefined, CLIENT_SCAN_POLICY).verify(l, b.toBuffer(), {
        ...f.scan,
        blockHash: b.getId(),
      }),
    ).rejects.toThrow('precedes its parent');
  });
  it('rejects malformed, trailing and oversized previous transaction bytes', async () => {
    const f = await fixture();
    for (const bytes of [
      new Uint8Array(),
      new Uint8Array([1]),
      concatBytes(f.parent.toBuffer(), new Uint8Array([0])),
      new Uint8Array(RAW_BLOCK_BYTES + 1),
    ])
      expect(() => parsePreviousTransaction(bytes, f.parent.getId())).toThrow();
    await expect(
      new ReceiveInputVerifier(async () => new Uint8Array(RAW_BLOCK_BYTES + 1), CLIENT_SCAN_POLICY).verify(
        f.light,
        f.raw,
        f.scan,
      ),
    ).rejects.toThrow('byte limit');
  });
  it('shares processing work with the page and needs no prevout fetch for zero exact matches', async () => {
    const f = await fixture(),
      fetch = vi.fn();
    await expect(
      new ReceiveInputVerifier(fetch, CLIENT_SCAN_POLICY, undefined, new ProcessingBudget(0)).verify(
        f.light,
        f.raw,
        f.scan,
      ),
    ).rejects.toThrow('page work');
    await new ReceiveInputVerifier(fetch, CLIENT_SCAN_POLICY).verify(f.light, f.raw, { ...f.scan, outputs: [] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('caps completed provider-attempt bytes even when no response is accepted', async () => {
    const f = await fixture(),
      fetch = vi.fn(async (_id: string, _signal: AbortSignal | undefined, account?: (bytes: number) => void) => {
        for (let i = 0; i < 5; i++) account!(RAW_BLOCK_BYTES);
        return f.parent.toBuffer();
      });
    await expect(new ReceiveInputVerifier(fetch, CLIENT_SCAN_POLICY).verify(f.light, f.raw, f.scan)).rejects.toThrow(
      'attempt byte limit',
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('cancels a callback that ignores its signal and leaves wallet state unchanged', async () => {
    const f = await fixture(),
      state = stateFor(f),
      before = JSON.stringify(state),
      c = new AbortController();
    let started!: () => void;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = prepareWalletPage(
      state,
      [f.light],
      f.scanner,
      verifiedBlockFetcher(() => {
        started();
        return new Promise(() => {});
      }),
      c.signal,
    );
    const rejection = expect(pending).rejects.toThrow('stop');
    await reached;
    c.abort(new Error('stop'));
    await rejection;
    expect(JSON.stringify(state)).toBe(before);
  });
  it('applies the absolute page deadline to matching full-block callbacks', async () => {
    const f = await fixture(),
      state = stateFor(f);
    vi.useFakeTimers();
    const pending = prepareWalletPage(
      state,
      [f.light],
      f.scanner,
      verifiedBlockFetcher(() => new Promise(() => {})),
      new AbortController().signal,
    );
    const rejection = expect(pending).rejects.toThrow('block processing timeout');
    await vi.advanceTimersByTimeAsync(WALLET_BLOCK_TIMEOUT_MS + 1);
    await rejection;
    expect(state.local.lastHeight).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('enforces cumulative unique-parent request and raw-cache byte limits', async () => {
    // Exercise the page-owned resolver repeatedly with independently hash-bound
    // transactions; no replacement of runtime constants or private counters.
    const f = await fixture();
    const run = async (large: boolean) => {
      const parents = new Map<string, Uint8Array>();
      let callbacks = 0;
      const verifier = new ReceiveInputVerifier(async (id) => {
        callbacks++;
        return parents.get(id)!;
      }, CLIENT_SCAN_POLICY);
      const count = large ? Math.floor(RECEIVE_PREVIOUS_BYTES / 3_900_000) + 1 : RECEIVE_PREVIOUS_TRANSACTIONS + 1;
      for (let i = 0; i < count; i++) {
        const parent = f.parent.clone();
        parent.locktime = i;
        if (large) parent.addOutput(new Uint8Array(3_900_000), 0n);
        parents.set(parent.getId(), parent.toBuffer());
        const tx = f.tx.clone();
        tx.ins.forEach((input) => {
          input.hash = parent.getHash();
        });
        const b = makeBlock([coinbase(), tx]),
          l = lightFor(b);
        const point = await computeReceiveScanPoint(
          tx,
          tx.ins.map(() => tr()),
          CLIENT_SCAN_POLICY,
        );
        const scan = {
          ...f.scan,
          blockHash: b.getId(),
          outputs: f.scan.outputs.map((o) => ({
            ...o,
            txid: tx.getId(),
            silentPayment: { ...o.silentPayment, scanPoint: point! },
          })),
        };
        const check = verifier.verify(l, b.toBuffer(), scan);
        if (i === count - 1) {
          await expect(check).rejects.toThrow(large ? 'byte limit' : 'request limit');
          break;
        }
        await check;
      }
      expect(callbacks).toBe(large ? count : RECEIVE_PREVIOUS_TRANSACTIONS);
    };
    await run(false);
    await run(true);
  }, 30_000);
});
