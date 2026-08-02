import { assertNotAborted } from '@bitcoindata/common';
import type { ReceiveKeys } from 'sp-light-client-core/scanning';
import { ReceiveWorkerPool } from './receiveWorkerPool';
import type { ReceiveBackend } from './receiveWorkerProtocol';

// The engine's auto-sync interval is 60s. Keep at most one idle pool, and
// discard it after two minutes if syncing stops (even without an explicit stop).
const IDLE_TIMEOUT_MS = 120_000;

interface Entry {
  keys: ReceiveKeys;
  labels: readonly number[];
  pool: ReceiveWorkerPool;
  detach?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ReceiveWorkerLease {
  pool: ReceiveWorkerPool;
  release: (success: boolean) => void;
}

/** Owned by a wallet engine, never shared across wallets or concurrent syncs. */
export class ReceiveWorkerCache {
  private entry?: Entry;

  constructor(private readonly factory?: () => Worker) {}

  close(): void {
    const entry = this.entry;
    this.entry = undefined;
    if (!entry) return;
    entry.detach?.();
    clearTimeout(entry.timer);
    entry.pool.close();
  }

  acquire(
    keys: ReceiveKeys,
    labels: readonly number[],
    signal: AbortSignal,
    count: number,
    backend: ReceiveBackend,
  ): ReceiveWorkerLease {
    assertNotAborted(signal);
    let entry = this.entry;
    if (
      !entry ||
      entry.detach ||
      !entry.pool.reusable ||
      entry.keys !== keys ||
      entry.pool.count !== count ||
      entry.pool.backend !== backend ||
      entry.labels.length !== labels.length ||
      entry.labels.some((label, index) => label !== labels[index])
    ) {
      this.close();
      // Lifetime is owned by this cache. Each lease separately binds its abort signal.
      const pool = new ReceiveWorkerPool(keys, labels, new AbortController().signal, count, this.factory, backend);
      entry = { keys, labels: [...labels], pool };
      this.entry = entry;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    const leased = entry;
    const abort = () => {
      if (this.entry === leased) this.close();
    };
    const detach = () => signal.removeEventListener('abort', abort);
    leased.detach = detach;
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      this.close();
      assertNotAborted(signal);
    }
    let released = false;
    return {
      pool: leased.pool,
      release: (success) => {
        if (released) return;
        released = true;
        detach();
        if (this.entry !== leased) return;
        leased.detach = undefined;
        if (!success || signal.aborted || !leased.pool.reusable) {
          this.close();
          return;
        }
        leased.timer = setTimeout(() => {
          if (this.entry === leased) this.close();
        }, IDLE_TIMEOUT_MS);
      },
    };
  }
}
