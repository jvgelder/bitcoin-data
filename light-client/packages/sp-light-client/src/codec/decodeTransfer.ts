import { LIGHT_BLOCK_BYTES, LIGHT_RANGE_BYTES, RANGE_MESSAGES } from '../resources/index.js';

export interface DecodeTransfer {
  buffers: ArrayBuffer[];
  ranges: { buffer: number; offset: number; length: number }[];
}
interface Range {
  start: number;
  end: number;
}
interface Group {
  buffer: ArrayBuffer;
  ranges: Range[];
  merged: Range[];
  direct: boolean;
  index: number;
}

function fixedBuffer(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer && !(value as ArrayBuffer & { resizable?: boolean }).resizable;
}
/** Validate a whole fixed buffer before direct decode or ownership transfer. */
export function assertOwnedLightBlock(bytes: unknown): asserts bytes is Uint8Array<ArrayBuffer> {
  if (
    !(bytes instanceof Uint8Array) ||
    !fixedBuffer(bytes.buffer) ||
    !bytes.byteLength ||
    bytes.byteLength > LIGHT_BLOCK_BYTES ||
    bytes.byteOffset !== 0 ||
    bytes.byteLength !== bytes.buffer.byteLength
  ) {
    throw new Error('range decoder requires an exact owned message');
  }
}
function checkMessages(messages: readonly Uint8Array[]) {
  if (!Array.isArray(messages) || !messages.length || messages.length > RANGE_MESSAGES)
    throw new Error('invalid decode message count');
  let total = 0;
  for (const bytes of messages) {
    if (!(bytes instanceof Uint8Array) || !fixedBuffer(bytes.buffer))
      throw new Error('decoder requires fixed ArrayBuffer-backed Uint8Arrays');
    if (!bytes.byteLength) throw new Error('empty or detached decoder input');
    // Also detect detached stores before constructing worker state.
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    total += bytes.byteLength;
    if (bytes.byteLength > LIGHT_BLOCK_BYTES || total > LIGHT_RANGE_BYTES)
      throw new Error('decode input budget exceeded');
  }
}
function merge(ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * Borrowed input always stays attached. Consuming input relinquishes every alias
 * of fully covered backing stores; partial stores are compacted without detaching
 * them. Only bytes covered by a message are ever submitted to the worker.
 */
export function prepareDecodeTransfer(messages: readonly Uint8Array[], consume = false): DecodeTransfer {
  checkMessages(messages);
  const groups = new Map<ArrayBuffer, Group>();
  for (const bytes of messages) {
    const buffer = bytes.buffer as ArrayBuffer;
    let group = groups.get(buffer);
    if (!group) {
      group = { buffer, ranges: [], merged: [], direct: false, index: -1 };
      groups.set(buffer, group);
    }
    group.ranges.push({ start: bytes.byteOffset, end: bytes.byteOffset + bytes.byteLength });
  }
  const buffers: ArrayBuffer[] = [];
  let copiedBytes = 0;
  for (const group of groups.values()) {
    group.merged = merge(group.ranges);
    group.direct =
      consume &&
      group.merged.length === 1 &&
      group.merged[0].start === 0 &&
      group.merged[0].end === group.buffer.byteLength;
    if (group.direct) {
      group.index = buffers.length;
      buffers.push(group.buffer);
    } else copiedBytes += group.merged.reduce((n, r) => n + r.end - r.start, 0);
  }
  // One compact arena for all borrowed/partial stores, not a range copy per item.
  const arenaIndex = buffers.length;
  const arena = copiedBytes ? new Uint8Array(copiedBytes) : undefined;
  if (arena) buffers.push(arena.buffer);
  const locations = new Map<Group, { start: number; end: number; destination: number }[]>();
  let destination = 0;
  for (const group of groups.values()) {
    if (group.direct) continue;
    const rows = [];
    for (const range of group.merged) {
      arena!.set(new Uint8Array(group.buffer, range.start, range.end - range.start), destination);
      rows.push({ ...range, destination });
      destination += range.end - range.start;
    }
    locations.set(group, rows);
  }
  const ranges = messages.map((bytes) => {
    const group = groups.get(bytes.buffer as ArrayBuffer)!;
    const offset = bytes.byteOffset,
      length = bytes.byteLength;
    if (group.direct) return { buffer: group.index, offset, length };
    const location = locations.get(group)!.find((r) => r.start <= offset && r.end >= offset + length)!;
    return { buffer: arenaIndex, offset: location.destination + offset - location.start, length };
  });
  return { buffers, ranges };
}

type Fields<T> = { readonly [K in keyof T]?: unknown };
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (v: object, keys: string) => Object.keys(v).sort().join(',') === keys;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** Validate the (structured-clone, untrusted) worker envelope before any packed decode/expansion allocations. */
export function restoreDecodeTransfer(value: unknown): Uint8Array[] {
  const envelope: Fields<DecodeTransfer> | undefined = record(value) ? value : undefined;
  const buffers = envelope?.buffers,
    ranges = envelope?.ranges;
  if (
    !envelope ||
    !exactKeys(envelope, 'buffers,ranges') ||
    !Array.isArray(buffers) ||
    !buffers.length ||
    buffers.length > RANGE_MESSAGES ||
    !Array.isArray(ranges) ||
    !ranges.length ||
    ranges.length > RANGE_MESSAGES
  )
    throw new Error('invalid decoder transfer envelope');
  const seen = new Set<ArrayBuffer>();
  const owned: ArrayBuffer[] = [];
  let bytes = 0;
  for (const buffer of buffers as unknown[]) {
    if (!fixedBuffer(buffer) || seen.has(buffer) || !buffer.byteLength)
      throw new Error('invalid decoder transfer buffer');
    new Uint8Array(buffer, 0, 0);
    seen.add(buffer);
    owned.push(buffer);
    bytes += buffer.byteLength;
    if (bytes > LIGHT_RANGE_BYTES) throw new Error('decode transfer byte budget exceeded');
  }
  const coverage: Range[][] = owned.map(() => []);
  let logicalBytes = 0;
  const messages = (ranges as unknown[]).map((item) => {
    const range: Fields<DecodeTransfer['ranges'][number]> | undefined = record(item) ? item : undefined;
    if (
      !range ||
      !exactKeys(range, 'buffer,length,offset') ||
      !int(range.buffer) ||
      range.buffer < 0 ||
      range.buffer >= owned.length ||
      !int(range.offset) ||
      range.offset < 0 ||
      !int(range.length) ||
      range.length <= 0 ||
      range.length > LIGHT_BLOCK_BYTES ||
      range.offset + range.length > owned[range.buffer].byteLength
    )
      throw new Error('invalid decoder transfer range');
    logicalBytes += range.length;
    if (logicalBytes > LIGHT_RANGE_BYTES) throw new Error('decode input budget exceeded');
    coverage[range.buffer].push({ start: range.offset, end: range.offset + range.length });
    return new Uint8Array(owned[range.buffer], range.offset, range.length);
  });
  for (const [i, ranges] of coverage.entries()) {
    const merged = merge(ranges);
    if (merged.length !== 1 || merged[0].start !== 0 || merged[0].end !== owned[i].byteLength)
      throw new Error('decoder transfer includes unused backing bytes');
  }
  return messages;
}
