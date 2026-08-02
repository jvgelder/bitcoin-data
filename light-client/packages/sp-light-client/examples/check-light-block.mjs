import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
// Node: node check-light-block.mjs network keys.json headers.bin light.bin
// A positive probe requests a full block; it is not evidence of payment.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeLightBlock } from 'sp-light-client/codec';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { loadHeaderChain } from './watch-only.mjs';

async function main([network, keysFile, headersFile, lightFile]) {
  if (!lightFile) throw new Error('Usage: node check-light-block.mjs network keys.json headers.bin light.bin');
  const { privateScanKey, spendPublicKey, labels = [] } = JSON.parse(await readFile(keysFile, 'utf8'));
  const chain = await loadHeaderChain(network, headersFile);
  const light = decodeLightBlock(new Uint8Array(await readFile(lightFile)));
  chain.assertBlockIdentities([light]);
  const scanner = await ReceiveScanner.create({ privateScanKey, spendPublicKey }, CLIENT_SCAN_POLICY, labels);
  const plan = await scanner.probe(light);
  console.log(
    JSON.stringify(
      {
        height: light.height,
        blockHash: light.block_hash,
        candidateCount: plan.candidateCount,
        downloadFullBlock: plan.candidateCount > 0,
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
