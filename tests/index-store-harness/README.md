# Native index-store checks

Standalone workspace that compiles the production RocksDB store, ordered P2TR
indexer, archive, uncommitted RAM buffer, durable recovery and OS-entropy
modules without HTTP serving or the main workspace's optional Bitcoin Core IPC
dependency. No mock database. HTTP policy/cache tests run in the serving harness.

Requires Rust, a C++ compiler, libclang and `capnp` on PATH.

```sh
cargo test --locked --manifest-path tests/index-store-harness/Cargo.toml
cargo run --locked --manifest-path tests/index-store-harness/Cargo.toml \
  --bin tip-buffer-workload -- /tmp/fresh-dir    # directory must not exist
```

- `tests/durable_repair.rs`: interrupted commits and durable-fork repair.
- `tests/rocks_policy_crash.rs`: kills `rocks-policy-crash-child` during a direct block write and before and after
  a synced commit and checks repair or WAL replay on reopen.
- `populated_memory_policy_workload` (in the lib tests): 60,000 rows per lookup
  family, constrained flushes, compaction and reopen with changed budgets.
- `tip-buffer-workload`: synthetic blocks through the RAM buffer and commits, with
  scattered spends of older outputs; prints counters.

Sandboxes without /proc may need an explicit Rust sysroot; libclang without its
resource headers may need `BINDGEN_EXTRA_CLANG_ARGS`.
