import { expect, it, vi } from 'vitest';
import { retrySyncSnapshot } from './syncRetry';
import { SnapshotTipChanged } from './snapshotTip';

it('resumes snapshot retry after the last published page', async () => {
  const run = vi
    .fn<(start: number) => Promise<void>>()
    .mockRejectedValueOnce(new SnapshotTipChanged())
    .mockResolvedValueOnce(undefined);
  const retry = vi.fn();
  await retrySyncSnapshot(42, new AbortController().signal, run, () => 55, retry);
  expect(run.mock.calls).toEqual([[42], [56]]);
  expect(retry).toHaveBeenCalledOnce();
});

it('bounds retries without progress and propagates other failures', async () => {
  const run = vi.fn(async () => {
    throw new SnapshotTipChanged();
  });
  await expect(retrySyncSnapshot(42, new AbortController().signal, run, () => undefined, vi.fn())).rejects.toThrow(
    SnapshotTipChanged,
  );
  expect(run).toHaveBeenCalledTimes(4);
  const error = new Error('bad archive');
  await expect(
    retrySyncSnapshot(
      42,
      new AbortController().signal,
      async () => {
        throw error;
      },
      () => undefined,
      vi.fn(),
    ),
  ).rejects.toBe(error);
});

it('does not retry after cancellation', async () => {
  const controller = new AbortController();
  const retry = vi.fn();
  const run = vi.fn(async () => {
    controller.abort();
    throw new SnapshotTipChanged();
  });
  await expect(retrySyncSnapshot(42, controller.signal, run, () => undefined, retry)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(retry).not.toHaveBeenCalled();
});
