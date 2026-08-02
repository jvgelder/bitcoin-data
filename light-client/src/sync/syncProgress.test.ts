import { expect, it } from 'vitest';
import { syncProgressView } from './syncProgress';
import { initialLocalState } from './syncState';
import type { LightClientState } from '../wallet/types';

const initial = {
  status: 'syncing',
  settings: { startHeight: 10, rangeCount: 100, rescanHeight: 10 },
  local: { ...initialLocalState, lastHeight: 19 },
  tip: { height: 109, block_hash: 'aa'.repeat(32) },
  syncProgress: { startHeight: 10, targetHeight: 109, appliedHeight: 19 },
} satisfies Pick<LightClientState, 'status' | 'settings' | 'local' | 'tip' | 'syncProgress'>;

it('reports only published scan progress and preserves it when paused', () => {
  expect(syncProgressView(initial).percent).toBe(10);
  const paused = syncProgressView({ ...initial, status: 'stopped', syncPaused: true });
  expect(paused.percent).toBe(10);
  expect(paused.message).toBe('Synchronization stopped');
  expect(syncProgressView({ ...initial, syncProgress: { ...initial.syncProgress, appliedHeight: 109 } }).percent).toBe(
    100,
  );
});

it('does not misrepresent atomic replay or an unknown target as complete', () => {
  expect(
    syncProgressView({ ...initial, syncProgress: { ...initial.syncProgress, replay: true } }).percent,
  ).toBeUndefined();
  expect(syncProgressView({ ...initial, syncProgress: { startHeight: 10 } }).percent).toBeUndefined();
});
