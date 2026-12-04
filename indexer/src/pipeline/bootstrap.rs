//! Startup, source identity checks and durable-state initialization.
use super::memory::log_rocks_memory;
use super::prefetch::fetch_and_decode_chunk;
use super::prefetch::Prefetch;
use super::recovery::{committed_next_tid, manifest_for_tip, recover_to_source};
use super::{
    Indexer, RuntimeConfig, HISTORICAL_COMMIT_BLOCKS, TIP_COMMIT_BLOCKS, TIP_COMMIT_INTERVAL,
};
use crate::config::{IndexerConfig, SourceBundle};
use crate::decode_pool::DecodePool;
use crate::p2tr_indexer::P2trIndexerState;
use crate::pipeline_limits::PipelineLimits;
use crate::storage::{index_store::RocksIndexStore, rocks_policy::RocksMemoryConfig};
use crate::tip_buffer::{
    BufferLimits, SharedTipBuffer, TipBuffer, MAX_REORG_WINDOW_BLOCKS, MIN_REORG_WINDOW_BLOCKS,
};
use bitcoin::hashes::Hash as BitcoinHash;
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;
use std::time::{Duration, Instant};

fn expected_genesis(network: ArchiveNetwork) -> [u8; 32] {
    bitcoin::blockdata::constants::genesis_block(network.bitcoin_network())
        .block_hash()
        .to_byte_array()
}
async fn check_network(bundle: &SourceBundle, network: ArchiveNetwork) -> anyhow::Result<()> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let expected = expected_genesis(network);
        anyhow::ensure!(
            bundle.source.get_block_hash(0).await? == expected
                && bundle.undo_source.get_block_hash(0).await? == expected,
            "block/undo source network genesis mismatch"
        );
        Ok(())
    })
    .await
    .map_err(|_| anyhow::anyhow!("bootstrap network deadline exceeded"))?
}
struct BootstrapAdapter<'a> {
    bundle: &'a SourceBundle,
    limits: PipelineLimits,
}
#[async_trait::async_trait]
impl crate::bootstrap::BootstrapSource for BootstrapAdapter<'_> {
    async fn hash(&self, height: u64) -> anyhow::Result<[u8; 32]> {
        let hash = self.bundle.source.get_block_hash(height).await?;
        anyhow::ensure!(
            self.bundle.undo_source.get_block_hash(height).await? == hash,
            "block/undo source chain mismatch at height {height}"
        );
        Ok(hash)
    }
    async fn best_height(&self) -> anyhow::Result<u64> {
        self.bundle.source.get_best_height().await
    }
    async fn verified_block(&self, height: u64) -> anyhow::Result<crate::bootstrap::ProbeBlock> {
        let chunk = fetch_and_decode_chunk(
            &DecodePool::default(),
            self.bundle.source.as_ref(),
            self.bundle.undo_source.as_ref(),
            height,
            1,
            self.limits,
        )
        .await?;
        let block = chunk
            .blocks
            .first()
            .ok_or_else(|| anyhow::anyhow!("bootstrap block does not fit pipeline budget"))?;
        Ok(crate::bootstrap::ProbeBlock {
            height: block.height,
            hash: block.block_hash.to_byte_array(),
            previous_hash: block.previous_block_hash.to_byte_array(),
        })
    }
}
pub(super) async fn check_bootstrap(
    bundle: &SourceBundle,
    network: ArchiveNetwork,
    first: u64,
    limits: PipelineLimits,
) -> anyhow::Result<crate::bootstrap::Readiness> {
    crate::bootstrap::preflight(
        &BootstrapAdapter { bundle, limits },
        expected_genesis(network),
        first,
    )
    .await
}

/// Validate the CLI and compute the fetch budget before opening any storage.
fn validate_indexer_config(args: &IndexerConfig) -> anyhow::Result<(PipelineLimits, usize)> {
    let limits = args.work_limits.validate()?;
    let fetch_blocks = args.fetch_blocks;
    anyhow::ensure!(
        (MIN_REORG_WINDOW_BLOCKS..=MAX_REORG_WINDOW_BLOCKS).contains(&args.reorg_window_blocks),
        "reorg window must be 144..4032 blocks"
    );
    anyhow::ensure!(
        (1..=64).contains(&fetch_blocks),
        "fetch blocks must be 1..64"
    );
    Ok((limits, fetch_blocks))
}

/// Allocate the volatile tail buffer and configure RocksDB's memory budget.
fn allocate_indexer_memory(
    args: &IndexerConfig,
    fetch_blocks: usize,
) -> anyhow::Result<(SharedTipBuffer, RocksMemoryConfig)> {
    let ram = SharedTipBuffer::new(TipBuffer::new(BufferLimits {
        blocks: HISTORICAL_COMMIT_BLOCKS
            .max(args.reorg_window_blocks + fetch_blocks + TIP_COMMIT_BLOCKS),
        bytes: args.ram_bytes,
        items: args.ram_items,
    })?);
    let rocks_config = args.rocks_memory.validate()?;
    Ok((ram, rocks_config))
}

