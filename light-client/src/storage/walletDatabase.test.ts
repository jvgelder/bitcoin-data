import type { LightClientState } from '../wallet/types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setupWalletDatabase } from './walletTestSupport';
import {
  MAX_WALLET_CHUNKS,
  MAX_WALLET_RECORD_CHARS,
  readWalletRecord,
  WALLET_CHUNK_CHARS,
  WALLET_DATABASE,
  writeWalletRecord,
} from './walletDatabase';
import { WalletPersistence } from './walletPersistence';
import { initialLightClientState } from '../wallet/lightClientState';
import { progressScope } from './persistence';
import { commitWalletIntent } from '../wallet/sendAdapter';

beforeEach(() => setupWalletDatabase());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const archive = { network: 'regtest' as const, startHeight: 0, startBlockHash: 'aa'.repeat(32), firstTid: 0 };
const scope = progressScope(archive);
const state = {
  ...initialLightClientState,
  network: 'regtest' as const,
  archiveIdentity: archive,
  progressScope: scope,
};

async function edit(store: string, key: IDBValidKey, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(WALLET_DATABASE, 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

it('round trips the maximum bounded record in 62 chunks, then removes old trailing chunks', async () => {
  const raw = 'x'.repeat(MAX_WALLET_RECORD_CHARS);
  expect(MAX_WALLET_CHUNKS).toBe(62);
  expect(await writeWalletRecord(scope, 0, raw)).toBe(1);
  expect(await readWalletRecord(scope)).toEqual({ revision: 1, raw });
  await writeWalletRecord(scope, 1, 'short');
  expect(await readWalletRecord(scope)).toEqual({ revision: 2, raw: 'short' });
  await expect(writeWalletRecord(scope, 2, raw + 'x')).rejects.toThrow('bounds');
});
it('allows exactly one competing tab commit and rejects stale writers after a reset tombstone', async () => {
  const a = new WalletPersistence(),
    b = new WalletPersistence();
  await a.load(scope);
  await b.load(scope);
  const results = await Promise.all([
    a.save(state),
    b.save({ ...state, settings: { ...state.settings, rangeCount: 2 } }),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = results[0] ? a : b,
    loser = results[0] ? b : a;
  const before = await readWalletRecord(scope);
  expect(await loser.save(state)).toBe(false);
  expect(await readWalletRecord(scope)).toEqual(before);
  expect(await winner.clear(scope)).toBe(true);
  expect(await readWalletRecord(scope)).toEqual({ revision: 2 });
  await expect(writeWalletRecord(scope, 1, 'stale')).rejects.toThrow('another tab');
  await loser.load(scope);
  expect(await loser.save(state)).toBe(true);
});
it('coalesces a synchronous burst into one complete latest snapshot and resolves only after commit', async () => {
  const owner = new WalletPersistence();
  await owner.load(scope);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const first = owner.save(state);
  const last = owner.save({ ...state, settings: { ...state.settings, rangeCount: 19 } });
  expect(last).toBe(first);
  expect((await readWalletRecord(scope)).revision).toBeLessThanOrEqual(1);
  expect(await last).toBe(true);
  await owner.flush();
  expect((await owner.load(scope))?.settings.rangeCount).toBe(19);
  expect(put.mock.calls.filter(([, key]) => key === scope)).toHaveLength(1);
});
it('orders reset after queued saves, forbids later stale saves, and isolates other scopes', async () => {
  const owner = new WalletPersistence();
  await owner.load(scope);
  await writeWalletRecord('other-wallet', 0, 'other');
  const pending = owner.save(state),
    reset = owner.clear(scope);
  expect(await owner.save(state)).toBe(false);
  expect(await reset).toBe(true);
  expect(await pending).toBe(true);
  expect(await owner.load(scope)).toBeUndefined();
  expect(await readWalletRecord('other-wallet')).toEqual({ revision: 1, raw: 'other' });
});
it('rolls back all chunks/head on transaction abort after some puts and rejects an interrupted ACK', async () => {
  const previous = 'a'.repeat(WALLET_CHUNK_CHARS + 1);
  await writeWalletRecord(scope, 0, previous);
  const original = IDBObjectStore.prototype.put;
  let puts = 0;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore['put']>
  ) {
    const result = original.apply(this, args);
    if (++puts === 2) this.transaction.abort();
    return result;
  });
  await expect(writeWalletRecord(scope, 1, 'b'.repeat(previous.length))).rejects.toThrow();
  vi.restoreAllMocks();
  expect(await readWalletRecord(scope)).toEqual({ revision: 1, raw: previous });
});
it('retains a failed reset barrier until explicit retry, never reloads the old saved cursor', async () => {
  const owner = new WalletPersistence();
  await owner.load(scope);
  await owner.save(state);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('quota', 'QuotaExceededError');
  });
  expect(await owner.clear(scope)).toBe(false);
  await expect(owner.load(scope)).rejects.toThrow('reset failed');
  expect(await owner.save(state)).toBe(false);
  put.mockRestore();
  expect(await owner.clear(scope)).toBe(true);
  expect(await owner.load(scope)).toBeUndefined();
});
it('rejects oversized manifests and missing/oversized chunks before assembling a snapshot', async () => {
  await writeWalletRecord(scope, 0, 'abc');
  await edit('heads', scope, { revision: 1, chars: MAX_WALLET_RECORD_CHARS + 1, chunks: MAX_WALLET_CHUNKS });
  await expect(readWalletRecord(scope)).rejects.toThrow('manifest');
  await edit('heads', scope, { revision: 1, chars: 3, chunks: 1 });
  await edit('chunks', [scope, 0], 'x'.repeat(WALLET_CHUNK_CHARS + 1));
  await expect(readWalletRecord(scope)).rejects.toThrow('chunk');
  await edit('chunks', [scope, 0], undefined);
  await expect(readWalletRecord(scope)).rejects.toThrow('chunk');
});
it('requires loaded ownership and strict durability and never falls back to localStorage', async () => {
  const local = vi.fn(() => {
    throw new Error('must not access localStorage');
  });
  vi.stubGlobal('localStorage', { setItem: local, getItem: local, removeItem: local });
  const owner = new WalletPersistence();
  expect(await owner.save(state)).toBe(false);
  await owner.load(scope);
  expect(await owner.save(state)).toBe(true);
  expect(local).not.toHaveBeenCalled();
  vi.stubGlobal('indexedDB', undefined);
  expect(await owner.save(state)).toBe(false);
});
it('fails closed when the browser does not provide strict transaction durability', async () => {
  const transaction = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, names, mode) {
    return transaction.call(this, names, mode, { durability: 'relaxed' });
  });
  await expect(writeWalletRecord(scope, 0, 'new')).rejects.toThrow('Strict');
  expect(await readWalletRecord(scope)).toEqual({ revision: 0 });
});
it('times out an unavailable open and closes a late successful connection', async () => {
  vi.useFakeTimers();
  const request = {} as IDBOpenDBRequest;
  const close = vi.fn();
  vi.stubGlobal('indexedDB', { open: () => request });
  const pending = expect(readWalletRecord(scope)).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10_000);
  await pending;
  Object.defineProperty(request, 'result', { value: { close } });
  request.onsuccess!.call(request, new Event('success'));
  expect(close).toHaveBeenCalledOnce();
  vi.useRealTimers();
});
it('does not acknowledge a request success if the transaction has not completed', async () => {
  let complete!: (ok: boolean) => void;
  const ack = new Promise<boolean>((r) => {
    complete = r;
  });
  let current: LightClientState = state,
    broadcast = false;
  const next = { ...state, transactions: [...state.transactions] };
  const gate = commitWalletIntent(
    () => current,
    async (update) => {
      current = update(current);
      return ack;
    },
    () => next,
  ).then(() => {
    broadcast = true;
  });
  await Promise.resolve();
  expect(broadcast).toBe(false);
  complete(true);
  await gate;
  expect(broadcast).toBe(true);
});
it('blocks broadcast on a failed commit or wallet/reset change while awaiting completion', async () => {
  let current: LightClientState = state;
  await expect(
    commitWalletIntent(
      () => current,
      async (update) => {
        current = update(current);
        return false;
      },
      (s) => s,
    ),
  ).rejects.toThrow('could not be saved');
  await expect(
    commitWalletIntent(
      () => current,
      async (update) => {
        current = { ...update(current), connectionRevision: current.connectionRevision + 1 };
        return true;
      },
      (s) => s,
    ),
  ).rejects.toThrow('changed');
});
