import { type ChainNetwork, bytesToHex, hexToBytes } from '@bitcoindata/common';
import { isP2trScriptHex } from '../encoding/index.js';
import { prepareTaggedHash } from '../crypto/hash.js';

const TAG = 'bitcoindata/mempool-output/v1';

export interface MempoolMatchOutput {
  fingerprint: string;
  valueSat: number;
}
export interface MempoolMatchGroup {
  scanPoint: string;
  outputs: MempoolMatchOutput[];
}
export interface MempoolMatchSnapshot {
  rpcTipHash: string;
  observedAt: number;
  expiresAt: number;
  groups: MempoolMatchGroup[];
  pendingSpentIds: number[];
}
export interface UnconfirmedMatch {
  /** Local observation identity, never a transaction ID. */
  id: string;
  groupId: string;
  scriptPubKey: string;
  valueSat: number;
  confirmed: false;
}
export interface UnconfirmedSnapshot {
  observedAt: number;
  expiresAt: number;
  rpcTipHash: string;
  matches: UnconfirmedMatch[];
}

/** The compressed BIP352 scan point is the public salt, in transmitted byte order. */
export function prepareMempoolFingerprint(scanPoint: string): (xonly: Uint8Array) => Uint8Array {
  if (!/^(02|03)[0-9a-f]{64}$/.test(scanPoint)) throw new Error('invalid mempool scan point');
  const fingerprint = prepareTaggedHash(TAG, hexToBytes(scanPoint));
  return (xonly) => {
    if (xonly.length !== 32) throw new Error('fingerprint key must be 32 bytes');
    return fingerprint(xonly).subarray(0, 16);
  };
}
export function mempoolFingerprint(scanPoint: string, candidateScript: string): string {
  if (!isP2trScriptHex(candidateScript)) throw new Error('candidate script must be native P2TR (lowercase hex)');
  return bytesToHex(prepareMempoolFingerprint(scanPoint)(hexToBytes(candidateScript).subarray(2)));
}

/** Map wallet chain names for the existing local transaction tracker. */
export function mempoolNetwork(network: ChainNetwork): string {
  return network === 'mainnet' ? 'main' : network === 'testnet3' ? 'test' : network;
}
