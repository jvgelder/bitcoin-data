/** Runs public/sw.js against the record the app writes, with fake IndexedDB, fetch and notifications. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';
import { BLOCK_CHECK_TAG, clearBlockCheckRecord, saveBlockCheckRecord } from './backgroundCheck';

const SEEN_HEIGHT = 900_000;
const SERVER = {
  url: 'https://light.example/',
  apiKey: 'secret',
  apiKeyPlacement: 'bearer' as const,
  apiKeyName: undefined,
};
const swSource = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');

type Handler = (event: { tag?: string; waitUntil: (work: Promise<unknown>) => void }) => void;
let handlers: Map<string, Handler>;
let showNotification: ReturnType<typeof vi.fn>;
let tipHeight: number;
let requests: { url: string; headers: Record<string, string> }[];

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  handlers = new Map();
  showNotification = vi.fn(async () => undefined);
  requests = [];
  tipHeight = SEEN_HEIGHT;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL, init: { headers: Record<string, string> }) => {
      requests.push({ url: url.toString(), headers: init.headers });
      return new Response(JSON.stringify({ height: tipHeight, block_hash: 'aa'.repeat(32) }));
    }),
  );
  const self = {
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    registration: { showNotification },
    location: { origin: 'https://wallet.example' },
  };
  // The service worker is plain browser JavaScript; run it in its own context with a fake `self`.
  runInNewContext(swSource, {
    self,
    indexedDB: globalThis.indexedDB,
    URL,
    AbortSignal,
    fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function periodicSync(tag = BLOCK_CHECK_TAG) {
  const work: Promise<unknown>[] = [];
  handlers.get('periodicsync')!({ tag, waitUntil: (promise) => work.push(promise) });
  await Promise.all(work);
}

describe('background block check (service worker)', () => {
  it('does nothing without a record or before new blocks', async () => {
    await periodicSync();
    expect(requests).toEqual([]);
    await saveBlockCheckRecord({ network: 'mainnet', server: SERVER, seenHeight: SEEN_HEIGHT });
    await periodicSync();
    expect(requests).toHaveLength(1);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('posts one generic reminder until the app is opened again', async () => {
    await saveBlockCheckRecord({ network: 'mainnet', server: SERVER, seenHeight: SEEN_HEIGHT });
    tipHeight = SEEN_HEIGHT + 2;
    await periodicSync();
    expect(requests[0]).toEqual({
      url: 'https://light.example/tip',
      headers: { Accept: 'application/json', Authorization: 'Bearer secret' },
    });
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0]).toBe('New blocks to check');
    tipHeight += 5;
    await periodicSync();
    expect(showNotification).toHaveBeenCalledTimes(1);
    // Opening the app rewrites the record, clearing the reminder.
    await saveBlockCheckRecord({ network: 'mainnet', server: SERVER, seenHeight: tipHeight });
    tipHeight += 1;
    await periodicSync();
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it('ignores other tags, cleared records and failing servers', async () => {
    await saveBlockCheckRecord({ network: 'mainnet', server: SERVER, seenHeight: SEEN_HEIGHT });
    tipHeight = SEEN_HEIGHT + 1;
    await periodicSync('other');
    expect(requests).toEqual([]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 503 })),
    );
    await periodicSync();
    expect(showNotification).not.toHaveBeenCalled();
    await clearBlockCheckRecord();
    await periodicSync();
    expect(showNotification).not.toHaveBeenCalled();
  });
});
