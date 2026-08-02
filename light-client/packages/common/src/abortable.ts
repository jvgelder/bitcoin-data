import { assertNotAborted } from './abort.js';

/** Abort stops waiting even when a supplied callback ignores its signal. */
export async function awaitAbortable<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  assertNotAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      signal?.removeEventListener('abort', stop);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', stop, { once: true });
    Promise.resolve()
      .then(() => {
        assertNotAborted(signal);
        return operation();
      })
      .then(
        (value) => {
          signal?.removeEventListener('abort', stop);
          if (signal?.aborted) reject(signal.reason);
          else resolve(value);
        },
        (error: unknown) => {
          signal?.removeEventListener('abort', stop);
          reject(error);
        },
      );
  });
}
