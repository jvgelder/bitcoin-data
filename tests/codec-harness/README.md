# Production codec checks

Run `cargo test --manifest-path tests/codec-harness/Cargo.toml --lib` from the
repository root with Rust and the Cap’n Proto compiler installed.

This standalone workspace uses the production public server codec and response
model via module paths, and builds the server schema with the shared server build
script. It depends on the archive for the common encoding helpers. It checks all
17 independent packed semantic fixtures plus the server codec unit tests, without
copying the implementation. The shared JSON-to-encoder-input helper is also used
by the broader serving tests. Stored-block tests remain in the archive crate.

It excludes HTTP handlers, serving/filter policy, RocksDB, IPC and browser code.
Use `tests/serving-harness` and the native workspace for those integration checks.
