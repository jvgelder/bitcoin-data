import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { prepareTaggedHash, prepareTaggedHashInto, taggedHash } from 'sp-light-client-core/hash';

function reference(tag: string, ...fields: Uint8Array[]): Uint8Array {
  const digest = createHash('sha256').update(tag).digest();
  const hash = createHash('sha256').update(digest).update(digest);
  for (const field of fields) hash.update(field);
  return new Uint8Array(hash.digest());
}

it('preserves independent tagged SHA256 bytes for fixed and custom domains', () => {
  for (const tag of [
    'BIP0352/Label',
    'BIP0352/Inputs',
    'BIP0352/SharedSecret',
    'BIP0374/aux',
    'BIP0374/nonce',
    'BIP0374/challenge',
    'bitcoindata/light-truncated-output-hash/v1',
    'bitcoindata/mempool-output/v1',
    'custom test domain',
  ]) {
    const a = Uint8Array.from({ length: 32 }, (_, i) => i),
      b = new Uint8Array([0, 255, 1]);
    expect(taggedHash(tag, a, b)).toEqual(reference(tag, a, b));
    expect(prepareTaggedHash(tag, a)(b)).toEqual(reference(tag, a, b));
    expect(prepareTaggedHash(tag)()).toEqual(reference(tag));
  }
});

it('isolates prefixes, caller buffers and interleaved digests', () => {
  const tag = 'bitcoindata/mempool-output/v1',
    prefix = new Uint8Array(32).fill(7);
  const expectedPrefix = prefix.slice(),
    a = prepareTaggedHash(tag, prefix);
  const b = prepareTaggedHash(tag, new Uint8Array(32).fill(8));
  prefix.fill(9); // Prepared state must absorb bytes, not retain their reference.
  for (let n = 0; n < 64; n++) {
    const input = new Uint8Array([n]);
    const digest = a(input);
    expect(digest).toEqual(reference(tag, expectedPrefix, input));
    expect(b(input)).toEqual(reference(tag, new Uint8Array(32).fill(8), input));
    digest.fill(0); // Returned storage must not mutate a later digest.
    expect(a(input)).toEqual(reference(tag, expectedPrefix, input));
  }
});

it('reuses caller-owned digest storage without modifying the cached prefix', () => {
  const tag = 'bitcoindata/light-truncated-output-hash/v1';
  const prefix = new Uint8Array(32).fill(7);
  const expectedPrefix = prefix.slice();
  const hashInto = prepareTaggedHashInto(tag, prefix);
  const digest = new Uint8Array(32);
  prefix.fill(0);
  for (let n = 0; n < 64; n++) {
    const key = new Uint8Array(32).fill(n);
    hashInto(digest, key);
    expect(digest).toEqual(reference(tag, expectedPrefix, key));
    digest.fill(0);
  }
});
