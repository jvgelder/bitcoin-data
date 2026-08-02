import { CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { prepareDecodeTransfer } from 'sp-light-client/codec';
import type { Block } from 'bitcoinjs-lib';
import { Transaction } from 'bitcoinjs-lib';
import { Message } from 'capnp-es';
import { LightBlock } from 'sp-light-client/schema';
import { Point, scalarToBytes32 } from 'sp-light-client-core/crypto';
import { taggedHash } from 'sp-light-client-core/hash';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';
import { importWalletKeyMaterial } from '../src/wallet/keys/walletKeys';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { HeaderChain, parseHeader, selectHeaderBranch } from 'bitcoin-headers';
import { rollbackForReplay } from '../src/sync/reorg';
import { prepareWalletPage } from '../src/sync/walletPage';
import { decodeBudgetedMessages } from 'sp-light-client/codec';
import { decodeLightMessages } from '../src/providers/lightDecodeWorker';
import { readBoundedBody } from 'sp-light-client/client';
import { parseBinaryRangeFrame } from 'sp-light-client/codec';
import { initialLightClientState } from '../src/wallet/lightClientState';
import { applyBlocks } from '../src/sync/syncState';
import { WalletPersistence } from '../src/storage/walletPersistence';
import { readWalletRecord, writeWalletRecord } from '../src/storage/walletDatabase';
import { progressScope } from '../src/storage/persistence';
import { summarizeBlock } from 'sp-light-client/client';
import {
  verifiedBlockFetcher,
  coinbase,
  makeBlock,
  lightFor,
  scriptB,
} from '../packages/sp-light-client-core/tests/support/block';
import type { LightClientState } from '../src/wallet/types';
import { computeInputHash } from 'sp-light-client-core/crypto';

export const presets = {
  smoke: { headers: 256, blocks: 8, tweaks: 32, labels: 4, messages: 8, ledger: 128 },
  wallet: { headers: 4096, blocks: 64, tweaks: 256, labels: 16, messages: 64, ledger: 2048 },
  stress: { headers: 32768, blocks: 144, tweaks: 1024, labels: 64, messages: 96, ledger: 12000 },
} as const;
export type Preset = keyof typeof presets;
export type Counts = Record<string, number | string | boolean>;
export interface Scenario {
  name: string;
  run: (signal: AbortSignal) => Promise<Counts>;
}
export const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const genesis = hexToBytes(
  '01000000' +
    '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    'dae5494dffff7f2002000000',
);
const wallet = importWalletKeyMaterial({
  privateScanKey: bytesToHex(scalarToBytes32(7n)),
  privateSpendKey: bytesToHex(scalarToBytes32(13n)),
});
const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

function mine(block: Block): Block {
  for (let nonce = 0; nonce < 10000; nonce++) {
    block.nonce = nonce;
    if (BigInt('0x' + block.getId()) <= 0x7fffffn << 232n) return block;
  }
  throw new Error('Synthetic header mining failed');
}
function emptyHeader(previous: string, height: number): Uint8Array {
  const block = makeBlock([coinbase(height % 100)], previous, height);
  block.version = 4;
  block.timestamp = 1700000000 + height * 600;
  return mine(block).toBuffer().slice(0, 80);
}
export async function fixtures(preset: Preset, signal = new AbortController().signal) {
  if (!(preset in presets)) throw new Error('Unknown benchmark preset');
  const cfg = presets[preset],
    headers: Uint8Array[] = [genesis];
  for (let h = 1; h <= cfg.headers; h++) {
    signal.throwIfAborted();
    headers.push(emptyHeader(parseHeader(headers[h - 1]).hash, h));
    if (h % 128 === 0) await pause();
  }
  const scanner = new ReceiveScanner(
    wallet,
    CLIENT_SCAN_POLICY,
    Array.from({ length: cfg.labels }, (_, i) => i + 1),
  );
  const basePoint = Point.BASE.multiply(11n).toBytes(true);
  // The replay chain uses txid-bound prevout bytes and actual input-derived
  // tweaks. The unrelated decode/no-match fixtures below keep arbitrary points.
  const parent = new Transaction();
  parent.addInput(new Uint8Array(32).fill(23), 0);
  for (let i = 0; i < 2 * (cfg.blocks + 1); i++)
    parent.addOutput(hexToBytes('5120' + bytesToHex(Point.BASE.toBytes(true).subarray(1))), 10000n);
  const parentId = parent.getId();
  const branches: { block: Block; light: ReturnType<typeof lightFor> }[][] = [[], []];
  for (let branch = 0; branch < 2; branch++) {
    let previous = parseHeader(genesis).hash,
      tid = 0;
    for (let h = 1; h <= cfg.blocks + (branch ? 1 : 0); h++) {
      signal.throwIfAborted();
      if (branch && h <= Math.floor(cfg.blocks / 2)) {
        const item = branches[0][h - 1];
        branches[1].push(item);
        previous = item.block.getId();
        tid = item.light.first_tid + item.light.p2tr_output_count;
        continue;
      }
      const vout = h - 1 + branch * (cfg.blocks + 1),
        tx = new Transaction();
      tx.version = 2;
      tx.addInput(parent.getHash(), vout);
      const point = Point.BASE.multiply(computeInputHash([{ txid: parentId, vout }], Point.BASE));
      const shared = point.multiply(7n).toBytes(true),
        tweak = BigInt('0x' + bytesToHex(taggedHash('BIP0352/SharedSecret', shared, new Uint8Array(4))));
      const receive =
        '5120' + bytesToHex(Point.BASE.multiply(13n).add(Point.BASE.multiply(tweak)).toBytes(true).subarray(1));
      tx.addOutput(hexToBytes(receive), 1000n + BigInt(h));
      const block = makeBlock([coinbase(h % 100), tx], previous, h + branch * 100000);
      block.version = 4;
      block.timestamp = 1700000000 + h * 600;
      mine(block);
      const light = lightFor(block, h, tid, [receive], []);
      light.tweaks = packTweakEntries([{ output_count: 1, tweak: bytesToHex(point.toBytes(true)) }]);
      branches[branch].push({ block, light });
      previous = block.getId();
      tid += light.p2tr_output_count;
      if (h % 16 === 0) await pause();
    }
  }
  const chains = branches.map((items) => {
    const c = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
    c.append(genesis);
    items.forEach((i) => c.append(i.block.toBuffer().slice(0, 80)));
    return c;
  });
  const archive = {
    network: 'regtest' as const,
    startHeight: 1,
    startBlockHash: branches[0][0].block.getId(),
    firstTid: 0,
  };
  function initial(branch: number): LightClientState {
    return {
      ...initialLightClientState,
      network: 'regtest',
      walletKey: wallet,
      archiveIdentity: archive,
      progressScope: progressScope(archive, wallet),
      walletOutputs: [],
      transactions: [],
      spendableUtxos: [],
      local: { ...initialLightClientState.local, recentBlocks: [] },
      tip: { height: chains[branch].height, block_hash: chains[branch].hashAt(chains[branch].height) },
      headerCheckpoint: {
        height: chains[branch].height,
        hash: chains[branch].hashAt(chains[branch].height),
        work: chains[branch].chainWork.toString(16),
      },
    };
  }
  async function sync(branch: number, start = initial(branch), sig = signal) {
    const items = branches[branch];
    chains[branch].assertBlockIdentities(items.map((i) => i.light));
    const bodies = new Map(items.map((i) => [i.light.block_hash, i.block.toBuffer()]));
    return prepareWalletPage(
      start,
      items.map((i) => i.light),
      scanner,
      verifiedBlockFetcher(async (light) => bodies.get(light.block_hash)!),
      sig,
    );
  }
  const packed: Uint8Array[] = [],
    pointKeys = Array.from({ length: cfg.tweaks }, (_, i) => Point.BASE.multiply(BigInt(i + 1)).toBytes(true));
  for (let index = 0; index < cfg.messages; index++) {
    const message = new Message(),
      root = message.initRoot(LightBlock);
    root.height = index + 1;
    root.firstTid = index * cfg.tweaks;
    root.p2trOutputCount = cfg.tweaks;
    root
      ._initBlockHash(32)
      .toUint8Array()
      .set(taggedHash('bench/block', scalarToBytes32(BigInt(index + 1))));
    root
      ._initPreviousBlockHash(32)
      .toUint8Array()
      .set(taggedHash('bench/block', scalarToBytes32(BigInt(index))));
    root.oneOutputTweaks = cfg.tweaks;
    root.outputCount = cfg.tweaks;
    const data = root._initTweaks(cfg.tweaks * 32).toUint8Array();
    const parity = root._initTweakParity(Math.ceil(cfg.tweaks / 8)).toUint8Array();
    for (let i = 0; i < cfg.tweaks; i++) {
      data.set(pointKeys[i].subarray(1), i * 32);
      if (pointKeys[i][0] === 3) parity[Math.floor(i / 8)] |= 1 << (7 - (i % 8));
    }
    root._initTruncatedOutputHashes(cfg.tweaks * 4);
    root.spentTidCount = 0;
    root._initSpentTids(0);
    packed.push(new Uint8Array(message.toPackedArrayBuffer()));
  }
  const unrelated = Array.from({ length: cfg.tweaks }, (_, i) => {
    const tx = new Transaction(),
      id = new Uint8Array(32);
    new DataView(id.buffer).setUint32(0, i + 1000000, true);
    tx.addInput(id, 0);
    tx.addOutput(hexToBytes(scriptB), 1000n);
    return tx;
  });
  const noMatch = lightFor(
    makeBlock([coinbase(), ...unrelated]),
    1,
    0,
    Array.from({ length: cfg.tweaks }, () => scriptB),
    [],
  );
  noMatch.tweaks = packTweakEntries(
    Array.from({ length: cfg.tweaks }, () => ({ output_count: 1, tweak: bytesToHex(basePoint) })),
  );
  // Packed decoder traffic has valid points; it is separate from the body-replay chain.
  const frame = new Uint8Array(8 + packed.reduce((n, b) => n + 4 + b.length, 0));
  frame.set([66, 68, 83, 82]);
  new DataView(frame.buffer).setUint32(4, packed.length, true);
  let offset = 8;
  for (const p of packed) {
    new DataView(frame.buffer).setUint32(offset, p.length, true);
    frame.set(p, offset + 4);
    offset += 4 + p.length;
  }
  return { cfg, scanner, headers, packed, frame, noMatch, branches, chains, initial, sync };
}

export async function coreScenarios(data: Awaited<ReturnType<typeof fixtures>>): Promise<Scenario[]> {
  const old = await data.sync(0),
    cfg = data.cfg;
  const ledger: LightClientState = {
    ...old,
    walletAccountingHead: { ...old.walletAccountingHead!, nextTid: cfg.ledger + 100 },
    walletOutputs: Array.from({ length: cfg.ledger }, (_, i) => {
      const o = old.walletOutputs[0];
      return {
        ...o,
        uid: i,
        confirmedOutput: { ...o.confirmedOutput!, tid: i, txid: i.toString(16).padStart(64, '0') },
      };
    }),
    spendableUtxos: [],
    transactions: Array.from({ length: cfg.ledger }, (_, i) => ({
      ...old.transactions[0],
      id: `bench:${i}`,
      txid: i.toString(16).padStart(64, '0'),
    })),
  };
  return [
    {
      name: 'cold-regtest-header-bootstrap',
      async run(signal) {
        const c = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
        for (const [i, h] of data.headers.entries()) {
          signal.throwIfAborted();
          c.append(h);
          if (i % 128 === 0) await pause();
        }
        check(c.height === cfg.headers, 'header result');
        return { headers: c.height + 1, work: c.chainWork.toString(16) };
      },
    },
    {
      name: 'packed-range-decode',
      async run(signal) {
        const blocks = await decodeBudgetedMessages(parseBinaryRangeFrame(data.frame).messages, signal);
        check(blocks.length === cfg.messages, 'decode result');
        return {
          messages: blocks.length,
          bytes: data.frame.length,
          tweaks: blocks.reduce((n, b) => n + b.tweaks.outputCounts.length, 0),
        };
      },
    },
    {
      name: 'bounded-chunk-read-and-decode',
      async run(signal) {
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(c) {
            if (offset === data.frame.length) {
              c.close();
              return;
            }
            const end = Math.min(offset + 65536, data.frame.length);
            c.enqueue(data.frame.subarray(offset, end));
            offset = end;
          },
        });
        const bytes = await readBoundedBody(new Response(stream), 16 * 1024 * 1024, signal);
        const blocks = await decodeBudgetedMessages(parseBinaryRangeFrame(bytes).messages, signal);
        return { bytes: bytes.length, messages: blocks.length, chunkBytes: 65536 };
      },
    },
    {
      name: 'receive-no-match-label-pressure',
      async run(signal) {
        const result = await data.scanner.probe(data.noMatch, signal);
        check(result.candidateCount === 0, 'unexpected receive');
        return { tweaks: cfg.tweaks, labels: data.scanner.labelCount, matches: result.candidateCount };
      },
    },
    {
      name: 'confirmed-wallet-pages',
      async run(signal) {
        const state = await data.sync(0, data.initial(0), signal);
        check(state.walletOutputs.length === cfg.blocks, 'wallet result');
        return {
          blocks: cfg.blocks,
          outputs: state.walletOutputs.length,
          transactions: state.transactions.length,
          head: state.local.lastHeight!,
        };
      },
    },
    {
      name: 'stronger-branch-rollback-replay',
      async run(signal) {
        const chosen = selectHeaderBranch(data.chains[0], data.chains[1]);
        check(chosen.reorg, 'expected reorg');
        const tip = { height: chosen.chain.height, block_hash: chosen.chain.hashAt(chosen.chain.height) };
        const start = rollbackForReplay(old, chosen.chain, chosen.ancestor, old.archiveIdentity!, tip);
        const state = await data.sync(1, start, signal);
        check(state.walletOutputs.length === cfg.blocks + 1, 'replay result');
        return { ancestor: chosen.ancestor, blocks: cfg.blocks + 1, outputs: state.walletOutputs.length };
      },
    },
    {
      name: 'snapshot-save-load-public-ledger',
      async run(signal): Promise<Counts> {
        signal.throwIfAborted();
        const scope = ledger.progressScope!,
          previous = await readWalletRecord(scope),
          owner = new WalletPersistence();
        await owner.load(scope);
        try {
          const saved = await owner.save(ledger);
          if (cfg.ledger === 12000) {
            check(!saved, 'expected snapshot capacity rejection');
            return { rows: cfg.ledger, writeAccepted: false, expectedLimitRejection: true };
          }
          check(saved, 'snapshot save rejected');
          const restored = await owner.load(scope);
          check(restored?.walletOutputs.length === cfg.ledger, 'snapshot read result');
          return { rows: cfg.ledger, chars: (await readWalletRecord(scope)).raw!.length };
        } finally {
          await owner.flush();
          const current = await readWalletRecord(scope);
          await writeWalletRecord(scope, current.revision, previous.raw);
        }
      },
    },
    {
      name: 'bounded-summary-state-updates',
      async run(signal) {
        let state = data.initial(0);
        const summary = summarizeBlock(data.branches[0][0].light);
        for (let i = 0; i < 400; i++) {
          signal.throwIfAborted();
          state = applyBlocks(state, [{ ...summary, height: i + 1 }], []);
          if (i % 16 === 0) await pause();
        }
        check(state.local.recentBlocks.length === 200 && state.events.length === 120, 'UI caps changed');
        return { updates: 400, recent: state.local.recentBlocks.length, events: state.events.length };
      },
    },
    {
      name: 'scanner-cooperative-abort',
      async run() {
        const abort = new AbortController(),
          start = performance.now();
        const timer = setTimeout(() => abort.abort(new DOMException('Benchmark abort', 'AbortError')), 0);
        let requested = 0;
        abort.signal.addEventListener(
          'abort',
          () => {
            requested = performance.now();
          },
          { once: true },
        );
        try {
          await data.scanner.probe(data.noMatch, abort.signal);
          throw new Error('Expected cancellation');
        } catch (error) {
          if (!abort.signal.aborted) throw error;
          return { requestedAfterMs: requested - start, settledAfterRequestMs: performance.now() - requested };
        } finally {
          clearTimeout(timer);
        }
      },
    },
  ];
}

