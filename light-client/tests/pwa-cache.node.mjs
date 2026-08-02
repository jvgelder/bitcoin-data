import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const origin = 'https://wallet.example';
const scope = `${origin}/wallet/`;

function worker() {
  const handlers = new Map();
  const records = new Map();
  const cacheNames = new Set();
  let claimed = false;
  const requests = [];
  let online = true;
  let status = 200;
  const key = (request) => (typeof request === 'string' ? request : request.url);
  const cache = {
    match: async (request) => records.get(key(request))?.clone(),
    put: async (request, response) => records.set(key(request), response.clone()),
  };
  runInNewContext(source, {
    self: {
      addEventListener: (type, handler) => handlers.set(type, handler),
      registration: { scope },
      clients: { claim: async () => (claimed = true) },
    },
    caches: {
      open: async (name) => {
        cacheNames.add(name);
        return cache;
      },
    },
    URL,
    fetch: async (request) => {
      requests.push(request.url);
      if (!online) throw new Error('offline');
      return new Response(request.url, { status, headers: { 'content-type': 'text/html' } });
    },
  });
  return {
    records,
    cacheNames,
    claimed: () => claimed,
    requests,
    offline: () => (online = false),
    status: (next) => (status = next),
    fetch(url, options = {}) {
      let response;
      handlers.get('fetch')({
        request: { url, method: 'GET', mode: 'cors', headers: new Headers(), ...options },
        respondWith: (work) => (response = work),
      });
      return response;
    },
    activate() {
      let completion;
      handlers.get('activate')({ waitUntil: (work) => (completion = work) });
      return completion;
    },
  };
}

test('does not intercept API requests, dev modules, unrelated URLs or authenticated requests', () => {
  const sw = worker();
  for (const path of [
    'api/tip',
    'api/mempool/template',
    'src/settings/rescanDefaults.ts',
    '@vite/client',
    'node_modules/x',
  ]) {
    assert.equal(sw.fetch(`${scope}${path}`), undefined);
  }
  assert.equal(sw.fetch(`${scope}api/tip`, { mode: 'navigate' }), undefined);
  assert.equal(sw.fetch(`${origin}/assets/app-abc.js`), undefined);
  assert.equal(sw.fetch('https://other.example/wallet/assets/app-abc.js'), undefined);
  assert.equal(sw.fetch(`${scope}assets/app-abc.js?key=secret`), undefined);
  assert.equal(
    sw.fetch(`${scope}assets/app-abc.js`, { headers: new Headers({ Authorization: 'Bearer secret' }) }),
    undefined,
  );
  assert.equal(sw.fetch(`${scope}assets/app-abc.js`, { method: 'POST' }), undefined);
  assert.equal(sw.records.size, 0);
  assert.equal(sw.requests.length, 0);
});

test('static assets are cached and available offline; failed downloads are not cached', async () => {
  const sw = worker();
  const asset = `${scope}assets/index-abc.js`;
  assert.equal(await (await sw.fetch(asset)).text(), asset);
  sw.status(503);
  const missing = `${scope}assets/missing.js`;
  assert.equal((await sw.fetch(missing)).status, 503);
  assert.equal(sw.records.has(missing), false);
  sw.offline();
  assert.equal(await (await sw.fetch(asset)).text(), asset);
  assert.deepEqual(sw.requests, [asset, missing]);
  assert.deepEqual([...sw.cacheNames], ['sp-wallet']);
});

test('successful shell navigations replace the offline fallback, but errors do not', async () => {
  const sw = worker();
  assert.equal((await sw.fetch(scope, { mode: 'navigate' })).status, 200);
  sw.status(503);
  assert.equal((await sw.fetch(scope, { mode: 'navigate' })).status, 503);
  sw.offline();
  assert.equal(await (await sw.fetch(scope, { mode: 'navigate' })).text(), scope);
});

test('activation claims clients without cache migration', async () => {
  const sw = worker();
  await sw.activate();
  assert.equal(sw.claimed(), true);
  assert.equal(sw.cacheNames.size, 0);
});
