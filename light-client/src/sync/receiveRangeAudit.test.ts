import { expect, it, vi } from 'vitest';
import type { Block } from 'bitcoinjs-lib';
import { auditReceiveRange } from './receiveRangeAudit';
import { ReceiveAuditCoverage } from './receiveAuditCoverage';
import { auditFixture } from './receiveAudit.testFixtures';
import { HeaderChain, parseHeader } from 'bitcoin-headers';
import {
  verifiedBlockFetcher,
  coinbase,
  lightFor,
  makeBlock,
} from '../../packages/sp-light-client-core/tests/support/block';
import { hexToBytes, bytesToHex } from '@bitcoindata/common';
import { packTweakEntries } from 'sp-light-client-core/encoding';
import type { ArchiveIdentity } from 'sp-light-client/client';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import { CLIENT_HEADER_POLICY, AUDIT_PARENT_BYTES } from 'sp-light-client/resources';
import {
  fetchVerifiedRawBlockWithFallback,
  fetchVerifiedPreviousTransactionWithFallback,
} from '../providers/blockProviderApi';
import { BlockRequestGate } from '../providers/blockRetrievalPolicy';
const genesis = hexToBytes(
  '01000000' +
    '00'.repeat(32) +
    '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
    'dae5494dffff7f2002000000',
);
function mine(block: Block, previous: string, height: number) {
  block.prevHash = hexToBytes(previous).reverse();
  block.version = 4;
  block.timestamp = 1700000000 + height * 600;
  for (let nonce = 0; nonce < 1000; nonce++) {
    block.nonce = nonce;
    if (BigInt('0x' + block.getId()) <= 0x7fffffn << 232n) return block;
  }
  throw new Error('mining failed');
}
function fixture(omit = true) {
  const f = auditFixture({ omit }),
    first = mine(f.block, parseHeader(genesis).hash, 1),
    second = mine(makeBlock([coinbase(2)]), first.getId(), 2);
  const chain = new HeaderChain('regtest', CLIENT_HEADER_POLICY);
  chain.append(genesis);
  chain.append(new Uint8Array(first.toBuffer().subarray(0, 80)));
  chain.append(new Uint8Array(second.toBuffer().subarray(0, 80)));
  const script = bytesToHex(f.tx.outs[0].script),
    one = lightFor(first, 1, 0, omit ? [] : [script, script], []);
  one.tweaks = omit ? packTweakEntries([]) : f.light.tweaks;
  const two = lightFor(second, 2, one.p2tr_output_count, [], []),
    lights = [one, two],
    tip = { height: 2, block_hash: second.getId() };
  const archive: ArchiveIdentity = { network: 'regtest', startHeight: 1, startBlockHash: first.getId(), firstTid: 0 };
  const profile = { fullOutputKeys: false, cutthrough: false };
  const page = vi.fn(
    async (request: RangeRequest): Promise<DecodedLightBlockRange> => ({
      start: request.start,
      end: request.start,
      count: 1,
      complete: request.start === tip.height,
      next_start: request.start === tip.height ? null : request.start + 1,
      tip_height: tip.height,
      tip_hash: tip.block_hash,
      blocks: [lights[request.start - 1]],
    }),
  );
  const body = vi.fn(async (light: typeof one) => new Uint8Array([first, second][light.height - 1].toBuffer()));
  const previous = vi.fn(f.previous),
    signal = new AbortController().signal;
  const run = (fetchPage = page, fetchBlock = body, fetchPrevious = previous) =>
    auditReceiveRange(
      chain,
      archive,
      tip,
      1,
      2,
      profile,
      f.scanner,
      fetchPage,
      verifiedBlockFetcher(fetchBlock),
      fetchPrevious,
      signal,
    );
  return { ...f, chain, archive, tip, profile, page, body, previous, signal, run, lights, first, second };
}
it('fetches every body under total filter suppression and retains bounded counts only', async () => {
  const f = fixture(),
    before = JSON.stringify(f.lights),
    report = await f.run();
  expect(f.body.mock.calls.map(([light]) => light.height)).toEqual([1, 2]);
  expect(report.blocks.map((b) => [b.fullMatches, b.filteredMatches, b.missing])).toEqual([
    [2, 0, 2],
    [0, 0, 0],
  ]);
  expect(report).toMatchObject({
    headerTrust: 'locally-verified-header-branch',
    retentionPolicy: 'not-evaluated',
    completenessProven: false,
    spendabilityProven: false,
    parentLookups: 1,
  });
  expect(JSON.stringify(report)).not.toContain(f.tx.getId());
  expect(JSON.stringify(report)).not.toContain('scriptPubKey');
  expect(JSON.stringify(f.lights)).toBe(before);
});
it('honest unpruned filters agree without granting completeness or spending proof', async () => {
  const report = await fixture(false).run();
  expect(report.blocks[0]).toMatchObject({ fullMatches: 2, filteredMatches: 2, missing: 0, unexpected: 0 });
});
it('freezes the profile and sends the cut-through creation boundary', async () => {
  const f = fixture(),
    settings = { ...f.profile, cutthrough: true, cutthroughStart: 2 },
    tip = { ...f.tip };
  const page = vi.fn(async (request: RangeRequest) => {
    settings.fullOutputKeys = true;
    tip.height = 99;
    return f.page(request);
  });
  const report = await auditReceiveRange(
    f.chain,
    f.archive,
    tip,
    1,
    2,
    settings,
    f.scanner,
    page,
    verifiedBlockFetcher(f.body),
    f.previous,
    f.signal,
  );
  expect(page.mock.calls.map(([r]) => [r.start, r.cutthroughStart, r.fullOutputKeys])).toEqual([
    [1, 2, false],
    [2, 2, false],
  ]);
  expect(report.snapshot.height).toBe(2);
});
it('rejects bad domains/counts/networks/unverified snapshots before body IO', async () => {
  const f = fixture();
  for (const [start, count] of [
    [0, 1],
    [1, 0],
    [1, 9],
    [1, 1.5],
    [2, 2],
  ])
    await expect(
      auditReceiveRange(
        f.chain,
        f.archive,
        f.tip,
        start,
        count,
        f.profile,
        f.scanner,
        f.page,
        verifiedBlockFetcher(f.body),
        f.previous,
        f.signal,
      ),
    ).rejects.toThrow();
  await expect(
    auditReceiveRange(
      f.chain,
      { ...f.archive, network: 'mainnet' },
      f.tip,
      1,
      1,
      f.profile,
      f.scanner,
      f.page,
      verifiedBlockFetcher(f.body),
      f.previous,
      f.signal,
    ),
  ).rejects.toThrow('network');
  await expect(
    auditReceiveRange(
      f.chain,
      f.archive,
      { ...f.tip, block_hash: '00'.repeat(32) },
      1,
      1,
      f.profile,
      f.scanner,
      f.page,
      verifiedBlockFetcher(f.body),
      f.previous,
      f.signal,
    ),
  ).rejects.toThrow('header');
  expect(f.body).not.toHaveBeenCalled();
});
it('rejects snapshot/header substitutions and malformed late bodies without partial success', async () => {
  const f = fixture(),
    disconnected = vi.fn(async (r: RangeRequest) => {
      const p = await f.page(r);
      return { ...p, blocks: p.blocks.map((b) => ({ ...b, previous_block_hash: '00'.repeat(32) })) };
    });
  await expect(f.run(disconnected)).rejects.toThrow('continuity');
  expect(f.body).not.toHaveBeenCalled();
  const badHeader = vi.fn(async (r: RangeRequest) => {
    const p = await f.page(r);
    return { ...p, blocks: [{ ...p.blocks[0], block_hash: '11'.repeat(32) }] };
  });
  await expect(f.run(badHeader)).rejects.toThrow('header');
  const body = vi.fn(async (light: typeof f.light) => (light.height === 2 ? new Uint8Array([1]) : f.body(light)));
  await expect(f.run(f.page, body)).rejects.toThrow('invalid full block length');
});
it('enforces range-wide conservative parent accounting', async () => {
  const f = fixture();
  await expect(
    f.run(
      f.page,
      f.body,
      vi.fn(async (_id: string, _signal?: AbortSignal, account?: (size: number) => void) => {
        account!(AUDIT_PARENT_BYTES + 1);
        return f.parent.toBuffer();
      }),
    ),
  ).rejects.toThrow('range audit parent byte limit');
});
it('cancels uncooperative page and body callbacks', async () => {
  for (const kind of ['page', 'body']) {
    const f = fixture(),
      c = new AbortController();
    let ready!: () => void;
    const reached = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const stall = vi.fn(async () => {
      ready();
      return await new Promise<never>(() => {});
    });
    const pending = auditReceiveRange(
      f.chain,
      f.archive,
      f.tip,
      1,
      2,
      f.profile,
      f.scanner,
      kind === 'page' ? stall : f.page,
      verifiedBlockFetcher(kind === 'body' ? stall : f.body),
      f.previous,
      c.signal,
    );
    const failure = expect(pending).rejects.toThrow('stop');
    await reached;
    c.abort(new Error('stop'));
    await failure;
  }
});
it('one range deadline rejects stalled pages and cleans timers', async () => {
  const f = fixture();
  vi.useFakeTimers();
  try {
    const pending = auditReceiveRange(
      f.chain,
      f.archive,
      f.tip,
      1,
      2,
      f.profile,
      f.scanner,
      () => new Promise(() => {}),
      verifiedBlockFetcher(f.body),
      f.previous,
      f.signal,
    );
    const failure = expect(pending).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(120001);
    await failure;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('uses actual screened hash-only body and txid-bound parent provider APIs', async () => {
  const f = fixture(),
    urls: string[] = [],
    providers = [
      { name: 'light', url: 'https://light.example' },
      { name: 'raw', url: 'https://raw.example' },
    ],
    policy = { excludedOrigins: ['https://light.example'], gate: new BlockRequestGate(0) };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      expect(url.startsWith('https://raw.example/')).toBe(true);
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (url.endsWith('/block-height/0')) return new Response(parseHeader(genesis).hash);
      if (url.endsWith('/tx/' + f.parent.getId() + '/raw')) return new Response(new Uint8Array(f.parent.toBuffer()));
      for (const block of [f.first, f.second])
        if (url.endsWith('/block/' + block.getId() + '/raw')) return new Response(new Uint8Array(block.toBuffer()));
      throw new Error('unexpected request');
    }),
  );
  try {
    const report = await auditReceiveRange(
      f.chain,
      f.archive,
      f.tip,
      1,
      2,
      f.profile,
      f.scanner,
      f.page,
      (light, signal) => fetchVerifiedRawBlockWithFallback(providers, light, 'regtest', signal, policy),
      (txid, signal, account) => fetchVerifiedPreviousTransactionWithFallback(providers, txid, signal, policy, account),
      f.signal,
    );
    expect(report.blocks[0].missing).toBe(2);
    expect(urls.filter((url) => url.includes('/block/') && url.endsWith('/raw'))).toHaveLength(2);
    expect(urls.some((url) => /block-height\/[12]$/.test(url))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('actual ten-block audit resumes a failed later batch without repeating accepted blocks', async () => {
  const f = fixture(),
    blocks = [f.first, f.second],
    lights = [...f.lights];
  for (let height = 3; height <= 10; height++) {
    const block = mine(makeBlock([coinbase(height)]), blocks[blocks.length - 1].getId(), height);
    f.chain.append(new Uint8Array(block.toBuffer().subarray(0, 80)));
    blocks.push(block);
    const previous = lights[lights.length - 1];
    lights.push(lightFor(block, height, previous.first_tid + previous.p2tr_output_count, [], []));
  }
  const tip = { height: 10, block_hash: blocks[9].getId() },
    p = new ReceiveAuditCoverage(1, 10, tip, 'regtest', f.profile, f.scanner.labelCount);
  const page = async (request: RangeRequest): Promise<DecodedLightBlockRange> => ({
    start: request.start,
    end: request.start,
    count: 1,
    complete: request.start === tip.height,
    next_start: request.start === tip.height ? null : request.start + 1,
    tip_height: tip.height,
    tip_hash: tip.block_hash,
    blocks: [lights[request.start - 1]],
  });
  let fail = true;
  const fetched: number[] = [];
  const body = async (light: typeof f.light) => {
    fetched.push(light.height);
    if (light.height === 9 && fail) {
      fail = false;
      throw new Error('offline');
    }
    return new Uint8Array(blocks[light.height - 1].toBuffer());
  };
  const run = (start: number, count: number, signal: AbortSignal) =>
    auditReceiveRange(
      f.chain,
      f.archive,
      tip,
      start,
      count,
      p.profile,
      f.scanner,
      page,
      verifiedBlockFetcher(body),
      f.previous,
      signal,
    );
  await expect(p.run(run, f.signal)).rejects.toThrow('offline');
  expect(p.summary()).toMatchObject({ completedBlocks: 8, nextHeight: 9, totals: { missing: 2 } });
  expect(await p.run(run, f.signal)).toMatchObject({
    completedBlocks: 10,
    complete: true,
    totals: { missing: 2, fullMatches: 2 },
  });
  expect(fetched).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 10]);
});
