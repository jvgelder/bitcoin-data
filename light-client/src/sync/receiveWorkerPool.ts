import { assertNotAborted } from '@bitcoindata/common';
import { CLIENT_SCAN_POLICY, WALLET_BLOCK_TIMEOUT_MS } from 'sp-light-client/resources';
import type { ReceiveKeys, ReceiveProbe, ReceiveProbeProfile, ReceiveScanPlan } from 'sp-light-client-core/scanning';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { ReceiveBackend, ReceiveWorkerRequest, ReceiveWorkerResponse } from './receiveWorkerProtocol';

const MAX_RECEIVE_WORKERS = 8;
const REORDER_WINDOW = 32;

type Result = Extract<ReceiveWorkerResponse, { kind: 'result' }>;
interface Job {
  id: number;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Initialization {
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Slot {
  worker: Worker;
  initializing?: Initialization;
  ready: Promise<void>;
  job?: Job;
}

export function receiveWorkerCount(cores: number | undefined): number {
  return Number.isFinite(cores) ? Math.min(4, Math.max(1, Math.floor(cores!) - 1)) : 2;
}

/** A pool used exclusively by one active sync lease. At most one outstanding block per worker; candidate
 * plans are buffered within a bounded reorder window and consumed in order,
 * never used as wallet credits without verification.
 * Workers receive watch-only capability, not the spending key or wallet state. */
export class ReceiveWorkerPool {
  private readonly slots: Slot[] = [];
  private nextId = 0;
  private closed = false;
  private failure: unknown;
  private activePage = false;
  private readonly abort = () => this.close(this.signal.reason);

  constructor(
    keys: ReceiveKeys,
    labels: readonly number[],
    private readonly signal: AbortSignal,
    count: number,
    factory: () => Worker = () => new Worker(new URL('./receive.worker.ts', import.meta.url), { type: 'module' }),
    readonly backend: ReceiveBackend = 'reference',
  ) {
    assertNotAborted(signal);
    if (!Number.isInteger(count) || count < 1 || count > MAX_RECEIVE_WORKERS)
      throw new Error('invalid receive worker count');
    try {
      for (let i = 0; i < count; i++) {
        const worker = factory();
        const name = `receive worker ${i + 1}`;
        let initialization!: Initialization;
        const ready = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => this.close(new Error(`${name} initialization timeout (30s)`)), 30_000);
          initialization = { resolve, reject, timer };
        });
        void ready.catch(() => undefined);
        const slot: Slot = { worker, ready, initializing: initialization };
        this.slots.push(slot);
        worker.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (this.closed) return;
          if (!data || typeof data !== 'object' || !('kind' in data)) {
            this.close(new Error('invalid receive worker response'));
            return;
          }
          if (data.kind === 'ready') {
            const initializing = slot.initializing;
            if (!initializing) {
              this.close(new Error('duplicate receive worker readiness'));
              return;
            }
            clearTimeout(initializing.timer);
            slot.initializing = undefined;
            initializing.resolve();
            return;
          }
          if (data.kind === 'error') {
            const message =
              'message' in data && typeof data.message === 'string' ? data.message : 'receive worker failed';
            this.close(new Error(`${name}: ${message}`));
            return;
          }
          const job = slot.job;
          if (!job || data.kind !== 'result' || !('id' in data) || data.id !== job.id) {
            this.close(new Error('receive worker sequence mismatch'));
            return;
          }
          slot.job = undefined;
          clearTimeout(job.timer);
          job.resolve(data as Result);
        };
        worker.onerror = (event) => {
          const detail = event.message || 'failed to load or execute';
          const location = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : '';
          this.close(new Error(`${name}: ${detail}${location}`));
        };
        worker.onmessageerror = () => this.close(new Error(`${name}: message could not be decoded`));
        const init: ReceiveWorkerRequest = {
          kind: 'init',
          keys: { privateScanKey: keys.privateScanKey, spendPublicKey: keys.spendPublicKey },
          labels,
          backend,
        };
        worker.postMessage(init);
      }
      signal.addEventListener('abort', this.abort, { once: true });
      assertNotAborted(signal);
    } catch (error) {
      this.close(error);
      throw error;
    }
  }

  async ready(): Promise<void> {
    await Promise.all(this.slots.map((slot) => slot.ready));
    if (this.closed) throw this.failure;
  }

  get reusable(): boolean {
    return !this.closed && !this.activePage && this.slots.every((slot) => !slot.job && !slot.initializing);
  }

  get count(): number {
    return this.slots.length;
  }

  close(error: unknown = new Error('receive worker pool closed')): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    this.signal.removeEventListener('abort', this.abort);
    for (const slot of this.slots) {
      const initializing = slot.initializing;
      slot.initializing = undefined;
      if (initializing) {
        clearTimeout(initializing.timer);
        initializing.reject(error);
      }
      const job = slot.job;
      slot.job = undefined;
      if (job) {
        clearTimeout(job.timer);
        job.reject(error);
      }
      slot.worker.terminate();
    }
  }

  private dispatch(slot: Slot, block: DecodedLightBlock): Promise<Result> {
    if (this.closed) throw this.failure;
    if (slot.initializing || slot.job) throw new Error('receive worker not available');
    const id = this.nextId++;
    const promise = new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('receive worker block timeout')), WALLET_BLOCK_TIMEOUT_MS);
      slot.job = { id, resolve, reject, timer };
      try {
        // Candidate discovery has no use for the spent-ID stream.
        const input = { ...block, spent_ids: new Uint8Array(), spent_count: 0, spent_id_bytes: 0 };
        const request: ReceiveWorkerRequest = { kind: 'probe', id, block: input };
        // The wallet still needs the block's buffers for verification/accounting.
        // Clone only this in-flight block; never detach the page's typed arrays.
        slot.worker.postMessage(request);
      } catch (error) {
        this.close(error);
      }
    });
    // A later-index job can fail before the ordered consumer reaches it.
    void promise.catch(() => undefined);
    return promise;
  }

  prepare(blocks: readonly DecodedLightBlock[], profile: ReceiveProbeProfile): ReceiveProbe {
    if (this.closed) throw this.failure;
    if (this.activePage) throw new Error('receive worker page already active');
    if (this.slots.some((slot) => slot.initializing)) throw new Error('receive workers not initialized');
    this.activePage = blocks.length > 0;
    const pending = new Map<number, Promise<Result>>();
    let next = 0;
    let nextDispatch = 0;
    let consuming = false;
    const pageStarted = performance.now();
    let roundTripMs = 0;
    // Jobs are assigned to whichever worker is free, even when an earlier
    // block has not finished. The ordered consumer bounds retained plans.
    const pump = () => {
      if (this.closed) return;
      for (const slot of this.slots) {
        if (nextDispatch >= blocks.length || nextDispatch - next >= REORDER_WINDOW) break;
        if (slot.job) continue;
        const index = nextDispatch++;
        const started = performance.now();
        const promise = this.dispatch(slot, blocks[index]);
        profile.workerDispatchMs += performance.now() - started;
        pending.set(index, promise);
        void promise
          .then(
            () => {
              const elapsed = performance.now() - started;
              roundTripMs += elapsed;
              profile.workerRoundTripMs += elapsed;
              pump();
            },
            () => undefined,
          )
          .catch((error: unknown) => this.close(error));
      }
    };
    pump();
    return {
      policy: CLIENT_SCAN_POLICY,
      probe: async (light, signal, budget): Promise<ReceiveScanPlan> => {
        assertNotAborted(signal);
        if (budget) throw new Error('receive worker pool cannot bypass an explicit work budget');
        if (blocks[next] !== light) throw new Error('receive worker page order mismatch');
        if (consuming) throw new Error('receive worker page already consuming a result');
        consuming = true;
        const index = next;
        // Cancellation must work even when the worker is in a synchronous WASM loop.
        const abort = () => this.close(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          assertNotAborted(signal);
          const result = await pending.get(index)!;
          assertNotAborted(signal);
          if (this.closed) throw this.failure;
          pending.delete(index);
          for (const key of Object.keys(profile) as (keyof ReceiveProbeProfile)[]) profile[key] += result.profile[key];
          next++;
          pump();
          if (next === blocks.length) {
            this.activePage = false;
            // Includes idle time while the ordered consumer applies earlier plans;
            // round-trip includes worker compute and message delivery, not CPU time.
            profile.workerIdleMs += Math.max(0, (performance.now() - pageStarted) * this.count - roundTripMs);
          }
          return result.plan;
        } finally {
          consuming = false;
          signal?.removeEventListener('abort', abort);
        }
      },
    };
  }
}
