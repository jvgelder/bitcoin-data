import { errorMessage, assertNotAborted, isAbortError, type ChainNetwork } from '@bitcoindata/common';
import type { LightBlockSource } from './sources.js';
import {
  verifyCheckpoint,
  verifyLightProvider,
  type ArchiveIdentity,
  type ProviderContext,
} from './providerContract.js';

export interface ProviderFailure {
  name: string;
  phase: 'verification' | 'request';
  error: unknown;
}

export class ProviderSelectionError extends Error {
  constructor(readonly failures: readonly ProviderFailure[]) {
    const prefix = failures.some((failure) => failure.phase === 'request')
      ? 'All light-server provider requests failed'
      : 'All light-server providers failed verification';
    super(`${prefix}: ${failures.map((failure) => `${failure.name}: ${errorMessage(failure.error)}`).join('; ')}`);
    this.name = 'ProviderSelectionError';
  }
}

/** Every candidate proves the same origin and checkpoint before its payload is used. */
export async function selectVerifiedProvider<P, T, Source extends LightBlockSource>(
  candidates: { provider: P; name: string; api: Source }[],
  network: ChainNetwork,
  archive: ArchiveIdentity | undefined,
  checkpoint: { lastHeight?: number; lastBlockHash?: string },
  signal: AbortSignal | undefined,
  work: (api: Source, provider: P, context: ProviderContext) => Promise<T>,
): Promise<{ provider: P; context: ProviderContext; result: T }> {
  const failures: ProviderFailure[] = [];
  for (const { provider, api, name } of candidates) {
    assertNotAborted(signal);
    let phase: ProviderFailure['phase'] = 'verification';
    try {
      const context = await verifyLightProvider(api, network, archive, signal);
      if (archive) await verifyCheckpoint(api, context, checkpoint, signal);
      assertNotAborted(signal);
      phase = 'request';
      const result = await work(api, provider, context);
      assertNotAborted(signal);
      return { provider, context, result };
    } catch (error) {
      assertNotAborted(signal);
      if (isAbortError(error)) throw error;
      failures.push({ name, phase, error });
    }
  }
  throw new ProviderSelectionError(failures);
}
