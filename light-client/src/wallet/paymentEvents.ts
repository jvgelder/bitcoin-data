/** Detects newly discovered (pending) and newly confirmed incoming payments between state updates. */
import type { LightClientState } from './types';

/**
 * Confirmed deposits are only reported when their block is this close to the
 * tip, so rescans and newly imported wallets don't notify about old history.
 */
export const RECENT_CONFIRMATION_BLOCKS = 6;

export interface PaymentEvent {
  id: string;
  amountSat: number;
}

interface PaymentObservation {
  pending: PaymentEvent[];
  confirmed: PaymentEvent[];
  seenTransactions: Set<string>;
  seenPending: Set<string>;
}

/**
 * Compare the current wallet with what was already reported. With no previous
 * sets (first observation after start or restore) everything is recorded as
 * seen and nothing is reported, so restoring a wallet never notifies.
 */
export function newPayments(
  state: LightClientState,
  seenTransactions: Set<string> | null,
  seenPending: Set<string> | null,
): PaymentObservation {
  const confirmedNow = new Map<string, number>();
  const pendingNow = new Map<string, number>();
  for (const tx of state.transactions) {
    if (tx.direction !== 'received' || tx.demo || state.reorgPending) continue;
    if (tx.blockHeight != null && (tx.confirmations ?? 1) >= (state.minimumConfirmations ?? 1))
      confirmedNow.set(tx.txid, tx.amountSat);
    else pendingNow.set(tx.txid, tx.amountSat);
  }
  // Advisory groups have local observation identities, not transaction IDs.
  const matched = new Map<string, number>();
  const snapshot = state.unconfirmedMempool;
  const matches =
    snapshot &&
    snapshot.expiresAt > Date.now() / 1000 &&
    snapshot.rpcTipHash === state.tip?.block_hash &&
    !state.reorgPending
      ? snapshot.matches
      : [];
  for (const match of matches) matched.set(match.groupId, (matched.get(match.groupId) ?? 0) + match.valueSat);
  for (const [txid, amountSat] of matched)
    if (!pendingNow.has(txid) && !confirmedNow.has(txid)) pendingNow.set(txid, amountSat);
  const fresh = (now: Map<string, number>, seen: Set<string> | null) =>
    seen ? [...now].filter(([txid]) => !seen.has(txid)).map(([id, amountSat]) => ({ id, amountSat })) : [];
  const tip = state.tip?.height;
  const recent = new Set(
    state.transactions
      .filter((tx) => tx.blockHeight != null && tip != null && tip - tx.blockHeight < RECENT_CONFIRMATION_BLOCKS)
      .map((tx) => tx.txid),
  );
  const confirmed = fresh(confirmedNow, seenTransactions).filter((event) => recent.has(event.id));
  // A payment first seen already confirmed is reported once, as confirmed.
  const pending = fresh(pendingNow, seenPending).filter((event) => !confirmedNow.has(event.id));
  return {
    pending,
    confirmed,
    seenTransactions: new Set([...(seenTransactions ?? []), ...confirmedNow.keys()]),
    seenPending: new Set([...(seenPending ?? []), ...pendingNow.keys(), ...confirmedNow.keys()]),
  };
}
