import { afterEach, expect, it, vi } from 'vitest';
import { CooperativeWorkBudget, CountedBudget } from 'sp-light-client/resources';
import { yieldToTask } from '@bitcoindata/common';
import { ProcessingBudget, ScannerWorkBudget, AUXILIARY_SCANNER_WORK, AUXILIARY_WORK } from 'sp-light-client/resources';

afterEach(() => vi.useRealTimers());

for (const limit of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
  it(`rejects invalid limit ${limit}`, () => {
    expect(() => new CountedBudget(limit)).toThrow('limit');
    expect(() => new ProcessingBudget(limit)).toThrow('limit');
  });
for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
  it(`rejects invalid count ${count} synchronously without charging ancestors`, () => {
    const root = new CountedBudget(10),
      child = new CooperativeWorkBudget(10, { parent: root });
    expect(() => child.consume(count)).toThrow('count');
    expect(() => child.step(count)).toThrow('count');
    expect(root.consumed).toBe(0);
    expect(child.consumed).toBe(0);
  });

it('keeps consume synchronous and void at exact boundaries including zero', () => {
  const budget = new ProcessingBudget(3);
  expect(budget.consume(0)).toBeUndefined();
  expect(budget.consume(3)).toBeUndefined();
  expect(budget.consume(0)).toBeUndefined();
  expect(() => budget.consume(1)).toThrow('page work budget');
  expect(() => budget.consume(0)).toThrow('page work budget');
  const zero = new CountedBudget(0);
  zero.consume(0);
  expect(() => zero.consume(1)).toThrow();
});

it('never overflows safe integer accounting and remains exhausted after a failed charge', () => {
  const budget = new CountedBudget(Number.MAX_SAFE_INTEGER);
  budget.consume(Number.MAX_SAFE_INTEGER - 1);
  budget.consume(1);
  expect(budget.consumed).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => budget.consume(1)).toThrow();
  expect(() => budget.consume(0)).toThrow();
  expect(budget.consumed).toBe(Number.MAX_SAFE_INTEGER);
});

it('charges each level once through nested budgets, with no checkpoint charges', async () => {
  const root = new CountedBudget(30),
    middle = new CountedBudget(20, { parent: root });
  const leaf = new CooperativeWorkBudget(10, { parent: middle });
  await leaf.step(7);
  await leaf.checkpoint();
  await leaf.checkpoint();
  expect([leaf.consumed, middle.consumed, root.consumed]).toEqual([7, 7, 7]);
  middle.consume(2);
  root.consume(3);
  expect([leaf.consumed, middle.consumed, root.consumed]).toEqual([7, 9, 12]);
});

it('retains conservative parent-first charging on a phase overrun and fails closed', () => {
  const parent = new CountedBudget(10),
    phase = new CountedBudget(2, { parent });
  phase.consume(2);
  expect(() => phase.consume(1)).toThrow();
  expect(parent.consumed).toBe(3);
  expect(phase.consumed).toBe(2);
  expect(() => phase.consume(0)).toThrow();
  expect(parent.consumed).toBe(3);
});

it('enforces ancestor failure before charging descendants', () => {
  const root = new CountedBudget(2),
    middle = new CountedBudget(10, { parent: root }),
    leaf = new CountedBudget(10, { parent: middle });
  leaf.consume(2);
  expect(() => leaf.consume(1)).toThrow();
  expect([root.consumed, middle.consumed, leaf.consumed]).toEqual([2, 2, 2]);
  expect(() => leaf.consume(0)).toThrow();
});

it('preserves explicit auxiliary phase and aggregate work limits', async () => {
  vi.useFakeTimers();
  const parent = new ProcessingBudget();
  for (let i = 0; i < 4; i++) {
    const phase = new ScannerWorkBudget(undefined, parent),
      pending = phase.step(AUXILIARY_SCANNER_WORK);
    await vi.runAllTimersAsync();
    await pending;
    if (i === 0) {
      // The attempted failed phase charge remains counted at its parent.
      expect(() => phase.step(1)).toThrow('scanner work limit');
    }
  }
  expect(parent.consumed).toBe(4 * AUXILIARY_SCANNER_WORK + 1);
  parent.consume(AUXILIARY_WORK - parent.consumed);
  expect(() => new ScannerWorkBudget(undefined, parent).step(1)).toThrow('page work budget');
  expect(parent.consumed).toBe(AUXILIARY_WORK);
});

