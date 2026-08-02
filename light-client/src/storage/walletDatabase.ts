/** Wallet database. All values and work are bounded per scope. */
import { hasExactKeys, isRecord } from '@bitcoindata/common';
export const WALLET_DATABASE = 'sp-light-client.wallet.current';
export const WALLET_CHUNK_CHARS = 65_536;
export const MAX_WALLET_RECORD_CHARS = 4_000_000;
export const MAX_WALLET_CHUNKS = Math.ceil(MAX_WALLET_RECORD_CHARS / WALLET_CHUNK_CHARS);
const TIMEOUT_MS = 10_000;
interface Manifest {
  revision: number;
  chars: number;
  chunks: number;
}

function validManifest(value: unknown): value is Manifest {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['chars', 'chunks', 'revision']) &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0 &&
    typeof value.chars === 'number' &&
    Number.isSafeInteger(value.chars) &&
    value.chars >= 0 &&
    value.chars <= MAX_WALLET_RECORD_CHARS &&
    value.chunks === Math.ceil(value.chars / WALLET_CHUNK_CHARS)
  );
}
function checkScope(scope: string) {
  if (!scope || scope.length > 4096) throw new Error('Invalid wallet storage scope');
}
async function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(new Error('Wallet database open timed out')), TIMEOUT_MS);
    const fail = (error: unknown) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    };
    try {
      const request = globalThis.indexedDB.open(WALLET_DATABASE, 1);
      request.onupgradeneeded = () => {
        if (settled) {
          request.transaction!.abort();
          return;
        }
        request.result.createObjectStore('heads');
        request.result.createObjectStore('chunks');
      };
      request.onerror = () => fail(request.error ?? new Error('Wallet database unavailable'));
      request.onblocked = () => fail(new Error('Wallet database is blocked by another tab'));
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        db.onversionchange = () => db.close();
        resolve(db);
      };
    } catch (error) {
      fail(error);
    }
  });
}

/** Read one bounded chunk at a time in a single consistent transaction. */
export async function readWalletRecord(scope: string): Promise<{ revision: number; raw?: string }> {
  checkScope(scope);
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['heads', 'chunks'], 'readonly');
      let error: unknown;
      let result: { revision: number; raw?: string } = { revision: 0 };
      const timer = setTimeout(() => abort(new Error('Wallet read timed out')), TIMEOUT_MS);
      const abort = (reason: unknown) => {
        error = reason;
        try {
          tx.abort();
        } catch {
          clearTimeout(timer);
          reject(reason);
        }
      };
      tx.onabort = () => {
        clearTimeout(timer);
        reject(error ?? tx.error ?? new Error('Wallet read aborted'));
      };
      tx.oncomplete = () => {
        clearTimeout(timer);
        resolve(result);
      };
      const request = tx.objectStore('heads').get(scope);
      request.onsuccess = () => {
        const head: unknown = request.result;
        if (head === undefined) return;
        if (!validManifest(head)) {
          abort(new Error('Invalid wallet manifest'));
          return;
        }
        result = { revision: head.revision };
        if (!head.chunks) return; // Revision-preserving reset tombstone.
        const pieces: string[] = [];
        const next = (index: number) => {
          const part = tx.objectStore('chunks').get([scope, index]);
          part.onsuccess = () => {
            const value: unknown = part.result;
            const expected = Math.min(WALLET_CHUNK_CHARS, head.chars - index * WALLET_CHUNK_CHARS);
            if (typeof value !== 'string' || value.length !== expected) {
              abort(new Error('Invalid wallet chunk'));
              return;
            }
            pieces.push(value);
            if (index + 1 < head.chunks) next(index + 1);
            else result.raw = pieces.join('');
          };
        };
        next(0);
      };
    });
  } finally {
    db.close();
  }
}

/** Compare revision and replace every chunk + head atomically. Completion is the ACK. */
export async function writeWalletRecord(scope: string, expectedRevision: number, raw?: string): Promise<number> {
  checkScope(scope);
  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    expectedRevision >= Number.MAX_SAFE_INTEGER ||
    (raw != null && (!raw.length || raw.length > MAX_WALLET_RECORD_CHARS))
  )
    throw new Error('Invalid wallet write bounds');
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['heads', 'chunks'], 'readwrite', { durability: 'strict' });
      let error: unknown;
      const timer = setTimeout(() => abort(new Error('Wallet commit timed out')), TIMEOUT_MS);
      const abort = (reason: unknown) => {
        error = reason;
        try {
          tx.abort();
        } catch {
          clearTimeout(timer);
          reject(reason);
        }
      };
      tx.onabort = () => {
        clearTimeout(timer);
        reject(error ?? tx.error ?? new Error('Wallet commit aborted'));
      };
      tx.oncomplete = () => {
        clearTimeout(timer);
        resolve(expectedRevision + 1);
      };
      if (tx.durability !== 'strict') {
        abort(new Error('Strict wallet transaction durability is unavailable'));
        return;
      }
      const heads = tx.objectStore('heads'),
        chunks = tx.objectStore('chunks');
      const request = heads.get(scope);
      request.onsuccess = () => {
        try {
          const head: unknown = request.result;
          if (head !== undefined && !validManifest(head)) throw new Error('Invalid wallet manifest');
          if ((head?.revision ?? 0) !== expectedRevision)
            throw new Error('Wallet changed in another tab; reconnect before saving or sending');
          chunks.delete(IDBKeyRange.bound([scope, 0], [scope, MAX_WALLET_CHUNKS]));
          const chars = raw?.length ?? 0,
            count = Math.ceil(chars / WALLET_CHUNK_CHARS);
          for (let index = 0; index < count; index++)
            chunks.put(raw!.slice(index * WALLET_CHUNK_CHARS, (index + 1) * WALLET_CHUNK_CHARS), [scope, index]);
          heads.put({ revision: expectedRevision + 1, chars, chunks: count } satisfies Manifest, scope);
        } catch (reason) {
          abort(reason);
        }
      };
    });
  } finally {
    db.close();
  }
}
