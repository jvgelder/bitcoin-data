import { isCompressedPubkeyHex } from 'sp-light-client-core/encoding';
import { isHash32Hex, bytesToHex, concatBytes, hexToBytes } from '@bitcoindata/common';
import { Point, isPrivateKey, isPublicKey } from 'sp-light-client-core/crypto';
import {
  bech32mDecode as sharedBech32mDecode,
  bech32mEncode as sharedBech32mEncode,
  convertBits,
} from 'sp-light-client-core/crypto';

type WalletKeyMode = 'watch-only' | 'full-private' | 'descriptor-only';

export interface WalletKeyMaterial {
  mode: WalletKeyMode;
  privateScanKey: string;
  spendPublicKey: string;
  spendPublicKeyXOnly: string;
  privateSpendKey?: string;
  scanPublicKey?: string;
  scanPublicKeyXOnly?: string;
  descriptor?: string;
  createdAt: string;
  source: 'generated' | 'imported' | 'demo';
}

interface ImportKeyArgs {
  privateScanKey: string;
  spendPublicKey?: string;
  privateSpendKey?: string;
  descriptor?: string;
}

/** Uniform secret key by rejection sampling (P(reject) ~ 2^-128 per draw). */
function randomSecretKey(): Uint8Array {
  for (;;) {
    const candidate = crypto.getRandomValues(new Uint8Array(32));
    if (isPrivateKey(candidate)) return candidate;
  }
}

function publicKeyOf(secret: string): string {
  return bytesToHex(Point.BASE.multiplyBytes(hexToBytes(secret)).toBytes(true));
}

export function generateFullPrivateKeyMaterial(): WalletKeyMaterial {
  const privateScanKey = bytesToHex(randomSecretKey());
  const privateSpendKey = bytesToHex(randomSecretKey());
  return importWalletKeyMaterial({ privateScanKey, privateSpendKey }, 'generated');
}

export function importWalletKeyMaterial(
  args: ImportKeyArgs,
  source: 'generated' | 'imported' | 'demo' = 'imported',
): WalletKeyMaterial {
  const privateScanKey = normalizeSecretKey(args.privateScanKey, 'private scan key');
  const scanPublicKey = publicKeyOf(privateScanKey);

  if (args.privateSpendKey?.trim()) {
    const privateSpendKey = normalizeSecretKey(args.privateSpendKey, 'private spend key');
    const spendPublicKey = publicKeyOf(privateSpendKey);
    return {
      mode: 'full-private',
      privateScanKey,
      privateSpendKey,
      spendPublicKey,
      spendPublicKeyXOnly: xOnlyFromPublicKey(spendPublicKey),
      scanPublicKey,
      scanPublicKeyXOnly: xOnlyFromPublicKey(scanPublicKey),
      descriptor: args.descriptor ?? descriptorFromSpspend(privateScanKey, privateSpendKey),
      createdAt: new Date().toISOString(),
      source,
    };
  }

  if (!args.spendPublicKey?.trim()) {
    throw new Error('Provide either a public spend key or a private spend key.');
  }

  const spendPublicKey = normalizePublicKey(args.spendPublicKey, 'public spend key');
  return {
    mode: 'watch-only',
    privateScanKey,
    spendPublicKey,
    spendPublicKeyXOnly: xOnlyFromPublicKey(spendPublicKey),
    scanPublicKey,
    scanPublicKeyXOnly: xOnlyFromPublicKey(scanPublicKey),
    descriptor: args.descriptor ?? descriptorFromSpscan(privateScanKey, spendPublicKey),
    createdAt: new Date().toISOString(),
    source,
  };
}

export function importDescriptor(text: string): WalletKeyMaterial {
  const descriptor = text.trim();
  if (!descriptor.startsWith('sp(') || !descriptor.endsWith(')')) {
    throw new Error('Descriptor must be a top-level sp(...) descriptor.');
  }
  const inner = descriptor.slice(3, -1).trim();
  const args = splitDescriptorArgs(inner);

  if (args.length === 1) {
    const expression = stripOrigin(args[0]);
    const decoded = decodeBip392KeyExpression(expression);
    return importWalletKeyMaterial({ ...decoded, descriptor }, 'imported');
  }

  if (args.length === 2) {
    const scan = normalizeDescriptorKeyArg(stripOrigin(args[0]));
    const spend = normalizeDescriptorKeyArg(stripOrigin(args[1]));
    if (!scan.privateKey) {
      throw new Error('The two-argument sp(scan, spend) form requires a private scan key.');
    }
    if (spend.privateKey) {
      return importWalletKeyMaterial(
        { privateScanKey: scan.privateKey, privateSpendKey: spend.privateKey, descriptor },
        'imported',
      );
    }
    if (!spend.publicKey) {
      throw new Error('The spend key must be a private key or compressed public key.');
    }
    return importWalletKeyMaterial(
      { privateScanKey: scan.privateKey, spendPublicKey: spend.publicKey, descriptor },
      'imported',
    );
  }

  throw new Error('sp() descriptor must contain one encoded BIP392 key or two key expressions.');
}

