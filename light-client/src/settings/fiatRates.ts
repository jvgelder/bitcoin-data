import { useSyncExternalStore } from 'react';
import type { FiatRates } from '../providers/fiatRates';
import type { FiatCurrency } from '../wallet/types';

let rates: FiatRates | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return rates;
}

export function setPublicFiatRates(next?: FiatRates): void {
  rates = next;
  for (const listener of listeners) listener();
}

export function usePublicFiatRates(currency: FiatCurrency): FiatRates | undefined {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  return snapshot?.currency === currency ? snapshot : undefined;
}
