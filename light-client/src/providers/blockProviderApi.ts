import {
  verifyBlockProvider,
  verifyProviderNetwork,
  requestHeaders,
  requestUrl,
  ensureOk,
  boundedFetch,
  readBoundedText,
} from 'sp-light-client/client';
import { EsploraClient, type BlockProviderConfig } from './esploraClient';
import { isHash32Hex, errorMessage, isAbortError, type ChainNetwork, type ChainTip } from '@bitcoindata/common';
import { PROVIDER_JSON_BYTES } from 'sp-light-client/resources';
import { hostFetch } from './transport';
import { GENESIS_HASHES, verifyHeaderProof } from 'bitcoin-headers';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import { blockRequestGate, independentBlockSources, type BlockRetrievalPolicy } from './blockRetrievalPolicy';
import { verifyFullBlock, parsePreviousTransaction, type VerifiedBlock } from 'sp-light-client-core/scanning';

interface FallbackOptions<T> {
  signal?: AbortSignal;
  policy?: BlockRetrievalPolicy;
  label: string;
  account?: (result: T) => void;
  verify?: (result: T) => void;
}

/** Independent reads retain their attempt gate and source screening; ordinary
 * service operations retain their configured order. Budget failures are fatal. */
async function withProviderFallback<T>(
  providers: BlockProviderConfig[],
  options: FallbackOptions<T>,
  fetch: (api: EsploraClient, provider: BlockProviderConfig) => Promise<T>,
): Promise<T> {
  const { signal, policy, label, account, verify } = options;
  if (policy && signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const sources = policy ? independentBlockSources(providers, policy.excludedOrigins) : providers;
  const errors: string[] = [];
  for (const provider of sources) {
    const release = policy ? await (policy.gate ?? blockRequestGate).enter(signal) : undefined;
    const record = (error: unknown) => {
      errors.push(policy ? `${provider.name}: ${errorMessage(error)}` : errorMessage(error));
    };
    try {
      let result: T;
      try {
        result = await fetch(new EsploraClient(provider, hostFetch), provider);
      } catch (error) {
        if ((policy && signal?.aborted) || isAbortError(error)) throw error;
        record(error);
        continue;
      }
      // Charge completed bodies before verification. Do not retry a page-budget error.
      account?.(result);
      try {
        verify?.(result);
        return result;
      } catch (error) {
        record(error);
      }
    } finally {
      release?.();
    }
  }
  throw new Error(`${label}: ${errors.join('; ')}`);
}

// A policy belongs to one sync/audit operation, never to the wallet or a global URL cache.
// A successful network check is reused only for the same endpoint, auth and expected chain.
const networkChecks = new WeakMap<BlockRetrievalPolicy, Set<string>>();
async function verifyNetworkOnce(
  api: EsploraClient,
  provider: BlockProviderConfig,
  policy: BlockRetrievalPolicy,
  network: ChainNetwork,
  signal?: AbortSignal,
): Promise<void> {
  let checked = networkChecks.get(policy);
  if (!checked) {
    checked = new Set<string>();
    networkChecks.set(policy, checked);
  }
  const key = JSON.stringify([api.baseUrl, provider.apiKey, provider.apiKeyPlacement, provider.apiKeyName, network]);
  if (checked.has(key)) return;
  await verifyProviderNetwork(api, network, signal);
  if (checked.size >= 16) checked.clear();
  checked.add(key);
}

/** Request the exact committed hash; reject bad bodies before trying the next provider. */
export async function fetchVerifiedRawBlockWithFallback(
  providers: BlockProviderConfig[],
  light: DecodedLightBlock,
  expectedNetwork: ChainNetwork,
  signal?: AbortSignal,
  policy: BlockRetrievalPolicy = {},
): Promise<VerifiedBlock> {
  return withProviderFallback(
    providers,
    { signal, policy, label: 'All block providers failed verification' },
    async (api, provider) => {
      // Verify the exact selected hash, body commitments and self-contained PoW.
      await verifyNetworkOnce(api, provider, policy, expectedNetwork, signal);
      const rawBlock = await api.getRawBlockByHash(light.block_hash, signal);
      const verified = verifyFullBlock(light, rawBlock);
      verifyHeaderProof(expectedNetwork, verified.raw.subarray(0, 80), light.block_hash);
      return verified;
    },
  );
}

/** Input txids commit previous output scripts; no provider JSON prevout claims. */
export async function fetchVerifiedPreviousTransactionWithFallback(
  providers: BlockProviderConfig[],
  txid: string,
  signal?: AbortSignal,
  policy: BlockRetrievalPolicy = {},
  accountAttempt?: (bytes: number) => void,
): Promise<Uint8Array> {
  if (!isHash32Hex(txid)) throw new Error('invalid previous transaction ID');
  return withProviderFallback<Uint8Array>(
    providers,
    {
      signal,
      policy,
      label: 'All previous transaction providers failed verification',
      account: (raw) => accountAttempt?.(raw.length),
      verify: (raw) => {
        parsePreviousTransaction(raw, txid);
      },
    },
    (api) => api.getRawTransaction(txid, signal),
  );
}

export async function broadcastTransactionWithFallback(
  providers: BlockProviderConfig[],
  rawTxHex: string,
  chain: { network: ChainNetwork; anchor: ChainTip },
  signal?: AbortSignal,
): Promise<{ providerName: string; txid: string }> {
  return withProviderFallback(providers, { signal, label: 'All block providers failed to broadcast' }, async (api) => {
    await verifyBlockProvider(api, chain.anchor, chain.network, signal);
    const txid = await api.broadcastTransaction(rawTxHex, signal);
    return { providerName: api.name, txid };
  });
}

export interface EsploraTransaction {
  txid: string;
  fee?: number;
  status?: { confirmed?: boolean; block_height?: number; block_time?: number };
  vin?: { txid?: string; vout?: number; prevout?: { value?: number } }[];
  vout?: { value?: number; scriptpubkey?: string; scriptpubkey_address?: string; scriptpubkey_type?: string }[];
}

/** Demo display only: provider JSON is not verified wallet evidence. */
async function fetchDemoBlockTransactions(
  baseUrl: string,
  provider: BlockProviderConfig,
  hash: string,
  signal?: AbortSignal,
): Promise<EsploraTransaction[]> {
  const response = await boundedFetch(hostFetch, requestUrl(baseUrl, `/block/${hash}/txs/0`, provider), {
    method: 'GET',
    headers: requestHeaders('application/json', provider),
    signal,
  });
  ensureOk(response, `${provider.name}: ${response.status} ${response.statusText}`);
  return JSON.parse(await readBoundedText(response, PROVIDER_JSON_BYTES, signal)) as EsploraTransaction[];
}

export async function fetchDemoTransactionsWithFallback(
  providers: BlockProviderConfig[],
  signal?: AbortSignal,
): Promise<{ providerName: string; transactions: EsploraTransaction[] }> {
  return withProviderFallback(
    providers,
    { signal, label: 'All block providers failed demo transaction fetch' },
    async (api, provider) => {
      const tipHeight = await api.getTipHeight(signal);
      const hash = await api.getBlockHashByHeight(Math.max(0, tipHeight - 6), signal);
      const transactions = await fetchDemoBlockTransactions(api.baseUrl, provider, hash, signal);
      return { providerName: api.name, transactions };
    },
  );
}

export async function fetchFeeEstimatesWithFallback(
  providers: BlockProviderConfig[],
  chain: { network: ChainNetwork; anchor?: ChainTip },
  signal?: AbortSignal,
): Promise<{ providerName: string; fees: Record<string, number> }> {
  return withProviderFallback(
    providers,
    { signal, label: 'All block providers failed fee-estimate fetch' },
    async (api) => {
      await verifyBlockProvider(
        api,
        chain.anchor ?? { height: 0, block_hash: GENESIS_HASHES[chain.network] },
        chain.network,
        signal,
      );
      const fees = await api.getFeeEstimates(signal);
      return { providerName: api.name, fees };
    },
  );
}
