import type { TweakColumns, TweakEntryJson } from '../types.js';
import { bytesToHex, hexToBytes } from '@bitcoindata/common';

const POINT_BYTES = 33;

/** Validate the owned columns without expanding points into strings. */
export function tweakOutputCount(tweaks: TweakColumns): number {
  if (tweaks.compressedPoints.length !== tweaks.outputCounts.length * POINT_BYTES)
    throw new Error('invalid tweak point coverage');
  let count = 0;
  for (const outputs of tweaks.outputCounts) {
    if (!outputs) throw new Error('invalid receive tweak output count');
    count += outputs;
  }
  if (count > 65_535) throw new Error('tweak output count overflow');
  return count;
}

/** Iterate one group at a time; the page never holds expanded tweak objects. */
export function* tweakEntries(tweaks: TweakColumns): IterableIterator<TweakEntryJson> {
  for (let i = 0; i < tweaks.outputCounts.length; i++) {
    yield {
      output_count: tweaks.outputCounts[i],
      tweak: bytesToHex(tweaks.compressedPoints.subarray(i * POINT_BYTES, (i + 1) * POINT_BYTES)),
    };
  }
}

/** Build owned columns for callers constructing a light block outside the wire decoder. */
export function packTweakEntries(entries: readonly TweakEntryJson[]): TweakColumns {
  if (entries.length > 65_535) throw new Error('too many tweaks');
  const outputCounts = new Uint16Array(entries.length);
  const compressedPoints = new Uint8Array(entries.length * POINT_BYTES);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!Number.isInteger(entry.output_count) || entry.output_count < 0 || entry.output_count > 65_535)
      throw new Error('invalid tweak output count');
    const point = hexToBytes(entry.tweak);
    if (point.length !== POINT_BYTES || (point[0] !== 2 && point[0] !== 3))
      throw new Error('invalid compressed tweak point');
    outputCounts[i] = entry.output_count;
    compressedPoints.set(point, i * POINT_BYTES);
  }
  return { outputCounts, compressedPoints };
}
