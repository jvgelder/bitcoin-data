import type { RollingHeaderChain, RollingHeaderSnapshot } from 'bitcoin-headers';
import type { DecodedLightBlock } from 'sp-light-client-core/types';
import type { ArchiveIdentity } from 'sp-light-client/client';
import type { BlockProviderConfig } from '../providers/esploraClient';
import { verificationAnchor, restoreWalletHeaders } from './headerVerificationState';
import type { LightClientState } from '../wallet/types';
import type { ProviderHeaderView } from './providerHeaderView';
import { verifyWalletHeaders } from './rollingWalletHeaders';
import { verifySampledHeaders } from './sampledHeaders';

/** Evidence verification after the page's sparse pins and hash linkage have been checked.
 * No accounting or persistence is committed here; gap progress is owned by the caller. */
export function createWalletHeaderVerifier(
  archive: ArchiveIdentity,
  headers: ProviderHeaderView,
  providers: readonly BlockProviderConfig[],
  excludedOrigins: readonly string[] | undefined,
  signal: AbortSignal,
) {
  return {
    async verifyPage(
      state: LightClientState,
      blocks: readonly DecodedLightBlock[],
      saveGap?: (snapshot: RollingHeaderSnapshot) => Promise<void>,
    ): Promise<Pick<LightClientState, 'headerVerification' | 'sampledHeaderDisagreement'>> {
      const anchor = verificationAnchor(state);
      if (anchor) {
        return {
          headerVerification: await verifyWalletHeaders(
            archive,
            state.headerVerification,
            blocks,
            providers,
            excludedOrigins,
            signal,
            anchor,
            saveGap,
          ),
          sampledHeaderDisagreement: state.sampledHeaderDisagreement,
        };
      }
      const disagreement = await verifySampledHeaders(
        state,
        blocks,
        providers,
        excludedOrigins,
        headers.warnings,
        signal,
      );
      return {
        headerVerification: undefined,
        sampledHeaderDisagreement: disagreement ?? state.sampledHeaderDisagreement,
      };
    },
    async rollback(state: LightClientState) {
      const anchor = verificationAnchor(state);
      const oldHeaders = anchor && restoreWalletHeaders(state);
      let ancestor = 0;
      if (!anchor || oldHeaders) {
        for (const boundary of [...(state.walletUndo ?? [])].reverse()) {
          if (boundary.head.height > headers.height) continue;
          if ((await headers.pin(boundary.head.height, signal)) === boundary.head.hash) {
            ancestor = boundary.head.height;
            break;
          }
        }
      }
      return { ancestor, oldHeaders };
    },
    assertReplacement(oldHeaders: RollingHeaderChain | undefined, prepared: LightClientState): void {
      if (!oldHeaders || !prepared.headerVerification) return;
      const replacement = restoreWalletHeaders(prepared)!;
      if (
        replacement.chainWork <= oldHeaders.chainWork &&
        (replacement.height !== oldHeaders.height ||
          replacement.hashAt(replacement.height) !== oldHeaders.hashAt(oldHeaders.height))
      )
        throw new Error('replacement branch does not exceed previously verified accumulated work');
    },
  };
}
