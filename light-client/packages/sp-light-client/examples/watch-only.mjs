import { MAX_HEADER_HEIGHT, CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
// Node: node watch-only.mjs network keys.json headers.bin light.bin block.bin
// headers.bin contains consecutive 80-byte headers starting at genesis.
// keys.json: {"privateScanKey":"…", "spendPublicKey":"…", "labels":[3]}
import { open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeLightBlock } from 'sp-light-client/codec';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { scanVerifiedReceiveBlock } from 'sp-light-client/scanning';
import { HeaderChain } from 'bitcoin-headers';
import { NETWORKS } from '@bitcoindata/common';

/** Verifies one block's observations; it does not establish current unspentness. */
export async function scanWatchOnly({ chain, light, fetchRawBlock, keys, labels = [], signal }) {
  chain.assertBlockIdentities([light]);
  const scanner = await ReceiveScanner.create(keys, CLIENT_SCAN_POLICY, labels, signal);
  return scanVerifiedReceiveBlock({ chain, light, scanner, fetchRawBlock, signal });
}

export async function loadHeaderChain(network, headersFile) {
  if (!NETWORKS.includes(network)) throw new Error('unsupported network');
  const chain = new HeaderChain(network, CLIENT_HEADER_POLICY);
  const file = await open(headersFile, 'r');
  try {
    const size = (await file.stat()).size;
    if (!size || size % 80 || size / 80 > MAX_HEADER_HEIGHT + 1) throw new Error('invalid header file length');
    const raw = new Uint8Array(80);
    for (let position = 0; position < size; position += 80) {
      let offset = 0;
      while (offset < 80) {
        const { bytesRead } = await file.read(raw, offset, 80 - offset, position + offset);
        if (!bytesRead) throw new Error('truncated header file');
        offset += bytesRead;
      }
      chain.append(raw);
    }
  } finally {
    await file.close();
  }
  return chain;
}

async function main([network, keysFile, headersFile, lightFile, blockFile]) {
  if (!NETWORKS.includes(network) || !blockFile)
    throw new Error('Usage: node watch-only.mjs network keys.json headers.bin light.bin block.bin');
  const { privateScanKey, spendPublicKey, labels = [] } = JSON.parse(await readFile(keysFile, 'utf8'));
  const chain = await loadHeaderChain(network, headersFile);
  const scan = await scanWatchOnly({
    chain,
    light: decodeLightBlock(new Uint8Array(await readFile(lightFile))),
    fetchRawBlock: async () => new Uint8Array(await readFile(blockFile)),
    keys: { privateScanKey, spendPublicKey },
    labels,
  });
  // Avoid printing keys or spend derivations. Observations need wallet admission,
  // chain selection and contiguous spend verification before spendability.
  console.log(
    JSON.stringify(
      {
        height: scan.height,
        blockHash: scan.blockHash,
        outputs: scan.outputs.map(({ txid, vout, valueSat }) => ({ txid, vout, valueSat })),
      },
      null,
      2,
    ),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