/// Open and reconcile durable state, including readiness and manifest publication.
async fn bootstrap_indexer(
    args: &IndexerConfig,
    bundle: &SourceBundle,
    limits: PipelineLimits,
    fetch_blocks: usize,
    rocks_config: RocksMemoryConfig,
    start_height: u64,
) -> anyhow::Result<(
    RocksIndexStore,
    Archive,
    Option<crate::storage::index_store::IndexTip>,
    u32,
)> {
    let mut store = RocksIndexStore::open_with_config(&args.index_db_dir, rocks_config)?;
    store.set_work_limits(limits)?;
    tracing::info!(
        ?limits,
        fetch_blocks,
        reorg_window_blocks = args.reorg_window_blocks,
        "logical pipeline limits (not RSS cap)"
    );
    tracing::info!(
        ?rocks_config,
        cache_capacity_is_strict = false,
        wal_enabled = true,
        sync_writes = true,
        use_fsync = false,
        "RocksDB policy (not a process RSS cap)"
    );
    log_rocks_memory(&store, "startup");
    store.ensure_meta(&args.network.to_string(), start_height)?;
    store.ensure_reuse_hash_salt()?;
    store.ensure_outpoint_hash_salt()?;
    let archive =
        Archive::new(args.archive_dir.clone()).with_spentness_limit(args.spentness_bytes)?;
    recover_to_source(
        &store,
        &archive,
        bundle.source.as_ref(),
        bundle.source.get_best_height().await?,
        args.reorg_window_blocks,
    )
    .await?;
    let tip = store.tip()?;
    let next_tid = committed_next_tid(&archive, tip)?;
    if let Some(tip) = tip {
        // Reject an undersized reservation before withdrawing a valid manifest.
        archive.check_spentness_limit(next_tid, tip.height, start_height)?;
    }
    if tip.is_some() || archive.manifest_path().try_exists()? {
        archive.begin_recovery()?;
        archive.withdraw_manifest()?;
    }
    let first = match tip {
        Some(tip) => tip
            .height
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("tip overflow"))?,
        None => start_height,
    };
    let report = check_bootstrap(bundle, args.network, first, limits).await?;
    tracing::info!(
        ?report,
        archive_origin = start_height,
        "source bootstrap readiness (not historical coverage proof)"
    );
    if let Some(tip) = tip {
        archive.refresh_spentness(start_height, tip.height)?;
        // Source readiness and a potentially lengthy bitmap rebuild happened
        // after the initial canonical-tip check. Recheck before publication.
        recover_to_source(
            &store,
            &archive,
            bundle.source.as_ref(),
            bundle.source.get_best_height().await?,
            args.reorg_window_blocks,
        )
        .await?;
        archive.write_manifest(&manifest_for_tip(
            args.network,
            start_height,
            tip.height,
            tip.block_hash,
        ))?;
    } else {
        archive.finish_recovery()?;
    }

    tracing::info!(target: "btc_data_memory", bitmap_bytes = btc_data_archive::bitmap::spentness_bytes(next_tid), bitmap_reserved_bytes = args.spentness_bytes, "startup spentness memory sample");
    Ok((store, archive, tip, next_tid))
}

impl Indexer {
    pub async fn new(
        args: IndexerConfig,
        bundle: SourceBundle,
        shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<Self> {
        let sync_started = Instant::now();
        let (limits, fetch_blocks) = validate_indexer_config(&args)?;
        let (ram, rocks_config) = allocate_indexer_memory(&args, fetch_blocks)?;
        anyhow::ensure!(
            bundle.undo_source.supports_block_spent_txouts(),
            "undo source must support /rest/spenttxouts"
        );
        let start_height = args
            .start_height
            .unwrap_or_else(|| args.network.default_start_height());
        anyhow::ensure!(
            start_height <= u64::from(u32::MAX),
            "archive origin exceeds current height bounds"
        );
        // Recovery below can modify durable state. Check genesis before opening storage;
        // the full readiness probe runs after recovery establishes the next height.
        check_network(&bundle, args.network).await?;
        let (store, archive, tip, next_tid) = bootstrap_indexer(
            &args,
            &bundle,
            limits,
            fetch_blocks,
            rocks_config,
            start_height,
        )
        .await?;
        let indexer = Self {
            decoder: DecodePool::default(),
            prefetch: Prefetch::default(),
            sync_started,
            sync_blocks: 0,
            sync_committed_blocks: 0,
            ram,
            shutdown,
            source: bundle.source,
            watcher: bundle.watcher,
            undo_source: bundle.undo_source,
            archive,
            store,
            state: if tip.is_some() {
                P2trIndexerState::restore_at_next_tid(next_tid)
            } else {
                P2trIndexerState::new()
            },
            config: RuntimeConfig {
                network: args.network,
                start_height,

                fetch_blocks,
                reorg_window_blocks: args.reorg_window_blocks,
                tip_commit_blocks: TIP_COMMIT_BLOCKS,
                commit_interval: TIP_COMMIT_INTERVAL,
                limits,
                once: args.once,
            },
            next_height: match tip {
                Some(tip) => tip
                    .height
                    .checked_add(1)
                    .ok_or_else(|| anyhow::anyhow!("index tip height overflow"))?,
                None => start_height,
            },
            previous_hash: tip.map(|tip| tip.block_hash),
            mature_since: None,
            window_growth: None,
            window_ceiling: 0,
        };
        Ok(indexer)
    }
}
