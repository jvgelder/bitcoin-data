import { localStorageIfAvailable } from '../utils/environment';

/** Current-format small records only; wallet transactions stay in IndexedDB. */
export type StorageResult = { ok: true } | { ok: false; reason: 'invalid' | 'unavailable' | 'storage' };
interface StorageRead<T> {
  value: T;
  status: 'stored' | 'missing' | 'invalid' | 'unavailable' | 'storage';
}

export function storageKey(name: string): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error('invalid storage record name');
  return `sp-light-client.${name}.v1`;
}

function remove(key: string): StorageResult {
  try {
    const storage = localStorageIfAvailable();
    if (!storage) return { ok: false, reason: 'unavailable' };
    storage.removeItem(key);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'storage' };
  }
}

/** Shared mechanics only; callers retain their own secret-selection policy. */
export function removeLocalRecord(name: string): StorageResult {
  return remove(storageKey(name));
}

export function smallRecord<T>(options: {
  name: string;
  parse: (value: unknown) => T | undefined;
  defaults: () => T;
  maxChars: number;
}) {
  const key = storageKey(options.name);
  if (!Number.isSafeInteger(options.maxChars) || options.maxChars < 1 || options.maxChars > 1024 * 1024)
    throw new Error('invalid small record size');
  const fallback = (status: StorageRead<T>['status']): StorageRead<T> => ({ status, value: options.defaults() });
  return {
    read(): StorageRead<T> {
      let raw: string | null;
      try {
        const storage = localStorageIfAvailable();
        if (!storage) return fallback('unavailable');
        raw = storage.getItem(key);
      } catch {
        return fallback('storage');
      }
      if (raw === null) return fallback('missing');
      if (typeof raw !== 'string' || raw.length > options.maxChars) return fallback('invalid');
      try {
        const value = options.parse(JSON.parse(raw) as unknown);
        return value === undefined ? fallback('invalid') : { status: 'stored', value };
      } catch {
        return fallback('invalid');
      }
    },
    write(value: T): StorageResult {
      let raw: string;
      try {
        const checked = options.parse(value);
        if (checked === undefined) return { ok: false, reason: 'invalid' };
        const text = JSON.stringify(checked);
        if (typeof text !== 'string' || text.length > options.maxChars) return { ok: false, reason: 'invalid' };
        raw = text;
      } catch {
        return { ok: false, reason: 'invalid' };
      }
      try {
        const storage = localStorageIfAvailable();
        if (!storage) return { ok: false, reason: 'unavailable' };
        storage.setItem(key, raw);
        return { ok: true };
      } catch {
        return { ok: false, reason: 'storage' };
      }
    },
    remove(): StorageResult {
      return remove(key);
    },
  };
}

export function recordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32) return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}
