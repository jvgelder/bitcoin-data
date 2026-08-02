import type { LightBlockSource, MempoolTemplateSource, SpentnessSource } from './sources.js';
import { parseMempoolTemplate, type MempoolTemplateSnapshot } from '../codec/mempoolTemplates.js';
import { MEMPOOL_MATCH_BYTES } from '../resources/index.js';
import { requestHeaders, requestUrl, normalizeBaseUrl } from './request.js';
import { isHash32Hex, type ChainTip } from '@bitcoindata/common';
import { readStreamedRange, type StreamRangeTiming } from './streamRange.js';
import { withStreamDeadline } from './streamBody.js';
import { validateSpentnessBits } from '../codec/spentness.js';
import { parseHealth, parseManifest, parseTip } from './metadata.js';
import { parseBinaryRangeFrame } from '../codec/rangeFrame.js';
import { boundedFetch, readBoundedBody, readBoundedText, type FetchTransport } from './boundedBody.js';
import {
  ERROR_BYTES,
  LIGHT_BLOCK_BYTES,
  LIGHT_RANGE_BYTES,
  METADATA_BYTES,
  SPENTNESS_PAGE_BYTES,
} from '../resources/index.js';
import { directDecoder, type BlockDecoder } from './decoder.js';
import type {
  ApiAuthOptions,
  BinaryRangeResponse,
  HealthResponse,
  DecodedLightBlockRange,
  LightClientQuery,
  ManifestResponse,
  RangeHeaders,
  RangeRequest,
  SpentnessPage,
} from '../types.js';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
export interface RangeTiming extends StreamRangeTiming {
  headersMs: number;
  totalMs: number;
}

export interface LightBlockClientOptions {
  fetch: FetchTransport;
  auth?: ApiAuthOptions;
  decoder?: BlockDecoder;
}

export class LightBlockClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'LightBlockClientError';
  }
}

export class LightBlockClient implements LightBlockSource, MempoolTemplateSource, SpentnessSource {
  readonly baseUrl: string;
  private readonly auth?: ApiAuthOptions;
  private readonly transport: FetchTransport;
  private readonly decoder: BlockDecoder;

