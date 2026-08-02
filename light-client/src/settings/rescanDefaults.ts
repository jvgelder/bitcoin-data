import type { ChainNetwork } from '@bitcoindata/common';

// BIP341 activation heights. Start at genesis for networks with early or configurable activation.
export function defaultRescanHeight(network: ChainNetwork): number {
  if (network === 'mainnet') return 709_632;
  if (network === 'testnet3') return 2_011_968;
  return 0;
}
