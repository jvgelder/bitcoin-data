# @bitcoindata/bip352-wasm — upstream light-client extension

Experimental confirmed fingerprint backend, based on libsecp256k1 PR #1912
at `f511b056321dd74db851128913a13e43b1a6f439` (the approved native dependency
revision). No changes to the existing tiny-secp256k1 dependency.

The Git submodule at `secp/` is the only secp256k1 source dependency. It is not
vendored or modified. The package uses the upstream Silent Payments counter
scalar function and constant-time curve primitives, adding batched shared-secret
preparation, persistent contexts, arbitrary counters and compressed candidates.
The upstream public k=0 API is the parity oracle; using it for each candidate
round would repeat the shared-secret multiplication and lose compressed parity.
The extension now also filters protocol-specific truncated fingerprints for small
output groups. Exact verification, candidate accounting, advisory spentness,
and counter progression remain in the application's shared receive core. The
TypeScript bindings have a single source in this package.

This extension includes internal headers via the upstream secp256k1 translation
unit; the API is deliberately tied to the exact Git revision. A future upstream
batch API can replace the extension without changing the app-facing ABI.

From the Git repository root:

```sh
git submodule update --init -- light-client/packages/bip352-wasm/secp
```

If starting from the distributed ZIP instead of applying the Git patch, the ZIP
cannot encode a Git gitlink. In a new repository at the extracted root, use:

```sh
git init
git add .
git update-index --add --cacheinfo 160000,f511b056321dd74db851128913a13e43b1a6f439,light-client/packages/bip352-wasm/secp
git submodule update --init -- light-client/packages/bip352-wasm/secp
```

The Stage 163 Git patch relocates the mode-160000 gitlink from the old native
folder. Deinitialize the old checkout before applying the indexed patch, then
initialize the new path. ZIP archives still require the registration above
if starting from scratch. Build checks
reject an unpinned or modified submodule checkout. No network access is needed
for subsequent builds once the submodule is initialized.

## Build and test

From `light-client/` in a normal Git checkout, compile using the dedicated
Emscripten service (no Node.js or Emscripten on the host):

```sh
podman compose run --rm wasm
```

The service uses `docker.io/emscripten/emsdk:4.0.10`, mounts the repository root
so the submodule's relative Git metadata resolves, and mounts `.git` read-only.
Git optional locks are disabled during revision verification. Both containers
use a shared SELinux label (`:z`); recreate an existing dev container after
changing Compose mounts. The build writes `public/native-bip352/scanner.mjs` and
`scanner.wasm`. Rebuild both assets after updating this package; the older ABI
cannot be used with the new bindings. Restart Vite and hard-refresh the browser
before enabling `?receiveBackend=native`.

From `light-client/packages/bip352-wasm/`, with the required tools available in a
container:

```sh
make test       # C parity tests (no benchmark)
make verify     # libsecp256k1 VERIFY checks
make sanitize   # ASan + UBSan
make vectors    # independent Python fixture and native fingerprint oracle
make bindings   # dedicated tsconfig, uses light-client/node_modules/.bin/tsc
make benchmark  # optimized upstream vs cached-scalar variant, same inputs
make benchmark-matrix  # also compare forced int64 and int128-struct arithmetic
```

The binding tests require the project's pinned dependencies to be installed in
the dev container. They exercise a mock ABI including memory growth, not real
WASM arithmetic. `make install-wasm` remains available with a local SDK, but
using the Compose service avoids host tooling and broken relative Git paths.

### Scalar multiplication experiments

The default is the pinned upstream `ecmult_const_gej` path. The optional
`CACHE_SCAN_SCALAR=1` variant moves scalar adjustment, GLV decomposition and
signed-digit extraction into context initialization. It uses the same fixed
loop, point-dependent precomputation, and constant-time table lookup macro as
the pinned upstream routine. The cached digits are sensitive and are wiped on
context destruction. Do not enable this on real scan keys before reviewing
side channels; correctness tests do not establish constant-time behavior.

Compare these builds **one at a time** using the same browser, block range,
worker count and labels. Rebuild and restart between variants:

```sh
podman compose run --rm wasm make -C packages/bip352-wasm install-wasm
podman compose run --rm wasm make -C packages/bip352-wasm install-wasm SECP_FLAGS=-DUSE_FORCE_WIDEMUL_INT64
podman compose run --rm wasm make -C packages/bip352-wasm install-wasm CACHE_SCAN_SCALAR=1
podman compose run --rm wasm make -C packages/bip352-wasm install-wasm CACHE_SCAN_SCALAR=1 SECP_FLAGS=-DUSE_FORCE_WIDEMUL_INT64
```

`SECP_FLAGS=-DUSE_FORCE_WIDEMUL_INT128_STRUCT` is another experimental option;
`WASM_FLAGS` controls the compiler optimization flags (default `-O3`). No
arithmetic configuration is forced by default. In the native benchmark the
public `ec_pubkey_tweak_mul` path performs a different, variable-time
multiplication. It is measured for diagnosis only, never selected for secret
scan-key multiplication. The application's reference path calls
`tiny-secp256k1.pointMultiply`; its exact compiled implementation was not
verified here. Native x86-64 results cannot predict WASM arithmetic performance.

