export const NETWORKS = ['mainnet', 'testnet3', 'testnet4', 'signet', 'regtest'] as const;
export type ChainNetwork = (typeof NETWORKS)[number];
export interface ChainTip {
  height: number;
  block_hash: string;
}

/** Header identity fields shared by Bitcoin data sources. */
export interface BlockIdentity extends ChainTip {
  previous_block_hash: string;
}
