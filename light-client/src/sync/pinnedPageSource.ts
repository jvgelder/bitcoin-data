import type { LightBlockClient, ProviderContext, RangeTiming } from 'sp-light-client/client';
import type { RangeRequest } from 'sp-light-client/types';
import type { LightServerFallback } from '../wallet/operationContext';
import { assertPageSnapshot, assertSnapshotTip, isSnapshotTipChanged, SnapshotTipChanged } from './snapshotTip';

export interface PinnedPageSource {
  api: LightBlockClient;
}

/** Keep one verified transport during a scan. A replacement must pass the normal
 * archive and checkpoint verification before its first payload can be used. */
export function createPinnedPageFetcher(
  source: PinnedPageSource,
  context: ProviderContext,
  requiredEnd: number,
  signal: AbortSignal,
  checkContext: () => void,
  fallback: LightServerFallback,
  replay = false,
) {
  return async (request: RangeRequest, onTiming?: (timing: RangeTiming) => void) => {
    const fetch = async (api: LightBlockClient) => {
      checkContext();
      const page = await api.getBlockRange(request, signal, onTiming);
      checkContext();
      if (replay) assertSnapshotTip(page, context.tip);
      else assertPageSnapshot(page, context.tip, request.cutthroughStart !== undefined);
      return page;
    };
    try {
      return await fetch(source.api);
    } catch (error) {
      checkContext();
      if (isSnapshotTipChanged(error)) throw error;
      return fallback(
        async (api, _provider, candidate) => {
          if (candidate.tip.height < requiredEnd) throw new SnapshotTipChanged();
          const page = await fetch(api);
          source.api = api;
          return page;
        },
        signal,
        replay ? { archive: context.archive, checkpoint: {} } : undefined,
      );
    }
  };
}
