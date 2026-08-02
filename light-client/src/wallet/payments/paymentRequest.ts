import { errorMessage } from '@bitcoindata/common';
import { hostFetch } from '../../providers/transport';
import { bitcoinNetwork } from 'sp-light-client-core/network';
import '../crypto/initBitcoinJs';
import * as bitcoin from 'bitcoinjs-lib';
import { isPsbtText } from '@silent-payments/wallet/spending';
import { decodeSilentPaymentAddress, isValidSilentPaymentAddress } from '@silent-payments/wallet/spending';
import type { AddressScriptType, PendingPaymentRequest } from '../types';
import { ensureOk, boundedFetch, readBoundedText } from 'sp-light-client/client';

const SATS_PER_BTC = 100_000_000;
const MAX_BTC_SUPPLY = 21_000_000;
const MAX_PAYMENT_RESPONSE_BYTES = 64 * 1024;
const PAYMENT_URL_TIMEOUT_MS = 15_000;

interface DetectedPaymentInput {
  kind: 'bitcoin-uri' | 'bip73-url' | 'payment-url' | 'address' | 'silent-payment' | 'psbt' | 'unknown';
  scriptType?: AddressScriptType;
  summary: string;
}

export async function resolveScannedPaymentRequest(
  rawText: string,
  signal?: AbortSignal,
  network = 'mainnet',
): Promise<PendingPaymentRequest> {
  const value = rawText.trim();
  if (!value) throw new Error('Scanned QR code was empty.');

  if (isPsbtText(value)) {
    throw new Error('Scanned data is a PSBT. Use it in the signed-PSBT step, not as a payment request.');
  }

  if (isBitcoinUri(value)) {
    return parseBitcoinUri(value, 'bitcoin-uri', value, network);
  }

  if (isSilentPaymentAddress(value)) {
    // Anything that *looks* like an SP address must fully validate; otherwise a
    // typo'd sp1... string would be accepted as a destination.
    decodeSilentPaymentAddress(value, network);
    return {
      address: value,
      source: 'silent-payment',
      original: value,
      detectedType: 'silent-payment',
    };
  }

  if (/^https?:\/\//i.test(value)) {
    assertSafePaymentUrl(value);
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(PAYMENT_URL_TIMEOUT_MS)])
      : AbortSignal.timeout(PAYMENT_URL_TIMEOUT_MS);
    const response = await boundedFetch(hostFetch, value, {
      method: 'GET',
      headers: { Accept: 'text/uri-list' },
      signal: requestSignal,
    });
    ensureOk(response, `Payment request URL returned ${response.status} ${response.statusText}`);
    const contentType = response.headers.get('content-type') ?? '';
    const text = await readBoundedText(response, MAX_PAYMENT_RESPONSE_BYTES, requestSignal);
    const firstUri = firstUriListItem(text) ?? text.trim();
    if (!isBitcoinUri(firstUri)) {
      throw new Error(`Payment request did not return a bitcoin URI${contentType ? ` (${contentType})` : ''}.`);
    }
    return parseBitcoinUri(firstUri, 'bip73-url', value, network);
  }

  return parseManualAddressPayment(value, '', undefined, true, network);
}

