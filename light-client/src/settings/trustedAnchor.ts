import { DEFAULT_TRUSTED_CHECKPOINTS } from 'sp-light-client/headers';
import { GENESIS_HASHES, compactTarget, headerWork, powLimit, type TrustedCheckpoint } from 'bitcoin-headers';
import { type ChainNetwork, asRecord, hasExactKeys, isUint32, matchesPattern, isHash32Hex } from '@bitcoindata/common';
import type { LightClientState } from '../wallet/types';

export function walletAnchor(state: Pick<LightClientState, 'network' | 'trustedAnchor'>): TrustedCheckpoint {
  return state.trustedAnchor ?? DEFAULT_TRUSTED_CHECKPOINTS[state.network];
}

export function validateAnchor(network: ChainNetwork, anchor: TrustedCheckpoint | undefined): void {
  const interval = network === 'regtest' ? 144 : 2016;
  if (
    !anchor ||
    !hasExactKeys(anchor, ['height', 'hash', 'bits', 'periodStartTime', 'work']) ||
    !Number.isInteger(anchor.height) ||
    anchor.height < 0 ||
    anchor.height > 7_999_999 ||
    anchor.height % interval !== 0 ||
    !isHash32Hex(anchor.hash) ||
    !isUint32(anchor.bits) ||
    !isUint32(anchor.periodStartTime) ||
    !matchesPattern(anchor.work, /^[1-9a-f][0-9a-f]{0,63}$/)
  )
    throw new Error('Invalid retarget-boundary checkpoint');
  const target = compactTarget(anchor.bits, powLimit(network));
  const work = BigInt('0x' + anchor.work);
  if (BigInt('0x' + anchor.hash) > target || work < headerWork(target))
    throw new Error('Invalid checkpoint proof of work');
  if (anchor.height === 0 && (anchor.hash !== GENESIS_HASHES[network] || work !== headerWork(target)))
    throw new Error('Checkpoint does not match network genesis');
}

/** The operator explicitly trusts the metadata from their own Core node. */
export function parseCoreAnchor(network: ChainNetwork, json: string): TrustedCheckpoint {
  const row = asRecord(JSON.parse(json));
  if (
    !row ||
    typeof row.height !== 'number' ||
    typeof row.hash !== 'string' ||
    typeof row.time !== 'number' ||
    !matchesPattern(row.bits, /^[0-9a-f]{8}$/) ||
    !matchesPattern(row.chainwork, /^[0-9a-f]{1,64}$/)
  )
    throw new Error('Expected verbose Bitcoin Core getblockheader JSON');
  const anchor = {
    height: row.height,
    hash: row.hash,
    bits: Number.parseInt(row.bits, 16),
    periodStartTime: row.time,
    work: row.chainwork.replace(/^0+/, ''),
  };
  validateAnchor(network, anchor);
  return anchor;
}