In the frontend container, run the browser parity/benchmark suite against
both backends after rebuilding:

```sh
WALLET_NATIVE_BIP352=1 WALLET_MAINNET_SIZED=1 WALLET_BROWSER_TARGETS=chromium,firefox pnpm test:browser
```

Omit `WALLET_MAINNET_SIZED=1` to skip the optional large paired benchmark.
See [wallet benchmarks](../../../docs/WALLET-BENCHMARKS.md) for recorded operator
browser timings and the remaining task 60 acceptance requirements.

The synchronization profile reports native batch count (tweaks / batches is
mean occupancy), native filtered derivations and native fingerprint elapsed
time. JavaScript hash/lookup timings cover the reference and fallback path.
Large groups retain the existing Set-based matcher; a round containing any
row with more than eight fingerprints uses the fallback for that whole round.

## API

See `extension/sp_scan.h` and `src/nativeScanner.ts`. The Stage 1 experimental
ABI has been replaced in place; there is no compatibility wrapper.

* Create one scanner per worker with its scan secret, packed compressed
  labeled spend public keys (including base and change), and batch capacity.
  Context creation uses a random seed for generator context blinding.
* `prepare(tweaks)` computes shared secrets once for a packed array of
  compressed points. The resulting shared secrets stay in the native context.
  Any replacement, including an invalid one, invalidates the preceding batch.
* `derive(rows, counters)` accepts parallel arrays of active row indices and
  counters. The result is packed in request order, then label order, with 33
  bytes per candidate (compressed key including parity). Use the last 32 bytes
  for x-only output matching. Retain the complete key for a match.
* `deriveMatches(rows, counters, blockHash, fingerprints)` derives and filters
  entirely inside WASM memory for groups of at most eight fingerprints. The
  `blockHash` argument is in wire byte order; fingerprints are unsigned 32-bit
  values. Only compact ordered match records (index, fingerprint, compressed
  key) cross into JavaScript. The core independently checks returned matches
  against its hash function. Nonmatching candidates are still compressed in
  WASM scratch memory, then wiped rather than copied to JavaScript.
* `spendingScalar(row, counter)` materializes the shared-secret scalar only on
  match. It is not the final spending tweak for a labeled output: add that
  label's scalar modulo curve order (zero for the base unlabeled key). Do not
  add the private spend key in the scanner.
* `clear()` wipes prepared shared secrets; `destroy()` releases and wipes the
  owned sensitive memory. `sharedSecret(row)` is for diagnostics only.

Example (inside a worker; `module` is the loaded Emscripten instance):

```ts
const scanner = new NativeScanner(module, scanKey, packedSpendPoints, 128);
try {
  scanner.prepare(packedTweaks); // e.g. three compressed scan points
  const first = scanner.derive(Uint32Array.of(0, 1, 2), Uint32Array.of(0, 0, 0));
  // Match first against outputs/fingerprints. If only row 2 matched and still
  // has eligible outputs, advance row 2; no shared-secret multiplication.
  const next = scanner.derive(Uint32Array.of(2), Uint32Array.of(1));
  // On a confirmed candidate match, recover its spending scalar as needed.
} finally {
  scanner.clear();
  scanner.destroy();
}
```

Counter progression, K_max=2323, output count limits, work budgets, duplicate
output/tie semantics, fingerprint collision handling and exact block verification
are the caller's responsibility. The fixture test mirrors the Stage 154 exact
script scanning policy. On a derivation failure, never treat it as an empty
result. Stop the batch or retry individual rows with the existing reference
receiver and propagate any remaining exceptional error. Native preparation
failure leaves no valid rows. Native derivation failure never exposes a result
through the TypeScript wrapper. The C ABI assumes nonoverlapping valid caller
buffers of the documented lengths. Do not expose raw exports to untrusted callers.

## Arithmetic and security

Uses upstream ecmult_const_gej, ecmult_gen_gej, gej_add_ge and
constant-time ge_set_all_gej batch normalization. The extension delegates
BIP352 counter scalar hashing to the upstream silentpayments module.
Stage 2 adds compressed candidate parity, cached compressed shared secrets,
selected-row derivation and a separate on-match scalar calculation. Intermediate
scalar and field scratch are wiped as before; cached shared points are cleared on
replacement/destruction. This does not guarantee erasure of compiler temporaries,
JS copies, or stale memory following a runtime trap. No claim of audited
constant-time WASM. Review compiler output, side channels and failure handling
before deploying against real scan keys.

## Validation

The native tests include comparisons against the upstream PR #1912 public
light-client API at counter zero, compressed-key/scalar comparisons, exceptional
infinity handling, selected-row reuse and official receiver fixtures. Run the
suite against the pinned checkout before use. The user has successfully run Stage 157 in the browser. Stage 159 changes the
ABI and adds native filtering, optional cached scalar preparation, and bounded
worker reuse; these changes require fresh browser parity tests and performance
measurements. The wallet engine retains at most one idle pool for two minutes,
closing it on abort, failure, key/label/connection changes, explicit stop and
engine shutdown. Secret-derived prepared batches are cleared after each probe.
Side-channel review remains required.
