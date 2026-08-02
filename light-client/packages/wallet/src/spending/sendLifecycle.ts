import { Transaction } from 'bitcoinjs-lib';
import { assertNotAborted, awaitAbortable } from '@bitcoindata/common';

/** Storage owns an actual transaction-completion ACK and authority comparison. */
export interface SignedIntentStore<S> {
  current: () => S;
  persist: (next: S) => Promise<boolean>;
  validateScope: (next: S) => void;
  isCurrent: (saved: S, latest: S) => boolean;
}

export interface SignedIntentReceipt {
  assertCurrent: () => void;
}

/** Cancellation never releases reservations or undoes an in-flight durable write. */
export async function commitSignedIntent<S>(
  store: SignedIntentStore<S>,
  reserve: (before: S) => S,
  signal?: AbortSignal,
): Promise<SignedIntentReceipt> {
  assertNotAborted(signal);
  const next = reserve(store.current());
  store.validateScope(next);
  const saved = await awaitAbortable(() => store.persist(next), signal);
  if (!saved) throw new Error('Signed intent could not be saved; no broadcast was attempted');
  assertNotAborted(signal);
  const receipt: SignedIntentReceipt = {
    assertCurrent() {
      const latest = store.current();
      store.validateScope(latest);
      if (!store.isCurrent(next, latest))
        throw new Error('Wallet changed during signed intent commit or relay; reconcile the saved intent');
    },
  };
  receipt.assertCurrent();
  return receipt;
}

export interface CommittedBroadcaster<R extends { txid: string }> {
  /** Must save and acknowledge the exact verified transaction and reservations. */
  commit: (txid: string, rawTxHex: string) => Promise<SignedIntentReceipt>;
  broadcast: (rawTxHex: string, signal?: AbortSignal) => Promise<R>;
}

/** An explicit relay capability is invoked only after the durable commit ACK. */
export async function broadcastCommittedTransaction<R extends { txid: string }>(
  rawTxHex: string,
  host: CommittedBroadcaster<R>,
  signal?: AbortSignal,
): Promise<R> {
  assertNotAborted(signal);
  if (!/^(?:[0-9a-f]{2}){10,100000}$/.test(rawTxHex)) throw new Error('Invalid signed transaction bytes');
  const tx = Transaction.fromHex(rawTxHex);
  if (tx.toHex() !== rawTxHex) throw new Error('Noncanonical signed transaction');
  const txid = tx.getId();
  const receipt = await awaitAbortable(() => host.commit(txid, rawTxHex), signal);
  assertNotAborted(signal);
  receipt.assertCurrent();
  assertNotAborted(signal);
  const result = await awaitAbortable(() => host.broadcast(rawTxHex, signal), signal);
  assertNotAborted(signal);
  receipt.assertCurrent();
  if (result.txid !== txid) throw new Error('Broadcast transaction identity mismatch');
  return result;
}
