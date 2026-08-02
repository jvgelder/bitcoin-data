import type { HeaderView } from '../sync/providerHeaderView';
import type { ArchiveIdentity, ProviderContext } from 'sp-light-client/client';
import type { LightBlockClient } from 'sp-light-client/client';
import type { EndpointProvider, LightClientState } from './types';
import type { ReceiveWorkerCache } from '../sync/receiveWorkerCache';
import type { ReceiveAuditCoverage } from '../sync/receiveAuditCoverage';

export interface Ref<T> {
  current: T;
}
export type UpdateState = (
  updater: (current: LightClientState) => LightClientState,
  persist?: boolean,
) => Promise<boolean>;
export type RunWithAbort = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
export type LightServerFallback = <T>(
  work: (api: LightBlockClient, provider: EndpointProvider, context: ProviderContext) => Promise<T>,
  signal?: AbortSignal,
  verification?: { archive?: ArchiveIdentity; checkpoint: { lastHeight?: number; lastBlockHash?: string } },
) => Promise<T>;

/** State fields a saved receive-audit plan depends on. */
export const AUDIT_SCOPE_KEYS = [
  'connectionRevision',
  'walletKey',
  'labels',
  'profile',
  'settings',
  'recovery',
  'archiveIdentity',
  'network',
] as const;
export interface AuditCoverageState {
  plan: ReceiveAuditCoverage;
  scope: Pick<LightClientState, (typeof AUDIT_SCOPE_KEYS)[number]>;
}

export interface SyncContext {
  receiveWorkers?: ReceiveWorkerCache;
  stateRef: Ref<LightClientState>;
  headersRef: Ref<HeaderView | undefined>;
  updateState: UpdateState;
  withLightServerFallback: LightServerFallback;
}
