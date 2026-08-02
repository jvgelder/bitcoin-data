import { assertNotAborted } from '@bitcoindata/common';
import { isSnapshotTipChanged } from './snapshotTip';

const MAX_SNAPSHOT_RETRIES = 3;

/** Restart from the last published page, never from a partially processed page. */
export async function retrySyncSnapshot(
  start: number,
  signal: AbortSignal,
  run: (next: number) => Promise<void>,
  lastApplied: () => number | undefined,
  onRetry: () => void,
): Promise<void> {
  let next = start;
  let retries = 0;
  for (;;) {
    assertNotAborted(signal);
    try {
      await run(next);
      return;
    } catch (error) {
      assertNotAborted(signal);
      if (!isSnapshotTipChanged(error)) throw error;
      const applied = lastApplied();
      const resume = applied == null ? next : Math.max(next, applied + 1);
      if (resume > next) retries = 0;
      if (++retries > MAX_SNAPSHOT_RETRIES) throw error;
      next = resume;
      onRetry();
    }
  }
}
