# sp-light-client

Optional HTTP and wire-format companion to `sp-light-client-core`. It uses the same scanner as hosts with custom transports. It adds Cap'n Proto. No wallet state, signing, React, database or worker is required.

## HTTP and custom providers

```ts
import { LightBlockClient, scanBlock } from 'sp-light-client/client';
import { ReceiveScanner } from 'sp-light-client-core/scanning';
import { CLIENT_SCAN_POLICY } from 'sp-light-client/resources';

const lightSource = new LightBlockClient(lightUrl, { fetch: transport });
// blockSource is supplied by the host and implements BlockSource.
const scanner = await ReceiveScanner.create({ privateScanKey, spendPublicKey }, CLIENT_SCAN_POLICY, labels, signal);
const result = await scanBlock({
  lightSource,
  blockSource,
  chain,
  scanner,
  height,
  signal,
  query: { fullOutputKeys: true, includeSpentIds: false },
});
```

The host supplies an explicit fetch function and a separately verified header chain. Use independent Bitcoin evidence providers, validate identities using `verifyLightProvider` and `verifyBlockProvider`, and synchronize headers using `HeaderChain` from `bitcoin-headers` and `syncHeaders` from `sp-light-client/headers`. The latter also exports trusted-checkpoint retrieval, rolling-chain bootstrap, branch preparation and client-selected checkpoint defaults. `sp-light-client/scanning` exposes `scanVerifiedReceiveBlock` to gate observations on a verified header chain. The prototype wallet provides an Esplora adapter outside this package; see the workspace-level `examples/scan-http.mjs` for a runnable single-block workflow. The helper does not persist a wallet, synchronize all ranges, or guarantee completeness or current unspentness. Existing range/session APIs support streamed downloads and pinned synchronization.

Custom sources can implement `LightBlockSource`, `MempoolTemplateSource`, or `BlockSource` structurally. `BlockDecoder` allows worker-backed decoding. `/codec` is usable without HTTP for binary light blocks, ranges, mempool templates and spentness responses; `/codec/decode` is the narrow confirmed-block decoder and transfer/budget entry point used by decode workers; it excludes secp256k1 and mempool parsing. `/schema` exposes the generated schema. `/types` contains HTTP-specific options. Core owns decoded data structures, fingerprint matching and interpretation of advisory spentness.

## Resource policies

`sp-light-client/resources` owns response/decode limits, timeout and memory limits, default scanner work and cache limits, and header storage/reorg retention policy. The concrete counters (`CountedBudget`, `ProcessingBudget`, `ScannerWorkBudget`) preserve the existing fail-closed accounting. Pass `CLIENT_SCAN_POLICY` to core scanner construction, input verification and input-point reconstruction, and `CLIENT_HEADER_POLICY` to header-chain construction, restore, bootstrap and branch preparation. Custom hosts can supply their own policies without importing the client into core. The scanning core retains protocol field widths, full-block evidence checks and the BIP352 counter limit; `bitcoin-headers` owns header consensus validation.

Examples: `inspect-light-block.mjs`, `check-light-block.mjs`, `watch-only.mjs`. Build with `pnpm run build:core` in the workspace. The workspace packages are private for now; no npm release is made. For independent local distribution, build and pack the client, common, header and core packages and install the matching artifacts. The packed workflow requires validation with the pinned toolchain.