/** Benchmark-only single-flight worker. Production retains disposable workers. */
export class ExperimentalWorker {
  private worker?: Worker;
  private busy = false;
  dispose() {
    this.worker?.terminate();
    this.worker = undefined;
  }
  async decode(messages: Uint8Array[], signal: AbortSignal, owned = false, timeoutMs = 30000): Promise<number> {
    signal.throwIfAborted();
    if (this.busy) throw new Error('Benchmark worker is single-flight');
    this.busy = true;
    try {
      this.worker ??= new Worker(new URL('./lightDecode.experimental.worker.ts', import.meta.url), { type: 'module' });
      const worker = this.worker;
      return await new Promise<number>((resolve, reject) => {
        let finished = false;
        const stop = (error?: unknown, count?: number) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          if (error !== undefined) {
            this.dispose();
            reject(error);
          } else resolve(count!);
        };
        const abort = () => stop(signal.reason ?? new Error('Aborted')),
          timer = setTimeout(() => stop(new Error('Benchmark worker timeout')), timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = (e) =>
          e.data?.error
            ? stop(new Error(e.data.error))
            : Array.isArray(e.data?.blocks) && e.data.blocks.length === messages.length
              ? stop(undefined, e.data.blocks.length)
              : stop(new Error('Invalid worker result'));
        worker.onerror = () => stop(new Error('Worker failed'));
        worker.onmessageerror = () => stop(new Error('Worker message failed'));
        try {
          if (
            owned &&
            messages.some(
              (b) => b.byteOffset || b.byteLength !== b.buffer.byteLength || !(b.buffer instanceof ArrayBuffer),
            )
          )
            throw new Error('Owned transfer requires exclusive full buffers');
          const transfer = prepareDecodeTransfer(messages, owned);
          signal.throwIfAborted();
          worker.postMessage(transfer, transfer.buffers);
        } catch (error) {
          stop(error);
        }
      });
    } finally {
      this.busy = false;
    }
  }
}
export function browserWorkerScenarios(
  data: Awaited<ReturnType<typeof fixtures>>,
  pool: ExperimentalWorker,
): Scenario[] {
  return [
    {
      name: 'production-disposable-worker',
      async run(signal) {
        const blocks = await decodeLightMessages(data.packed, signal);
        return { messages: blocks.length, bytes: data.frame.length };
      },
    },
    {
      name: 'experimental-reused-worker-copy',
      async run(signal) {
        return { messages: await pool.decode(data.packed, signal), bytes: data.frame.length };
      },
    },
    {
      name: 'experimental-reused-worker-owned-transfer',
      async run(signal) {
        const owned = data.packed.map((b) => b.slice());
        const count = await pool.decode(owned, signal, true);
        check(
          owned.every((b) => b.byteLength === 0),
          'transfer did not detach',
        );
        return { messages: count, bytes: data.frame.length, inputBuffersDetached: true };
      },
    },
  ];
}
