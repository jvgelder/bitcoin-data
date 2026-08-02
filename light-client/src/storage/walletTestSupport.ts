import { IDBFactory, IDBKeyRange, IDBObjectStore, IDBDatabase } from 'fake-indexeddb';
import { vi } from 'vitest';
import { WalletPersistence } from './walletPersistence';
import { readWalletRecord, writeWalletRecord } from './walletDatabase';
import type { LightClientState } from '../wallet/types';

let store: WalletPersistence;
const scopes = new Set<string>();
export function setupWalletDatabase(available = true) {
  if (available) vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('IDBObjectStore', IDBObjectStore);
  vi.stubGlobal('IDBDatabase', IDBDatabase);
  store = new WalletPersistence();
  scopes.clear();
}
export const walletStore = () => store;
export async function saveWalletSnapshot(state: LightClientState) {
  try {
    if (state.progressScope && !scopes.has(state.progressScope)) {
      await store.load(state.progressScope);
      scopes.add(state.progressScope);
    }
    return await store.save(state);
  } catch {
    return false;
  }
}
export async function loadWalletSnapshot(scope: string) {
  const snapshot = await store.load(scope);
  scopes.add(scope);
  return snapshot;
}
export async function rawWalletRecord(scope: string) {
  return (await readWalletRecord(scope)).raw;
}
export async function replaceWalletRecord(scope: string, raw: string) {
  const record = await readWalletRecord(scope);
  await writeWalletRecord(scope, record.revision, raw);
}
