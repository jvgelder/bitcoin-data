# Architecture — in-process indexer and server

The archive, indexer and HTTP serving layer remain independent Rust libraries. `light-server` runs indexing and serving together, indexing alone, or archive-only serving. Bitcoin Core IPC remains a supported source; internal indexer/server IPC has been removed.

| Package | Directory | Ownership |
| --- | --- | --- |
| `btc-data-core` | `core/` | Stable IDs, output statuses, hash domains, synchronization and network types |
| `btc-data-processing` | `processing/` | Pure Bitcoin/script/BIP352 classification and tweak calculations |
| `btc-data-sources` | `sources/` | Shared source adapters and Bitcoin Core RPC, REST and IPC |
| `btc-data-archive` | `archive/` | Private stored-block Cap'n Proto codec, stored blocks, spend history, global bitmaps and crash consistency |
| `btc-data-indexer` | `indexer/` | Block pipeline, tID assignment, RocksDB, reorg handling, RAM buffer and durable commits |
| `btc-data-server` | `server/` | Public LightBlock model and codec, HTTP, policy, spentness, mempool, cache |
| `btc-data-apps` | `apps/` | Configuration and `light-server` binary |
| `btc-data-stats` | `stats/` | Statistics and merged filter statistics binaries |

## Dependency rules

- Archive does not depend on indexer or server. Indexer does not depend on Axum or server.
- The private schema `archive/schema/stored_light.capnp` and public schema `server/schema/light.capnp` have separate file IDs and preserve the existing struct IDs and field layouts. Shared packed-message, tweak-group and Elias-delta helpers remain in archive. The server owns public response construction; script-path spend streams never enter the public schema or client bindings.
- With the optional `indexer` feature, the server depends on the indexer library and obtains an `IndexReader` for shared read-only access to the existing RAM buffer and RocksDB lookup handle; it does not open another database.
- `LiveArchive` and `FileArchive` implement `ArchiveBackend`, so routes are independent of RAM/disk location.
- The indexer durably publishes block files containing spend history and the manifest via `Archive` before completing RAM eviction. The volatile revision and recovery epoch invalidate affected responses.
- Binary startup/configuration lives in the apps crate. No internal wire format, IPC request bookkeeping or subprocess restart protocol remains.

## Storage maintenance

Finalized spends update global bitmaps and retire outpoint mappings using the pending block spend events. Commit construction nets out outputs created and spent inside the same commit, so neither the outpoint put nor its delete reaches RocksDB. It validates their outpoint, tID, eligibility and height in memory, and checks prior-commit spends with bounded batched lookups per family before adding deletes. Reuse first sightings and archive spend streams are still persisted. Blocks contain their own spend events and are immutable. They are created directly at their final paths after durable commit intent; exclusive creation rejects overwrites. Only metadata uses atomic replacement. RAM bitmaps are reconstructed from committed blocks at startup. The live server combines finalized bits with recent RAM spend events; the recovery epoch protects durable reads. Archive-only serving does not require RocksDB. A response pins the manifest and even recovery epoch and rechecks them once at completion. Cache hits for the same publication do not reopen or hash immutable block files. Forward publication transitions can retain responses after checking the previous tip hash and the cached tID bitmap ranges; identical retained cold fills share their payloads. See [SERVING-CACHE.md](SERVING-CACHE.md). Out-of-band replacement, deletion or corruption is not a supported publication operation; cached responses do not act as a disk-integrity monitor. Uncached full block reads retain size and codec validation; spend-only reads validate only the public key-path stream.

See [INDEXER.md](INDEXER.md) and [ARCHIVE-FORMAT.md](ARCHIVE-FORMAT.md).