  constructor(baseUrl: string, options: LightBlockClientOptions) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- public API: also guards untyped JavaScript callers
    if (typeof options?.fetch !== 'function') throw new Error('a fetch transport is required');
    this.transport = options.fetch;
    this.decoder = options.decoder ?? directDecoder;
    this.auth = options.auth ? { ...options.auth } : undefined;
  }

  async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return parseHealth(await this.getJson<unknown>('/health', undefined, signal));
  }

  async getManifest(signal?: AbortSignal): Promise<ManifestResponse> {
    return parseManifest(await this.getJson<unknown>('/manifest', undefined, signal));
  }

  async getTip(signal?: AbortSignal): Promise<ChainTip> {
    return parseTip(await this.getJson<unknown>('/tip', undefined, signal));
  }

  async getBlock(height: number, query: LightClientQuery, signal?: AbortSignal): Promise<DecodedLightBlock> {
    return withStreamDeadline(async (activeSignal) => {
      const response = await boundedFetch(this.transport, this.url(`/blocks/${height}/light`, queryToSearch(query)), {
        method: 'GET',
        headers: this.headers('application/octet-stream'),
        signal: activeSignal,
      });
      if (!response.ok) throw await toApiError(response, activeSignal);
      const [block] = await this.decoder.decode(
        [await readBoundedBody(response, LIGHT_BLOCK_BYTES, activeSignal)],
        activeSignal,
      );
      if (block.height !== height) throw new Error('block response height mismatch');
      return block;
    }, signal);
  }

  async getBlockRange(
    request: RangeRequest,
    signal?: AbortSignal,
    onTiming?: (timing: RangeTiming) => void,
  ): Promise<DecodedLightBlockRange> {
    validateRangeRequest(request);
    return withStreamDeadline(async (activeSignal) => {
      const started = performance.now();
      const response = await boundedFetch(this.transport, this.url('/blocks/light', queryToSearch(request)), {
        method: 'GET',
        headers: this.headers('application/octet-stream'),
        signal: activeSignal,
      });
      const headersMs = performance.now() - started;
      if (!response.ok) throw await toApiError(response, activeSignal);
      let headers: RangeHeaders;
      try {
        headers = readRangeHeaders(response.headers);
      } catch (error) {
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      let timing: StreamRangeTiming | undefined;
      const blocks = await readStreamedRange(
        response,
        request,
        headers,
        activeSignal,
        (count, active) => this.decoder.createRangeSession(count, active),
        (value) => {
          timing = value;
        },
      );
      if (blocks.length === 0) throw new Error('range response count mismatch');
      const end = blocks[blocks.length - 1].height;
      for (let i = 0; i < blocks.length; i += 1) {
        if (blocks[i].height !== request.start + i) throw new Error('range response height mismatch');
        if (i > 0 && blocks[i].previous_block_hash !== blocks[i - 1].block_hash)
          throw new Error('range response hash continuity mismatch');
      }
      if (headers.start !== request.start || headers.end !== end) {
        throw new Error('range response header mismatch');
      }
      // Complete means the page reached the reported tip, whose hash must match;
      // otherwise the server names the next start.
      if (headers.tipHeight < end) throw new Error('range response tip mismatch');
      const complete = end === headers.tipHeight;
      if (complete ? headers.nextStart != null : headers.nextStart !== end + 1) {
        throw new Error('range response pagination mismatch');
      }
      if (complete && blocks[blocks.length - 1].block_hash !== headers.tipHash) {
        throw new Error('range response tip mismatch');
      }
      if (timing) onTiming?.({ ...timing, headersMs, totalMs: performance.now() - started });
      return {
        start: request.start,
        end,
        count: blocks.length,
        complete,
        next_start: complete ? null : end + 1,
        tip_height: headers.tipHeight,
        tip_hash: headers.tipHash,
        blocks,
      };
    }, signal);
  }

  async getBlockRangeBinary(request: RangeRequest, signal?: AbortSignal): Promise<BinaryRangeResponse> {
    validateRangeRequest(request);
    const response = await boundedFetch(this.transport, this.url('/blocks/light', queryToSearch(request)), {
      method: 'GET',
      headers: this.headers('application/octet-stream'),
      signal,
    });
    if (!response.ok) {
      throw await toApiError(response, signal);
    }
    const body = await readBoundedBody(response, LIGHT_RANGE_BYTES, signal);
    return {
      frame: parseBinaryRangeFrame(body),
      headers: readRangeHeaders(response.headers),
    };
  }

  /** A page of server-reported spent bits, independent of LightBlock filtering. */
  async getSpentnessPage(start: number, signal?: AbortSignal): Promise<SpentnessPage> {
    if (!Number.isSafeInteger(start) || start < 0 || start > 0xffffffff) throw new Error('invalid spentness start tID');
    return withStreamDeadline(async (activeSignal) => {
      const response = await boundedFetch(
        this.transport,
        this.url('/outputs/spentness', new URLSearchParams({ start: String(start) })),
        {
          method: 'GET',
          headers: this.headers('application/octet-stream'),
          signal: activeSignal,
        },
      );
      if (!response.ok) throw await toApiError(response, activeSignal);
      let bitCount: number, bitsRemaining: number, tipHeight: number, tipHash: string;
      try {
        bitCount = readRequiredNumberHeader(response.headers, 'x-bitcoindata-bit-count');
        bitsRemaining = readRequiredNumberHeader(response.headers, 'x-bitcoindata-bits-remaining');
        tipHeight = readRequiredNumberHeader(response.headers, 'x-bitcoindata-tip-height');
        tipHash = readHashHeader(response.headers, 'x-bitcoindata-tip-hash');
        if (
          response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream' ||
          bitCount > SPENTNESS_PAGE_BYTES * 8 ||
          start + bitCount + bitsRemaining > 0xffffffff ||
          (bitsRemaining > 0 && (bitCount === 0 || bitCount % 8 !== 0))
        )
          throw new Error('invalid spentness pagination');
      } catch (error) {
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) !== Math.ceil(bitCount / 8))) {
        void response.body?.cancel().catch(() => {});
        throw new Error('invalid spentness content length');
      }
      const bits =
        bitCount === 0 && response.body === null
          ? new Uint8Array()
          : await readBoundedBody(response, Math.max(1, Math.ceil(bitCount / 8)), activeSignal);
      validateSpentnessBits(bits, bitCount);
      return { start, bitCount, bitsRemaining, tipHeight, tipHash, bits };
    }, signal);
  }

  /** Iterate pages from a single served tip; callers must discard partial results on failure. */
  async *spentnessPages(start: number, signal?: AbortSignal): AsyncGenerator<SpentnessPage> {
    let previous: Pick<SpentnessPage, 'tipHeight' | 'tipHash' | 'bitsRemaining'> | undefined;
    for (;;) {
      const page = await this.getSpentnessPage(start, signal);
      if (
        previous &&
        (page.tipHeight !== previous.tipHeight ||
          page.tipHash !== previous.tipHash ||
          page.bitCount + page.bitsRemaining !== previous.bitsRemaining)
      )
        throw new Error('spentness snapshot changed; retry');
      previous = { tipHeight: page.tipHeight, tipHash: page.tipHash, bitsRemaining: page.bitsRemaining };
      start += page.bitCount;
      yield page;
      if (previous.bitsRemaining === 0) return;
    }
  }

  private async getJson<T>(path: string, search?: URLSearchParams, signal?: AbortSignal): Promise<T> {
    const response = await boundedFetch(this.transport, this.url(path, search), {
      method: 'GET',
      headers: this.headers('application/json'),
      signal,
    });
    if (!response.ok) {
      throw await toApiError(response, signal);
    }
    return JSON.parse(await readBoundedText(response, METADATA_BYTES, signal)) as T;
  }

  /** Fetch the current synthetic template; it is not spendability evidence. */
  async getMempoolTemplate(signal?: AbortSignal): Promise<MempoolTemplateSnapshot> {
    const response = await boundedFetch(this.transport, this.url('/mempool/template'), {
      method: 'GET',
      headers: this.headers('application/octet-stream'),
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new LightBlockClientError('Mempool template unavailable', response.status);
    }
    const age = response.headers.get('x-bitcoindata-mempool-age');
    const maxAge = response.headers.get('x-bitcoindata-mempool-max-age');
    if (
      !age ||
      !maxAge ||
      !/^\d+$/.test(age) ||
      !/^\d+$/.test(maxAge) ||
      response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream'
    ) {
      void response.body?.cancel().catch(() => {});
      throw new Error('invalid mempool response headers');
    }
    const now = Date.now() / 1000;
    const body = await readBoundedBody(response, MEMPOOL_MATCH_BYTES, signal);
    return parseMempoolTemplate(body, Number(age), Number(maxAge), now);
  }

  private headers(accept: string): Record<string, string> {
    return requestHeaders(accept, this.auth);
  }

  private url(path: string, search?: URLSearchParams): string {
    return requestUrl(this.baseUrl, path, this.auth, search);
  }
}

