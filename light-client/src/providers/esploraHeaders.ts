import { MAX_HEADER_HEIGHT } from 'sp-light-client/resources';
import { hexToBytes, isHash32Hex } from '@bitcoindata/common';
import { parseHeader } from 'bitcoin-headers';
import { type HeaderRecord } from 'sp-light-client/headers';

/** Reconstruct the exact wire header from strict Esplora fields; ignore advertised work/difficulty. */
export function parseEsploraHeaders(value: unknown, end: number): HeaderRecord[] {
  if (
    !Number.isInteger(end) ||
    end < 0 ||
    end > MAX_HEADER_HEIGHT ||
    !Array.isArray(value) ||
    value.length !== Math.min(10, end + 1)
  )
    throw new Error('invalid header batch count');
  return (value as unknown[])
    .map((row, i) => {
      if (!row || typeof row !== 'object') throw new Error('invalid header batch identity');
      const r = row as Record<string, unknown>;
      const { height, id, merkle_root: merkleRoot, previousblockhash: previous } = r;
      if (
        height !== end - i ||
        !isHash32Hex(id) ||
        !isHash32Hex(merkleRoot) ||
        (height !== 0 && !isHash32Hex(previous)) ||
        (height === 0 && previous != null && previous !== '00'.repeat(32))
      )
        throw new Error('invalid header batch identity');
      const field = (name: 'version' | 'timestamp' | 'bits' | 'nonce'): number => {
        const v = r[name];
        if (
          typeof v !== 'number' ||
          !Number.isInteger(v) ||
          v < (name === 'version' ? -0x8000_0000 : 0) ||
          v > (name === 'version' ? 0x7fff_ffff : 0xffff_ffff)
        )
          throw new Error('invalid header field');
        return v;
      };
      const version = field('version'),
        timestamp = field('timestamp'),
        bits = field('bits'),
        nonce = field('nonce');
      const raw = new Uint8Array(80),
        view = new DataView(raw.buffer);
      view.setInt32(0, version, true);
      raw.set(hexToBytes(typeof previous === 'string' ? previous : '00'.repeat(32)).reverse(), 4);
      raw.set(hexToBytes(merkleRoot).reverse(), 36);
      view.setUint32(68, timestamp, true);
      view.setUint32(72, bits, true);
      view.setUint32(76, nonce, true);
      if (parseHeader(raw).hash !== id) throw new Error('header batch hash mismatch');
      return { height: end - i, hash: id, raw };
    })
    .reverse();
}