export function parseBitcoinUri(
  uri: string,
  source: PendingPaymentRequest['source'] = 'bitcoin-uri',
  original = uri,
  network = 'mainnet',
): PendingPaymentRequest {
  const text = uri.trim();
  if (!isBitcoinUri(text)) {
    throw new Error('Expected a bitcoin: payment URI.');
  }

  const withoutScheme = text.slice(text.indexOf(':') + 1);
  const queryIndex = withoutScheme.indexOf('?');
  const rawAddress = queryIndex === -1 ? withoutScheme : withoutScheme.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : withoutScheme.slice(queryIndex + 1);
  const address = decodeURIComponent(rawAddress.trim());
  if (!address) throw new Error('Bitcoin URI did not contain an address.');
  const params = new URLSearchParams(query);
  for (const key of params.keys()) {
    // BIP-21: variables prefixed with req- are required; a wallet that does not
    // understand them MUST treat the URI as invalid.
    if (/^req-/i.test(key)) {
      throw new Error(
        `Bitcoin URI contains an unsupported required parameter "${key}". Refusing to pay without honoring it.`,
      );
    }
  }
  if (params.has('r')) {
    // BIP-72: when r= is present the address/amount are backwards-compat only
    // and the payment request at the URL takes precedence. Silently paying the
    // fallback address would ignore the merchant's real request.
    throw new Error(
      'Bitcoin URI uses a BIP-72 payment request (r= parameter), which this client does not support yet.',
    );
  }
  const detectedType = detectScriptType(address, network);
  if (detectedType === 'unknown')
    throw new Error(
      'Address is not valid for the active Bitcoin network or is not a recognized Silent Payment address.',
    );
  const amount = params.get('amount');
  const amountSat = amount ? btcToSats(amount) : undefined;
  if (amountSat === 0) throw new Error('Amount must be greater than zero.');
  return {
    address,
    amountSat,
    label: params.get('label') ?? undefined,
    message: params.get('message') ?? undefined,
    source,
    original,
    detectedType,
  };
}

