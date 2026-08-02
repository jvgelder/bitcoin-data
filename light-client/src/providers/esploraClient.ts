import { Transaction } from 'bitcoinjs-lib';
import { hexToBytes, isHash32Hex } from '@bitcoindata/common';
import { MAX_HEADER_HEIGHT, ERROR_BYTES, METADATA_BYTES, RAW_BLOCK_BYTES } from 'sp-light-client/resources';
import { parseHeader } from 'bitcoin-headers';
import { type HeaderRecord } from 'sp-light-client/headers';
import {
  requestHeaders,
  requestUrl,
  ensureOk,
  normalizeBaseUrl,
  boundedFetch,
  readBoundedBody,
  readBoundedText,
  type ApiAuthOptions,
  type FetchTransport,
  type BlockSource,
} from 'sp-light-client/client';
import { parseEsploraHeaders } from './esploraHeaders';

export interface BlockProviderConfig extends ApiAuthOptions {
  name: string;
  url: string;
}

export interface RawBlockResult {
  providerName: string;
  blockHash: string;
  rawBlock: Uint8Array;
}

export class InvalidHeaderResponseError extends Error {}

export class EsploraClient implements BlockSource {
  readonly name: string;
  readonly baseUrl: string;
  private readonly auth?: ApiAuthOptions;

  constructor(
    config: BlockProviderConfig,
    private readonly transport: FetchTransport,
  ) {
    if (typeof transport !== 'function') throw new Error('a fetch transport is required');
    this.name = config.name;
    this.baseUrl = normalizeBaseUrl(config.url);
    this.auth = { apiKey: config.apiKey, apiKeyPlacement: config.apiKeyPlacement, apiKeyName: config.apiKeyName };
  }

  async getTipHeight(signal?: AbortSignal): Promise<number> {
    const response = await boundedFetch(this.transport, this.url('/blocks/tip/height'), {
      method: 'GET',
      headers: this.headers('text/plain'),
      signal,
    });
    ensureOk(response, `${this.name}: ${response.status} ${response.statusText}`);
    const height = Number((await readBoundedText(response, METADATA_BYTES, signal)).trim());
    if (!Number.isSafeInteger(height) || height < 0) throw new Error(`${this.name}: invalid tip height response`);
    return height;
  }

  async getHeadersEndingAt(height: number, signal?: AbortSignal): Promise<HeaderRecord[]> {
    if (!Number.isInteger(height) || height < 0 || height > MAX_HEADER_HEIGHT)
      throw new Error('invalid header batch height');
    const response = await boundedFetch(this.transport, this.url(`/blocks/${height}`), {
      method: 'GET',
      headers: this.headers('application/json'),
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    ensureOk(response, `${this.name}: header batch unavailable (${response.status})`);
    return parseEsploraHeaders(JSON.parse(await readBoundedText(response, METADATA_BYTES, signal)), height);
  }

  async getRawHeaderByHash(hash: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!isHash32Hex(hash)) throw new Error('invalid header hash');
    const response = await boundedFetch(this.transport, this.url(`/block/${hash}/header`), {
      method: 'GET',
      headers: this.headers('text/plain'),
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    ensureOk(response, `${this.name}: raw header unavailable (${response.status})`);
    const hex = (await readBoundedText(response, METADATA_BYTES, signal)).trim();
    if (!/^[0-9a-f]{160}$/.test(hex)) throw new InvalidHeaderResponseError('invalid raw header encoding');
    const raw = hexToBytes(hex);
    if (parseHeader(raw).hash !== hash) throw new InvalidHeaderResponseError('raw header hash mismatch');
    return raw;
  }

  async getRawTransaction(txid: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!isHash32Hex(txid)) throw new Error('invalid transaction ID');
    const response = await boundedFetch(this.transport, this.url(`/tx/${txid}/raw`), {
      method: 'GET',
      headers: this.headers('application/octet-stream'),
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    ensureOk(response, `${this.name}: transaction unavailable (${response.status})`);
    return readBoundedBody(response, RAW_BLOCK_BYTES, signal);
  }

  async getBlockHashByHeight(height: number, signal?: AbortSignal): Promise<string> {
    if (!Number.isSafeInteger(height) || height < 0) throw new Error('invalid block height');
    const response = await boundedFetch(this.transport, this.url(`/block-height/${height}`), {
      method: 'GET',
      headers: this.headers('text/plain'),
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    ensureOk(response, `${this.name}: ${response.status} ${response.statusText}`);
    const hash = (await readBoundedText(response, METADATA_BYTES, signal)).trim();
    if (!isHash32Hex(hash)) throw new Error(`${this.name}: invalid block hash response`);
    return hash;
  }

  async getRawBlockByHash(hash: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!isHash32Hex(hash)) throw new Error('invalid block hash');
    const response = await boundedFetch(this.transport, this.url(`/block/${hash}/raw`), {
      method: 'GET',
      headers: this.headers('application/octet-stream'),
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    ensureOk(response, `${this.name}: ${response.status} ${response.statusText}`);
    return readBoundedBody(response, RAW_BLOCK_BYTES, signal);
  }

  async getRawBlockByHeight(height: number, signal?: AbortSignal): Promise<RawBlockResult> {
    const blockHash = await this.getBlockHashByHeight(height, signal);
    const rawBlock = await this.getRawBlockByHash(blockHash, signal);
    return { providerName: this.name, blockHash, rawBlock };
  }

  async broadcastTransaction(rawTxHex: string, signal?: AbortSignal): Promise<string> {
    if (!/^(?:[0-9a-f]{2}){10,4000000}$/.test(rawTxHex)) throw new Error('Invalid broadcast transaction bytes');
    const transaction = Transaction.fromHex(rawTxHex);
    if (transaction.toHex() !== rawTxHex) throw new Error('Noncanonical broadcast transaction');
    const expectedTxid = transaction.getId();
    const response = await boundedFetch(this.transport, this.url('/tx'), {
      method: 'POST',
      headers: { ...this.headers('text/plain'), 'Content-Type': 'text/plain' },
      body: rawTxHex,
      signal,
    });
    if (!response.ok)
      throw new Error(
        `${this.name}: ${response.status} ${response.statusText} ${await readBoundedText(response, ERROR_BYTES, signal)}`,
      );
    const txid = (await readBoundedText(response, METADATA_BYTES, signal)).trim().replace(/^"|"$/g, '');
    if (txid !== expectedTxid) throw new Error('Broadcast response transaction identity mismatch');
    return txid;
  }

  async getFeeEstimates(signal?: AbortSignal): Promise<Record<string, number>> {
    const response = await boundedFetch(this.transport, this.url('/fee-estimates'), {
      method: 'GET',
      headers: this.headers('application/json'),
      signal,
    });
    ensureOk(response, `${this.name}: ${response.status} ${response.statusText}`);
    return JSON.parse(await readBoundedText(response, METADATA_BYTES, signal)) as Record<string, number>;
  }

  private headers(accept: string): Record<string, string> {
    return requestHeaders(accept, this.auth);
  }

  private url(path: string): string {
    return requestUrl(this.baseUrl, path, this.auth);
  }
}
