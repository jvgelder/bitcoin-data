# Archive and index storage

The archive is independent of RocksDB. Canonical tIDs are assigned in original block/transaction/output order for every P2TR output, including outputs omitted from scan data.

```text
<data-dir>/
  archive/
    manifest.json
    recovery.epoch
    blocks/{height:010}.capnp
  index/             RocksDB
```

## Stored blocks

The private schema is [stored_light.capnp](../archive/schema/stored_light.capnp). Packed Cap'n Proto `StoredLightBlock` contains height, block and previous hashes, first tID, original P2TR count, grouped compressed tweaks, parallel 4-byte block-salted wire fingerprints, 32-byte full keys and 2-byte relative tID offsets (38 bytes per retained output before packing). The group counters for 1, 2 and 3 outputs are UInt16; exceptional groups are pairs of UInt16 counts. See [COMPACT-LIGHTBLOCK-LAYOUT.md](COMPACT-LIGHTBLOCK-LAYOUT.md).

An output's identity is `firstTid + offset`, not its packed position. Stored blocks are immutable after publication. The block records its own spending events, not the current spentness of its created outputs. Full keys and their precomputed fingerprints are retained; serving applies spentness filtering without rewriting old files.

## Derived spentness

Two RAM bitmaps use one bit per allocated canonical tID in atomic 64-bit words. A script-spent bit implies a spent bit. At 350 million allocated IDs the logical word storage totals 87,500,000 bytes (83.45 MiB). Startup reconstructs them in parallel from committed blocks. Live serving shares the indexer's bitmap state; archive-only serving reconstructs independently and refreshes from the published manifest. No persistent bitmap or bitmap redo is required.

## Authoritative spend history

The stored schema contains only current fields. Each immutable spending block contains two disjoint, sorted streams: `spentTids` (all key-path spends) and `scriptSpentTids` (all script-path spends). Each nonempty stream uses the existing four-byte count and Elias-delta encoding of first ID + 1 and ascending positive differences. Empty streams have length zero. The spending height is implicit in the block. The key-path stream is forwarded unchanged to the existing wire protocol, including reused and otherwise unscannable outputs. For a block response, the committed manifest/epoch and current bitmap tip are prepared once. Historical committed bitmap reversal is no longer supported; requests below the committed tip fail and must retry. The volatile live overlay still handles recent spends and reorgs. Historical spend events remain readable independently of the current bitmap. The response rechecks the manifest and recovery epoch before returning; a concurrent commit or reorg may require retry. Spend-only decoding avoids materializing creation data and the private script-path stream; it still validates the forwarded key-path stream. Both streams are validated at staging and bitmap reconstruction. Committed block payloads are not hashed or reread to validate a same-publication cache hit. Across forward publications, cache reuse requires proof of the previous committed prefix and unchanged exact bitmap ranges (see [SERVING-CACHE.md](SERVING-CACHE.md)). External edits and disk-integrity monitoring are outside that contract.

## RocksDB

| Column family | Key | Value |
| --- | --- | --- |
| `outpoints` | 16 B salted outpoint hash | 4 B big-endian tID (eligible) |
| `outpoints_unscannable` | 16 B salted outpoint hash | 4 B big-endian tID (other P2TR outputs) |
| `reuse` | 16 B salted key hash | 3 B big-endian first-seen height |
| `default` | Metadata keys | Network, salts, tip and dirty marker |

The two outpoint families are disjoint, preserving eligibility without increasing the four-byte value. The volatile window retains spend events in `AppliedBlock.spent_utxos`; no spending-height buckets are persisted. Finalization validates these events and deletes spent mappings in one synced database batch. Unspent mappings do not expire. Reuse records are permanent first sightings, written only on durable commit. No reuse migration or height bucket is needed. The volatile reuse overlay is discarded and replayed on reorg. The default reorg window is 432 blocks; the reuse rule remains 1,008 blocks.

## Publication and recovery

The indexer marks the database dirty and the archive epoch odd before publication. It creates immutable block files directly at their final paths with exclusive creation (`create_new`), without temporary files or renames. It syncs every new block file and then the affected directories, updates disposable RAM bitmaps, then commits the synced RocksDB batch and publishes the manifest with an even epoch. Only the mutable manifest and recovery epoch use synced atomic replacement. Readers reject incomplete publication. Recovery establishes the committed chain from the database and manifest, discards unpublished block files (including partially written files), and reconstructs the bitmaps from committed blocks. Recent spends are a reversible RAM overlay; reorgs inside the window do not alter finalized bits. A fork reaching durable history requires resync.
