import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  LightBlockClient,
  boundedFetch,
  createDirectRangeDecoder,
  createSyncSession,
  runSyncSession,
} from 'sp-light-client/client';
import { parseBinaryRangeFrame, decodeBudgetedMessages, decodeLightBlock } from 'sp-light-client/codec';

const fixtures = process.argv[2]
  ? new URL('file://' + process.argv[2])
  : new URL('../../tests/fixtures/', import.meta.url);
const base = new URL('shared-v1/', fixtures);
const body = new Uint8Array(readFileSync(new URL('baseline-fingerprints.range', base)));
const frame = parseBinaryRangeFrame(body);
const blocks = frame.messages.map(decodeLightBlock);
const sample = { request: { start: blocks[0].height, fullOutputKeys: false }, blocks };
const tipHeight = blocks.at(-1).height,
  tipHash = blocks.at(-1).block_hash;
function headers(start, end, tip = tipHeight) {
  return {
    'x-bitcoindata-range-start': String(start),
    'x-bitcoindata-range-end': String(end),
    'x-bitcoindata-tip-height': String(tipHeight),
    'x-bitcoindata-tip-hash': tipHash,
    ...(end === tip ? {} : { 'x-bitcoindata-next-start': String(end + 1) }),
  };
}
function streamed(bytes, responseHeaders) {
  let offset = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (offset === bytes.length) {
          controller.close();
          return;
        }
        const end = Math.min(bytes.length, offset + 7);
        controller.enqueue(bytes.slice(offset, end));
        offset = end;
      },
    }),
    { headers: responseHeaders },
  );
}
// Split the independent two-record server fixture into byte-limited pages.
function pageBody(index) {
  const record = frame.messages[index];
  const bytes = new Uint8Array(12 + record.length);
  bytes.set([66, 68, 83, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, record.length, true);
  bytes.set(record, 12);
  return bytes;
}

test('public download client uses only supplied transport and a stateful decoder capability', async () => {
  assert.throws(() => new LightBlockClient('https://example.invalid', {}), /transport/);
  assert.throws(
    () =>
      new LightBlockClient('', {
        fetch: async () => {
          throw new Error('unused');
        },
      }),
    /base URL/,
  );
  const requests = [];
  const events = [];
  const decoder = {
    created: 0,
    decode: decodeBudgetedMessages,
    createRangeSession(count, signal) {
      this.created++;
      events.push('create');
      const direct = createDirectRangeDecoder(count, signal);
      return {
        decode: (bytes) => direct.decode(bytes),
        async finish() {
          events.push('finish');
          await direct.finish();
        },
        close() {
          events.push('close');
          direct.close();
        },
      };
    },
  };
  const client = new LightBlockClient('https://example.invalid/', {
    auth: { apiKey: 'test-key', apiKeyPlacement: 'bearer' },
    decoder,
    fetch: async (input, init) => {
      requests.push([new URL(String(input)), init]);
      return streamed(body, headers(sample.request.start, sample.request.start + 1));
    },
  });
  const result = await client.getBlockRange(sample.request);
  assert.deepEqual(
    result.blocks.map((b) => b.height),
    sample.blocks.map((b) => b.height),
  );
  assert.equal(decoder.created, 1);
  assert.deepEqual(events, ['create', 'finish', 'close']);
  assert.equal(requests[0][0].pathname, '/blocks/light');
  for (const removed of ['count', 'max_bytes', 'snapshot_height', 'snapshot_hash'])
    assert.equal(requests[0][0].searchParams.has(removed), false);
  assert.equal(requests[0][1].headers.Authorization, 'Bearer test-key');
  assert.equal(result.complete, true);
});

test('public frozen session follows server-sized streamed pages and rejects a disconnected page before publishing', async () => {
  for (const altered of [false, true]) {
    const profile = { fullOutputKeys: sample.request.fullOutputKeys, cutthrough: false };
    const session = createSyncSession(sample.request.start, sample.request.start + 1, profile);
    const events = [],
      queries = [];
    const client = new LightBlockClient('https://example.invalid', {
      fetch: async (input) => {
        const url = new URL(String(input)),
          start = Number(url.searchParams.get('start'));
        const index = start - sample.request.start;
        queries.push(url.searchParams);
        events.push(`fetch ${start}`);
        return streamed(pageBody(index), headers(start, start));
      },
    });
    const applied = [];
    const pending = runSyncSession(
      session,
      new AbortController().signal,
      (request) => client.getBlockRange(request),
      async (page) => {
        applied.push(page.end);
        profile.fullOutputKeys = true;
        if (altered) page.blocks.at(-1).block_hash = 'ff'.repeat(32);
        await Promise.resolve();
        events.push(`apply ${page.end}`);
      },
    );
    if (altered) await assert.rejects(pending, /continuity/);
    else await pending;
    assert.deepEqual(applied, altered ? [sample.request.start] : [sample.request.start, session.end]);
    assert.deepEqual(
      queries.map((q) => q.get('full_output_keys')),
      [String(sample.request.fullOutputKeys), String(sample.request.fullOutputKeys)],
    );
    assert.deepEqual(events.slice(0, 3), [
      `fetch ${sample.request.start}`,
      `apply ${sample.request.start}`,
      `fetch ${session.end}`,
    ]);
  }
});

test('aborting an uncooperative transport rejects promptly and cancels its eventual body', async () => {
  const controller = new AbortController();
  let resolve;
  let cancelled = false;
  let active;
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
  );
  const pending = boundedFetch(
    (_input, init) => {
      active = init.signal;
      return new Promise((r) => {
        resolve = r;
      });
    },
    'https://example.invalid',
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(active.aborted, true);
  resolve(response);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cancelled, true);
});

