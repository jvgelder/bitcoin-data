# sp-light-client-core

Transport-independent Silent Payments scanning and Bitcoin evidence verification. No HTTP, Cap'n Proto, React, wallet database or private spend key is required. The package uses the existing versions of `bitcoinjs-lib`, `tiny-secp256k1` and `@noble/hashes`.

## API

- `/crypto`: BIP352 scan points, label derivation, addresses and shared curve primitives.
- `/fingerprints`: bit-packed fingerprint decoding without loading elliptic-curve crypto.
- `/scanning`: decoded-block probes, exact output matching, input classification, confirmed and mempool scanning, receive input verification.
- `/types`, `/network`: decoded data and Bitcoin/Silent Payments network mapping. Shared network names and types come from `@bitcoindata/common`.
- `/encoding`, `/hash`: Bitcoin and protocol format utilities (hashing does not load curve arithmetic). Generic bytes, validation, cancellation and work interfaces live in `@bitcoindata/common`.

For a host that supplies decoded light blocks, Bitcoin evidence, and a `ScanPolicy` named `policy`:

```ts
import { ReceiveScanner, scanReceiveBlock, verifyFullBlock } from 'sp-light-client-core/scanning';

const scanner = await ReceiveScanner.create({ privateScanKey, spendPublicKey }, policy, labels, signal);
// The host first checks light-block identity against its selected header chain.
const observations = await scanReceiveBlock(
  light,
  scanner,
  async () => verifyFullBlock(light, await fetchRawBlock()),
  signal,
);
```

Keys are hex strings. `labels` is an array of BIP352 label indices; change label zero is always scanned. The host selects and validates its header chain separately, using `bitcoin-headers` if desired. `fetchRawBlock` returns the full Bitcoin block as bytes,; it is not invoked for a negative candidate probe. `scanner.probe(light, signal)` provides candidates only; they are not wallet credits. `computeReceiveScanPoint(tx, prevoutScripts, policy, signal)` handles input classification for a parsed Bitcoin transaction with all previous scripts; `calculateScanPoint(outpoints, eligiblePublicKeys)` accepts already-classified compressed keys and returns a compressed point or null for an ineligible sum. Include all input outpoints in the input hash. See `examples/scan-supplied-block.mjs` for a host adapter.

The caller selects a verified header branch and supplies independent evidence. The archive supplies scan points and spent IDs. Exact body matches do not prove the input-derived scan point or archive completeness. Unspentness relies on the complete spent-ID stream. Persist observations and reconcile spentness, coverage and reorganizations in the host wallet. Supply bounded work counters, deadlines, cache and label limits through `ScanPolicy`; the core does not select client resource limits. The companion package exports `CLIENT_SCAN_POLICY` from `sp-light-client/resources`. A custom transport host may provide its own implementation without importing the client. Header-gated scanning is available separately from `sp-light-client/scanning`.

### Decoded block fingerprint bytes

`DecodedLightBlock.truncated_output_hashes` is a `Uint8Array` as of Stage 154, not a hexadecimal string. Hosts constructing decoded blocks must supply binary fingerprint bytes (an empty `Uint8Array` in full-key mode). Pass the byte array directly to the fingerprint decoder; do not hex-decode it again. The wire encoding has not changed.

## Native BIP352 bindings

`src/crypto/bip352.ts` encapsulates the input-key sum, input hash and label tweak; `src/crypto/bip352Receiver.ts` encapsulates ECDH, output derivation, label matching and spending tweak recovery. The block and mempool scanner uses these operations rather than implementing curve arithmetic itself. Replace those operations with upstream tiny-secp256k1 equivalents when available; preserve the BIP352 vectors, sequential k behavior, arbitrary labels, adaptive matching strategy and resource bounds. The optional experimental native batch backend is supplied by the frontend host through the receive probe interface; the core package does not load a second WASM module itself. The existing receiver remains the reference implementation.

## Build and distribution

From the `light-client` workspace, install using the pinned pnpm version and frozen lockfile, then run `pnpm --filter @bitcoindata/common build` and `pnpm --filter sp-light-client-core build`. The manifest currently marks this package private; it is not published. Built ESM and declarations are exposed via package exports. Use workspace links or a locally packed artifact (`pnpm --filter sp-light-client-core pack` after build; packaging must be validated with the pinned tooling). Consumers using our server's wire protocol can separately import `sp-light-client/codec` or the supplied HTTP client.

The `encoding/` modules own protocol/Bitcoin format helpers, `crypto/` owns cryptographic operations, and `scanning/` implements BIP352 scanning and full-block evidence verification. The core depends on `@bitcoindata/common` but not on `bitcoin-headers` or `sp-light-client`. Concrete resource budgets and defaults live in the companion client. Decode-only workers use the narrow `/encoding`, `/hash` and `/fingerprints` exports and shared common helpers without loading elliptic-curve arithmetic.
