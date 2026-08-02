//! Independent confirmed-chain indexing and RocksDB storage.
//! Never depends on the HTTP-serving implementation in production.
mod bootstrap;
pub mod config;
mod decode_pool;
mod deferred_tweak;
mod entropy;
pub mod p2tr_indexer;
pub mod pipeline;
pub mod pipeline_limits;
pub mod storage;
pub mod tip_buffer;

#[cfg(test)]
#[path = "../../tests/support/test_dir.rs"]
mod test_support;

#[cfg(test)]
#[path = "../../tests/support/tweak.rs"]
mod test_tweak;
