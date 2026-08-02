# Archive-serving checks

```sh
cargo test --locked --manifest-path tests/serving-harness/Cargo.toml --lib --bins
cargo run --locked --manifest-path tests/serving-harness/Cargo.toml --bin archive-io-workload -- shared
```

Standalone workspace using the production archive crate plus the server public
codec, model, schema build script, cache, policy, range framing and confirmed HTTP
handler modules. The pure P2TR indexer is compiled only for the end-to-end pruning
contract in test builds.
Independent indexer startup, recovery and RAM-buffer unit tests live in their
owning crate, not in the serving harness. It links neither RocksDB, Bitcoin Core
IPC nor the native indexer; the mempool router is an empty stub (production
mempool behavior is in `tests/mempool-harness`). Shared encoder/archive contracts use the
fixtures in [SHARED-CORRECTNESS-FIXTURES.md](../../docs/SHARED-CORRECTNESS-FIXTURES.md).
Its lockfile differs from the main workspace lockfile.
