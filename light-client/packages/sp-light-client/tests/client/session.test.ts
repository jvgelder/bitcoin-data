import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { decodeLightBlock } from 'sp-light-client/codec';
import type { DecodedLightBlockRange, RangeRequest } from 'sp-light-client/types';
import { createSyncSession, runSyncSession } from 'sp-light-client/client';

const fixture = decodeLightBlock(
  new Uint8Array(readFileSync(new URL('../../../../../tests/fixtures/light-block.capnp', import.meta.url))),
);
const hash = (height: number) => height.toString(16).padStart(64, '0');
const servedTip = 44;
/** One server page from `request.start`: `size` blocks, capped at the served tip. */
function page(request: RangeRequest, size = 1, tip = servedTip): DecodedLightBlockRange {
  const end = Math.min(request.start + size - 1, tip);
  const blocks = [];
  for (let height = request.start; height <= end; height++)
    blocks.push({ ...fixture, height, previous_block_hash: hash(height - 1), block_hash: hash(height) });
  const complete = end === tip;
  return {
    start: request.start,
    end,
    count: blocks.length,
    complete,
    next_start: complete ? null : end + 1,
    tip_height: tip,
    tip_hash: hash(tip),
    blocks,
  };
}
const profile = () => ({ fullOutputKeys: false, cutthrough: true });
describe('paginated sync session', () => {
  it('follows server-sized pages with frozen settings', async () => {
    const settings = profile();
    const session = createSyncSession(42, 44, settings, hash(41));
    const requests: RangeRequest[] = [];
    const apply = vi.fn();
    await runSyncSession(
      session,
      new AbortController().signal,
      async (request) => {
        requests.push(request);
        settings.fullOutputKeys = true;
        settings.cutthrough = false;
        return page(request);
      },
      apply,
    );
    expect(requests.map((r) => r.start)).toEqual([42, 43, 44]);
    for (const request of requests) {
      expect(request).toEqual({ fullOutputKeys: false, cutthroughStart: 42, start: request.start });
    }
    expect(apply).toHaveBeenCalledTimes(3);
  });
  it('drops blocks past the session end when the served tip grew', async () => {
    const applied: DecodedLightBlockRange[] = [];
    await runSyncSession(
      createSyncSession(42, 44, profile()),
      new AbortController().signal,
      async (request) => page(request, 10, 60),
      async (result) => {
        applied.push(result);
      },
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ start: 42, end: 44, count: 3 });
    expect(applied[0].blocks.map((b) => b.height)).toEqual([42, 43, 44]);
  });
  it('rejects a server tip below the requested end', async () => {
    const apply = vi.fn();
    await expect(
      runSyncSession(
        createSyncSession(42, 50, profile()),
        new AbortController().signal,
        async (request) => page(request, 10),
        apply,
      ),
    ).rejects.toThrow('server tip is below the sync end');
    expect(apply).not.toHaveBeenCalled();
  });
  it('keeps an explicit cut-through boundary and omits it when disabled', () => {
    expect(createSyncSession(42, 44, { ...profile(), cutthroughStart: 40 }).query.cutthroughStart).toBe(40);
    expect(createSyncSession(42, 44, { ...profile(), cutthroughStart: 50 }).query.cutthroughStart).toBe(50);
    expect(
      createSyncSession(42, 44, { ...profile(), cutthrough: false, cutthroughStart: 40 }).query.cutthroughStart,
    ).toBeUndefined();
  });
  it('rejects a disconnected provider page without applying it', async () => {
    const apply = vi.fn();
    await expect(
      runSyncSession(
        createSyncSession(42, 44, profile(), hash(41)),
        new AbortController().signal,
        async (request) => {
          const result = page(request);
          if (request.start > 42) result.blocks[0].previous_block_hash = hash(99);
          return result;
        },
        apply,
      ),
    ).rejects.toThrow('chain continuity');
    expect(apply).toHaveBeenCalledTimes(1);
  });
  it('does not apply a completed download after cancellation', async () => {
    const controller = new AbortController();
    const apply = vi.fn();
    await expect(
      runSyncSession(
        createSyncSession(42, 44, profile()),
        controller.signal,
        async (request) => {
          controller.abort();
          return page(request);
        },
        apply,
      ),
    ).rejects.toThrow();
    expect(apply).not.toHaveBeenCalled();
  });
  it('rejects empty and height-mismatched pages', async () => {
    for (const mutate of [
      (p: DecodedLightBlockRange) => {
        p.blocks = [];
      },
      (p: DecodedLightBlockRange) => {
        p.blocks[0].height = 45;
      },
      (p: DecodedLightBlockRange) => {
        p.end = 43;
      },
      (p: DecodedLightBlockRange) => {
        p.start = 41;
      },
    ]) {
      const apply = vi.fn();
      await expect(
        runSyncSession(
          createSyncSession(42, 44, profile()),
          new AbortController().signal,
          async (request) => {
            const result = page(request);
            mutate(result);
            return result;
          },
          apply,
        ),
      ).rejects.toThrow();
      expect(apply).not.toHaveBeenCalled();
    }
  });
  it('waits for asynchronous receive processing before fetching another page', async () => {
    const events: string[] = [];
    await runSyncSession(
      createSyncSession(42, 44, profile()),
      new AbortController().signal,
      async (request) => {
        events.push(`fetch ${request.start}`);
        return page(request);
      },
      async (result) => {
        await Promise.resolve();
        events.push(`process ${result.end}`);
      },
    );
    expect(events).toEqual(['fetch 42', 'process 42', 'fetch 43', 'process 43', 'fetch 44', 'process 44']);
    const fetch = vi.fn(async (request: RangeRequest) => page(request));
    await expect(
      runSyncSession(createSyncSession(42, 44, profile()), new AbortController().signal, fetch, async () => {
        throw new Error('receive download failed');
      }),
    ).rejects.toThrow('receive download failed');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('prefetches exactly one page while applying the current page', async () => {
    const events: string[] = [];
    await runSyncSession(
      createSyncSession(42, 44, profile()),
      new AbortController().signal,
      async (request) => {
        events.push(`fetch ${request.start}`);
        return page(request);
      },
      async (result) => {
        await Promise.resolve();
        events.push(`process ${result.end}`);
      },
      () => true,
    );
    expect(events).toEqual(['fetch 42', 'fetch 43', 'process 42', 'fetch 44', 'process 43', 'process 44']);
  });
  it('aborts download-ahead if ordered application fails', async () => {
    let cancelled = false;
    await expect(
      runSyncSession(
        createSyncSession(42, 44, profile()),
        new AbortController().signal,
        async (request, signal) => {
          if (request.start === 42) return page(request);
          return new Promise<DecodedLightBlockRange>((_resolve, reject) => {
            signal!.addEventListener(
              'abort',
              () => {
                cancelled = true;
                reject(signal!.reason);
              },
              { once: true },
            );
          });
        },
        async () => {
          await Promise.resolve();
          throw new Error('failed apply');
        },
        () => true,
      ),
    ).rejects.toThrow('failed apply');
    expect(cancelled).toBe(true);
  });
});
