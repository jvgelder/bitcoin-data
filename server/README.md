# Silent Payment light-data HTTP server

```text
light-server    HTTP serving, optional in-process indexing, or index-only operation
```

- Public schema: [light.capnp](schema/light.capnp). Wire contract: [PROTOCOL.md](../docs/PROTOCOL.md), generated field/route
  reference: [PROTOCOL-REFERENCE.md](../docs/PROTOCOL-REFERENCE.md).
- Indexer: [INDEXER.md](../docs/INDEXER.md). On-disk format:
  [ARCHIVE-FORMAT.md](../docs/ARCHIVE-FORMAT.md).
- Server with the indexer in the same process: [LIVE-INDEXER.md](../docs/LIVE-INDEXER.md).
- Filter statistics are a separate offline tool:
  [FILTER-STATISTICS.md](../docs/FILTER-STATISTICS.md).

## What a light block carries

Per block: tweaks of BIP352-eligible transactions, one fingerprint (or full
x-only key) per candidate P2TR output, and the tIDs of all tracked key-path
spends in the block. Script-path spend IDs are archive-only data and are never
transmitted. Fingerprints are download triggers only: a match makes the client
fetch and verify the full block, which yields the exact outputs, amounts and tIDs.
See [RECOVERY.md](../docs/RECOVERY.md).

| Output | Served |
| --- | --- |
| Transaction proven BIP352-ineligible | never stored |
| Later occurrence under the rolling 1,008-block reuse rule | never stored |
| Unspent candidate | fingerprint |
| Spent through the key path | fingerprint and spent tID |
| Spent through the script path | excluded individually |
| Inside a cut-through window, whole group spent | group omitted |

## Server

```sh
light-server --data-dir lightdata --bind 127.0.0.1:3000
light-server --mode live --data-dir lightdata --network mainnet \
  --bitcoin-rest http://127.0.0.1:8332
```

See [CONFIGURATION.md](../docs/CONFIGURATION.md) for the thirteen options, operating modes and memory budget. Serving and archive safety ceilings use validated internal defaults.

## HTTP API

[OpenAPI JSON](openapi.json) describes the current HTTP interface, including query parameters, response headers, binary media types and optional endpoints. See the [wallet integration guide](../docs/WALLET-INTEGRATION.md) for scanning and verification.

```http
GET /health
GET /manifest
GET /tip
GET /blocks/{height}/light
GET /blocks/light?start=H
GET /outputs/spentness?start=T
GET /blocks/spends?start=H
GET /mempool/template
GET /block/{hash}/raw           # optional
GET /block-height/{height}      # optional
```

`/mempool/template` returns a complete, independently usable next-block candidate selection from a shared in-memory cache. The server refreshes the cached next-block template every 30 seconds using Bitcoin Core `getblocktemplate`, then serves all clients without per-request RPC work. The client replaces the previous unconfirmed selection; transactions may leave and re-enter without proving eviction or conflict.

- Policy query: `full_output_keys` (boolean; default false), `cutthrough_start`,
  `include_spent_ids` (default true, independent of cut-through). Unknown fields are rejected.
- Ranges start at any height and run to the tip until the byte limit; a block
  that does not fit is left for the next request. Headers:
  `x-bitcoindata-range-{start,end}`, `x-bitcoindata-next-start` (absent at the
  tip), `x-bitcoindata-tip-{height,hash}`.
- Bodies are `application/octet-stream`: BDSR ranges and raw canonical tID bitmap pages ([SPENTNESS-HINTS.md](../docs/SPENTNESS-HINTS.md)).
- 409 when the archive or the live tail changed under a request; retry.
- Mempool templates need `--mode live`, `--bitcoin-rpc` and cookie or environment authentication:
  [MEMPOOL-TEMPLATES.md](../docs/MEMPOOL-TEMPLATES.md),
  [MEMPOOL-TWEAKS.md](../docs/MEMPOOL-TWEAKS.md).
  The server returns 503 until the initial refresh succeeds, or when the cached
  template exceeds its freshness limit (90 seconds by default).

The raw-block proxy is disabled by default. See [the protocol reference](../docs/PROTOCOL-REFERENCE.md#optional-full-block-proxy) for limits and privacy considerations.

The `btc-data-server` library has an optional `indexer` feature; archive-only builds do not require RocksDB. The combined application enables it.

## Checks

```sh
cargo fmt --all -- --check
cargo clippy -p btc-data-server --all-targets -- -D warnings
cargo test -p btc-data-server
cargo test -p btc-data-server --no-default-features
python3 tests/check_protocol_docs.py
```

Fixture contracts shared with the client: [SHARED-CORRECTNESS-FIXTURES.md](../docs/SHARED-CORRECTNESS-FIXTURES.md).
