//! Validated resource settings and source handles for the indexer library.
use crate::{pipeline_limits::PipelineLimits, storage::rocks_policy::RocksMemoryConfig};
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_sources::source::{BlockSource, TipWatcher};
use std::{path::PathBuf, sync::Arc};

#[derive(Debug)]
pub struct IndexerConfig {
    pub archive_dir: PathBuf,
    pub index_db_dir: PathBuf,
    pub network: ArchiveNetwork,
    pub start_height: Option<u64>,
    pub bootstrap_check_only: bool,

    pub fetch_blocks: usize,
    pub reorg_window_blocks: usize,
    pub work_limits: PipelineLimits,
    pub ram_bytes: usize,
    /// Combined logical capacity of the two committed in-memory bitmaps.
    pub spentness_bytes: usize,
    pub ram_items: usize,
    pub rocks_memory: RocksMemoryConfig,
    pub once: bool,
}

pub struct SourceBundle {
    pub source: Arc<dyn BlockSource>,
    pub watcher: Arc<dyn TipWatcher>,
    pub undo_source: Arc<dyn BlockSource>,
}
