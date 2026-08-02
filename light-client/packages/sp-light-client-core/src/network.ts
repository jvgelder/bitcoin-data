import { networks, type Network } from 'bitcoinjs-lib';
import { NETWORKS } from '@bitcoindata/common';

/** Current protocol names only; never silently treat an unknown network as mainnet. */
export function bitcoinNetwork(network = 'mainnet'): Network {
  if (!NETWORKS.includes(network as (typeof NETWORKS)[number])) throw new Error('unsupported Bitcoin network');
  if (network === 'mainnet') return networks.bitcoin;
  if (network === 'regtest') return networks.regtest;
  return networks.testnet;
}
export function silentPaymentHrp(network = 'mainnet'): 'sp' | 'tsp' {
  bitcoinNetwork(network);
  return network === 'mainnet' ? 'sp' : 'tsp';
}