it('does not substitute a microtask for a task yield and joins outstanding checkpoints', async () => {
  vi.useFakeTimers();
  const budget = new CooperativeWorkBudget(1000);
  await budget.step(127);
  expect(vi.getTimerCount()).toBe(0);
  let done = false;
  const pending = budget.step(1).then(() => {
    done = true;
  });
  const checkpoint = budget.checkpoint();
  await Promise.resolve();
  expect(done).toBe(false);
  expect(vi.getTimerCount()).toBe(1);
  await vi.runAllTimersAsync();
  await Promise.all([pending, checkpoint]);
  expect(done).toBe(true);
  expect(budget.consumed).toBe(128);
  expect(vi.getTimerCount()).toBe(0);
});

it('yields once for a large charge without losing the next boundary', async () => {
  vi.useFakeTimers();
  const budget = new CooperativeWorkBudget(2000);
  const first = budget.step(1000);
  expect(vi.getTimerCount()).toBe(1);
  await vi.runAllTimersAsync();
  await first;
  await budget.step(23);
  expect(vi.getTimerCount()).toBe(0);
  const next = budget.step(1);
  expect(vi.getTimerCount()).toBe(1);
  await vi.runAllTimersAsync();
  await next;
  expect(budget.consumed).toBe(1024);
});

for (const interval of [0, -1, 1.2, NaN, Infinity])
  it(`rejects invalid yield interval ${interval}`, () => {
    expect(() => new CooperativeWorkBudget(10, {}, undefined, interval)).toThrow('interval');
  });

it('allows synchronous accounting followed by an explicit checkpoint', async () => {
  vi.useFakeTimers();
  const budget = new CooperativeWorkBudget(1000);
  expect(budget.consume(128)).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  const pending = budget.checkpoint();
  expect(vi.getTimerCount()).toBe(1);
  await vi.runAllTimersAsync();
  await pending;
  await budget.checkpoint();
  expect(budget.consumed).toBe(128);
});

it('checks cancellation before charging work or creating a yield timer', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  controller.abort(new Error('pre-abort'));
  const root = new CountedBudget(1000),
    budget = new CooperativeWorkBudget(1000, { parent: root }, controller.signal);
  expect(() => budget.step(128)).toThrow('pre-abort');
  expect(root.consumed).toBe(0);
  await expect(yieldToTask(controller.signal)).rejects.toThrow('pre-abort');
  expect(vi.getTimerCount()).toBe(0);
});

it('removes timer/listener and rejects promptly when aborted during a task yield', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(),
    remove = vi.spyOn(controller.signal, 'removeEventListener');
  const budget = new CooperativeWorkBudget(1000, {}, controller.signal),
    pending = budget.step(128);
  const checked = expect(pending).rejects.toThrow('during');
  controller.abort(new Error('during'));
  await checked;
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalled();
  expect(budget.consumed).toBe(128);
});

it('checks abort again after the timer fires but before continuation', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(),
    pending = yieldToTask(controller.signal);
  const checked = expect(pending).rejects.toThrow('after timer');
  vi.runAllTimers();
  controller.abort(new Error('after timer'));
  await checked;
  expect(vi.getTimerCount()).toBe(0);
});

it('confirmed scanner work crosses the old caps and remains cancellable', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const scanner = new ScannerWorkBudget(controller.signal);
  const first = scanner.step(AUXILIARY_WORK + 1);
  await vi.runAllTimersAsync();
  await first;
  expect(scanner.consumed).toBe(AUXILIARY_WORK + 1);
  const pending = scanner.step(128);
  const stopped = expect(pending).rejects.toThrow('stop');
  controller.abort(new Error('stop'));
  await stopped;
});
