# bitcoin-data

Silent Payments (BIP352) light client stack: an indexer that turns Bitcoin Core
blocks into compact per-block light data, a server that serves it, and a browser
wallet that scans it and verifies receive and tracked spend matches against full
blocks. Ordinary sync trusts the archive’s scan points and complete key-path
spend stream, and cross-checks selected hashes with an independent Bitcoin
provider. Plus shared Rust block-source crates and offline statistics tools.

```text
Bitcoin Core ──▶ light-server (indexer + shared RAM/disk store + HTTP) ──▶ light-client
   (REST/IPC)                                                           (browser wallet)
```

## Components

| Path | Crate / package | What it is |
| --- | --- | --- |
| `indexer/` | `btc-data-indexer` | RocksDB and confirmed-chain indexing library. [README](docs/INDEXER.md) |
| `server/` | `btc-data-server` | HTTP, public protocol codec and caching library; optional live indexing. [README](server/README.md) |
| `archive/` | `btc-data-archive` | Private stored-block codec, spentness bitmaps and persistence API. [Format](docs/ARCHIVE-FORMAT.md) |
| `light-client/` | `btc-data-light-client` | React browser wallet. [README](light-client/README.md) |
| `light-client/packages/sp-light-client-core/` | `sp-light-client-core` | Transport-independent receive scanning and Bitcoin evidence verification. [README](light-client/packages/sp-light-client-core/README.md) |
| `light-client/packages/sp-light-client/` | `sp-light-client` | Optional HTTP client and wire codec. [README](light-client/packages/sp-light-client/README.md) |
| `light-client/packages/wallet/` | `@silent-payments/wallet` | Reusable accounting and spending logic. [README](light-client/packages/wallet/README.md) |
| `stats/src/filter/` | `btc-data-stats` | Offline measurement of candidate filters over a block range. [docs](docs/FILTER-STATISTICS.md) |
| `stats/` | `btc-data-stats` | Per-block chain statistics scanner with CSV output. [README](stats/Readme.md) |
| `apps/` | `btc-data-apps` | Combined executable and operator configuration. |
| `core/` | `btc-data-core` | Pure hash/type primitives, archive network, output-status values and fixed-width helpers. |
| `sources/` | `btc-data-sources` | JSON-RPC, REST, Esplora, IPC and multi-source implementations. [README](sources/Readme.md) |
| `tests/` | | Shared fixtures, protocol doc check, four standalone harness crates. |
| `tools/` | | Node tool: receive-block audit. |

## Running

```sh
# Minimal live service
light-server --mode live --bitcoin-rest http://127.0.0.1:8332
# Full example: use the light.toml in docs/CONFIGURATION.md
light-server --config /var/lib/lightdata/light.toml --mode live --memory 2GiB
```

`light-server --mode live --bitcoin-rest URL` runs live indexing and HTTP in one process.
`light-server --mode index --bitcoin-rest URL` indexes without HTTP.
`light-server` serves the committed archive only. See [configuration](docs/CONFIGURATION.md) for the thirteen CLI options and memory budget. The internal indexer IPC protocol is removed.
Bitcoin Core IPC remains supported as a block source.

## Documentation

- [docs/README.md](docs/README.md): index of the design and operation docs.
- [Wallet integration guide](docs/WALLET-INTEGRATION.md) and [OpenAPI JSON](server/openapi.json): implement a compatible light client.
- [OPEN-TASKS.md](OPEN-TASKS.md): work still to do.
- [README-DEPENDENCIES.md](README-DEPENDENCIES.md): offline dependency bundle.

## Build and check

Requires Rust 1.85+ (tested with 1.85 and 1.99), `capnproto`, clang, Node 22
and pnpm 10.

```sh
cargo build --workspace --release --offline --locked
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
python3 tests/check_protocol_docs.py
pnpm -C light-client test && pnpm -C light-client typecheck && pnpm -C light-client lint
```

CI (`.github/workflows/ci.yml`) also runs the harness crates, fixture
generators in `--check` mode, the browser contract tests and the benchmark
workloads.

### Optional raw-block proxy

Set `LIGHT_BITCOIN__PROXY_BLOCKS=true` and use `--bitcoin-rest http://127.0.0.1:8332` (or set `[bitcoin] proxy_blocks = true` in the TOML file). Only the operator configures the node. See [configuration](docs/CONFIGURATION.md) and [independent block retrieval](docs/INDEPENDENT-BLOCK-RETRIEVAL.md).

For archive-only library builds without an indexer or RocksDB, use `cargo test -p btc-data-server --no-default-features`. The combined `light-server` application enables the server's `indexer` feature.