export function parseWalletKeyText(text: string): ImportKeyArgs {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Paste a key backup, descriptor, or key-value text first.');

  if (trimmed.startsWith('sp(')) {
    const keyMaterial = importDescriptor(trimmed);
    return {
      privateScanKey: keyMaterial.privateScanKey,
      spendPublicKey: keyMaterial.mode === 'watch-only' ? keyMaterial.spendPublicKey : undefined,
      privateSpendKey: keyMaterial.privateSpendKey,
      descriptor: keyMaterial.descriptor,
    };
  }

  if (trimmed.startsWith('{')) {
    return parseJsonKeyText(trimmed);
  }

  const fields = new Map<string, string>();
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.includes('=') ? '=' : line.includes(':') ? ':' : undefined;
    if (!separator) continue;
    const [rawKey, ...rest] = line.split(separator);
    const key = normalizeFieldName(rawKey);
    const value = rest.join(separator).trim();
    if (key && value) fields.set(key, value);
  }

  const descriptor = pickField(fields, ['descriptor', 'spDescriptor', 'silentPaymentDescriptor']);
  if (descriptor) return parseWalletKeyText(descriptor);

  const privateScanKey = pickField(fields, [
    'privateScanKey',
    'scanPrivateKey',
    'private_scan_key',
    'scan_private_key',
    'privScan',
    'scanPriv',
  ]);
  const spendPublicKey = pickField(fields, [
    'spendPublicKey',
    'publicSpendKey',
    'spend_public_key',
    'public_spend_key',
    'pubSpend',
    'spendPub',
  ]);
  const privateSpendKey = pickField(fields, [
    'privateSpendKey',
    'spendPrivateKey',
    'private_spend_key',
    'spend_private_key',
    'privSpend',
    'spendPriv',
  ]);

  if (!privateScanKey) {
    throw new Error('Could not find private_scan_key in the pasted text.');
  }

  return { privateScanKey, spendPublicKey, privateSpendKey };
}

function descriptorFromSpscan(privateScanKey: string, spendPublicKey: string): string {
  const payload = concatBytes(
    hexToBytes(normalizeSecretKey(privateScanKey, 'private scan key')),
    hexToBytes(normalizePublicKey(spendPublicKey, 'public spend key')),
  );
  return `sp(${bech32mEncode('spscan', payload)})`;
}

function descriptorFromSpspend(privateScanKey: string, privateSpendKey: string): string {
  const payload = concatBytes(
    hexToBytes(normalizeSecretKey(privateScanKey, 'private scan key')),
    hexToBytes(normalizeSecretKey(privateSpendKey, 'private spend key')),
  );
  return `sp(${bech32mEncode('spspend', payload)})`;
}

function parseJsonKeyText(text: string): ImportKeyArgs {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const descriptor = asString(parsed.descriptor ?? parsed.sp_descriptor ?? parsed.silent_payment_descriptor);
  if (descriptor) return parseWalletKeyText(descriptor);

  const keyMaterial =
    parsed.key_material && typeof parsed.key_material === 'object'
      ? (parsed.key_material as Record<string, unknown>)
      : parsed;
  const privateScanKey = asString(
    keyMaterial.private_scan_key ??
      keyMaterial.privateScanKey ??
      keyMaterial.scan_private_key ??
      keyMaterial.scanPrivateKey,
  );
  const spendPublicKey = asString(
    keyMaterial.spend_public_key ??
      keyMaterial.spendPublicKey ??
      keyMaterial.public_spend_key ??
      keyMaterial.publicSpendKey,
  );
  const privateSpendKey = asString(
    keyMaterial.private_spend_key ??
      keyMaterial.privateSpendKey ??
      keyMaterial.spend_private_key ??
      keyMaterial.spendPrivateKey,
  );

  if (!privateScanKey) throw new Error('JSON backup did not contain private_scan_key or descriptor.');
  return { privateScanKey, spendPublicKey, privateSpendKey };
}