function queryToSearch(query: object | undefined): URLSearchParams | undefined {
  if (!query) return undefined;

  const q = query as Record<string, unknown>;
  const search = new URLSearchParams();
  setNumber(search, 'start', q.start);
  if (q.fullOutputKeys !== undefined) search.set('full_output_keys', q.fullOutputKeys ? 'true' : 'false');
  if (typeof q.includeSpentIds === 'boolean') search.set('include_spent_ids', String(q.includeSpentIds));
  setNumber(search, 'cutthrough_start', q.cutthroughStart);
  return search;
}

function setNumber(search: URLSearchParams, key: string, value: unknown): void {
  if (typeof value === 'number' && Number.isFinite(value)) {
    search.set(key, String(Math.trunc(value)));
  }
}

function readRangeHeaders(headers: Headers): RangeHeaders {
  return {
    start: readRequiredNumberHeader(headers, 'x-bitcoindata-range-start'),
    end: readRequiredNumberHeader(headers, 'x-bitcoindata-range-end'),
    nextStart: readNumberHeader(headers, 'x-bitcoindata-next-start'),
    tipHeight: readRequiredNumberHeader(headers, 'x-bitcoindata-tip-height'),
    tipHash: readHashHeader(headers, 'x-bitcoindata-tip-hash'),
  };
}

function readHashHeader(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value == null || !isHash32Hex(value)) throw new Error(`invalid tip header: ${name}`);
  return value;
}

function readRequiredNumberHeader(headers: Headers, name: string): number {
  const value = readNumberHeader(headers, name);
  if (value == null) throw new Error(`missing range header: ${name}`);
  return value;
}

function readNumberHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  if (value == null) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new Error(`invalid range header: ${name}`);
  return parsed;
}

async function toApiError(response: Response, signal?: AbortSignal): Promise<LightBlockClientError> {
  const text = await readBoundedText(response, ERROR_BYTES, signal);
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Keep raw text when the server did not return JSON.
  }

  const message =
    typeof body === 'object' && body !== null && 'error' in body
      ? String(body.error)
      : `${response.status} ${response.statusText}`;

  return new LightBlockClientError(message, response.status, body);
}

function validateRangeRequest(request: RangeRequest): void {
  if (!Number.isSafeInteger(request.start) || request.start < 0) throw new Error('invalid range request');
}