test('decoder cleanup runs after an aborted range without a finished or published result', async () => {
  const controller = new AbortController();
  const events = [];
  const client = new LightBlockClient('https://example.invalid', {
    fetch: async () => streamed(body, headers(sample.request.start, sample.request.start + 1)),
    decoder: {
      decode: decodeBudgetedMessages,
      createRangeSession(count, signal) {
        const direct = createDirectRangeDecoder(count, signal);
        return {
          async decode(bytes) {
            const result = await direct.decode(bytes);
            controller.abort();
            return result;
          },
          async finish() {
            events.push('finish');
            await direct.finish();
          },
          close() {
            events.push('close');
            direct.close();
          },
        };
      },
    },
  });
  await assert.rejects(client.getBlockRange(sample.request, controller.signal), { name: 'AbortError' });
  assert.deepEqual(events, ['close']);
});

test('an uncooperative decoder is closed on cancellation and cannot keep the caller waiting', async () => {
  for (const single of [false, true]) {
    const controller = new AbortController();
    let ready;
    const started = new Promise((resolve) => {
      ready = resolve;
    });
    let closed = false;
    const stall = () => {
      ready();
      return new Promise(() => {});
    };
    const client = new LightBlockClient('https://example.invalid', {
      fetch: async () =>
        single
          ? new Response(frame.messages[0].slice())
          : streamed(body, headers(sample.request.start, sample.request.start + 1)),
      decoder: {
        decode: stall,
        createRangeSession() {
          return {
            decode: stall,
            finish: async () => {},
            close() {
              closed = true;
            },
          };
        },
      },
    });
    const pending = single
      ? client.getBlock(sample.request.start, {}, controller.signal)
      : client.getBlockRange(sample.request, controller.signal);
    await started;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await Promise.resolve();
    if (!single) assert.equal(closed, true);
  }
});

