import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
import { assertNotAborted, isAbortError } from '@bitcoindata/common';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { prepareProviderHeaderView } from './providerHeaderView';
import {
  fetchVerifiedRawBlockWithFallback,
  fetchVerifiedPreviousTransactionWithFallback,
} from '../providers/blockProviderApi';
import { ReceiveAuditCoverage, type ReceiveAuditCoverageSummary } from './receiveAuditCoverage';
import { auditReceiveRange } from './receiveRangeAudit';
import { pendingSyncProfile } from './pendingWallet';
import { recoveryProfile } from './recoveryPlan';
import { sameReplayInputs } from './reorg';
import { walletLabelIdToBip352Label } from 'sp-light-client-core/crypto';
import { progressScope } from '../storage/persistence';
import { enabledProviders } from '../settings/providerState';
import {
  AUDIT_SCOPE_KEYS,
  type SyncContext,
  type Ref,
  type RunWithAbort,
  type AuditCoverageState,
} from '../wallet/operationContext';

// Read through a call: TypeScript keeps an earlier null check narrowed across awaits.
const refIsSet = (holder: { readonly current: unknown }): boolean => holder.current !== null;

export function createAuditCoverage({
  stateRef,
  headersRef,
  updateState,
  withLightServerFallback,
  abortRef,
  auditCoverageRef,
  runWithAbort,
}: Pick<SyncContext, 'stateRef' | 'headersRef' | 'updateState' | 'withLightServerFallback'> & {
  abortRef: Ref<AbortController | null>;
  auditCoverageRef: Ref<AuditCoverageState | undefined>;
  runWithAbort: RunWithAbort;
}) {
  return async (
    start: number,
    count: number,
    onProgress?: (summary: ReceiveAuditCoverageSummary) => void,
  ): Promise<ReceiveAuditCoverageSummary> => {
    if (abortRef.current || ['syncing', 'connecting'].includes(stateRef.current.status))
      throw new Error('Another operation is running');
    const initial = stateRef.current,
      active = headersRef.current;
    if (
      !initial.walletKey ||
      !initial.archiveIdentity ||
      !initial.tip ||
      !active ||
      initial.demo.enabled ||
      initial.reorgPending ||
      initial.progressScope !== progressScope(initial.archiveIdentity, initial.walletKey)
    )
      throw new Error('Connect and sync verified headers before auditing');
    if (
      !Number.isSafeInteger(start) ||
      start < initial.archiveIdentity.startHeight ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      !Number.isSafeInteger(start + count - 1)
    )
      throw new Error('invalid audit coverage range');
    void updateState((current) => ({ ...current, status: 'syncing' }));
    try {
      const result = await runWithAbort(async (signal) => {
        const scanner = await ReceiveScanner.create(
          initial.walletKey!,
          CLIENT_SCAN_POLICY,
          initial.labels.filter((label) => label.id > 1).map((label) => walletLabelIdToBip352Label(label.id)),
          signal,
        );
        const providers = enabledProviders(initial.providers.blockProviders, initial.providers.activeBlockProviderId);
        const policy = { excludedOrigins: initial.providers.lightServers.filter((p) => p.enabled).map((p) => p.url) };
        // Diagnostics retain their own independent hash view, not the server-selected sync view.
        const auditHeaders = await prepareProviderHeaderView(
          initial.archiveIdentity!,
          initial.tip!,
          providers,
          policy.excludedOrigins,
          [],
          signal,
        );
        let saved = auditCoverageRef.current;
        const sameScope = saved && AUDIT_SCOPE_KEYS.every((key) => saved!.scope[key] === initial[key]);
        if (!sameScope || saved!.plan.start !== start || saved!.plan.end !== start + count - 1) {
          auditHeaders.assertTip(initial.tip!);
          const scope = {
            connectionRevision: initial.connectionRevision,
            walletKey: initial.walletKey,
            labels: initial.labels,
            profile: initial.profile,
            settings: initial.settings,
            recovery: initial.recovery,
            archiveIdentity: initial.archiveIdentity,
            network: initial.network,
          };
          saved = {
            scope,
            plan: new ReceiveAuditCoverage(
              start,
              start + count - 1,
              initial.tip!,
              initial.network,
              pendingSyncProfile(initial, recoveryProfile(initial)),
              scanner.labelCount,
              'independent-provider-hashes',
            ),
          };
          auditCoverageRef.current = saved;
        }
        const plan = saved!.plan;
        try {
          auditHeaders.assertTip(plan.snapshot);
        } catch {
          auditCoverageRef.current = undefined;
          throw new Error('Audit header branch changed; start a new audit');
        }
        const report = await plan.run(
          async (first, batchCount, batchSignal) => {
            if (!sameReplayInputs(stateRef.current, initial))
              throw new Error('Wallet or connection changed during audit; retry');
            const batch = await auditReceiveRange(
              auditHeaders,
              initial.archiveIdentity!,
              plan.snapshot,
              first,
              batchCount,
              plan.profile,
              scanner,
              (request, pageSignal) =>
                withLightServerFallback(
                  (api, _provider, context) => {
                    if (context.tip.height < plan.snapshot.height)
                      throw new Error('provider cannot serve audit snapshot');
                    return api.getBlockRange(request, pageSignal);
                  },
                  pageSignal,
                  { archive: initial.archiveIdentity!, checkpoint: {} },
                ),
              (light, pageSignal) =>
                fetchVerifiedRawBlockWithFallback(providers, light, initial.network, pageSignal, policy),
              (txid, pageSignal, account) =>
                fetchVerifiedPreviousTransactionWithFallback(providers, txid, pageSignal, policy, account),
              batchSignal,
            );
            if (!sameReplayInputs(stateRef.current, initial))
              throw new Error('Wallet or connection changed during audit; retry');
            return batch;
          },
          signal,
          onProgress,
        );
        assertNotAborted(signal);
        if (!sameReplayInputs(stateRef.current, initial))
          throw new Error('Wallet or connection changed during audit; retry');
        return report;
      });
      if (!refIsSet(abortRef)) void updateState((current) => ({ ...current, status: initial.status }));
      return result;
    } catch (error) {
      if (
        !isAbortError(error) &&
        !refIsSet(abortRef) &&
        stateRef.current.connectionRevision === initial.connectionRevision
      )
        void updateState((current) => ({ ...current, status: initial.status }));
      throw error;
    }
  };
}
