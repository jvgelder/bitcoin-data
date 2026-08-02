const BECH32M_CONST = 0x2bc830a3;
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

export function bech32mEncode(hrp: string, words: number[]): string {
  const checksum = createChecksum(hrp, words);
  return `${hrp}1${[...words, ...checksum].map((value) => CHARSET[value]).join('')}`;
}

export interface Bech32mDecoded {
  hrp: string;
  words: number[];
}

/**
 * Decodes a bech32m string. `maxLength` defaults to 1023, the extended limit
 * used by BIP-352 Silent Payment addresses (the classic 90-char limit only
 * applies to segwit addresses).
 */
export function bech32mDecode(value: string, maxLength = 1023): Bech32mDecoded {
  const text = value.trim();
  if (text.length > maxLength) {
    throw new Error(`Bech32m string exceeds maximum length of ${maxLength} characters.`);
  }
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) {
    throw new Error('Bech32m strings cannot mix uppercase and lowercase.');
  }
  const lower = text.toLowerCase();
  const separator = lower.lastIndexOf('1');
  if (separator <= 0 || separator + 7 > lower.length) {
    throw new Error('Malformed Bech32m string.');
  }
  const hrp = lower.slice(0, separator);
  for (const char of hrp) {
    const code = char.charCodeAt(0);
    if (code < 33 || code > 126) throw new Error('Invalid character in Bech32m human-readable part.');
  }
  const words = Array.from(lower.slice(separator + 1), (char) => {
    const index = CHARSET.indexOf(char);
    if (index === -1) throw new Error('Invalid Bech32m character.');
    return index;
  });
  if (!verifyChecksum(hrp, words)) throw new Error('Invalid Bech32m checksum.');
  return { hrp, words: words.slice(0, -6) };
}

export function convertBits(data: number[], fromBits: number, toBits: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;
  const ret: number[] = [];
  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) throw new Error('Invalid data range in bit conversion.');
    acc = ((acc << fromBits) | value) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || (acc << (toBits - bits)) & maxv) {
    throw new Error('Invalid padding in Bech32m payload.');
  }
  return ret;
}

function hrpExpand(hrp: string): number[] {
  const high = Array.from(hrp, (char) => char.charCodeAt(0) >> 5);
  const low = Array.from(hrp, (char) => char.charCodeAt(0) & 31);
  return [...high, 0, ...low];
}

function polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= GEN[i];
    }
  }
  return chk;
}

function createChecksum(hrp: string, data: number[]): number[] {
  const values = [...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ BECH32M_CONST;
  const result: number[] = [];
  for (let p = 0; p < 6; p += 1) result.push((mod >> (5 * (5 - p))) & 31);
  return result;
}

function verifyChecksum(hrp: string, data: number[]): boolean {
  return polymod([...hrpExpand(hrp), ...data]) === BECH32M_CONST;
}
