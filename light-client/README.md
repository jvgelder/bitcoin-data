# SP Light Wallet

React + Tailwind browser wallet UI for the `light-server` HTTP API. The current binary contract is [PROTOCOL.md](../docs/PROTOCOL.md), with exact schema/API structure in [PROTOCOL-REFERENCE.md](../docs/PROTOCOL-REFERENCE.md).

The frontend separates reusable packages from browser application features:

```text
packages/
  common/                Dependency-free shared utilities and types
  bitcoin-headers/       Bitcoin header consensus checks and branch comparison
  sp-light-client-core/  BIP352 scanning, encoding and body verification
  sp-light-client/       Protocol codecs, resource policies and header retrieval
  wallet/                Wallet accounting and transaction construction
  bip352-wasm/           Optional native scanner, pinned secp256k1 submodule
src/
  ui/                    React provider, screens, hooks and QR controls
  wallet/                Browser wallet engine, state, keys and payment adapters
  sync/                  Synchronization, workers, reorgs and recovery
  storage/               Browser persistence, key storage adapters and snapshots
  providers/             Concrete HTTP, Esplora and fiat-rate providers
  settings/              Provider preferences, sync policy and app settings
  utils/                 Small formatting and environment helpers
```

Tests remain with their current code or harnesses during this structural refactor;
coverage ownership and deduplication are a separate step. Shared cross-language
fixtures remain at the repository root and are mounted read-only in Compose.

## Build your own wallet

Use [`sp-light-client-core`](packages/sp-light-client-core/README.md) for BIP352
scanning with your own data source, or [`sp-light-client`](packages/sp-light-client/README.md)
for the HTTP transport and protocol codec. Neither package depends on React, storage or
spending code. [`bitcoin-headers`](packages/bitcoin-headers/README.md) independently verifies header chains. The application-specific accounting and signing package lives in
[`packages/wallet`](packages/wallet/README.md).

## Wallet flow

The client now opens with a wallet-oriented flow instead of a technical UID dashboard:

1. Generate a new Silent Payment wallet: private scan key + private spend key, then download a backup.
2. Import watch-only key material: private scan key + public spend key.
3. Import a generated backup, encrypted backup, Silent Payment descriptor, or full private key material. BIP392-style `sp(spscan...)`, `sp(spspend...)`, and simple `sp(private_scan, spend)` forms are accepted by the prototype parser.
4. Import an existing wallet backup/history JSON. The import accepts labels, transactions, optional key material, and optional last online height.

After watch-only or descriptor/private-key import, the user is asked whether to apply cut-through. The toggle includes a tooltip explaining that cut-through can ignore outputs created and spent inside the selected sync window.

After history import, if no last online height is present, the user is asked for the last date/time the wallet was online. The UI estimates a scan start height around that time and automatically enables cut-through.

## Wallet screen

After setup, the wallet screen shows:

- balance at the top,
- Send and Receive buttons,
- recent transactions,
- clickable transaction rows with amount, fee, fiat estimate, date, txid, and label name.

Use the explicit Home button to return to the dashboard (or onboarding before setup). The top-right menu contains:

```text
Addresses
Backup
Labels
Settings
Import
```

## Address book, rescan and fiat display

When a scanned or pasted payment request resolves to a valid, unfamiliar Silent
Payment address, payment review offers the same add-address form as the address
book. The address is prefilled and read-only; the name is chosen by the user.
Saving is optional and does not change the payment destination or amount.

New mainnet rescan settings default to block **709,632**, and testnet3 defaults to
**2,011,968** (BIP341 activation). Signet, testnet4 and regtest conservatively
start rescans at genesis. The default-height button respects the available archive
start. Existing restored settings and normal sync cursors remain unchanged;
users can explicitly rescan earlier if the archive permits it.

