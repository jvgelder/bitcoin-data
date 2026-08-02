import { assertNotAborted, errorMessage } from '@bitcoindata/common';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { verifyHeaderProof } from 'bitcoin-headers';
import { EsploraClient, InvalidHeaderResponseError, type BlockProviderConfig } from '../providers/esploraClient';
import { independentBlockSources } from '../providers/blockRetrievalPolicy';
import { hostFetch } from '../providers/transport';
import { DEFAULT_HEADER_CHECK_INTERVAL, validHeaderCheckInterval } from '../settings/headerSettings';
import type { LightClientState } from '../wallet/types';

/** At each interval of committed scan coverage, sample the newly received part
 * of the page, without retaining past payloads or issuing extra light requests. */
export function sampleHeaders<T>(
  blocks: readonly T[],
  scanned: number,
  interval: number,
  draw: (bound: number) => number = randomIndex,
): T[] {
  if (!validHeaderCheckInterval(interval)) throw new Error('invalid header check interval');
  const selected: T[] = [];
  let start = 0;
  for (let end = interval - (scanned % interval); end <= blocks.length; end += interval) {
    selected.push(blocks[start + draw(end - start)]);
    start = end;
  }
  return selected;
}

function randomIndex(bound: number): number {
  const ceiling = Math.floor(0x1_0000_0000 / bound) * bound;
  for (let tries = 0; tries < 64; tries++) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0];
    if (value < ceiling) return value % bound;
  }
  throw new Error('header sample entropy unavailable');
}

export async function verifySampledHeaders(
  state: LightClientState,
  blocks: readonly DecodedLightBlock[],
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[] | undefined,
  warnings: string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  assertNotAborted(signal);
  const samples = sampleHeaders(
    blocks,
    state.local.totalBlocks,
    state.appSettings.headerCheckInterval ?? DEFAULT_HEADER_CHECK_INTERVAL,
  );
  let disagreement: string | undefined;
  for (const light of samples) {
    let invalid = false;
    let verified = false;
    let matchingHash = false;
    let conflictingHash = false;
    for (const provider of independentBlockSources(providers, excludedOrigins)) {
      assertNotAborted(signal);
      const api = new EsploraClient(provider, hostFetch);
      let raw: Uint8Array;
      try {
        if ((await api.getBlockHashByHeight(light.height, signal)) !== light.block_hash) {
          conflictingHash = true;
          warn(warnings, `${provider.name} differs from the selected light server at height ${light.height}`);
          continue;
        }
        matchingHash = true;
        raw = await api.getRawHeaderByHash(light.block_hash, signal);
      } catch (error) {
        assertNotAborted(signal);
        const malformed = error instanceof InvalidHeaderResponseError;
        if (malformed) invalid = true;
        warn(
          warnings,
          `${provider.name}: ${malformed ? 'invalid header sample' : 'header sample unavailable'} at ${light.height} (${errorMessage(error)})`,
        );
        continue;
      }
      try {
        const header = verifyHeaderProof(state.network, raw, light.block_hash);
        if (header.previousHash !== light.previous_block_hash) throw new Error('sampled header parent mismatch');
        verified = true;
        break;
      } catch (error) {
        invalid = true;
        warn(warnings, `${provider.name}: invalid header sample at ${light.height} (${errorMessage(error)})`);
      }
    }
    if (!verified && invalid) throw new Error(`No valid proof for sampled header at height ${light.height}`);
    if (conflictingHash && !matchingHash) {
      disagreement = `No responding independent provider agreed with the light server at sampled height ${light.height}.`;
      warn(warnings, disagreement);
    }
  }
  return disagreement;
}

function warn(warnings: string[], message: string): void {
  if (!warnings.includes(message)) warnings.push(message);
  if (warnings.length > 32) warnings.shift();
}
