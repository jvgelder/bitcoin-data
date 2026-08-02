import { afterEach, expect, it, vi } from 'vitest';
import { BlockRequestGate, independentBlockSources } from './blockRetrievalPolicy';
const sources = Array.from({ length: 5 }, (_, i) => ({ name: `source ${i}`, url: `https://s${i}.example` }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('screens excluded origins, deduplicates paths and preserves caller configuration', () => {
  const input = [sources[0], { ...sources[0], url: sources[0].url + '/other' }, sources[1]];
  expect(independentBlockSources(input, [sources[0].url + '/light'])).toEqual([sources[1]]);
  expect(input[1].url).toContain('/other');
  expect(() =>
    independentBlockSources(
      input,
      input.map((p) => p.url),
    ),
  ).toThrow('no independent');
});
it('uses secure unbiased bounded draws and at most three sources', () => {
  const rng = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    (array as Uint32Array).fill(0);
    return array;
  });
  const result = independentBlockSources(sources);
  expect(result).toHaveLength(3);
  expect(new Set(result.map((p) => p.url)).size).toBe(3);
  expect(rng).toHaveBeenCalledTimes(4);
  rng.mockImplementation((array) => {
    (array as Uint32Array).fill(0xffffffff);
    return array;
  });
  expect(() => independentBlockSources(sources.slice(0, 3))).toThrow('entropy');
  expect(rng).toHaveBeenCalledTimes(68);
});
it('fails closed on entropy failure and rejects unsafe configuration', () => {
  vi.stubGlobal('crypto', undefined);
  expect(() => independentBlockSources(sources)).toThrow('entropy');
  expect(independentBlockSources([sources[0]])).toHaveLength(1);
  for (const url of [
    'ftp://s.example',
    'https://user:secret@s.example',
    'https://s.example/?key=x',
    'https://s.example/#x',
  ])
    expect(() => independentBlockSources([{ name: 'x', url }])).toThrow();
  expect(() => independentBlockSources([])).toThrow();
  expect(() => independentBlockSources(Array(17).fill(sources[0]))).toThrow();
});
it('bounds active attempts and releases slots idempotently', async () => {
  const gate = new BlockRequestGate(0, 2),
    a = await gate.enter(),
    b = await gate.enter();
  await expect(gate.enter()).rejects.toThrow('concurrency');
  a();
  a();
  const c = await gate.enter();
  await expect(gate.enter()).rejects.toThrow('concurrency');
  b();
  c();
  (await gate.enter())();
});
it('spaces starts, cancels waiting work and releases its reservation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const gate = new BlockRequestGate(250, 2),
    release = await gate.enter();
  const controller = new AbortController();
  const waiting = gate.enter(controller.signal);
  const rejection = expect(waiting).rejects.toThrow('cancelled');
  controller.abort(new Error('cancelled'));
  await rejection;
  let entered = false;
  const next = gate.enter().then((done) => {
    entered = true;
    return done;
  });
  await vi.advanceTimersByTimeAsync(249);
  expect(entered).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(entered).toBe(true);
  release();
  (await next)();
  expect(vi.getTimerCount()).toBe(0);
});
it('rejects pre-cancelled requests and invalid gate limits', async () => {
  const c = new AbortController();
  c.abort(new Error('stop'));
  await expect(new BlockRequestGate(0).enter(c.signal)).rejects.toThrow('stop');
  for (const args of [
    [-1, 2],
    [60001, 2],
    [0, 0],
    [0, 9],
  ])
    expect(() => new BlockRequestGate(...(args as [number, number]))).toThrow();
});