/** Formats an integer satoshi amount as a BIP-21 BTC decimal string. */
export function satsToBtcString(amountSat: number): string {
  if (!Number.isSafeInteger(amountSat) || amountSat <= 0)
    throw new Error('Amount must be a positive integer number of sats.');
  if (amountSat > MAX_BTC_SUPPLY * SATS_PER_BTC) throw new Error('BTC amount exceeds the 21,000,000 BTC supply.');
  const whole = Math.floor(amountSat / SATS_PER_BTC);
  const fraction = String(amountSat % SATS_PER_BTC)
    .padStart(8, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

interface BitcoinUriParams {
  address: string;
  amountSat?: number;
  label?: string;
  message?: string;
}

/**
 * Builds a BIP-21 payment URI (the inverse of parseBitcoinUri). Parameters are
 * percent-encoded; the amount is rendered as a BTC decimal per the BIP.
 */
export function buildBitcoinUri({ address, amountSat, label, message }: BitcoinUriParams, network = 'mainnet'): string {
  const cleanAddress = address.trim();
  if (!cleanAddress) throw new Error('Enter an address for the payment request.');
  if (detectScriptType(cleanAddress, network) === 'unknown') {
    throw new Error(
      'Address is not valid for the active Bitcoin network or is not a recognized Silent Payment address.',
    );
  }
  const params: string[] = [];
  if (amountSat != null) params.push(`amount=${satsToBtcString(amountSat)}`);
  if (label?.trim()) params.push(`label=${encodeURIComponent(label.trim())}`);
  if (message?.trim()) params.push(`message=${encodeURIComponent(message.trim())}`);
  return params.length ? `bitcoin:${cleanAddress}?${params.join('&')}` : `bitcoin:${cleanAddress}`;
}

export function parseManualAddressPayment(
  address: string,
  amountBtc: string,
  message?: string,
  allowMissingAmount = false,
  network = 'mainnet',
): PendingPaymentRequest {
  const cleanAddress = address.trim();
  if (!cleanAddress) throw new Error('Enter a recipient address.');
  const detectedType = detectScriptType(cleanAddress, network);
  if (detectedType === 'unknown')
    throw new Error(
      'Address is not valid for the active Bitcoin network or is not a recognized Silent Payment address.',
    );
  const amountSat = amountBtc.trim() ? btcToSats(amountBtc.trim()) : undefined;
  if (!allowMissingAmount && (amountSat == null || amountSat <= 0))
    throw new Error('Amount must be greater than zero.');
  return {
    address: cleanAddress,
    amountSat,
    message: message?.trim() || undefined,
    source: detectedType === 'silent-payment' ? 'silent-payment' : 'manual-address',
    original: amountBtc.trim() ? `${cleanAddress} ${amountBtc.trim()} BTC` : cleanAddress,
    detectedType,
  };
}

export function detectPaymentInput(value: string, network = 'mainnet'): DetectedPaymentInput {
  const trimmed = value.trim();
  if (!trimmed) return { kind: 'unknown', summary: 'Empty input' };
  if (isPsbtText(trimmed)) return { kind: 'psbt', summary: 'PSBT v1/v2 candidate' };
  if (isBitcoinUri(trimmed)) {
    try {
      const parsed = parseBitcoinUri(trimmed, 'bitcoin-uri', trimmed, network);
      return {
        kind: 'bitcoin-uri',
        scriptType: parsed.detectedType,
        summary: `bitcoin URI · ${scriptTypeLabel(parsed.detectedType)}`,
      };
    } catch (error) {
      return { kind: 'unknown', summary: errorMessage(error) };
    }
  }
  if (/^https?:\/\//i.test(trimmed)) return { kind: 'bip73-url', summary: 'BIP73/payment request URL' };
  const scriptType = detectScriptType(trimmed, network);
  if (scriptType === 'silent-payment') return { kind: 'silent-payment', scriptType, summary: 'Silent Payment address' };
  if (scriptType !== 'unknown') return { kind: 'address', scriptType, summary: scriptTypeLabel(scriptType) };
  return { kind: 'unknown', summary: 'Unrecognized payment input' };
}

export function detectScriptType(address: string, network = 'mainnet'): AddressScriptType {
  const clean = address.trim();
  if (isSilentPaymentAddress(clean)) {
    return isValidSilentPaymentAddress(clean, network) ? 'silent-payment' : 'unknown';
  }
  try {
    const script = bitcoin.address.toOutputScript(clean, bitcoinNetwork(network));
    if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) return 'p2tr';
    if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return 'p2wpkh';
    if (script.length === 34 && script[0] === 0x00 && script[1] === 0x20) return 'p2wsh';
    if (script.length === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87) return 'p2sh';
    if (
      script.length === 25 &&
      script[0] === 0x76 &&
      script[1] === 0xa9 &&
      script[2] === 0x14 &&
      script[23] === 0x88 &&
      script[24] === 0xac
    )
      return 'p2pkh';
  } catch {
    // fall through
  }
  return 'unknown';
}

export function scriptTypeLabel(type?: AddressScriptType): string {
  if (type === 'p2tr') return 'Taproot / p2tr';
  if (type === 'p2wpkh') return 'Native SegWit / p2wpkh';
  if (type === 'p2wsh') return 'Native SegWit script / p2wsh';
  if (type === 'p2sh') return 'Legacy wrapped script / p2sh';
  if (type === 'p2pkh') return 'Legacy / p2pkh';
  if (type === 'silent-payment') return 'Silent Payment address';
  return 'Unknown';
}

export function paymentRequestDisplaySource(source: PendingPaymentRequest['source']): string {
  if (source === 'bip73-url') return 'BIP73 URL';
  if (source === 'bitcoin-uri') return 'bitcoin URI';
  if (source === 'silent-payment') return 'Silent Payment';
  if (source === 'payment-url') return 'payment URL';
  return 'manual address';
}

function isBitcoinUri(value: string): boolean {
  return /^bitcoin:/i.test(value.trim());
}

function isSilentPaymentAddress(value: string): boolean {
  return /^(sp|tsp)1/i.test(value.trim());
}

function firstUriListItem(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
}

function btcToSats(value: string): number {
  if (!/^\d+(\.\d{1,8})?$/.test(value)) throw new Error('Invalid BTC amount. Use up to 8 decimal places.');
  const [whole, fraction = ''] = value.split('.');
  const wholeBtc = Number(whole);
  if (wholeBtc > MAX_BTC_SUPPLY) throw new Error('BTC amount exceeds the 21,000,000 BTC supply.');
  const sats = wholeBtc * SATS_PER_BTC + Number(fraction.padEnd(8, '0'));
  if (!Number.isSafeInteger(sats)) throw new Error('BTC amount cannot be represented exactly.');
  if (sats > MAX_BTC_SUPPLY * SATS_PER_BTC) throw new Error('BTC amount exceeds the 21,000,000 BTC supply.');
  return sats;
}

function assertSafePaymentUrl(value: string): void {
  const url = new URL(value);
  const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !isLoopback) {
    throw new Error('Payment request URLs must use https (plain http is only allowed for localhost testing).');
  }
}
