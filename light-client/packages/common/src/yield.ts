import { assertNotAborted } from './abort.js';

/** A later event-loop task, with prompt abort and no leftover timer/listener. */
export async function yieldToTask(signal?: AbortSignal): Promise<void> {
  assertNotAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const abort = () => finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(), 0);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
  assertNotAborted(signal);
}
