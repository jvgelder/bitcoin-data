import { verifyFullBlock } from 'sp-light-client-core/scanning';
import { expect, it } from 'vitest';
import { Transaction } from 'bitcoinjs-lib';
import {
  applyLifecycleBlock,
  createLifecycleState,
  resetLifecycleChain,
  rollbackLifecycleChain,
  trackLifecycleTransaction,
} from './mempoolLifecycle';
import { coinbase, lightFor, makeBlock, payment, spend } from '../../packages/sp-light-client-core/tests/support/block';
import { initialLightClientState } from '../wallet/lightClientState';
import { recordMempoolLifecycle } from './syncState';
const hash = (n: number) => n.toString(16).padStart(64, '0');
function replacement(original: Transaction): Transaction {
  const tx = Transaction.fromBuffer(original.toBuffer());
  tx.outs = [];
  tx.addOutput(new Uint8Array([0x6a]), 0n);
  return tx;
}
it('tracks only local signed intent without claiming template membership', () => {
  const tx = payment();
  const state = trackLifecycleTransaction(createLifecycleState('regtest'), tx.toBuffer());
  expect(state.tracked[tx.getId()].status).toBe('unknown');
  expect(trackLifecycleTransaction(state, tx.toBuffer()).tracked[tx.getId()].status).toBe('unknown');
});
it('requires block evidence to confirm and rolls mining back before re-addition', () => {
  const tx = payment();
  let state = trackLifecycleTransaction(createLifecycleState('regtest'), tx.toBuffer());
  state = resetLifecycleChain(state, { height: 41, hash: hash(0) });
  const block = makeBlock([coinbase(), tx]);
  state = applyLifecycleBlock(state, lightFor(block), verifyFullBlock(lightFor(block), block.toBuffer()));
  expect(state.tracked[tx.getId()].status).toBe('confirmed');
  const wallet = recordMempoolLifecycle(initialLightClientState, state);
  expect(wallet.spendableUtxos).toBe(initialLightClientState.spendableUtxos);
  expect(wallet.wallet).toBe(initialLightClientState.wallet);
  state = rollbackLifecycleChain(state, { height: 41, hash: hash(0) });
  expect(state.tracked[tx.getId()].status).toBe('reorg-pending');
});
it('undoes confirmed conflicts and their descendants when a block is disconnected', () => {
  const tx = payment();
  const child = spend(tx);
  const other = replacement(tx);
  let state = trackLifecycleTransaction(
    trackLifecycleTransaction(createLifecycleState('regtest'), tx.toBuffer()),
    child.toBuffer(),
  );
  state = resetLifecycleChain(state, { height: 41, hash: hash(0) });
  const block = makeBlock([coinbase(), other]);
  state = applyLifecycleBlock(state, lightFor(block), verifyFullBlock(lightFor(block), block.toBuffer()));
  expect(state.tracked[tx.getId()].status).toBe('confirmed-conflict');
  expect(state.tracked[child.getId()].status).toBe('confirmed-conflict');
  state = rollbackLifecycleChain(state, { height: 41, hash: hash(0) });
  expect(state.tracked[child.getId()].confirmation).toBeUndefined();
  const replacementBlock = makeBlock([coinbase(), tx, child], hash(0), 2);
  state = applyLifecycleBlock(
    state,
    lightFor(replacementBlock),
    verifyFullBlock(lightFor(replacementBlock), replacementBlock.toBuffer()),
  );
  expect(state.tracked[tx.getId()].status).toBe('confirmed');
  expect(state.tracked[child.getId()].status).toBe('confirmed');
});
it('rejects malformed blocks and unknown ancestors', () => {
  const tx = payment();
  let state = trackLifecycleTransaction(createLifecycleState('regtest'), tx.toBuffer());
  state = resetLifecycleChain(state, { height: 41, hash: hash(0) });
  const block = makeBlock([coinbase(), tx]);
  const raw = block.toBuffer();
  raw[raw.length - 1] ^= 1;
  expect(() => applyLifecycleBlock(state, lightFor(block), verifyFullBlock(lightFor(block), raw))).toThrow();
  state = applyLifecycleBlock(state, lightFor(block), verifyFullBlock(lightFor(block), block.toBuffer()));
  expect(() => rollbackLifecycleChain(state, { height: 41, hash: hash(123) })).toThrow('retained');
  expect(() => applyLifecycleBlock(state, lightFor(block), verifyFullBlock(lightFor(block), block.toBuffer()))).toThrow(
    'anchor',
  );
  state = resetLifecycleChain(state, { height: 40, hash: hash(123) });
  expect(state.tracked[tx.getId()].confirmation).toBeUndefined();
});
it('preserves earlier confirmations when rolling back only a later block', () => {
  const tx = payment();
  let state = trackLifecycleTransaction(createLifecycleState('regtest'), tx.toBuffer());
  state = resetLifecycleChain(state, { height: 41, hash: hash(0) });
  const first = makeBlock([coinbase(), tx]);
  state = applyLifecycleBlock(state, lightFor(first), verifyFullBlock(lightFor(first), first.toBuffer()));
  const second = makeBlock([coinbase(43)], first.getId(), 2);
  state = applyLifecycleBlock(state, lightFor(second, 43), verifyFullBlock(lightFor(second, 43), second.toBuffer()));
  state = rollbackLifecycleChain(state, { height: 42, hash: first.getId() });
  expect(state.tracked[tx.getId()].status).toBe('confirmed');
});
