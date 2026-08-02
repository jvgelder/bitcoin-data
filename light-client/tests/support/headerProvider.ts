import { bytesToHex } from '@bitcoindata/common';
import { parseHeader } from 'bitcoin-headers';

/** Esplora's newest-first metadata batches reconstructed from test-mined headers. */
export function headerProvider(raws: readonly Uint8Array[], onBatch?: (height: number) => void): typeof fetch {
  const hashes = raws.map((raw) => parseHeader(raw).hash);
  return (input) =>
    Promise.resolve().then(() => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      const batch = /^\/blocks\/(\d+)$/.exec(path);
      if (batch) {
        const end = Number(batch[1]);
        onBatch?.(end);
        if (end >= raws.length) throw new Error('test header outside range');
        const start = Math.max(0, end - 9);
        return Response.json(
          raws
            .slice(start, end + 1)
            .map((raw, i) => {
              const h = parseHeader(raw),
                view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
              return {
                height: start + i,
                id: h.hash,
                previousblockhash: h.previousHash,
                merkle_root: bytesToHex(raw.slice(36, 68).reverse()),
                version: h.version,
                timestamp: h.time,
                bits: h.bits,
                nonce: view.getUint32(76, true),
              };
            })
            .reverse(),
        );
      }
      const height = /^\/block-height\/(\d+)$/.exec(path);
      if (height) return new Response(hashes[Number(height[1])]);
      const hash = /^\/block\/([0-9a-f]{64})\/header$/.exec(path);
      if (hash && hashes.includes(hash[1])) return new Response(bytesToHex(raws[hashes.indexOf(hash[1])]));
      throw new Error('unexpected header provider request');
    });
}
