import { describe, expect, it, vi } from 'vitest';
import type { DecodedLightBlockRange } from 'sp-light-client/types';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { LightBlockClientError, ProviderSelectionError } from 'sp-light-client/client';
import { assertPageSnapshot, isHistoricalPage, isSnapshotTipChanged, SnapshotTipChanged } from './snapshotTip';
import { ProviderHeaderView } from './providerHeaderView';

const hash = (height: number) => height.toString(16).padStart(64, '0');
const tip = { height: 100, block_hash: hash(100) };
const page = (end: number, tipHeight = 100, tipHash = hash(tipHeight)) =>
  ({ end, tip_height: tipHeight, tip_hash: tipHash }) as DecodedLightBlockRange;
const block = (height: number) =>
  ({ height, block_hash: hash(height), previous_block_hash: hash(height - 1) }) as DecodedLightBlock;

describe('historical snapshot policy', () => {
  it('uses the wallet rollback depth, including the ten-block boundary', () => {
    expect(isHistoricalPage(90, 100)).toBe(true);
    expect(isHistoricalPage(91, 100)).toBe(false);
    expect(isHistoricalPage(100, 100)).toBe(false);
  });
  it('accepts a growing historical non-cut-through snapshot without a new tip request', () => {
    expect(() => assertPageSnapshot(page(90, 101), tip, false)).not.toThrow();
    expect(() => assertPageSnapshot(page(90, 99), tip, false)).toThrow(SnapshotTipChanged);
    expect(() => assertPageSnapshot(page(90, 100, hash(99)), tip, false)).toThrow(SnapshotTipChanged);
    expect(() => assertPageSnapshot(page(91, 101), tip, false)).toThrow(SnapshotTipChanged);
  });
  it('retains the response snapshot check for volatile-spend cut-through', () => {
    expect(() => assertPageSnapshot(page(90), tip, true)).not.toThrow();
    expect(() => assertPageSnapshot(page(90, 101), tip, true)).toThrow(SnapshotTipChanged);
  });
  it('skips remote tip polling for historical pages and still checks their linkage', async () => {
    const poll = vi.fn(async () => tip);
    const source = { getBlockHashByHeight: async (height: number) => hash(height) };
    const view = new ProviderHeaderView('regtest', tip, source, poll);
    await view.pinPage([block(89), block(90)]);
    expect(poll).not.toHaveBeenCalled();
    await expect(view.pinPage([block(89), { ...block(90), previous_block_hash: hash(88) }])).rejects.toThrow();
    await view.pinPage([block(91)]);
    expect(poll).toHaveBeenCalledTimes(1);
  });
  it('recognizes snapshot conflicts from request and fallback layers', () => {
    expect(isSnapshotTipChanged(new LightBlockClientError('conflict', 409))).toBe(true);
    expect(
      isSnapshotTipChanged(
        new ProviderSelectionError([{ name: 'local', phase: 'request', error: new SnapshotTipChanged() }]),
      ),
    ).toBe(true);
    expect(isSnapshotTipChanged(new LightBlockClientError('missing', 404))).toBe(false);
  });
});