function decodeBip392KeyExpression(expression: string): ImportKeyArgs {
  const { hrp, payload } = bech32mDecode(expression);
  if (hrp === 'spscan' || hrp === 'tspscan') {
    if (payload.length !== 65)
      throw new Error('spscan payload must contain 32-byte scan private key and 33-byte spend public key.');
    return {
      privateScanKey: bytesToHex(payload.slice(0, 32)),
      spendPublicKey: bytesToHex(payload.slice(32)),
    };
  }
  if (hrp === 'spspend' || hrp === 'tspspend') {
    if (payload.length !== 64)
      throw new Error('spspend payload must contain 32-byte scan private key and 32-byte spend private key.');
    return {
      privateScanKey: bytesToHex(payload.slice(0, 32)),
      privateSpendKey: bytesToHex(payload.slice(32)),
    };
  }
  throw new Error('Expected spscan/spspend BIP392 key expression.');
}

function normalizeDescriptorKeyArg(input: string): { privateKey?: string; publicKey?: string } {
  const clean = input.trim();
  const hex = stripHex(clean);

  if (isCompressedPubkeyHex(hex)) {
    return { publicKey: normalizePublicKey(hex, 'descriptor public key') };
  }

  if (isHash32Hex(hex)) {
    if (isPrivateKey(hexToBytes(hex))) {
      return { privateKey: normalizeSecretKey(hex, 'descriptor private key') };
    }
    throw new Error(
      'Descriptor key is 32 bytes but is not a valid private key. X-only public keys are not accepted: the parity of a Silent Payment scan/spend key changes the derived address, so a 33-byte compressed public key (02/03 prefix) is required.',
    );
  }

  throw new Error(
    'This prototype supports hex private keys and 33-byte compressed public keys inside two-argument sp() descriptors.',
  );
}

function splitDescriptorArgs(input: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      args.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(input.slice(start).trim());
  return args.filter(Boolean);
}

function stripOrigin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith('[')) return trimmed;
  const end = trimmed.indexOf(']');
  if (end === -1) throw new Error('Malformed descriptor key origin.');
  return trimmed.slice(end + 1).trim();
}

function bech32mEncode(hrp: string, payload: Uint8Array): string {
  return sharedBech32mEncode(hrp, [0, ...convertBits([...payload], 8, 5, true)]);
}

function bech32mDecode(value: string): { hrp: string; payload: Uint8Array } {
  const { hrp, words } = sharedBech32mDecode(value);
  if (words[0] !== 0) throw new Error('Unsupported silent payment key version.');
  return { hrp, payload: new Uint8Array(convertBits(words.slice(1), 5, 8, false)) };
}

function pickField(fields: Map<string, string>, names: string[]): string | undefined {
  for (const name of names) {
    const normalized = normalizeFieldName(name);
    const value = fields.get(normalized);
    if (value) return value;
  }
  return undefined;
}

function normalizeFieldName(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function normalizeSecretKey(input: string, label: string): string {
  const hex = stripHex(input);
  if (!isHash32Hex(hex)) {
    throw new Error(`${label} must be a 32-byte hex string.`);
  }
  if (!isPrivateKey(hexToBytes(hex))) {
    throw new Error(`${label} is not a valid secp256k1 secret key.`);
  }
  return hex;
}

function normalizePublicKey(input: string, label: string): string {
  const hex = stripHex(input);

  if (isHash32Hex(hex)) {
    throw new Error(
      `${label} must be a 33-byte compressed public key (02/03 prefix). ` +
        'X-only keys are rejected because the point parity of a Silent Payment scan/spend key changes the derived address; ' +
        'guessing even parity would silently generate an unspendable address half of the time.',
    );
  }

  if (!isCompressedPubkeyHex(hex)) {
    throw new Error(`${label} must be a 33-byte compressed hex public key with an 02 or 03 prefix.`);
  }
  if (!isPublicKey(hexToBytes(hex))) {
    throw new Error(`${label} is not a valid secp256k1 public key.`);
  }
  return hex;
}

function xOnlyFromPublicKey(publicKey: string): string {
  if (!isCompressedPubkeyHex(publicKey)) {
    throw new Error('Expected a lowercase 33-byte compressed public key.');
  }
  return publicKey.slice(2);
}

function stripHex(input: string): string {
  return input.trim().toLowerCase().replace(/^0x/, '').replace(/\s+/g, '');
}
