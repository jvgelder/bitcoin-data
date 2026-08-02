import { CLIENT_HEADER_POLICY } from 'sp-light-client/resources';
import { RollingHeaderChain } from 'bitcoin-headers';
import { walletAnchor } from '../settings/trustedAnchor';
import type { LightClientState } from '../wallet/types';

/** Select the optional contextual verifier; sparse chain pins apply in either mode. */
export function verificationAnchor(state: Pick<LightClientState, 'network' | 'trustedAnchor' | 'appSettings'>) {
  return state.appSettings.fullHeaderVerification ? walletAnchor(state) : undefined;
}

export function needsHeaderReplay(state: LightClientState): boolean {
  return Boolean(verificationAnchor(state) && state.local.lastHeight != null && !state.headerVerification);
}

export function restoreWalletHeaders(
  state: Pick<LightClientState, 'network' | 'trustedAnchor' | 'headerVerification'>,
): RollingHeaderChain | undefined {
  return state.headerVerification
    ? RollingHeaderChain.restore(state.network, CLIENT_HEADER_POLICY, walletAnchor(state), state.headerVerification)
    : undefined;
}

export function verifiedWalletCheckpoint(state: LightClientState): LightClientState['headerCheckpoint'] {
  const chain = verificationAnchor(state) && restoreWalletHeaders(state);
  if (chain) return { height: chain.height, hash: chain.hashAt(chain.height), work: chain.chainWork.toString(16) };
  return state.local.lastHeight != null && state.local.lastBlockHash
    ? { height: state.local.lastHeight, hash: state.local.lastBlockHash }
    : undefined;
}
