import { BitReader } from '../encoding/bitReader.js';

const MAX_SECTION_COUNT = 65_535;

/** Fingerprints follow group/tweak order and are packed MSB first. */
export function decodeFingerprints(bytes: Uint8Array, width: number, count: number): bigint[] {
  if (
    !Number.isInteger(width) ||
    width < 0 ||
    width > 255 ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > MAX_SECTION_COUNT
  ) {
    throw new Error('invalid fingerprint dimensions');
  }
  if (width === 0) {
    if (bytes.length !== 0) throw new Error('fingerprint length mismatch');
    return [];
  }
  if (bytes.length !== Math.ceil((width * count) / 8)) throw new Error('fingerprint length mismatch');
  if (width === 32) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: count }, (_, index) => BigInt(view.getUint32(index * 4)));
  }
  const reader = new BitReader(bytes);
  const result = Array.from({ length: count }, () => reader.bits(width));
  reader.finish();
  return result;
}

/** Fixed-width confirmed fingerprints use exact unsigned 32-bit numbers. */
export function decodeFingerprints32(bytes: Uint8Array, count: number): Uint32Array {
  if (!Number.isInteger(count) || count < 0 || count > MAX_SECTION_COUNT)
    throw new Error('invalid fingerprint dimensions');
  if (bytes.length !== count * 4) throw new Error('fingerprint length mismatch');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = new Uint32Array(count);
  for (let i = 0; i < count; i++) result[i] = view.getUint32(i * 4);
  return result;
}

export function fingerprint32(digest: Uint8Array): number {
  if (digest.length < 4) throw new Error('fingerprint digest too short');
  return ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
}
