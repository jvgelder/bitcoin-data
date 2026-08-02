//! Focused indexer and durable storage checks, without HTTP or source IPC.
#[path = "../../indexer/src/deferred_tweak.rs"]
mod deferred_tweak;
#[path = "../../indexer/src/entropy.rs"]
mod entropy;
#[path = "../../indexer/src/p2tr_indexer.rs"]
pub mod p2tr_indexer;
#[path = "../../indexer/src/pipeline_limits.rs"]
pub mod pipeline_limits;
#[path = "../../indexer/src/storage/mod.rs"]
pub mod storage;
// Admission diagnostics are read by the indexer pipeline, which this harness does not compile.
#[allow(dead_code)]
#[path = "../../indexer/src/tip_buffer.rs"]
pub mod tip_buffer;

#[cfg(test)]
#[path = "../support/test_dir.rs"]
mod test_support;
#[cfg(test)]
#[path = "../support/tweak.rs"]
mod test_tweak;
