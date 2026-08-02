import { pointFromCompressed } from 'sp-light-client-core/crypto';
import { bech32mDecode, convertBits } from 'sp-light-client-core/crypto';
import { bytesToHex } from '@bitcoindata/common';
import { silentPaymentHrp } from 'sp-light-client-core/network';
const SP_ADDRESS_MAX_LENGTH = 1023;
const SP_ADDRESS_PAYLOAD_BYTES = 66;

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
    const expected = silentPaymentHrp(network);
    if (hrp !== expected) {
      throw new Error(`Silent Payment address prefix ${hrp} does not match the active network (${network}).`);
    }
  }
  if (words.length === 0 || words[0] !== 0) {
    throw new Error('Unsupported Silent Payment address version.');
  }
  const payload = new Uint8Array(convertBits(words.slice(1), 5, 8, false));
  if (payload.length !== SP_ADDRESS_PAYLOAD_BYTES) {
    throw new Error(
      `Silent Payment v0 address payload must be ${SP_ADDRESS_PAYLOAD_BYTES} bytes, saw ${payload.length}.`,
    );
  }
  const scanKey = payload.slice(0, 33);
  const spendKey = payload.slice(33);
  try {
    pointFromCompressed(scanKey);
    pointFromCompressed(spendKey);
  } catch {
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
