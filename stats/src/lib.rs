//! Bitcoin block / transaction statistics accumulators.
//!
//! Reads `bitcoin::Block` (the canonical in-process form) and produces
//! Rust-side stats structs. Wire-format conversions (capnp/proto/avro/json)
//! happen in the encoding crates at the sink boundary — this crate
//! is wire-format-agnostic.
//!
//! Modules:
//! - [`block`] — block-level [`block::Stats`], [`block::BlockStats`], [`block::PerBlock`].
//! - [`script`] — script-type counters.
//! - [`histogram`] — log2 histogram for distribution analysis.
//! - [`utxo_hash`] — rolling commutative hash for oracle-agreement checks.

pub mod block;
pub mod checkpoint;
pub mod filter;
pub mod histogram;
pub mod scan;
pub mod script;
pub mod sinks;
pub mod utxo_hash;
