import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedFetch, readBoundedBody, readBoundedText } from 'sp-light-client/client';
import { REQUEST_TIMEOUT_MS } from 'sp-light-client/resources';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('streaming body limits', () => {
  it('accepts an exact cap and rejects oversized/malformed declarations before reading', async () => {
    expect(await readBoundedBody(new Response(new Uint8Array([1, 2, 3])), 3)).toEqual(new Uint8Array([1, 2, 3]));
    for (const length of ['4', '-1', '1.5', '9007199254740993']) {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ cancel });
      await expect(readBoundedBody(new Response(body, { headers: { 'content-length': length } }), 3)).rejects.toThrow(
        'byte limit',
      );
      expect(cancel).toHaveBeenCalledOnce();
    }
  });
  it('counts streamed bytes even when Content-Length understates them', async () => {
    const cancel = vi.fn();
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array([++i, 0]));
      },
      cancel,
    });
    await expect(readBoundedBody(new Response(stream, { headers: { 'content-length': '1' } }), 3)).rejects.toThrow(
      'byte limit',
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('rejects stalled reads on cancellation even if stream cancellation never resolves', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const controller = new AbortController();
    const promise = readBoundedBody(new Response(new ReadableStream({ cancel })), 10, controller.signal);
    const rejection = expect(promise).rejects.toThrow('stop');
    controller.abort(new Error('stop'));
    await rejection;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('enforces a total read deadline rather than resetting it for each chunk', async () => {
    vi.useFakeTimers();
    const promise = readBoundedBody(new Response(new ReadableStream()), 10, undefined, 10);
    const rejection = expect(promise).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(11);
    await rejection;
  });
  it('yields during empty-chunk floods so the deadline still runs', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array());
      },
    });
    await expect(readBoundedBody(new Response(stream), 10, undefined, 5)).rejects.toThrow('timeout');
  });
  it('bounds headers wait and aborts the underlying fetch', async () => {
    vi.useFakeTimers();
    const mock = vi.fn((_input: RequestInfo | URL, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', mock);
    const promise = boundedFetch((input, init) => fetch(input, init), 'https://example.test');
    const rejection = expect(promise).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    await rejection;
    expect(mock.mock.calls[0][1].signal!.aborted).toBe(true);
  });
  it('limits bytes rather than UTF-16 text length and rejects invalid UTF-8', async () => {
    await expect(readBoundedText(new Response('€€'), 5)).rejects.toThrow('byte limit');
    await expect(readBoundedText(new Response(new Uint8Array([0xff])), 5)).rejects.toThrow();
  });
  it('validates caps and preserves stream failures', async () => {
    for (const limit of [0, -1, NaN]) await expect(readBoundedBody(new Response('a'), limit)).rejects.toThrow('limits');
    const response = new Response(
      new ReadableStream({
        start(c) {
          c.error(new Error('broken stream'));
        },
      }),
    );
    await expect(readBoundedBody(response, 5)).rejects.toThrow('broken stream');
  });
});
