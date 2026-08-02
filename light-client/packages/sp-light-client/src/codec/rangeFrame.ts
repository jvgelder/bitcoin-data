import type { BinaryRangeFrame } from '../types.js';
import { LIGHT_BLOCK_BYTES, LIGHT_RANGE_BYTES, RANGE_MESSAGES } from '../resources/index.js';

const RANGE_MAGIC = 'BDSR';
const RANGE_HEADER_BYTES = 8;

function magicString(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes.slice(0, 4));
}

export function parseBinaryRangeFrame(bytes: Uint8Array): BinaryRangeFrame {
  if (bytes.length > LIGHT_RANGE_BYTES) throw new Error('range byte limit exceeded');
  if (bytes.byteLength < RANGE_HEADER_BYTES) {
    throw new Error(`range frame too short: ${bytes.byteLength} bytes`);
  }
  if (magicString(bytes) !== RANGE_MAGIC) {
    throw new Error('bad range magic');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  if (count > RANGE_MESSAGES) throw new Error('range count exceeds limit');
  const messages: Uint8Array[] = [];
  let pos = RANGE_HEADER_BYTES;

  for (let i = 0; i < count; i += 1) {
    if (pos + 4 > bytes.byteLength) {
      throw new Error('truncated range item length');
    }
    const len = view.getUint32(pos, true);
    if (len === 0) throw new Error('empty range message');
    if (len > LIGHT_BLOCK_BYTES) throw new Error('range message byte limit exceeded');
    pos += 4;
    if (pos + len > bytes.byteLength) {
      throw new Error('truncated range item body');
    }
    messages.push(bytes.subarray(pos, pos + len));
    pos += len;
  }

  if (pos !== bytes.byteLength) {
    throw new Error('trailing bytes after range frame');
  }

  return { messages };
}
