# bitcoin-headers

Independent Bitcoin header verification. Depends only on the existing `bitcoinjs-lib` and internal `@bitcoindata/common` packages. No Silent Payments, HTTP, scheduling, persistence or wallet dependency.

- `parseHeader`, `verifyHeaderProof`, `compactTarget`, `expectedBits` and `checkHeaderContext`: header parsing, proof of work and contextual difficulty/timestamp checks.
- `HeaderChain`: full retained verified chain, cumulative work, checkpoint authentication and branch comparison.
- `RollingHeaderChain`: locally trusted base context and caller-bounded reorg tail. Restoring a snapshot trusts its locally committed base metadata; the raw tail is reverified.
- `commonAncestor`, `selectHeaderBranch`: compare validated branches using cumulative work, not height.

```ts
import { HeaderChain, RollingHeaderChain } from 'bitcoin-headers';

// The host chooses bounds and supplies raw 80-byte headers in order.
const policy = { maxHeight: 2_000_000, reorgDepth: 144 };
const chain = new HeaderChain('mainnet', policy);
chain.append(genesisHeader);
// Alternatively, start from independently trusted checkpoint metadata and its
// authenticated raw context (up to 11 headers, ending at the anchor).
const rolling = RollingHeaderChain.fromCheckpoint('mainnet', policy, checkpoint, rawContext);
```

The host controls retrieval, cancellation, checkpoint selection, timing and persistence. The Silent Payments client supplies its own defaults and header synchronization in `sp-light-client/headers`. Snapshots are plain data; the verifier performs no storage I/O.

Valid header work, linkage and contextual checks are not full Bitcoin consensus validation, nor proof that a single provider has shown the globally strongest chain. Header identity checks do not authenticate Silent Payments tweaks, fingerprints, spentness, or archive completeness. Signet challenge validation is not provided by a header-only verifier. Full-block/evidence verification and wallet admission remain separate responsibilities.

Build using `pnpm run build:core` from the workspace. Header tests live in `tests/`; provider bootstrap, retry and synchronization tests live in the companion client.
