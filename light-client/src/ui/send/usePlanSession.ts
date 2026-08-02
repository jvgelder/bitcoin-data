import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { UnsignedPsbtPlan } from '@silent-payments/wallet/spending';
import type { LightClientState } from '../../wallet/types';
import { hasRetainedIntent, type SignedPlanTransaction } from './planSession';

/** Keep transient plans tied to immutable input identities. Invalid plans are
 * hidden in the same render, before any effect or event can consume them. */
export type PlanSessionState = Pick<
  LightClientState,
  | 'walletKey'
  | 'network'
  | 'connectionRevision'
  | 'walletAccountingHead'
  | 'reorgPending'
  | 'spendableUtxos'
  | 'transactions'
>;

export function usePlanSession(state: PlanSessionState, draft: object, replacement = false) {
  const { walletKey, network, connectionRevision, walletAccountingHead, reorgPending, spendableUtxos } = state;
  const scope = useMemo(
    () => ({ walletKey, network, connectionRevision, walletAccountingHead, reorgPending }),
    [walletKey, network, connectionRevision, walletAccountingHead, reorgPending],
  );
  const transactions = replacement ? state.transactions : undefined;
  const key = useMemo(
    () => ({ scope, draft, spendableUtxos, transactions }),
    [scope, draft, spendableUtxos, transactions],
  );
  const [stored, setStored] = useState<{
    key: typeof key;
    plan: UnsignedPsbtPlan;
    signed?: SignedPlanTransaction;
  }>();
  const session =
    stored &&
    stored.key.scope === scope &&
    stored.key.draft === draft &&
    (stored.key === key || (stored.signed && hasRetainedIntent(state, stored.plan, stored.signed)))
      ? stored
      : undefined;
  const controller = useRef<AbortController | undefined>(undefined);
  const cancel = useCallback(() => {
    controller.current?.abort();
    controller.current = undefined;
  }, []);
  // Only cancel ongoing asynchronous work; do not reset React state from effects.
  useLayoutEffect(() => {
    return cancel;
  }, [key, cancel]);

  function startSigning(): AbortController {
    cancel();
    const next = new AbortController();
    controller.current = next;
    return next;
  }
  function reset() {
    cancel();
    setStored(undefined);
  }
  function setPlan(plan: UnsignedPsbtPlan) {
    setStored({ key, plan });
  }
  function setSigned(signed: SignedPlanTransaction) {
    setStored((previous) => (previous?.key === key ? { ...previous, signed } : previous));
  }
  return { plan: session?.plan, signed: session?.signed, setPlan, setSigned, startSigning, reset };
}
