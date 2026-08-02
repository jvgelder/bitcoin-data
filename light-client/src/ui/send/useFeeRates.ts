import { own } from '@bitcoindata/common';
import { useEffect, useState } from 'react';
import { useLightClientActions } from '../LightClientProvider';
import { DEFAULT_FEES } from '../sendFormModel';
import type { LightClientState } from '../../wallet/types';

export function useFeeRates(state: Pick<LightClientState, 'providers' | 'network' | 'tip'>) {
  const actions = useLightClientActions();
  const [feeRates, setFeeRates] = useState(DEFAULT_FEES);
  useEffect(() => {
    const controller = new AbortController();
    actions
      .estimateFees(controller.signal)
      .then(({ fees }) => {
        if (controller.signal.aborted) return;
        const slow = Math.max(1, Math.ceil(own(fees, '6') ?? own(fees, '12') ?? DEFAULT_FEES.slow));
        const fast = Math.max(slow, Math.ceil(own(fees, '1') ?? own(fees, '2') ?? DEFAULT_FEES.fast));
        setFeeRates({ slow, fast });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFeeRates(DEFAULT_FEES);
      });
    return () => controller.abort();
  }, [actions, state.providers, state.network, state.tip]);

  return feeRates;
}
