// Runtime feature detection. DOM typings declare these APIs as always present,
// but workers, sandboxed frames, insecure contexts and tests may lack them.

/** `localStorage`, or undefined where the runtime does not expose it. */
export function localStorageIfAvailable(): Storage | undefined {
  return 'localStorage' in globalThis ? globalThis.localStorage : undefined;
}

/** Random UUID where available (secure contexts), otherwise a non-cryptographic unique id. */
export function randomId(prefix: string): string {
  const crypto = 'crypto' in globalThis ? globalThis.crypto : undefined;
  return crypto && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
