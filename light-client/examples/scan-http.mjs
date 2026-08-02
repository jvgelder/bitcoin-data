import { CLIENT_HEADER_POLICY, CLIENT_SCAN_POLICY } from 'sp-light-client/resources';
// A minimal independent watch-only host. No UI, storage or private spend key.
import { readFile } from 'node:fs/promises';
import { LightBlockClient, verifyLightProvider, verifyBlockProvider, scanBlock } from 'sp-light-client/client';
import { EsploraClient } from '../src/providers/esploraClient.ts';
import { HeaderChain } from 'bitcoin-headers';
import { syncHeaders } from 'sp-light-client/headers';
import { NETWORKS } from '@bitcoindata/common';
import { ReceiveScanner } from 'sp-light-client-core/scanning';

async function main([network, lightUrl, blockUrl, keysFile, heightText]) {
  const height = Number(heightText);
  if (
    !NETWORKS.includes(network) ||
    !lightUrl ||
    !blockUrl ||
    !keysFile ||
    !Number.isSafeInteger(height) ||
    height < 0
  ) {
    throw new Error(
      'Usage: node --import ./bench/register.mjs examples/scan-http.mjs network light-url esplora-url keys.json height',
    );
  }
  if (new URL(lightUrl).origin === new URL(blockUrl).origin) {
    throw new Error('Configure an independent block provider');
  }
  const { privateScanKey, spendPublicKey, labels = [] } = JSON.parse(await readFile(keysFile, 'utf8'));
  const signal = new AbortController().signal;
  const transport = (input, init) => fetch(input, init);
  const light = new LightBlockClient(lightUrl, { fetch: transport });
  const blocks = new EsploraClient({ name: 'independent Bitcoin source', url: blockUrl }, transport);
  const context = await verifyLightProvider(light, network, undefined, signal);
  if (height < context.archive.startHeight || height > context.tip.height)
    throw new Error('height outside committed archive');
  const origin = { height: context.archive.startHeight, block_hash: context.archive.startBlockHash };
  await verifyBlockProvider(blocks, origin, network, signal);
  // Cold bootstrap may be expensive. Production hosts persist verified headers and select branches by work.
  const chain = new HeaderChain(network, CLIENT_HEADER_POLICY);
  await syncHeaders(chain, context.tip, [blocks], signal);
  chain.assertTip(origin);
  const scanner = await ReceiveScanner.create({ privateScanKey, spendPublicKey }, CLIENT_SCAN_POLICY, labels, signal);
  const result = await scanBlock({
    lightSource: light,
    blockSource: blocks,
    chain,
    scanner,
    height,
    query: { fullOutputKeys: true, includeSpentIds: false },
    signal,
  });
  console.log(
    JSON.stringify(
      {
        height: result.height,
        blockHash: result.blockHash,
        outputs: result.outputs.map(({ txid, vout, valueSat }) => ({ txid, vout, valueSat })),
      },
      null,
      2,
    ),
  );
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
