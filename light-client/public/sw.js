/*
 * Cache only the static production wallet shell and assets. API requests,
 * development modules and other same-origin requests must go to the network.
 */
const CACHE_NAME = 'sp-wallet';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(['./'])));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (request.mode === 'navigate' && (path === '' || path === 'index.html')) {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
            await caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(scope.href, response.clone()))
              .catch(() => undefined);
          }
          return response;
        })
        .catch(async (error) => {
          const cached = await caches.open(CACHE_NAME).then((cache) => cache.match(scope.href));
          if (cached) return cached;
          throw error;
        }),
    );
    return;
  }
  if (url.search || !/^(?:assets\/[^/]+|icons\/[^/]+|manifest\.webmanifest)$/.test(path)) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && !response.redirected) await cache.put(request, response.clone()).catch(() => undefined);
      return response;
    }),
  );
});

/*
 * Background block check (Periodic Background Sync; Chrome, Edge and Samsung
 * Internet only). The worker has no scan key and scans nothing: it asks the
 * light server for its tip and, when there are blocks the open app has not seen,
 * posts one generic reminder until the app is opened again (the app rewrites the
 * record, clearing notifiedHeight). Names must match src/sync/backgroundCheck.ts.
 */
const BACKGROUND_DB_NAME = 'sp-light-client.background';
const BACKGROUND_DB_VERSION = 1;
const BACKGROUND_STORE = 'records';
const BLOCK_CHECK_KEY = 'block-check';
const BLOCK_CHECK_TAG = 'sp-block-check';
const BLOCK_CHECK_NOTIFICATION_TAG = 'sp-wallet-blocks';
const TIP_TIMEOUT_MS = 20_000;
const MAX_TIP_HEIGHT = 0xffffffff;

function openBackgroundDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKGROUND_DB_NAME, BACKGROUND_DB_VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore(BACKGROUND_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function backgroundRecord(db, mode, change) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKGROUND_STORE, mode);
    const store = tx.objectStore(BACKGROUND_STORE);
    let value;
    const read = store.get(BLOCK_CHECK_KEY);
    read.onsuccess = () => {
      value = read.result;
      if (change && value) store.put(change(value), BLOCK_CHECK_KEY);
    };
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
  });
}

async function fetchTipHeight(server) {
  const url = new URL(`${server.url.replace(/\/+$/, '')}/tip`);
  const headers = { Accept: 'application/json' };
  if (server.apiKey) {
    if (server.apiKeyPlacement === 'header') headers[server.apiKeyName || 'x-api-key'] = server.apiKey;
    if (server.apiKeyPlacement === 'bearer') headers.Authorization = `Bearer ${server.apiKey}`;
    if (server.apiKeyPlacement === 'query') url.searchParams.set(server.apiKeyName || 'api_key', server.apiKey);
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`tip request failed: ${response.status}`);
  const tip = await response.json();
  if (!Number.isSafeInteger(tip?.height) || tip.height < 0 || tip.height > MAX_TIP_HEIGHT)
    throw new Error('invalid tip');
  return tip.height;
}

async function checkForNewBlocks() {
  const db = await openBackgroundDb();
  try {
    const record = await backgroundRecord(db, 'readonly');
    if (!record || record.notifiedHeight != null) return;
    const height = await fetchTipHeight(record.server);
    if (height <= record.seenHeight) return;
    await self.registration.showNotification('New blocks to check', {
      body: 'Open the wallet to look for new payments.',
      icon: './icons/icon-192.png',
      tag: BLOCK_CHECK_NOTIFICATION_TAG,
    });
    await backgroundRecord(db, 'readwrite', (current) => ({ ...current, notifiedHeight: height }));
  } finally {
    db.close();
  }
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== BLOCK_CHECK_TAG) return;
  // Failures (offline, server down, no permission) are retried at the next interval.
  event.waitUntil(checkForNewBlocks().catch(() => undefined));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      const existing = clientList.find((client) => 'focus' in client);
      if (existing) return existing.focus();
      return self.clients.openWindow('./');
    }),
  );
});
