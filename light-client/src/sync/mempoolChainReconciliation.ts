import { isHash32Hex, bytesToHex, isBoundedInteger, own } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { assertVerifiedBlock, verifiedSpendingTxid, type VerifiedBlock } from 'sp-light-client-core/scanning';
import type { Transaction } from 'bitcoinjs-lib';
import type {
  ChainPoint,
  LifecycleStatus,
  MempoolLifecycleState,
  StatusFields,
  TrackedMempoolTransaction,
} from './mempoolLifecycle';

const MAX_UNDO = 144;

export function hasChainConfirmation(transaction: StatusFields): boolean {
  return !!transaction.confirmation;
}

export function copyStatusFields(transaction: StatusFields): StatusFields {
  return {
    status: transaction.status,
    conflictingTxid: transaction.conflictingTxid,
    confirmation: transaction.confirmation,
  };
}

export function clearChainConfirmation(
  transaction: TrackedMempoolTransaction,
  status: LifecycleStatus = 'unknown',
): TrackedMempoolTransaction {
  return { ...transaction, status, conflictingTxid: undefined, confirmation: undefined };
}

export function transactionInputOutpoints(transaction: Transaction): string[] {
  return transaction.ins.map((input) => `${bytesToHex(input.hash.slice().reverse())}:${input.index}`);
}

/** A transaction depending on a conflicted tracked ancestor cannot survive that conflict. */
function cascadeConflicts(
  tracked: Record<string, TrackedMempoolTransaction>,
  conflictingTxids: string[],
  previousStatuses: Record<string, StatusFields>,
): void {
  const childrenByParent = new Map<string, Set<string>>();
  for (const transaction of Object.values(tracked)) {
    for (const input of transaction.inputs) {
      const parentTxid = input.slice(0, 64);
      let children = childrenByParent.get(parentTxid);
      if (!children) {
        children = new Set();
        childrenByParent.set(parentTxid, children);
      }
      children.add(transaction.txid);
    }
  }
  const visited = new Set(conflictingTxids);
  const queue = [...conflictingTxids];
  // The array iterator visits descendants appended while walking the queue.
  for (const parentTxid of queue) {
    const parent = tracked[parentTxid];
    for (const childTxid of childrenByParent.get(parent.txid) ?? []) {
      const child = tracked[childTxid];
      if (visited.has(childTxid) || hasChainConfirmation(child)) continue;
      previousStatuses[childTxid] = copyStatusFields(child);
      tracked[childTxid] = {
        ...child,
        status: 'confirmed-conflict',
        conflictingTxid: parent.conflictingTxid,
        confirmation: parent.confirmation,
      };
      visited.add(childTxid);
      queue.push(childTxid);
    }
  }
}

/** Explicit anchor reset invalidates all old chain claims; use after a deep reorg or new provider. */
export function resetLifecycleChain(state: MempoolLifecycleState, anchor: ChainPoint): MempoolLifecycleState {
  if (!isBoundedInteger(anchor.height, 0xffffffff) || !isHash32Hex(anchor.hash))
    throw new Error('invalid lifecycle chain anchor');
  return {
    ...state,
    chain: anchor,
    undo: [],
    tracked: Object.fromEntries(
      Object.entries(state.tracked).map(([txid, transaction]) => [
        txid,
        clearChainConfirmation(transaction, 'reorg-pending'),
      ]),
    ),
  };
}

export function applyLifecycleBlock(
  state: MempoolLifecycleState,
  light: DecodedLightBlock,
  verified: VerifiedBlock,
): MempoolLifecycleState {
  if (!state.chain || light.height !== state.chain.height + 1 || light.previous_block_hash !== state.chain.hash) {
    throw new Error('lifecycle block does not extend verified anchor');
  }
  assertVerifiedBlock(light, verified);
  const point = { height: light.height, hash: light.block_hash };
  const includedTxids = new Set(verified.txids);
  const tracked = { ...state.tracked };
  const previousStatuses: Record<string, StatusFields> = {};
  for (const [txid, transaction] of Object.entries(tracked)) {
    if (hasChainConfirmation(transaction)) continue;
    const confirmedTxid = includedTxids.has(txid)
      ? txid
      : transaction.inputs.map((input) => verifiedSpendingTxid(verified, input)).find(Boolean);
    if (!confirmedTxid) continue;
    const confirmed = confirmedTxid === txid;
    previousStatuses[txid] = copyStatusFields(transaction);
    tracked[txid] = {
      ...transaction,
      status: confirmed ? 'confirmed' : 'confirmed-conflict',
      conflictingTxid: confirmed ? undefined : confirmedTxid,
      confirmation: { ...point, txid: confirmedTxid },
    };
  }
  const conflictingTxids = Object.keys(previousStatuses).filter(
    (txid) => tracked[txid].status === 'confirmed-conflict',
  );
  cascadeConflicts(tracked, conflictingTxids, previousStatuses);
  return {
    ...state,
    tracked,
    chain: point,
    undo: [...state.undo, { previous: state.chain, block: point, changes: previousStatuses }].slice(-MAX_UNDO),
  };
}

export function rollbackLifecycleChain(state: MempoolLifecycleState, ancestor: ChainPoint): MempoolLifecycleState {
  if (!state.chain) throw new Error('no lifecycle chain anchor');
  if (state.chain.height === ancestor.height && state.chain.hash === ancestor.hash) return state;
  if (!state.undo.some((undo) => undo.previous.height === ancestor.height && undo.previous.hash === ancestor.hash)) {
    throw new Error('reorg exceeds retained lifecycle undo; reset chain anchor');
  }
  const tracked = { ...state.tracked };
  const undo = [...state.undo];
  let chain = state.chain;
  while (chain.height > ancestor.height) {
    const last = undo.pop();
    if (last?.block.hash !== chain.hash) throw new Error('lifecycle undo gap');
    for (const [txid, previous] of Object.entries(last.changes)) {
      const transaction = own(tracked, txid);
      if (transaction) tracked[txid] = { ...transaction, ...previous };
    }
    chain = last.previous;
  }
  if (chain.hash !== ancestor.hash) throw new Error('lifecycle ancestor mismatch');
  return {
    ...state,
    chain,
    undo,
    tracked: Object.fromEntries(
      Object.entries(tracked).map(([txid, transaction]) => [
        txid,
        hasChainConfirmation(transaction) ? transaction : clearChainConfirmation(transaction, 'reorg-pending'),
      ]),
    ),
  };
}

/** Drop resolved observation details only after they leave the retained reorg window.
 * Local intent/history and its verified conflict record are retained by the host. */
export function pruneFinalizedLifecycle(state: MempoolLifecycleState): MempoolLifecycleState {
  if (!state.chain) return state;
  const chainHeight = state.chain.height;
  const retainedTxids = new Set<string>();
  for (const undo of state.undo) {
    for (const txid of Object.keys(undo.changes)) retainedTxids.add(txid);
  }
  const tracked = Object.fromEntries(
    Object.entries(state.tracked).filter(
      ([txid, transaction]) =>
        !transaction.confirmation ||
        chainHeight - transaction.confirmation.height < MAX_UNDO ||
        retainedTxids.has(txid),
    ),
  );
  return Object.keys(tracked).length === Object.keys(state.tracked).length ? state : { ...state, tracked };
}
