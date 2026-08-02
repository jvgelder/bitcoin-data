import { assertNotAborted } from '@bitcoindata/common';
import { REQUEST_TIMEOUT_MS } from '../resources/index.js';

export type FetchTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Bound waiting for headers, including fetch implementations that ignore abort. */
export async function boundedFetch(
  transport: FetchTransport,
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  const signal = init.signal ?? undefined;
  assertNotAborted(signal);
  const controller = new AbortController();
  let rejectStop: (reason: unknown) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  const abort = () => {
    const reason: unknown = signal?.reason ?? new DOMException('Aborted', 'AbortError');
    controller.abort(reason);
    rejectStop(reason);
  };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error('request timeout');
    controller.abort(error);
    rejectStop(error);
  }, REQUEST_TIMEOUT_MS);
  let accepted = false;
  try {
    const pending = transport(input, { ...init, signal: controller.signal });
    void pending.then(
      (response) => {
        if (!accepted && controller.signal.aborted) void response.body?.cancel().catch(() => {});
      },
      () => {},
    );
    const response = await Promise.race([pending, stopped]);
    assertNotAborted(controller.signal);
    accepted = true;
    assertNotAborted(signal);
    return response;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Bound decoded stream bytes and time before constructing a complete response. */
export async function readBoundedBody(
  response: Response,
  limit: number,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Uint8Array> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > REQUEST_TIMEOUT_MS
  )
    throw new Error('invalid body limits');
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    assertNotAborted(signal);
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > limit)) {
    void response.body?.cancel().catch(() => {});
    throw new Error('response byte limit exceeded');
  }
  if (!response.body) throw new Error('missing response body');
  const reader = response.body.getReader();
  let rejectStop: (reason: unknown) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  // Boxed so an explicit `undefined` abort reason still counts as stopped.
  let stopState: { reason: unknown } | undefined;
  const stop = (reason: unknown) => {
    stopState = { reason };
    rejectStop(reason);
  };
  // Read through a call: TypeScript cannot see the assignments made by timer/abort callbacks.
  const stoppedBy = (): { reason: unknown } | undefined => stopState;
  const abort = () => stop(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => stop(new Error('response read timeout')), timeoutMs);
  let storage = new Uint8Array(Math.min(limit, 64 * 1024));
  let size = 0;
  let chunks = 0;
  try {
    while (true) {
      const stoppedDuring = stoppedBy();
      if (stoppedDuring) throw stoppedDuring.reason;
      assertNotAborted(signal);
      const { value, done } = await Promise.race([reader.read(), stopped]);
      if (done) break;
      if (!(value instanceof Uint8Array) || value.length > limit - size)
        throw new Error('response byte limit exceeded');
      if (size + value.length > storage.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(size + value.length, storage.length * 2)));
        grown.set(storage.subarray(0, size));
        storage = grown;
      }
      storage.set(value, size);
      size += value.length;
      if (++chunks % 128 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    assertNotAborted(signal);
    const stoppedAfter = stoppedBy();
    if (stoppedAfter) throw stoppedAfter.reason;
    return storage.slice(0, size);
  } catch (error) {
    // A hostile cancellation promise must not delay rejection.
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

export async function readBoundedText(response: Response, limit: number, signal?: AbortSignal): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(response, limit, signal));
}