Settings → Fiat display supports EUR, USD, GBP and CHF. The manual BTC rate is
used for the balance only. Alternatively, download public spot and bulk historical
prices from [mempool.space](https://mempool.space/docs/api/rest) or
[benpool.space](https://benpool.space/docs/api), two instances of the same API.
Only the chosen currency is included in history requests; the provider does not
receive individual wallet transaction timestamps, addresses, amounts or keys.
Historical estimates use the preceding price sample (at most eight days old,
allowing for weekly historical data). Missing prices are not replaced with the
current BTC rate. The quote time and source are displayed; downloaded public
prices are cached in memory until reload. No automatic third-party requests are
made, and no wallet persistence format changes. Test networks do not display
real BTC fiat values outside demo mode.

## Labels

The label editor uses folder-like paths rooted at `/`, such as:

```text
/client/invoice
/change
```

Each label keeps a stable numeric id from 1 to 100. Editing or moving the label changes the path only; the id remains the same. Label id `1` is displayed as `change` in transaction views.

## Backup and import

Backup exports key material, labels, sync metadata, and imported transactions/history. Exports can be encrypted with AES-256-GCM using PBKDF2-HMAC-SHA256.

The import page accepts:

```text
sp(spscan1q...)
sp(spspend1q...)
generated key=value backups
encrypted generated backups with passphrase
wallet backup JSON
```

The wallet-history JSON format is intentionally small and inspired by the wallet metadata backup draft linked in the issue, but it is not claiming final BIP compatibility while that draft is still evolving.

Keys are kept in browser memory only. The app does not write private key material to local storage.

## Provider settings

Settings now has separate provider lists for:

- light servers, used for `/health`, `/manifest`, `/tip`, and `/blocks/light`;
- Esplora-compatible full-block providers (prototype adapter in `src/providers/esploraClient.ts`, not part of either scanning package), used later when a light-payload hit must be confirmed against the raw Bitcoin block.

Defaults are:

```text
Light server: http://127.0.0.1:3000
Blockstream Esplora: https://blockstream.info/api
mempool.space: https://mempool.space/api
```

Each provider can be enabled/disabled, selected as primary, assigned an API key, and configured to send that key as a header, bearer token, or query parameter. Saved provider names, base URLs, enabled states, authentication placement/name, both primary selections and the selected Bitcoin network survive a reload on the same browser origin. API key values remain session-only and must be re-entered after reload. Use base URLs without embedded credentials, query strings or fragments, and do not include secret tokens in URL paths. Saved configuration does not constitute provider verification; reconnect to verify the archive and restore wallet progress. Successful automatic fallback selections follow the same primary-selection behavior and are saved. Enabled providers are tried in primary-first fallback order. Each configured provider can also be tested separately: light servers can test health/tip and light-block download, while Esplora-compatible providers can test height lookup and raw-block download.

## Sync

- Connect: `GET /health`, `/manifest`, `/tip`; a selected light and independent block
  provider disagreement is surfaced as a warning; the connected light server determines the target branch
  ([CLIENT-PROVIDER-CONTRACT.md](../docs/CLIENT-PROVIDER-CONTRACT.md)).
- Chain identity: independently cross-check genesis, archive origin, tip and saved
  cursors; sample raw-header PoW at the configured interval (default 100,000 scanned blocks) and discard samples. Optional full mode verifies contextual difficulty from a trusted anchor, persists gap progress every 100 headers and retains ten raw headers
  ([HEADER-VERIFICATION.md](../docs/HEADER-VERIFICATION.md)).
- Ranges: `GET /blocks/light?start=H` with `full_output_keys`, `cutthrough_start`
  and `include_spent_ids`, following `x-bitcoindata-next-start` to the tip
  ([SYNC-SESSIONS.md](../docs/SYNC-SESSIONS.md)). Responses stream into a
  range-scoped decode worker ([STREAMING-RANGES.md](../docs/STREAMING-RANGES.md))
  under fixed limits ([CLIENT-LIMITS.md](../docs/CLIENT-LIMITS.md)). Page boundaries and selected block hashes are
  independently checked; internal hashes and tID anchors must be continuous.
- Receive: BIP352 scanning with base, label and change keys; a fingerprint match
  or a tracked spent-tID match downloads the full block once. Negative light
  blocks advance coverage without a body. Ordinary receive sync trusts scan
  points and does not download parent transactions; spendability depends on
  complete key-path spent IDs
  ([RECEIVE-SCANNER.md](../docs/RECEIVE-SCANNER.md),
  [RECEIVE-INPUT-VERIFICATION.md](../docs/RECEIVE-INPUT-VERIFICATION.md),
  [RECOVERY.md](../docs/RECOVERY.md)).
- Reorgs: roll back up to ten retained blocks; deeper forks trigger archive-origin replay
  ([REORG-REPLAY.md](../docs/REORG-REPLAY.md)).
- Engine: sync, mempool checks and persistence run in an app-level wallet
  engine (`src/wallet/walletEngine.ts`), not in React components; the provider
  only subscribes to it.
- Pending: `/mempool/template` about every 30 s while idle, in visible tabs, and
  in hidden tabs when payment notifications are on; unconfirmed observations
  never count toward balance or coin selection
  ([PENDING-TRANSACTIONS.md](../docs/PENDING-TRANSACTIONS.md),
  [MEMPOOL-TEMPLATES.md](../docs/MEMPOOL-TEMPLATES.md)).
- Persistence: wallet observations, history, labels and reservations in one
  bounded atomic IndexedDB record per scope; keys stay in memory
  ([WALLET-PERSISTENCE.md](../docs/WALLET-PERSISTENCE.md)).
- Recovery and sharing: full, birthday and offline-gap modes, public QR subsets
  ([RECOVERY-SHARING.md](../docs/RECOVERY-SHARING.md)); independent receive audit
  ([RECEIVE-RANGE-AUDIT.md](../docs/RECEIVE-RANGE-AUDIT.md),
  [RECEIVE-AUDIT-COVERAGE.md](../docs/RECEIVE-AUDIT-COVERAGE.md)).

## Notifications and background check

Settings › App behavior has three switches, all off by default:

- **Payment notifications**: while the app is open (also in a background tab),
  one local notification per new incoming payment: once when it shows up as
  pending, once when it confirms. Starting the app, restoring a backup and
  rescans of history older than 6 blocks never notify. Works in Chrome, Edge,
  Firefox and Safari wherever the browser grants notification permission.
- **Show amounts in notifications**: off by default, notifications only say
  "Open the wallet for details." so nothing appears on a lock screen.
- **Check for new blocks while closed**: Periodic Background Sync (Chrome, Edge,
  Samsung Internet; Chrome requires the app to be installed). The service worker
  has no scan key and scans nothing: it fetches `/tip` from the light server
  and, if there are blocks the open app has not seen, posts one generic "New
  blocks to check" reminder until the app is opened again. It stores only the
  network, the light server URL/API key and the last seen height
  (IndexedDB `sp-light-client.background`). Firefox and Safari show the switch
  as unavailable; everything else works the same there.

There is no web push: block events would be too frequent and would need a
server that knows which clients to wake.

Open acceptance work is in
[OPEN-TASKS.md](../OPEN-TASKS.md).

## Run

```bash
cd light-client
corepack enable
pnpm install
pnpm dev
```

The wallet is a client-rendered SPA. Vite serves source modules in development; the
production build is a static bundle in `dist/`. No server-side rendering is used.

If source modules fail to load after replacing the checkout, stop Vite, install the
locked dependencies with `pnpm install --frozen-lockfile`, and restart with
`pnpm dev --force`. Check the first failing request in the browser's Network tab
and the Vite terminal for the actual error. If a production PWA was previously
installed on the same origin, unregister its service worker and reload. Do not
clear site storage or IndexedDB, which can contain wallet data.

By default, the light-server provider is `http://127.0.0.1:3000`. For a remote server, open Settings and set the direct light-server URL. The remote server must allow browser requests from the client origin.

## Run with Podman

```bash
cd light-client
podman compose up --build dev
```

Open:

```text
http://127.0.0.1:5173
```

If host port `5173` is already in use:

```bash
LIGHT_CLIENT_HOST_PORT=5174 podman compose up --build dev
```

Open:

```text
http://127.0.0.1:5174
```

Usually leave `LIGHT_CLIENT_CONTAINER_PORT` at its default. Configure the light server and block providers from the in-app Settings page. `docker compose up --build dev` works the same way.

On start the container syncs dependencies with the lockfile, builds all three client workspace packages and watches their sources. Dependencies and the built package live in named volumes, not in your checkout; `podman compose down -v` resets them. Demo mode (Settings, or "Enable demo mode" during onboarding) needs no light server.

## Build

```bash
pnpm build
```

## Lint

```bash
pnpm lint        # zero warnings allowed
pnpm lint:fix    # apply safe autofixes
```

`eslint.config.js` uses typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`
(type-aware, via the tsconfigs plus `tsconfig.eslint.json` for config/type-test files),
`eslint-plugin-react-hooks` (React Compiler rules), `@eslint-react` and
`eslint-plugin-react-refresh` for `.tsx`. Tests/benches relax only the `no-unsafe-*`
family and stub-related rules. Each disabled rule carries its reason in the config.

## Send and receive flow

The wallet dashboard now opens dedicated `Send` and `Receive` pages.

Send flow:

- scan or paste a `bitcoin:` URI,
- scan or paste a BIP73 payment request URL,
- type a p2tr, p2wpkh, p2wsh, p2sh, or p2pkh address plus an amount in sats or BTC with up to 6 decimals,
- BIP73 URLs are fetched with `Accept: text/uri-list`, and the first returned Bitcoin URI is used,
- when pasting a `bitcoin:` URI, automatically fill the amount and note/message from the request,
- review destination address, amount, note, selected label, and fee rate,
- create an unsigned PSBT,
- parse signed PSBTs from base64 or hex using PSBT magic-byte detection,
- show the unsigned PSBT as a QR and as base64 text,
- scan or paste a signed PSBT only,
- verify the signed PSBT outputs match the original PSBT output plan before broadcast,
- inspect PSBTv2/BIP375 Silent Payment ECDH-share and DLEQ fields when a signed PSBT is scanned,
- broadcast through the configured Esplora provider fallback list using `POST /tx`.

The send flow constructs frozen PSBTv2 plans for ordinary and `sp1...`/`tsp1...` recipients with automatic label-0 Silent Payment change. Full-private wallets generate ECDH shares/DLEQ proofs locally and sign with explicit ALL. Watch-only wallets can export incomplete plans and import proven, signed completion under the bounded field profile. Recipient codes, amounts, inputs, fee and scripts are pinned and signatures rechecked before broadcast. See [BIP375-SENDING.md](../docs/BIP375-SENDING.md).

Transaction details offer real RBF from transaction details: preserve inputs and recipients, reduce verified label-0 change, re-sign ALL locally or offline, then save intent/reservations before sending. Failed replacements retain exact bytes and can be retried after reload; later attempts can be bumped again. Known conflicts/descendants and inadequate change fail closed, and node policy can still reject the transaction. See [RBF-REPLACEMENTS.md](../docs/RBF-REPLACEMENTS.md).

`Sign locally` is enabled for verified scanner-owned BIP352 inputs and full-private wallet keys. It recomputes output-key derivations, checks Schnorr witnesses and stages a separate Send action. Pending intent and exact reservations must save before broadcast. See [LOCAL-SIGNING.md](../docs/LOCAL-SIGNING.md) for the current input, change and offline-signing limits.

Receive flow:

- select a wallet label,
- generate the BIP352 Silent Payment address from the wallet public scan key and labeled public spend key,
- show the address as a QR and as text.

The `/change` label is not offered as a receive label. It is reserved for wallet change handling.

## Demo mode

Demo mode can be enabled from the start screen or from Settings. It loads a deterministic demo Silent Payment wallet, example transactions, and fake spendable UTXOs so Send, Receive, PSBT display, label-based coin selection, and transaction detail screens can be exercised before the real scanner/import path has produced wallet-owned UTXOs.

In demo mode:

- the transaction list contains clickable sample transactions;
- Settings can try to fetch a recent Esplora block sample and turn a few public block outputs into fake wallet UTXOs, falling back to local demo examples;
- Receive shows a valid demo Silent Payment address for the selected label;
- Send can create unsigned PSBTs from fake UTXOs grouped by wallet label, including UTXOs derived from the downloaded block sample when available;
- a synthetic unconfirmed RBF transaction spends one of those fake demo UTXOs;
- the RBF panel can build a replacement by subtracting extra fee from the change output. Demo RBF replacements are recorded locally and are not broadcast to the network.

Demo UTXOs and demo RBF transactions are not wallet-owned coins and should not be treated as spendable mainnet funds.

## Send flow

The Send page is split into three modes: Scan, Enter, and Paste.

- Scan detects bitcoin URIs, BIP73 URLs, Silent Payment addresses, and PSBT v0/v2 content.
- Enter accepts a standard Bitcoin address or Silent Payment address plus an amount.
- Paste accepts a raw address, bitcoin URI, BIP73/payment URL, Silent Payment address, or PSBT text.

The composer shows slow, fast, and custom fee-rate choices, plus spendable outputs grouped by stable label id. Label 1 is displayed as `/change`.

The PSBT flow creates an unsigned PSBT, displays it as QR/base64, then accepts a signed PSBT. Before broadcast, the client verifies the original payment intent, full BIP375 derivation where applicable, signatures and current selected coins.

Labels menu:

- uses `/` paths, for example `/change` or `/client/invoice`;
- each label row shows current spendable balance, total transaction volume, net delta, and current confirmed UTXO count;
- label ids remain stable when paths are edited or moved.

## Spending

Frozen PSBTv2 plans for ordinary and `sp1...`/`tsp1...` recipients with label-0
Silent Payment change; local signing for full-private wallets, PSBT export for
offline signers; RBF from transaction details
([BIP375-SENDING.md](../docs/BIP375-SENDING.md),
[LOCAL-SIGNING.md](../docs/LOCAL-SIGNING.md),
[RBF-REPLACEMENTS.md](../docs/RBF-REPLACEMENTS.md),
[BIP375-VECTORS.md](../docs/BIP375-VECTORS.md)). Pending intents and
reservations are saved before broadcast and never unlock on a timeout
([PENDING-TRANSACTIONS.md](../docs/PENDING-TRANSACTIONS.md)).

## Client packages

`pnpm build:core` builds common, headers, scanning core, HTTP and the private wallet package in dependency order.
`pnpm test` runs both workspace package and application unit tests. Use `pnpm test:core-unit` only
for a package-only run; CI does not repeat it. `pnpm test:core-package` exercises public ESM imports,
dependency boundaries and CLI examples. See the package READMEs above
and [REUSABLE-COMPONENTS.md](../docs/REUSABLE-COMPONENTS.md).

## Test ownership

- `packages/*/tests/`: behavior owned by a workspace package. Keep pure scanning and input reconstruction
  tests in the core; use independent test policies rather than importing concrete client budgets.
- `src/**/*.test.ts`: application behavior, including storage, wallet orchestration, workers and provider integration.
- `tests/`: package-consumer checks, cross-package integration, browser acceptance and shared test support.
- `bench/`: performance and benchmark harness contracts, not a second protocol fixture suite.
- `packages/bip352-wasm/tests/` and `extension/test.c`: native ABI and cryptographic tests.

Shared Rust/TypeScript wire fixtures remain in the repository-level `tests/fixtures/` directory.
Independent vectors, false-positive recovery, malicious spentness claims, and wallet atomicity tests
are retained even when they exercise more than one component.

## Checks

```bash
pnpm test                 # package and application unit tests, service worker, protocol assets
pnpm typecheck
pnpm lint
pnpm build && pnpm test:worker-bundle
pnpm measure:transfers
pnpm bench:test           # see ../docs/WALLET-BENCHMARKS.md
pnpm exec playwright install --with-deps chromium && pnpm test:browser
python3 ../tests/check_protocol_docs.py --bindings-check   # from a checkout with capnp
```

The generated `packages/sp-light-client/src/generated/light.ts` contains only the
public [LightBlock schema](../server/schema/light.capnp). The private stored-block
schema belongs to the archive and is not generated for the client.

## Protocol documentation

Learn more opens `public/protocol/reference.html` in a separate tab. The generated static HTML combines the wallet integration guide, OpenAPI endpoints and binary schema. The original source documents are still available from its toolbar.

The existing Python protocol documentation generator renders the page before deployment, using only the standard library. The reference contains no JavaScript, iframe, CDN renderer or automatic external resource requests. Its restrictive Content Security Policy prohibits scripts, and it remains readable offline. No new package, dependency version or lockfile change is required.

Vite serves all four files in development and copies them into the production bundle. The client can run from a standalone directory or its Docker container without importing files from the server source tree. From the repository root, run `python3 tests/check_protocol_docs.py --write` after changing the canonical guide, OpenAPI specification or public schema. The default read-only check in CI rejects stale copies or a stale reference. The generated files are excluded from Prettier.

## Client-stage validation gate

Use the pinned pnpm version and frozen lockfile. Run every command from this directory; the production build must precede the compiled worker test. Remove the workspace package outputs before each gate command to ensure it does not depend on an earlier core build. Leave the application `dist/` intact for `test:worker-bundle`.

```sh
for check in test test:core-package test:receive-audit bench:test bench:typecheck build test:worker-bundle lint typecheck format:check; do
  rm -rf packages/*/dist
  pnpm run "$check" || exit 1
done
node tests/generate-fixed-fingerprint-fixtures.mjs --check
# When the Playwright engines are installed:
pnpm run build:core
pnpm test:browser
```

Run `pnpm format` after edits and `pnpm format:check` before committing. Prettier 3.6.2 is pinned in the lockfile. The `Client CI` GitHub Actions workflow runs five independent jobs on pull requests targeting `main`, pushes to `main`, and merge-queue checks: `Client Prettier`, `Client ESLint`, `Client Typecheck`, `Client Tests`, and `Client Build`. Require all five status checks in the `main` branch protection rule or ruleset. Tests include the read-only fixture check; the build job checks the production worker bundle. Browser tests still require a separate run with installed Playwright browsers. Do not upgrade dependencies to make a local toolchain work. Backend formatting and tests belong to separate backend validation.

### Synchronization progress and diagnostics

The wallet-wide synchronization panel reports committed scan height, target height,
progress and the active stage. Start connects providers when necessary; Stop
cancels in-flight work and pauses automatic scanning until explicitly restarted.
The last-page details and browser console (`Wallet sync page`) report actual
light-range body bytes, HTTP header/body wait, decoder worker round-trip time,
other request/framing overhead, verification, wallet scanning (including any
full-block retrieval), and asynchronous storage completion. Storage may overlap
the next page and is not additive to the other timings. Header wait includes
server processing, and decoder time includes worker scheduling; these are wall
times, not CPU profiles. No wallet keys or payloads are logged.

The client reuses the verified light provider for the scan; a failed request
re-enters provider verification before using a fallback. Historical pages ending
at least ten blocks below the pinned target omit additional tip polls while
retaining height/hash continuity and configured header verification. Cut-through
responses still require matching snapshot metadata because volatile spends can
filter historical receives. Snapshot conflicts trigger bounded automatic retry
from the last published page. Atomic reorg replay retains its frozen snapshot
and may need to restart if that snapshot changes. An unavailable or unsupported
mempool template is reported separately from confirmed synchronization.

### Confirmed receive-scanner performance (Stages 151–154)

Confirmed historical synchronization uses one to four session-local dedicated
receive workers (one fewer than the browser's reported logical core count,
clamped to 1–4; two if unavailable). Each loads the existing tiny-secp256k1 WASM
implementation and initializes only the scan key, public spend key and labels.
Worker creation/readiness failure falls back to the local scanner; failures after
readiness reject the page. Stopping synchronization terminates all workers and
cancels the next-page request. The reusable core has no Worker dependency.

Each worker has at most one outstanding block. Idle workers receive the next
block immediately, with at most 32 dispatched but unconsumed block plans.
Candidate results may complete out of order, but are consumed in canonical order by the existing full-block
verification, tID and wallet accounting path. No decoded buffers are detached
from the accounting path. Confirmed fingerprint matching uses numeric 32-bit
values decoded directly from owned binary fingerprints; the separate 128-bit
mempool fingerprint format is unchanged. The forward cryptographic path caches
uncompressed spend points for every existing label, derives one uncompressed
generator point per counter, and uses the returned compressed candidate bytes
without wrapping or copying them. The counter and fingerprint digest storage
are reused while cached tag and block-prefix hash states are cloned per digest.
Spent streams are omitted from receive worker requests; they are used by wallet accounting. The local scanner yields after a time slice; dedicated
workers do not yield to browser timers during a probe. Explicit audit/mempool
budgets and all structural/byte limits remain in place.

One additional historical range is downloaded/decoded ahead during scanning.
The prefetched page is checked and applied only after the current page; replay
and audit remain serial, and download-ahead is disabled near the pinned tip.
Peak retained range memory can therefore include two byte-bounded ranges.

The `Wallet sync page` console entry and last-page timing panel report worker
count, initial readiness cost, actual receive-probe wait, other ordered
application time, prefetch lead time, and counts/timings for shared secrets,
derivations and fingerprints. `probeProfile` timings are sums across workers,
not wall time; do not add them to page wall-clock time. No secret values are
logged. Stage 154 also separates tagged hashing, generator multiplication,
forward point addition, fingerprint hashing/lookup and worker dispatch,
round-trip and idle estimates (not CPU counters). `pnpm test:browser` compares
profiled and unprofiled local scans and one, two, four and eight actual workers
on the same synthetic uneven-block workload with all default labels. It checks
identical plans, cancellation, initialization and warm-run timings. It is not a
mainnet performance benchmark.

### Receive worker initialization (Stage 152)

Receive workers are bundled as ES modules so asynchronous WASM imports can
complete in production as well as development. The worker installs its message
handler before importing the scanner, then reports module-load and scanner-init
failures with the worker number and stage. The progress panel and page timings
show a local-scanner fallback explicitly. No private spending keys or request
payloads are included in diagnostics.

The browser suite builds a temporary production fixture with the application's
Vite configuration and runs the same receive vectors and one/two/four/eight-worker
benchmark in both modes. To test the two affected desktop engines:

```sh
WALLET_BROWSER_TARGETS=chromium,firefox pnpm test:browser
```

A successful build alone does not establish that the WASM-backed worker loads
and completes a scan in a browser.

## Experimental native BIP352 receive backend

The default is still the pinned `tiny-secp256k1` reference scanner. The optional
native backend uses the pinned libsecp256k1 PR #1912 Git submodule. No npm
dependency changes. Initialize the submodule from the repository root, then
install an existing Emscripten SDK and run the following from `light-client`:

```sh
git submodule update --init -- light-client/packages/bip352-wasm/secp
```

```sh
make -C packages/bip352-wasm test vectors bindings
make -C packages/bip352-wasm install-wasm
pnpm dev
```

Open the wallet with `?receiveBackend=native` (append `&receiveBackend=native`
if there is already a query). The generated `public/native-bip352/scanner.mjs`
and `scanner.wasm` must be deployed together. They are intentionally not cached
by the service worker or checked into the source archive. A failed native
initialization or derivation fails the sync rather than silently switching
backends or interpreting failures as misses. Remove the query to return to the
reference backend. The default worker maximum remains four.

Only confirmed truncated-fingerprint candidate discovery uses native batching.
Full-key probes, exact block verification, mempool, spending and accounting use
the existing paths. The core accepts a host-owned batch context; the worker
loads the module and provides entropy. All configured labels, including base and
change, share the same ordered points and scalar materialization as the reference
receiver. Batches are capped at 128 tweaks and 4,096 candidate points per round.
Native shared secrets are cleared after each batch, and worker termination releases
the isolate. Native `sharedSecretMs` and `deriveMs` include batch operations;
`sharedHashMs`, `generatorMs` and `pointAddMs` do not break down native arithmetic.
The page log includes `receiveBackend`. Full-key blocks still use reference timings.

Run the actual browser comparison (both backends, same workload, 1/2/4/8 workers,
full-key fallback, cancellation and all receiver fixtures):

```sh
WALLET_NATIVE_BIP352=1 WALLET_BROWSER_TARGETS=chromium,firefox pnpm test:browser
```

Native C tests and binding ABI mock tests do not establish correctness in WASM.
This backend remains experimental; do not use real wallet scan keys until actual
browser parity and a WASM side-channel review have been completed. The native package pins PR #1912 at
`f511b056321dd74db851128913a13e43b1a6f439`; see its README for provenance. No server, schema or persistence changes are required.
