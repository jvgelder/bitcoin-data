import { assertNotAborted } from '@bitcoindata/common';
import type { BlockProviderConfig } from './esploraClient';

/** Bounded source-attempt concurrency and monotonic start spacing, no long queue. */
export class BlockRequestGate {
  private active = 0;
  private nextStart = 0;
  constructor(
    private readonly intervalMs = 250,
    private readonly concurrent = 2,
  ) {
    if (
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 0 ||
      intervalMs > 60_000 ||
      !Number.isInteger(concurrent) ||
      concurrent < 1 ||
      concurrent > 8
    )
      throw new Error('invalid block request limits');
  }
  async enter(signal?: AbortSignal): Promise<() => void> {
    assertNotAborted(signal);
    if (this.active >= this.concurrent) throw new Error('block retrieval concurrency limit; retry later');
    this.active++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        this.active--;
      }
    };
    try {
      while (performance.now() < this.nextStart) {
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: unknown) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (error !== undefined) reject(error);
            else resolve();
          };
          const abort = () => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          const timer = setTimeout(() => finish(), Math.ceil(this.nextStart - performance.now()));
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        });
        assertNotAborted(signal);
      }
      assertNotAborted(signal);
      this.nextStart = performance.now() + this.intervalMs;
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
}

export const blockRequestGate = new BlockRequestGate();
export interface BlockRetrievalPolicy {
  excludedOrigins?: readonly string[];
  gate?: BlockRequestGate;
}

/** Local configuration only. Origin screening is not operator-independence proof. */
export function independentBlockSources(
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[] = [],
): BlockProviderConfig[] {
  if (!providers.length || providers.length > 16) throw new Error('block source pool must contain 1..16 entries');
  const excluded = new Set(excludedOrigins.map((value) => new URL(value).origin));
  const seen = new Set<string>();
  const sources: BlockProviderConfig[] = [];
  for (const provider of providers) {
    const url = new URL(provider.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('invalid independent block source URL');
    if (seen.has(url.origin) || excluded.has(url.origin)) continue;
    seen.add(url.origin);
    sources.push({ ...provider, url: url.href.replace(/\/$/, '') });
  }
  if (!sources.length) throw new Error('no independent block source configured');
  for (let i = sources.length - 1; i > 0; i--) {
    const bound = i + 1,
      ceiling = Math.floor(0x1_0000_0000 / bound) * bound;
    let value: number | undefined;
    for (let tries = 0; tries < 64; tries++) {
      let draw: number;
      try {
        draw = globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
      } catch {
        throw new Error('block source entropy unavailable');
      }
      if (draw < ceiling) {
        value = draw % bound;
        break;
      }
    }
    if (value === undefined) throw new Error('block source entropy unavailable');
    [sources[i], sources[value]] = [sources[value], sources[i]];
  }
  return sources.slice(0, 3);
}
