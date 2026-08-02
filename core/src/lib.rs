//! Shared Bitcoin domain types and pure helpers.
//!
//! Network block fetching, raw frames, and async pipelines live in
//! `btc-data-sources`. This crate does not depend on an async runtime.

pub mod archive_network;
pub mod bytes;
pub mod hash;
pub mod hash_domains;
pub mod output_status;
pub mod sync;
pub mod tagged_hash;
pub mod types;

/// Number of blocks in the indexer archive maturity and key-reuse window.
pub const REUSE_WINDOW_BLOCKS: u64 = 1008;
