import { expect, it, vi } from 'vitest';
import { ReceiveAuditCoverage } from './receiveAuditCoverage';
import type { ReceiveRangeAuditSummary } from './receiveRangeAudit';
const tip = { height: 100, block_hash: '22'.repeat(32) },
  profile = { fullOutputKeys: false, cutthrough: false };
function plan(end = 17) {
  return new ReceiveAuditCoverage(1, end, tip, 'regtest', profile, 2);
}
function batch(p: ReceiveAuditCoverage, start: number, count: number): ReceiveRangeAuditSummary {
  return {
    format: 'receive-range-audit',
    start,
    end: start + count - 1,
    snapshot: { ...p.snapshot },
    network: 'regtest',
    headerTrust: 'locally-verified-header-branch',
    retentionPolicy: 'not-evaluated',
    completenessProven: false,
    spendabilityProven: false,
    query: { ...p.summary().query },
    labelCount: 2,
    rawBytes: 100 * count,
    parentLookups: count,
    parentBytes: 50 * count,
    blocks: Array.from({ length: count }, (_, i) => ({
      height: start + i,
      blockHash: (start + i).toString(16).padStart(64, '0'),
      fullMatches: 2,
      filteredMatches: 1,
      missing: 1,
      unexpected: 0,
    })),
  };
}
const signal = () => new AbortController().signal;
it('covers each height once in bounded windows and retains at most last-window rows', async () => {
  const p = plan(),
    fetch = vi.fn(async (start: number, count: number) => batch(p, start, count)),
    progress = vi.fn(),
    result = await p.run(fetch, signal(), progress);
  expect(fetch.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    [1, 8],
    [9, 8],
    [17, 1],
  ]);
  expect(result).toMatchObject({
    completedBlocks: 17,
    nextHeight: 18,
    complete: true,
    completenessProven: false,
    spendabilityProven: false,
    totals: { fullMatches: 34, filteredMatches: 17, missing: 17, rawBytes: 1700, parentLookups: 17, parentBytes: 850 },
  });
  expect(result.lastBatch).toHaveLength(1);
  expect(progress.mock.calls.map(([s]) => s.completedBlocks)).toEqual([0, 8, 16, 17]);
  await p.run(fetch, signal());
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('failed batch retains only prior coverage and resumes at its first height', async () => {
  const p = plan();
  await expect(
    p.run(async (start, count) => {
      if (start === 9) throw new Error('offline');
      return batch(p, start, count);
    }, signal()),
  ).rejects.toThrow('offline');
  expect(p.summary()).toMatchObject({ completedBlocks: 8, nextHeight: 9, complete: false });
  const fetch = vi.fn(async (start: number, count: number) => batch(p, start, count));
  expect((await p.run(fetch, signal())).totals.fullMatches).toBe(34);
  expect(fetch.mock.calls.map((args) => args[0])).toEqual([9, 17]);
});
it('cancelled uncooperative responses cannot commit late, and resume remains usable', async () => {
  const p = plan(),
    c = new AbortController();
  let release!: (value: ReceiveRangeAuditSummary) => void, ready!: () => void;
  const reached = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const pending = p.run(async (start, count) => {
    if (start === 9) {
      ready();
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    return batch(p, start, count);
  }, c.signal);
  const failure = expect(pending).rejects.toThrow('pause');
  await reached;
  c.abort(new Error('pause'));
  await failure;
  release(batch(p, 9, 8));
  await Promise.resolve();
  expect(p.summary().nextHeight).toBe(9);
  expect((await p.run(async (start, count) => batch(p, start, count), signal())).complete).toBe(true);
});
it('concurrent runs reject and cancellation releases the running guard', async () => {
  const p = plan(),
    c = new AbortController();
  let ready!: () => void;
  const reached = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const pending = p.run(async () => {
      ready();
      return new Promise(() => {});
    }, c.signal),
    failure = expect(pending).rejects.toThrow('stop');
  await reached;
  await expect(p.run(async (start, count) => batch(p, start, count), signal())).rejects.toThrow('already running');
  c.abort(new Error('stop'));
  await failure;
  expect((await p.run(async (start, count) => batch(p, start, count), signal())).completedBlocks).toBe(17);
});
it('rejects mismatched snapshot/profile/labels and invalid counts without any advancement', async () => {
  const changes: ((r: ReceiveRangeAuditSummary) => void)[] = [
    (r) => {
      r.snapshot.block_hash = '33'.repeat(32);
    },
    (r) => {
      r.network = 'mainnet';
    },
    (r) => {
      (r.query as { fullOutputKeys: boolean }).fullOutputKeys = true;
    },
    (r) => {
      r.labelCount = 3;
    },
    (r) => {
      r.start++;
    },
    (r) => {
      r.end++;
    },
    (r) => {
      r.rawBytes = 32000001;
    },
    (r) => {
      r.parentLookups = 4097;
    },
    (r) => {
      r.parentBytes = 64 * 1024 * 1024 + 1;
    },
    (r) => {
      r.blocks[0].missing = 3;
    },
    (r) => {
      r.blocks[0].height++;
    },
    (r) => {
      r.blocks[0].blockHash = 'bad';
    },
    (r) => {
      r.blocks[0].fullMatches = NaN;
    },
    (r) => {
      r.blocks.pop();
    },
  ];
  for (const change of changes) {
    const p = plan();
    await expect(
      p.run(async (start, count) => {
        const r = batch(p, start, count);
        change(r);
        return r;
      }, signal()),
    ).rejects.toThrow();
    expect(p.summary()).toMatchObject({ nextHeight: 1, completedBlocks: 0, totals: { rawBytes: 0, fullMatches: 0 } });
  }
});
it('observers cannot mutate progress or the frozen snapshot/profile/cut-through origin', async () => {
  const sourceTip = { ...tip },
    sourceProfile = { ...profile, cutthrough: true },
    p = new ReceiveAuditCoverage(1, 9, sourceTip, 'regtest', sourceProfile, 2);
  sourceTip.block_hash = '33'.repeat(32);
  sourceProfile.fullOutputKeys = true;
  const result = await p.run(
    async (start, count) => batch(p, start, count),
    signal(),
    (s) => {
      s.totals.fullMatches = 999;
      s.nextHeight = 999;
      s.snapshot.block_hash = '44'.repeat(32);
      (s.query as { fullOutputKeys: boolean }).fullOutputKeys = true;
      s.lastBatch.splice(0);
    },
  );
  expect(result).toMatchObject({
    nextHeight: 10,
    totals: { fullMatches: 18 },
    snapshot: tip,
    query: { fullOutputKeys: false, cutthroughStart: 1 },
  });
  expect(result.lastBatch).toHaveLength(1);
});
it('time slices preserve completed batches, clean timers and permit resuming', async () => {
  vi.useFakeTimers();
  const p = plan();
  try {
    const pending = p.run(
      async (start, count) => (start === 9 ? new Promise(() => {}) : batch(p, start, count)),
      signal(),
    );
    const failure = expect(pending).rejects.toThrow('time slice');
    await vi.advanceTimersByTimeAsync(120001);
    await failure;
    expect(p.summary().nextHeight).toBe(9);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
  expect((await p.run(async (start, count) => batch(p, start, count), signal())).complete).toBe(true);
});
it('bad plans and pre-cancelled runs reject before IO', async () => {
  for (const [start, end] of [
    [-1, 5],
    [2, 1],
    [1, 101],
    [1, 8000000],
    [1, 1.5],
  ])
    expect(() => new ReceiveAuditCoverage(start, end, tip, 'regtest', profile, 2)).toThrow();
  const p = plan(),
    c = new AbortController();
  c.abort(new Error('stopped'));
  const fetch = vi.fn();
  await expect(p.run(fetch, c.signal)).rejects.toThrow('stopped');
  expect(fetch).not.toHaveBeenCalled();
});
