import { boundedFetch, ensureOk, readBoundedText, type FetchTransport } from 'sp-light-client/client';
import type { FiatCurrency } from '../wallet/types';
import { recordObject } from '../storage/storageRecord';
import { hostFetch } from './transport';

// Both public instances expose the same documented Mempool price API.
export const PRICE_SOURCES = {
  'mempool.space': 'https://mempool.space/api/v1',
  'benpool.space': 'https://benpool.space/api/v1',
} as const;
export type PriceSource = keyof typeof PRICE_SOURCES;
export interface PricePoint {
  time: number;
  rate: number;
}
export interface FiatRates {
  currency: FiatCurrency;
  source: PriceSource;
  current: PricePoint;
  history: readonly PricePoint[];
}

const DAY_SECONDS = 86_400;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

function pricePoint(value: unknown, currency: FiatCurrency): PricePoint | undefined {
  if (!recordObject(value)) return;
  const time = value.time;
  const rate = value[currency];
  if (
    typeof time !== 'number' ||
    !Number.isSafeInteger(time) ||
    time <= 0 ||
    time > 8_640_000_000_000 ||
    typeof rate !== 'number' ||
    !Number.isFinite(rate) ||
    rate <= 0 ||
    rate > 1e12
  )
    return;
  return { time, rate };
}

export function parsePriceHistory(value: unknown, currency: FiatCurrency): PricePoint[] {
  if (!recordObject(value) || !Array.isArray(value.prices)) throw new Error('Invalid price history response.');
  const points = new Map<number, PricePoint>();
  for (const row of value.prices as unknown[]) {
    const point = pricePoint(row, currency);
    if (point) points.set(point.time, point);
  }
  if (points.size === 0) throw new Error('No price history for the selected currency.');
  return [...points.values()].sort((a, b) => a.time - b.time);
}

/** Approximate using the most recent preceding sample, never a future or distant quote. */
export function historicalRate(history: readonly PricePoint[], dateTime: string): PricePoint | undefined {
  const timestamp = Date.parse(dateTime) / 1000;
  if (!Number.isFinite(timestamp)) return;
  let low = 0;
  let high = history.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (history[middle].time <= timestamp) low = middle + 1;
    else high = middle;
  }
  if (low === 0) return;
  const point = history[low - 1];
  // Older history can have weekly rather than daily resolution.
  return timestamp - point.time <= 8 * DAY_SECONDS ? point : undefined;
}

export async function fetchFiatRates(
  source: PriceSource,
  currency: FiatCurrency,
  transport: FetchTransport = hostFetch,
  cancel?: AbortSignal,
): Promise<FiatRates> {
  const base = PRICE_SOURCES[source];
  const timeout = AbortSignal.timeout(30_000);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  async function get(path: string, limit: number): Promise<unknown> {
    const response = await boundedFetch(transport, `${base}/${path}`, {
      signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    ensureOk(response, `Price source returned HTTP ${response.status}`);
    return JSON.parse(await readBoundedText(response, limit, signal)) as unknown;
  }
  // A bulk history request contains only the currency, never wallet timestamps or identifiers.
  const [spot, history] = await Promise.all([
    get('prices', 64 * 1024),
    get(`historical-price?currency=${currency}`, MAX_HISTORY_BYTES),
  ]);
  const current = pricePoint(spot, currency);
  if (!current || current.time > Date.now() / 1000 + 300) throw new Error('Invalid current BTC price.');
  return { currency, source, current, history: parsePriceHistory(history, currency) };
}
