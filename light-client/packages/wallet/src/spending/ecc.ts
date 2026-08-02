import { initEccLib } from 'bitcoinjs-lib';

/** Host supplies the audited ECC implementation; no initialization on import. */
export function initializeSpendingEcc(ecc: NonNullable<Parameters<typeof initEccLib>[0]>): void {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- public API: also guards untyped JavaScript callers
  if (!ecc) throw new Error('Spending requires an explicit ECC implementation');
  initEccLib(ecc);
}
