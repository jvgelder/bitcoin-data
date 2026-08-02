import { hasChainConfirmation, copyStatusFields, transactionInputOutpoints } from './mempoolChainReconciliation';
export {
  applyLifecycleBlock,
  rollbackLifecycleChain,
  resetLifecycleChain,
  pruneFinalizedLifecycle,
} from './mempoolChainReconciliation';
import { Transaction } from 'bitcoinjs-lib';
import { bytesEqual, own } from '@bitcoindata/common';
import { MAX_BLOCK_WEIGHT, MAX_MONEY_SAT } from 'sp-light-client-core/encoding';

const MAX_TRACKED = 10_000;
const MAX_INPUTS = 50_000;
export type LifecycleStatus = 'unknown' | 'confirmed' | 'confirmed-conflict' | 'reorg-pending';
export interface ChainPoint {
  height: number;
  hash: string;
}
export interface StatusFields {
  status: LifecycleStatus;
  conflictingTxid?: string;
  /** Body-verified inclusion/conflict; accepted chain identity remains a separate prerequisite. */
  confirmation?: ChainPoint & { txid: string };
}
export interface TrackedMempoolTransaction extends StatusFields {
  txid: string;
  inputs: string[];
}
interface Undo {
  previous: ChainPoint;
  block: ChainPoint;
  changes: Record<string, StatusFields>;
}
export interface MempoolLifecycleState {
  network: string;
  tracked: Record<string, TrackedMempoolTransaction>;
  chain?: ChainPoint;
  undo: Undo[];
}
export function createLifecycleState(network: string): MempoolLifecycleState {
  if (!['main', 'test', 'testnet4', 'signet', 'regtest'].includes(network))
    throw new Error('invalid lifecycle network');
  return { network, tracked: {}, undo: [] };
}
function decodeLifecycleTransaction(raw: Uint8Array): { transaction: Transaction; inputOutpoints: string[] } {
  if (raw.length < 10 || raw.length > MAX_BLOCK_WEIGHT) throw new Error('invalid lifecycle transaction size');
  const tx = Transaction.fromBuffer(raw);
  if (!tx.ins.length || tx.isCoinbase() || tx.weight() > MAX_BLOCK_WEIGHT || !bytesEqual(tx.toBuffer(), raw))
    throw new Error('invalid lifecycle transaction');
  if (tx.outs.reduce((sum, o) => sum + o.value, 0n) > MAX_MONEY_SAT) throw new Error('invalid lifecycle amount');
  const inputOutpoints = transactionInputOutpoints(tx);
  if (inputOutpoints.length > MAX_INPUTS || new Set(inputOutpoints).size !== inputOutpoints.length)
    throw new Error('invalid lifecycle inputs');
  return { transaction: tx, inputOutpoints };
}
export function trackLifecycleTransaction(
  state: MempoolLifecycleState,
  raw: Uint8Array,
  expectedTxid?: string,
): MempoolLifecycleState {
  const { transaction, inputOutpoints } = decodeLifecycleTransaction(raw);
  const txid = transaction.getId();
  if (expectedTxid !== undefined && txid !== expectedTxid) throw new Error('pending transaction identity mismatch');
  const previous = own(state.tracked, txid);
  const row: TrackedMempoolTransaction = {
    txid,
    inputs: inputOutpoints,
    status: 'unknown',
    ...(previous && hasChainConfirmation(previous) ? copyStatusFields(previous) : {}),
  };
  const tracked = { ...state.tracked, [txid]: row };
  if (
    Object.keys(tracked).length > MAX_TRACKED ||
    Object.values(tracked).reduce((sum, r) => sum + r.inputs.length, 0) > MAX_INPUTS
  )
    throw new Error('lifecycle tracking limit');
  return { ...state, tracked };
}
