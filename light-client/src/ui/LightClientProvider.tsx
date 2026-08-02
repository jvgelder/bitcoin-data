/**
 * React binding for the wallet engine. The engine owns state, sync, mempool
 * checks and notifications; this provider only subscribes to it and exposes its
 * actions, so screens can mount and unmount without affecting syncing.
 */
import { createContext, type ReactNode, use, useEffect, useState, useSyncExternalStore } from 'react';
import { createWalletEngine, type WalletEngine } from '../wallet/walletEngine';
import type { LightClientState } from '../wallet/types';

type LightClientActions = WalletEngine['actions'];

const EngineContext = createContext<WalletEngine | undefined>(undefined);

export function LightClientProvider({ children, engine: supplied }: { children: ReactNode; engine?: WalletEngine }) {
  const [engine] = useState(() => supplied ?? createWalletEngine());
  useEffect(() => {
    engine.start();
    return () => {
      engine.stop();
    };
  }, [engine]);
  return <EngineContext value={engine}>{children}</EngineContext>;
}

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
