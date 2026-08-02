import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseMempoolTemplate } from 'sp-light-client/codec';
import { mempoolFingerprint } from 'sp-light-client-core/scanning';
import { LightBlockClient } from 'sp-light-client/client';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../tests/fixtures/mempool-${name}.capnp`, import.meta.url)));
const expected = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/mempool-packed.json', import.meta.url), 'utf8'),
);

it('decodes independent packed fixture with grouped odd/even tweaks, amounts, and maximum tID', () => {
  const result = parseMempoolTemplate(fixture('packed'), 2, 90, 1000);
  expect(result).toEqual({
    rpcTipHash: expected.rpcTipHash,
    groups: expected.groups,
    pendingSpentIds: expected.pendingSpentIds,
    observedAt: 998,
    expiresAt: 1088,
  });
  expect(mempoolFingerprint(result.groups[0].scanPoint, expected.candidateScript)).toBe(
    result.groups[0].outputs[0].fingerprint,
  );
  expect(mempoolFingerprint(result.groups[1].scanPoint, expected.candidateScript)).toBe(
    result.groups[1].outputs[0].fingerprint,
  );
});

it('accepts an empty complete template', () => {
  expect(parseMempoolTemplate(fixture('empty'), 1, 90)).toMatchObject({ groups: [], pendingSpentIds: [] });
});

it.each([
  'bad-parity',
  'bad-amount',
  'bad-count',
  'bad-hash-column',
  'bad-spends',
  'bad-directory',
  'bad-tip',
  'bad-point',
])('rejects malformed packed fixture %s', (name) => {
  expect(() => parseMempoolTemplate(fixture(name), 0, 90)).toThrow();
});

it('rejects stale ages and old JSON wire responses', () => {
  for (const [age, max] of [
    [90, 90],
    [-1, 90],
    [1, 301],
    [1, 0],
    [1.5, 90],
  ])
    expect(() => parseMempoolTemplate(fixture('packed'), age, max)).toThrow('age');
  expect(() => parseMempoolTemplate(new TextEncoder().encode('{}'), 0, 90)).toThrow();
});

it('requires binary content type and freshness headers', async () => {
  const client = new LightBlockClient('https://light.example', {
    fetch: async () =>
      new Response(fixture('packed').slice().buffer, { headers: { 'content-type': 'application/octet-stream' } }),
  });
  await expect(client.getMempoolTemplate()).rejects.toThrow('headers');
});
