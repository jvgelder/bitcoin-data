import type { ChainNetwork } from '@bitcoindata/common';
import { GENESIS_HASHES, type TrustedCheckpoint } from 'bitcoin-headers';

const genesis = (network: ChainNetwork, bits: number, time: number, work: string): TrustedCheckpoint => ({
  height: 0,
  hash: GENESIS_HASHES[network],
  bits,
  periodStartTime: time,
  work,
});

/** Mainnet Taproot activation, a 2016-block boundary. Test networks with Taproot
 * from genesis use genesis. Testnet3 also uses genesis until a later anchor is chosen. */
export const DEFAULT_TRUSTED_CHECKPOINTS: Readonly<Record<ChainNetwork, Readonly<TrustedCheckpoint>>> = Object.freeze({
  // RELEASE BLOCKER: confirm checkpoint metadata with the operator's trusted Core RPC.
  // See docs/HEADER-VERIFICATION.md for the RPC command and expected fields.
  mainnet: Object.freeze({
    height: 709_632,
    hash: '0000000000000000000687bca986194dc2c1f949318629b44bb54ec0a94d8244',
    bits: 0x170c69ea,
    periodStartTime: 1636866927,
    work: '2415f8061a78804e45529427',
  }),
  testnet3: Object.freeze(genesis('testnet3', 0x1d00ffff, 1296688602, '100010001')),
  testnet4: Object.freeze(genesis('testnet4', 0x1d00ffff, 1714777860, '100010001')),
  signet: Object.freeze(genesis('signet', 0x1e0377ae, 1598918400, '49d414')),
  regtest: Object.freeze(genesis('regtest', 0x207fffff, 1296688602, '2')),
});
