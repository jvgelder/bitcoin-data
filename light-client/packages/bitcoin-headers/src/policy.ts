/** Storage and replay policy supplied by the host, separate from consensus validation. */
export interface HeaderPolicy {
  readonly maxHeight: number;
  readonly reorgDepth: number;
}

export function validateHeaderPolicy(policy: HeaderPolicy): void {
  if (
    !Number.isSafeInteger(policy.maxHeight) ||
    policy.maxHeight < 0 ||
    policy.maxHeight > 0xffff_ffff ||
    !Number.isSafeInteger(policy.reorgDepth) ||
    policy.reorgDepth < 1
  )
    throw new Error('invalid header storage policy');
}
