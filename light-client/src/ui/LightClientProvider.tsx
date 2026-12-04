/**
 * React binding for the wallet engine. The engine owns state, sync, mempool
 * checks and notifications; this provider only subscribes to it and exposes its
 * actions, so screens can mount and unmount without affecting syncing.
 */
import { type ReactNode, useEffect, useState } from 'react';
import { createWalletEngine, type WalletEngine } from '../wallet/walletEngine';
import { EngineContext } from './useLightClient';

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
