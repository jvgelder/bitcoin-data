import { createContext, use, useSyncExternalStore } from 'react';
import type { WalletEngine } from '../wallet/walletEngine';
import type { LightClientState } from '../wallet/types';

type LightClientActions = WalletEngine['actions'];

export const EngineContext = createContext<WalletEngine | undefined>(undefined);

function useWalletEngine(): WalletEngine {
  const engine = use(EngineContext);
  if (!engine) throw new Error('Wallet hooks must be used inside LightClientProvider');
  return engine;
}

/** Select an immutable state slice (a primitive or existing state reference).
 * Do not allocate a new object/array in a selector; React compares snapshots by identity. */
export function useLightClientSelector<T>(selector: (state: LightClientState) => T): T {
  const engine = useWalletEngine();
  return useSyncExternalStore(engine.subscribe, () => selector(engine.getState()));
}

export function useLightClientState(): LightClientState {
  return useLightClientSelector((state) => state);
}

export function useLightClientActions(): LightClientActions {
  return useWalletEngine().actions;
}
