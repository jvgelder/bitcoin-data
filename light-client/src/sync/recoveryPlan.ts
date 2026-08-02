import { walletAnchor } from '../settings/trustedAnchor';
import { isHash32Hex, asRecord } from '@bitcoindata/common';
import type { HeaderView } from './providerHeaderView';
import { rescanFromHeight } from './syncState';
import type { LightClientState } from '../wallet/types';
import type { SyncProfileState } from 'sp-light-client/types';
export interface RecoveryPlan {
  mode: 'full' | 'birthday' | 'offline-gap';
  birthday?: { height: number; hash?: string };
  /** Public exact-outpoint reservations imported from another device; absence never releases them. */
  reservations: [string, string][];
}
export function validBirthday(value: unknown): value is RecoveryPlan['birthday'] {
  if (value == null) return true;
  const b = asRecord(value);
  return (
    !!b &&
    typeof b.height === 'number' &&
    Number.isSafeInteger(b.height) &&
    b.height >= 0 &&
    b.height <= 7_999_999 &&
    (b.hash == null || isHash32Hex(b.hash))
  );
}
export function configureRecovery(
  state: LightClientState,
  mode: RecoveryPlan['mode'],
  birthday?: RecoveryPlan['birthday'],
): LightClientState {
  if (!state.archiveIdentity || !state.walletKey)
    throw new Error('Load wallet keys and connect before configuring recovery');
  if (!['full', 'birthday', 'offline-gap'].includes(mode) || !validBirthday(birthday))
    throw new Error('invalid recovery plan');
  if (state.appSettings.fullHeaderVerification && birthday && birthday.height < walletAnchor(state).height)
    throw new Error('birthday predates trusted checkpoint');
  if (birthday && birthday.height < state.archiveIdentity.startHeight)
    throw new Error('birthday predates this archive; choose an earlier archive');
  if (mode === 'birthday' && !birthday) throw new Error('birthday recovery requires a birthday height');
  if (birthday && state.tip && birthday.height > state.tip.height)
    throw new Error('birthday is beyond the connected snapshot');
  let next = state;
  if (mode === 'offline-gap') {
    if (
      state.reorgPending ||
      state.local.lastHeight == null ||
      state.walletAccountingHead?.height !== state.local.lastHeight ||
      state.walletAccountingHead.hash !== state.local.lastBlockHash
    )
      throw new Error('offline resume requires an existing verified local checkpoint');
    if (
      state.walletOutputs.some(
        (o) =>
          o.silentPayment &&
          o.confirmedOutput &&
          o.status !== 'confirmed-spent' &&
          o.verifiedThroughHeight !== state.local.lastHeight,
      )
    )
      throw new Error('offline resume requires continuous output coverage; choose full recovery');
  } else next = rescanFromHeight(state, mode === 'birthday' ? birthday!.height : state.archiveIdentity.startHeight);
  return {
    ...next,
    connectionRevision: next.connectionRevision + 1,
    recovery: { mode, birthday, reservations: state.recovery?.reservations ?? [] },
  };
}
/** Recovery mode fixes filter policy; manual ranges before a birthday retain their creations. */
export function recoveryProfile(state: Pick<LightClientState, 'recovery' | 'profile'>): SyncProfileState {
  const recovery = state.recovery;
  if (!recovery) return state.profile;
  return {
    ...state.profile,
    cutthrough: recovery.mode !== 'full' && recovery.birthday != null,
    cutthroughStart: recovery.mode !== 'full' ? recovery.birthday?.height : undefined,
  };
}
export function verifyRecoveryBoundary(state: LightClientState, chain: HeaderView): void {
  const birthday = state.recovery?.birthday;
  if (state.appSettings.fullHeaderVerification && birthday && birthday.height < walletAnchor(state).height)
    throw new Error('birthday predates trusted checkpoint');
  if (birthday && state.archiveIdentity && birthday.height < state.archiveIdentity.startHeight)
    throw new Error('birthday predates archive; choose an earlier archive');
  if (
    birthday &&
    (birthday.height > chain.height || (birthday.hash != null && chain.hashAt(birthday.height) !== birthday.hash))
  )
    throw new Error('birthday does not match the verified chain; correct the recovery boundary');
}
