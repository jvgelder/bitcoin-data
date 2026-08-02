import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

/** Single SHA256 of `data`. */
export function sha256(data: Uint8Array): Uint8Array {
  return nobleSha256(data);
}

/** The streaming-hash surface used here; noble's generic `Hash<T>` types clone() loosely. */
interface HashState {
  update: (data: Uint8Array) => HashState;
  digest: () => Uint8Array;
  digestInto: (output: Uint8Array) => void;
  destroy: () => void;
  clone: () => HashState;
}

function tagState(tag: string): HashState {
  const digest = nobleSha256(new TextEncoder().encode(tag));
  return nobleSha256.create().update(digest).update(digest);
}

// Only fixed public protocol tags are retained globally. Custom tags and
// operation-local prefixes cannot grow this table or share mutable hash state.
const domains = new Map<string, HashState>(
  [
    'BIP0352/Label',
    'BIP0352/Inputs',
    'BIP0352/SharedSecret',
    'BIP0374/aux',
    'BIP0374/nonce',
    'BIP0374/challenge',
    'bitcoindata/light-truncated-output-hash/v1',
    'bitcoindata/mempool-output/v1',
  ].map((tag) => [tag, tagState(tag)]),
);

function preparePrefix(tag: string, prefix: readonly Uint8Array[]): HashState {
  const base = (domains.get(tag) ?? tagState(tag)).clone();
  for (const bytes of prefix) base.update(bytes);
  return base;
}

/** Prepare a private prefix; every digest clones the state before updating it. */
export function prepareTaggedHash(tag: string, ...prefix: Uint8Array[]): (...data: Uint8Array[]) => Uint8Array {
  const base = preparePrefix(tag, prefix);
  return (...data) => {
    const hash = base.clone();
    for (const bytes of data) hash.update(bytes);
    return hash.digest();
  };
}

/** Same cached midstate, writing to a caller-owned digest buffer. The public
 * noble digestInto API avoids allocating a digest per candidate. */
export function prepareTaggedHashInto(
  tag: string,
  ...prefix: Uint8Array[]
): (output: Uint8Array, ...data: Uint8Array[]) => void {
  const base = preparePrefix(tag, prefix);
  return (output, ...data) => {
    const hash = base.clone();
    try {
      for (const bytes of data) hash.update(bytes);
      hash.digestInto(output);
    } finally {
      hash.destroy();
    }
  };
}

/** SHA256(SHA256(tag) || SHA256(tag) || data...), preserving BIP340 domain separation. */
export function taggedHash(tag: string, ...data: Uint8Array[]): Uint8Array {
  const hash = (domains.get(tag) ?? tagState(tag)).clone();
  for (const bytes of data) hash.update(bytes);
  return hash.digest();
}
