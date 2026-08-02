export const DEFAULT_HEADER_CHECK_INTERVAL = 100_000;

export function validHeaderCheckInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 7_999_999;
}
