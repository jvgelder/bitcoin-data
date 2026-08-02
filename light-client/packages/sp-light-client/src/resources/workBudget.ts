import { assertNotAborted, yieldToTask, type WorkCounter } from '@bitcoindata/common';

interface BudgetOptions {
  parent?: WorkCounter;
  message?: string;
  invalidCountMessage?: string;
}

/** Synchronous, conservative accounting. A limit failure permanently exhausts it. */
export class CountedBudget {
  private used = 0;
  private exhausted = false;
  private readonly parent?: WorkCounter;
  private readonly message: string;
  private readonly invalidCountMessage: string;

  constructor(
    private readonly limit: number,
    options: BudgetOptions = {},
  ) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('invalid work budget limit');
    this.parent = options.parent;
    this.message = options.message ?? 'work budget exceeded';
    this.invalidCountMessage = options.invalidCountMessage ?? 'invalid work count';
  }

  get consumed(): number {
    return this.used;
  }

  consume(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(this.invalidCountMessage);
    if (this.exhausted) throw new Error(this.message);
    // Preserve the scanner's parent-first charging: an attempted phase overrun
    // is conservatively charged to the page, but never twice along that path.
    this.parent?.consume(count);
    if (count > this.limit - this.used) {
      this.exhausted = true;
      throw new Error(this.message);
    }
    this.used += count;
  }
}

/** Accounting stays synchronous; callers explicitly await scheduling. */
export class CooperativeWorkBudget extends CountedBudget {
  private yielded = 0;
  private pending?: Promise<void>;

  constructor(
    limit: number,
    options: BudgetOptions = {},
    private readonly signal?: AbortSignal,
    private readonly interval = 128,
  ) {
    super(limit, options);
    if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('invalid work yield interval');
  }

  step(count = 1): Promise<void> {
    assertNotAborted(this.signal);
    this.consume(count); // Throws here, never as an unobserved rejected Promise.
    return this.checkpoint();
  }

  checkpoint(): Promise<void> {
    assertNotAborted(this.signal);
    if (this.pending) return this.pending;
    const boundary = Math.floor(this.consumed / this.interval);
    if (boundary <= this.yielded) return Promise.resolve();
    this.yielded = boundary;
    const pending = yieldToTask(this.signal).finally(() => {
      this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  }
}
