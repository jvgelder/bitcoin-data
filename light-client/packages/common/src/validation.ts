export function isBoundedInteger(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return isBoundedInteger(value, Number.MAX_SAFE_INTEGER);
}

export function isUint32(value: unknown): value is number {
  return isBoundedInteger(value, 0xffff_ffff);
}

export function matchesPattern(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

// Helpers for validating untrusted JSON (peers, storage, shared files).
// Validators accept `unknown` and only cast to the domain type after every
// field has been checked, so the type system never claims a shape we have not
// verified.

/** Field view of a value whose shape is not yet verified. */
export type Untrusted<T> = { readonly [K in keyof T]?: unknown };

/** Plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Array narrowed to `unknown[]` (Array.isArray alone yields `any[]`). */
export function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/**
 * Plain object with unknown field values, or undefined. Annotate the result as
 * `Untrusted<T>` to get field-name checking: `const u: Untrusted<T> | undefined = asRecord(x)`.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** True when the object has exactly these keys (order-insensitive). */
export function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const present = Object.keys(value);
  return present.length === keys.length && present.every((key) => keys.includes(key));
}

/** True when every own key is one of `keys` (missing keys allowed). */
export function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** Own-property lookup typed as possibly missing (record index types assume presence). */
export function own<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Record with no unknown keys; required fields must be checked separately. */
export function hasAllowedKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && hasOnlyKeys(value, keys);
}
