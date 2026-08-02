import { assertNotAborted } from '@bitcoindata/common';
import type { ProviderContext } from 'sp-light-client/client';
import type { ReceiveScanner } from 'sp-light-client-core/scanning';
import type { ProviderHeaderView } from './providerHeaderView';
import type { PinnedPageSource } from './pinnedPageSource';
import type { LightClientState } from '../wallet/types';
import type { BlockProviderConfig } from '../providers/esploraClient';
import type { BlockRetrievalPolicy } from '../providers/blockRetrievalPolicy';

export interface PinnedBranch {
  initial: LightClientState;
  context: ProviderContext;
  source: PinnedPageSource;
  headers: ProviderHeaderView;
  blockProviders: BlockProviderConfig[];
  blockPolicy: BlockRetrievalPolicy;
  scanner: ReceiveScanner | undefined;
  labels: readonly number[];
  signal: AbortSignal;
  sessionStart: number;
  forceArchiveReplay: boolean;
}

export function assertScanContext(current: LightClientState, initial: LightClientState, signal: AbortSignal) {
  assertNotAborted(signal);
  if (
    current.connectionRevision !== initial.connectionRevision ||
    current.walletKey !== initial.walletKey ||
    current.labels !== initial.labels ||
    current.network !== initial.network ||
    current.providers.lightServers !== initial.providers.lightServers ||
    current.providers.blockProviders !== initial.providers.blockProviders
  )
    throw new Error('sync context changed; retry with the updated providers');
}
