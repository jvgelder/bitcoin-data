import { useSyncExternalStore } from 'react';
import { getStoredKeySnapshot, subscribeStoredKey } from '../storage/keyStore';

export function useStoredKey() {
  return useSyncExternalStore(subscribeStoredKey, getStoredKeySnapshot);
}
