//! Confirmed-chain indexing and the live read interface.
//!
//! Keep the concrete state in one owner; submodules implement distinct phases
//! without introducing an additional dispatch or buffering layer.
mod bootstrap;
mod commit;
mod decode;
mod lookups;
mod memory;
mod prefetch;
mod reader;
mod recovery;
mod run;

pub use reader::IndexReader;
pub use recovery::ResyncRequired;
pub use run::run;

use crate::decode_pool::DecodePool;
use crate::p2tr_indexer::P2trIndexerState;
use crate::pipeline_limits::PipelineLimits;
use crate::storage::index_store::RocksIndexStore;
use crate::tip_buffer::SharedTipBuffer;
use bitcoin::BlockHash;
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_sources::source::{BlockSource, TipWatcher};
use prefetch::Prefetch;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug)]
struct ChainMoved;
impl std::fmt::Display for ChainMoved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "source changed before commit")
    }
}
impl std::error::Error for ChainMoved {}

#[derive(Debug, Clone, Copy)]
struct RuntimeConfig {
    network: ArchiveNetwork,
    start_height: u64,
    fetch_blocks: usize,
    reorg_window_blocks: usize,
    tip_commit_blocks: usize,
    commit_interval: Duration,
    limits: PipelineLimits,
    once: bool,
}

#[derive(Default)]
struct BatchMetrics {
    raw_bytes: usize,
    archive_bytes: usize,
}

pub struct Indexer {
    decoder: DecodePool,
    prefetch: Prefetch,
    sync_started: Instant,
    sync_blocks: u64,
    sync_committed_blocks: u64,
    /// The only copy of the uncommitted blocks; the server reads it on demand.
    ram: SharedTipBuffer,
    shutdown: tokio::sync::watch::Receiver<bool>,
    source: Arc<dyn BlockSource>,
    watcher: Arc<dyn TipWatcher>,
    undo_source: Arc<dyn BlockSource>,
    archive: Archive,
    store: RocksIndexStore,
    state: P2trIndexerState,
    config: RuntimeConfig,
    next_height: u64,
    previous_hash: Option<BlockHash>,
    /// When the oldest currently mature block became mature (tip-mode commit timer).
    mature_since: Option<Instant>,
    // Optional application-owned budget transfer, called before raising the RAM limit.
    window_growth: Option<Box<dyn Fn(usize) + Send + Sync>>,
    window_ceiling: usize,
}

// Fixed commit cadence; no runtime tuning flags.
const TIP_COMMIT_BLOCKS: usize = 6;
pub const HISTORICAL_COMMIT_BLOCKS: usize = 1008;
const TIP_COMMIT_INTERVAL: Duration = Duration::from_secs(3600);

impl Indexer {
    /// Share the committed archive and its RAM bitmaps with live serving.
    pub fn archive(&self) -> &Archive {
        &self.archive
    }
}

#[cfg(test)]
mod tests;
