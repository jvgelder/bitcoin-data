import * as tinysecp from 'tiny-secp256k1';
import type { WalletKeyMaterial } from './walletKeys';
import { bytesToHex, concatBytes, hexToBytes } from '../utils/bytes';
import { bech32mDecode, bech32mEncode, convertBits } from '../utils/bech32m';

const SECP256K1_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
/** BIP-352 Silent Payment addresses use an extended 1023-character bech32m limit. */
const SP_ADDRESS_MAX_LENGTH = 1023;
const SP_ADDRESS_PAYLOAD_BYTES = 66;

export async function silentPaymentAddressForLabel(
  walletKey: WalletKeyMaterial,
  labelId: number,
  network?: string,
): Promise<string> {
  const hrp = network && network !== 'bitcoin' && network !== 'mainnet' ? 'tsp' : 'sp';
  const scanPublicKey = requireCompressedPublicKey(walletKey.scanPublicKey, 'scan public key');
  const spendPublicKey = requireCompressedPublicKey(walletKey.spendPublicKey, 'spend public key');
  const labelNumber = walletLabelIdToBip352Label(labelId);
  const labeledSpendPublicKey = labelNumber > 0
    ? await addBip352LabelTweak(spendPublicKey, walletKey.privateScanKey, labelNumber)
    : spendPublicKey;
  return bech32mEncode(hrp, [0, ...convertBits([...hexToBytes(scanPublicKey), ...hexToBytes(labeledSpendPublicKey)], 8, 5, true)]);
}

export function walletLabelIdToBip352Label(labelId: number): number {
  if (!Number.isInteger(labelId) || labelId < 0) {
    throw new Error('Wallet label id must be a non-negative integer.');
  }
  // Label ids 0/1 map to the base (unlabeled) address; BIP-352 label m=0 is
  // reserved for change and must never be handed out in an address.
  return labelId <= 1 ? 0 : labelId - 1;
}

export interface DecodedSilentPaymentAddress {
  hrp: 'sp' | 'tsp';
  scanPublicKey: string;
  spendPublicKey: string;
}

/**
 * Fully validates a BIP-352 Silent Payment address: bech32m checksum, version
 * byte 0, a 66-byte (33-byte scan + 33-byte spend key) payload, on-curve keys,
 * and optionally that the HRP matches the active network.
 */
export function decodeSilentPaymentAddress(address: string, network?: string): DecodedSilentPaymentAddress {
  const { hrp, words } = bech32mDecode(address, SP_ADDRESS_MAX_LENGTH);
  if (hrp !== 'sp' && hrp !== 'tsp') {
    throw new Error('Silent Payment addresses must use the sp (mainnet) or tsp (test networks) prefix.');
  }
  if (network) {
    const expected = network === 'bitcoin' || network === 'mainnet' ? 'sp' : 'tsp';
    if (hrp !== expected) {
      throw new Error(`Silent Payment address prefix ${hrp} does not match the active network (${network}).`);
    }
  }
  if (words.length === 0 || words[0] !== 0) {
    throw new Error('Unsupported Silent Payment address version.');
  }
  const payload = new Uint8Array(convertBits(words.slice(1), 5, 8, false));
  if (payload.length !== SP_ADDRESS_PAYLOAD_BYTES) {
    throw new Error(`Silent Payment v0 address payload must be ${SP_ADDRESS_PAYLOAD_BYTES} bytes, saw ${payload.length}.`);
  }
  const scanKey = payload.slice(0, 33);
  const spendKey = payload.slice(33);
  if (!tinysecp.isPoint(scanKey) || !tinysecp.isPoint(spendKey)) {
    throw new Error('Silent Payment address contains an invalid public key.');
  }
  return { hrp, scanPublicKey: bytesToHex(scanKey), spendPublicKey: bytesToHex(spendKey) };
}

export function isValidSilentPaymentAddress(address: string, network?: string): boolean {
  try {
    decodeSilentPaymentAddress(address, network);
    return true;
  } catch {
    return false;
  }
}

async function addBip352LabelTweak(spendPublicKey: string, privateScanKey: string, labelNumber: number): Promise<string> {
  if (!Number.isInteger(labelNumber) || labelNumber <= 0 || labelNumber >= 2 ** 32) {
    throw new Error('BIP-352 label number must be an integer in [1, 2^32).');
  }
  const tagHash = await sha256(new TextEncoder().encode('BIP0352/Label'));
  const data = concatBytes(tagHash, tagHash, hexToBytes(privateScanKey), ser32(labelNumber));
  const hash = await sha256(data);
  const tweak = bytesToBigInt(hash) % SECP256K1_N;
  if (tweak === 0n) {
    // Probability ~2^-256; returning the unlabeled key here would silently
    // alias two labels onto one address, so fail loudly instead.
    throw new Error('BIP-352 label tweak reduced to zero. Refusing to alias the unlabeled address.');
  }

  const tweakBytes = bigIntToBytes(tweak, 32);
  const labeled = tinysecp.pointAddScalar(hexToBytes(spendPublicKey), tweakBytes, true);
  if (!labeled) throw new Error('Unable to apply Silent Payment label tweak to spend public key.');
  return bytesToHex(labeled);
}

function requireCompressedPublicKey(value: string | undefined, label: string): string {
  if (!value || !/^(02|03)[0-9a-f]{64}$/i.test(value)) {
    throw new Error(
      `Missing or invalid ${label}: a 33-byte compressed key (02/03 prefix) is required. ` +
        'X-only keys are not accepted because the point parity changes the derived Silent Payment address.',
    );
  }
  return value.toLowerCase();
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function ser32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt(`0x${bytesToHex(bytes)}`);
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}
