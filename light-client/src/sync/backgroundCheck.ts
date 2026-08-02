/**
 * Background block check (Periodic Background Sync, Chromium only).
 *
 * The service worker cannot scan: it has no scan key. While the app is closed it
 * only asks the light server for the tip and, if there are blocks the wallet has
 * not seen, posts one generic reminder until the app is opened again. The app
 * keeps a small record in IndexedDB for it. Names here must match public/sw.js.
 */
import type { EndpointProvider } from '../wallet/types';

const BACKGROUND_DB_NAME = 'sp-light-client.background';
const BACKGROUND_DB_VERSION = 1;
const BACKGROUND_STORE = 'records';
const BLOCK_CHECK_KEY = 'block-check';
export const BLOCK_CHECK_TAG = 'sp-block-check';
/** Requested interval; the browser decides the real one from site engagement. */
const BLOCK_CHECK_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;

interface BlockCheckRecord {
  network: string;
  server: Pick<EndpointProvider, 'url' | 'apiKey' | 'apiKeyPlacement' | 'apiKeyName'>;
  /** Highest tip the open app has seen. */
  seenHeight: number;
  /** Set by the service worker once it has posted a reminder; cleared when the app is open. */
  notifiedHeight?: number;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKGROUND_DB_NAME, BACKGROUND_DB_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BACKGROUND_STORE);
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('background database unavailable'));
    };
  });
}

async function write(value: BlockCheckRecord | undefined): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BACKGROUND_STORE, 'readwrite');
      const store = tx.objectStore(BACKGROUND_STORE);
      if (value) store.put(value, BLOCK_CHECK_KEY);
      else store.delete(BLOCK_CHECK_KEY);
      tx.oncomplete = () => {
        resolve();
      };
      tx.onerror = () => {
        reject(tx.error ?? new Error('background record write failed'));
      };
    });
  } finally {
    db.close();
  }
}

/** Record what the open app has seen. Writing also clears any posted reminder. */
export function saveBlockCheckRecord(record: Omit<BlockCheckRecord, 'notifiedHeight'>): Promise<void> {
  return write(record);
}

export function clearBlockCheckRecord(): Promise<void> {
  return write(undefined);
}

/** Periodic Background Sync is not in TypeScript's DOM types (Chromium-only API). */
interface PeriodicSyncManager {
  register: (tag: string, options: { minInterval: number }) => Promise<void>;
  unregister: (tag: string) => Promise<void>;
}

function periodicSyncOf(registration: ServiceWorkerRegistration | undefined): PeriodicSyncManager | undefined {
  const manager: unknown = registration && 'periodicSync' in registration ? registration.periodicSync : undefined;
  return typeof manager === 'object' && manager !== null && 'register' in manager && 'unregister' in manager
    ? (manager as PeriodicSyncManager)
    : undefined;
}

/** Whether this browser has Periodic Background Sync (not Firefox or Safari). */
export function periodicBlockCheckSupported(): boolean {
  return typeof ServiceWorkerRegistration !== 'undefined' && 'periodicSync' in ServiceWorkerRegistration.prototype;
}

export type BlockCheckStatus = 'enabled' | 'unsupported' | 'no-service-worker' | 'not-permitted';

/**
 * Register the periodic check. Chrome only grants the permission to installed
 * apps, so an uninstalled tab reports 'not-permitted'.
 */
export async function enablePeriodicBlockCheck(): Promise<BlockCheckStatus> {
  if (!periodicBlockCheckSupported()) return 'unsupported';
  const periodicSync = periodicSyncOf(await navigator.serviceWorker.getRegistration());
  if (!periodicSync) return 'no-service-worker';
  try {
    const permission = await navigator.permissions.query({ name: 'periodic-background-sync' as PermissionName });
    if (permission.state !== 'granted') return 'not-permitted';
    await periodicSync.register(BLOCK_CHECK_TAG, { minInterval: BLOCK_CHECK_MIN_INTERVAL_MS });
    return 'enabled';
  } catch {
    return 'not-permitted';
  }
}

export async function disablePeriodicBlockCheck(): Promise<void> {
  if (periodicBlockCheckSupported()) {
    const periodicSync = periodicSyncOf(await navigator.serviceWorker.getRegistration());
    await periodicSync?.unregister(BLOCK_CHECK_TAG).catch(() => undefined);
  }
  await clearBlockCheckRecord().catch(() => undefined);
}