test('normal scanning streams only LightBlocks and forwards the spent-ID option', async () => {
  const messages = frame.messages;
  const omittedFrame = new Uint8Array(8 + messages.reduce((n, b) => n + 4 + b.length, 0));
  omittedFrame.set([66, 68, 83, 82]);
  const view = new DataView(omittedFrame.buffer);
  view.setUint32(4, messages.length, true);
  let offset = 8;
  for (const bytes of messages) {
    view.setUint32(offset, bytes.length, true);
    omittedFrame.set(bytes, offset + 4);
    offset += 4 + bytes.length;
  }
  let requested;
  const client = new LightBlockClient('https://example.invalid', {
    fetch: async (url) => {
      requested = new URL(url);
      return streamed(omittedFrame, headers(sample.request.start, sample.request.start + messages.length - 1));
    },
  });
  const result = await client.getBlockRange({ ...sample.request, includeSpentIds: false });
  assert.equal(requested.pathname, '/blocks/light');
  assert.equal(requested.searchParams.get('include_spent_ids'), 'false');
  assert.equal(result.blocks.length, messages.length);
});

test('public HTTP client fetches the complete packed mempool template', async () => {
  const expected = JSON.parse(readFileSync(new URL('mempool-packed.json', fixtures), 'utf8'));
  const body = readFileSync(new URL('mempool-packed.capnp', fixtures));
  const client = new LightBlockClient('https://light.example', {
    auth: { apiKey: 'secret', apiKeyPlacement: 'bearer' },
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://light.example/mempool/template');
      assert.equal(init.headers.Authorization, 'Bearer secret');
      assert.equal(init.headers.Accept, 'application/octet-stream');
      return new Response(body, {
        headers: {
          'content-type': 'application/octet-stream',
          'x-bitcoindata-mempool-age': '1',
          'x-bitcoindata-mempool-max-age': '90',
        },
      });
    },
  });
  const result = await client.getMempoolTemplate();
  assert.deepEqual(result.groups, expected.groups);
  assert.deepEqual(result.pendingSpentIds, expected.pendingSpentIds);
  assert.equal(result.rpcTipHash, expected.rpcTipHash);
});

test('public provider verification accepts independent structural source implementations', async () => {
  const { verifyLightProvider, verifyCheckpoint, verifyBlockProvider, selectVerifiedProvider } = await import(
    'sp-light-client/client'
  );
  const { GENESIS_HASHES } = await import('bitcoin-headers');
  const anchor = { height: 42, block_hash: 'ab'.repeat(32), first_tid: 0 };
  const tip = { height: 42, block_hash: anchor.block_hash };
  const customSource = {
    getHealth: async () => ({ ok: true }),
    getManifest: async () => ({ network: 'regtest', start_height: 42, tip }),
    getTip: async () => tip,
    getBlock: async () => anchor,
    getBlockRange: async () => {
      throw new Error('not used by identity verification');
    },
  };
  const context = await verifyLightProvider(customSource, 'regtest');
  await verifyCheckpoint(customSource, context, { lastHeight: 42, lastBlockHash: anchor.block_hash });
  await assert.rejects(verifyLightProvider(customSource, 'mainnet'), /network mismatch/);
  const selected = await selectVerifiedProvider(
    [
      {
        provider: 1,
        name: 'bad mirror',
        api: { ...customSource, getBlock: async () => ({ ...anchor, block_hash: 'cd'.repeat(32) }) },
      },
      { provider: 2, name: 'matching mirror', api: customSource },
    ],
    'regtest',
    context.archive,
    {},
    undefined,
    async (api) => api.getTip(),
  );
  assert.equal(selected.provider, 2);
  assert.deepEqual(selected.result, tip);
  const blockSource = {
    getBlockHashByHeight: async (height) => (height === 0 ? GENESIS_HASHES.regtest : anchor.block_hash),
    getHeadersEndingAt: async () => [],
    getRawBlockByHash: async () => new Uint8Array([1, 2, 3]),
    getRawTransaction: async () => new Uint8Array(),
  };
  await verifyBlockProvider(blockSource, anchor, 'regtest');
  await assert.rejects(verifyBlockProvider(blockSource, anchor, 'mainnet'), /network mismatch/);
  await assert.rejects(
    verifyBlockProvider(blockSource, { ...anchor, block_hash: 'cd'.repeat(32) }, 'regtest'),
    /chain mismatch/,
  );
});
