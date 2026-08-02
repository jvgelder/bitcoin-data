import { describe, expect, it, vi } from 'vitest';
import { fetchFiatRates, historicalRate, parsePriceHistory } from './fiatRates';

const day = 86_400;
const start = 1_700_000_000;
const dateAt = (seconds: number) => new Date(seconds * 1000).toISOString();

describe('public fiat rates', () => {
  it('sorts samples and ignores missing or nonpositive prices', () => {
    expect(
      parsePriceHistory(
        {
          prices: [
            { time: start + day, EUR: 35_000 },
            { time: start, EUR: 34_000 },
            { time: start + 2 * day, EUR: -1 },
            { time: start + 3 * day, USD: 40_000 },
            { time: start + 4 * day, EUR: Infinity },
            { time: 'invalid', EUR: 35_000 },
          ],
        },
        'EUR',
      ),
    ).toEqual([
      { time: start, rate: 34_000 },
      { time: start + day, rate: 35_000 },
    ]);
    expect(() => parsePriceHistory({ prices: [] }, 'EUR')).toThrow('No price history');
  });

  it('uses the preceding historical quote without using future or stale prices', () => {
    const history = [
      { time: start, rate: 34_000 },
      { time: start + day, rate: 35_000 },
    ];
    expect(historicalRate(history, dateAt(start - 1))).toBeUndefined();
    expect(historicalRate(history, dateAt(start + day - 1))).toEqual(history[0]);
    expect(historicalRate(history, dateAt(start + day))).toEqual(history[1]);
    expect(historicalRate(history, dateAt(start + 10 * day))).toBeUndefined();
    expect(historicalRate(history, 'invalid')).toBeUndefined();
  });

  it('fetches the selected public source without credentials or transaction timestamps', async () => {
    const transport = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      return Response.json(
        url.endsWith('/prices') ? { time: start + day, CHF: 36_000 } : { prices: [{ time: start, CHF: 35_000 }] },
      );
    });
    const rates = await fetchFiatRates('benpool.space', 'CHF', transport);
    expect(rates).toMatchObject({
      source: 'benpool.space',
      currency: 'CHF',
      current: { rate: 36_000 },
      history: [{ time: start, rate: 35_000 }],
    });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      'https://benpool.space/api/v1/prices',
      'https://benpool.space/api/v1/historical-price?currency=CHF',
    ]);
    for (const [, init] of transport.mock.calls)
      expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
  });
});
