// Node: node inspect-light-block.mjs light.bin
// Inspect only: decoding is not proof of a valid chain or an owned payment.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeLightBlock } from 'sp-light-client/codec';

async function main([lightFile]) {
  if (!lightFile) throw new Error('Usage: node inspect-light-block.mjs light.bin');
  const light = decodeLightBlock(new Uint8Array(await readFile(lightFile)));
  console.log(
    JSON.stringify(
      {
        height: light.height,
        blockHash: light.block_hash,
        scanGroups: light.tweaks.outputCounts.length,
        p2trOutputs: light.p2tr_output_count,
        spentIds: light.spent_count,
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
