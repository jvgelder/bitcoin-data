import { describe, expect, it, vi } from 'vitest';
import { ensureOk, requestHeaders, requestUrl } from 'sp-light-client/client';

describe('shared boundary helpers', () => {
  it('preserves authentication placement and does not mutate search parameters', () => {
    const search = new URLSearchParams({ start: '42' });
    const auth = { apiKey: 'secret', apiKeyPlacement: 'query' as const };
    expect(requestUrl('https://example.test', 'blocks/light', auth, search)).toBe(
      'https://example.test/blocks/light?start=42&api_key=secret',
    );
    expect(search.toString()).toBe('start=42');
    expect(requestHeaders('text/plain', auth)).toEqual({ Accept: 'text/plain' });
    expect(requestHeaders('text/plain', { apiKey: 'secret', apiKeyPlacement: 'bearer' })).toEqual({
      Accept: 'text/plain',
      Authorization: 'Bearer secret',
    });
    expect(requestHeaders('text/plain', { apiKey: 'secret', apiKeyPlacement: 'header', apiKeyName: 'custom' })).toEqual(
      { Accept: 'text/plain', custom: 'secret' },
    );
  });

  it('cancels a failed response without changing its reported error', () => {
    const cancel = vi.fn();
    const failed = new Response(new ReadableStream({ cancel }), { status: 503 });
    expect(() => ensureOk(failed, 'provider unavailable')).toThrow('provider unavailable');
    expect(cancel).toHaveBeenCalledOnce();
    expect(() => ensureOk(new Response('ok'), 'unexpected')).not.toThrow();
  });
});
