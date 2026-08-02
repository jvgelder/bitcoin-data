use crate::config::{IndexerConfig, SourceBundle};
use crate::decode_pool::DecodePool;
use crate::p2tr_indexer::{
    AppliedBlock, BlockScanInput, ChunkLookups, P2trIndexerState, TxInputScan, TxOutputScan,
    TxScanInput,
};
use crate::pipeline_limits::{PipelineLimits, MIB, RAW_SOURCE_RESERVE};
use crate::storage::index_store::RocksIndexStore;
use crate::storage::rocks_policy::RocksMemoryConfig;
use crate::tip_buffer::{
    estimate, BufferLimits, SharedTipBuffer, TipBuffer, MAX_REORG_WINDOW_BLOCKS,
    MIN_REORG_WINDOW_BLOCKS,
};
use anyhow::Context;
use bitcoin::consensus::encode::deserialize;
use bitcoin::hashes::Hash as BitcoinHash;
use bitcoin::{Block, Transaction};
use bitcoin::{BlockHash, OutPoint};
use btc_data_archive::manifest::{ChainTip, Manifest};
use btc_data_archive::model::StoredLightBlock;
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_processing::script_classify::{classify_script, extract_p2tr_xonly, ScriptKind};
use btc_data_processing::sp_tweak::PreparedScanInputs;
use btc_data_processing::taproot::is_p2tr_script_path_spend_parts;
use btc_data_sources::block::{BlockSpentTxOuts, SpentTxOut};
use btc_data_sources::source::{BlockSource, TipWatcher};
use futures::stream::{FuturesOrdered, StreamExt};
use std::collections::{HashSet, VecDeque};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tracing::Instrument;

#[derive(Debug)]
struct ChainMoved;
impl std::fmt::Display for ChainMoved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "source changed before commit")
    }
}
impl std::error::Error for ChainMoved {}

/// The last height with the required best-chain confirmations (inclusive).
/// Archival maturity uses the independently configured reorg window.
fn archive_eligible_height(best_height: u64, confirmations: usize) -> Option<u64> {
    best_height.checked_sub(u64::try_from(confirmations.checked_sub(1)?).ok()?)
}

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
async fn check_bootstrap(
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

#[derive(Clone)]
pub struct IndexReader {
    ram: SharedTipBuffer,
    outpoints: crate::storage::index_store::OutpointReader,
    identity: Manifest,
    pending_lookup_worker: Arc<tokio::sync::Semaphore>,
}

impl IndexReader {
    pub fn identity(&self) -> &Manifest {
        &self.identity
    }
    pub fn revision(&self) -> u64 {
        self.ram.revision()
    }
    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.ram.subscribe()
    }
    pub fn read_block(&self, height: u64) -> crate::tip_buffer::RamLookup<StoredLightBlock> {
        self.lookup_block(height, StoredLightBlock::clone)
    }
    pub fn lookup_block<T>(
        &self,
        height: u64,
        project: impl FnOnce(&StoredLightBlock) -> T,
    ) -> crate::tip_buffer::RamLookup<T> {
        self.ram.lookup(height, project)
    }
    pub fn lookup_with_spend_states(
        &self,
        height: u64,
        served_tip: Option<u64>,
    ) -> crate::tip_buffer::RamLookup<(StoredLightBlock, Vec<btc_data_archive::bitmap::SpendState>)>
    {
        self.ram.lookup_with_spend_states(height, served_tip)
    }
    pub fn recent_spends(
        &self,
        first_tid: u32,
        next_tid: u32,
        tip: u64,
    ) -> crate::tip_buffer::RamLookup<Vec<(u32, btc_data_core::output_status::OutputStatus)>> {
        self.ram.recent_spends(first_tid, next_tid, tip)
    }
    pub fn connected_tip(&self, after: Option<&ChainTip>) -> Option<ChainTip> {
        let (next, parent) = match after {
            Some(tip) => (
                tip.height.checked_add(1)?,
                Some(btc_data_core::hash::from_display_hex(&tip.block_hash).ok()?),
            ),
            None => (self.identity.start_height, None),
        };
        self.ram.with_pending(|pending| {
            let offset =
                usize::try_from(next.checked_sub(pending.first()?.storage_block.height)?).ok()?;
            let first = &pending.get(offset)?.storage_block;
            if parent.is_some_and(|hash| first.previous_block_hash.to_byte_array() != hash) {
                return None;
            }
            let last = &pending.last()?.storage_block;
            Some(ChainTip {
                height: last.height,
                block_hash: btc_data_core::hash::to_display_hex(last.block_hash.to_byte_array()),
            })
        })
    }
    pub async fn lookup_outpoints(
        &self,
        points: Vec<OutPoint>,
        tip_height: u64,
        tip_hash: BlockHash,
    ) -> anyhow::Result<crate::tip_buffer::PendingOutpoints> {
        let permit = self
            .pending_lookup_worker
            .clone()
            .try_acquire_owned()
            .context("previous pending lookup still running")?;
        let reader = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            reader.lookup_outpoints_inner(&points, tip_height, tip_hash)
        })
        .await?
    }

    fn lookup_outpoints_inner(
        &self,
        points: &[OutPoint],
        tip_height: u64,
        tip_hash: BlockHash,
    ) -> anyhow::Result<crate::tip_buffer::PendingOutpoints> {
        let generation = self.ram.outpoint_lookup_generation()?;
        let durable_tip = self
            .outpoints
            .tip()?
            .map(|tip| (tip.height, tip.block_hash));
        let durable = self.outpoints.lookup_outpoints(points)?;
        self.ram.overlay_outpoint_lookup(
            generation,
            (tip_height, tip_hash),
            durable_tip,
            points,
            durable,
        )
    }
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

    /// Share the committed archive and its RAM bitmaps with live serving.
    pub fn archive(&self) -> &Archive {
        &self.archive
    }

    /// Read-only access to live indexing state without another database handle.
    pub fn reader(&self) -> anyhow::Result<IndexReader> {
        Ok(IndexReader {
            ram: self.ram.clone(),
            outpoints: self.store.outpoint_reader()?,
            pending_lookup_worker: Arc::new(tokio::sync::Semaphore::new(1)),
            identity: Manifest {
                network: self.config.network.to_string(),
                start_height: self.config.start_height,
                tip: None,
            },
        })
    }

    async fn reset_committed_state(&mut self, publish: bool) -> anyhow::Result<()> {
        self.prefetch.clear().await;
        // Pending spend events have not changed durable outpoint rows. Drop
        // the volatile branch and replay from the committed tID cursor.
        self.ram.clear();
        self.mature_since = None;
        let tip = self.store.tip()?;
        let next_tid = if publish {
            repair_manifest(
                &self.archive,
                tip,
                self.config.network,
                self.config.start_height,
            )?
        } else {
            // A volatile fork never changes the committed bitmaps or publication.
            committed_next_tid(&self.archive, tip)?
        };
        self.state = P2trIndexerState::restore_at_next_tid(next_tid);
        if self.config.fetch_blocks == 1 {
            self.state.set_tweak_workers(1);
        }
        self.next_height = match tip {
            Some(tip) => tip
                .height
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("tip height overflow"))?,
            None => self.config.start_height,
        };
        self.previous_hash = tip.map(|tip| tip.block_hash);
        Ok(())
    }

    fn stage_block(&mut self, block: AppliedBlock) -> anyhow::Result<()> {
        self.archive.check_spentness_limit(
            block.storage_block.next_tid()?,
            block.storage_block.height,
            self.config.start_height,
        )?;
        self.ram.stage(block)
    }

    async fn reconcile_chain(&mut self, best_height: u64) -> anyhow::Result<()> {
        if recover_to_source(
            &self.store,
            &self.archive,
            self.source.as_ref(),
            best_height,
            self.config.reorg_window_blocks,
        )
        .await?
        {
            self.reset_committed_state(true).await?;
        } else if self.store.tip()?.is_some()
            && (!self.archive.manifest_path().exists()
                || self.archive.read_recovery_epoch()? % 2 == 1)
        {
            // Repair a missing/interrupted publication without discarding a valid RAM tail.
            repair_manifest(
                &self.archive,
                self.store.tip()?,
                self.config.network,
                self.config.start_height,
            )?;
        }
        if self.ram.pending_len() > 0 {
            let height = self.next_height - 1;
            if height > best_height
                || self.source.get_block_hash(height).await?
                    != self.previous_hash.unwrap().to_byte_array()
            {
                // The durable branch/publication was checked above. A volatile
                // fork needs only a RAM reset, not a manifest or archive rewrite.
                self.reset_committed_state(false).await?;
            }
        }
        Ok(())
    }

    /// Measured retained-window bytes, count and largest charged block.
    pub fn window_memory_sample(&self) -> (usize, usize, usize) {
        self.ram.memory_sample()
    }

    /// Apply the caller's resolved running limits before increasing serving admission.
    pub fn apply_running_limits(
        &mut self,
        limits: PipelineLimits,
        ram_bytes: usize,
        cache_bytes: usize,
        memtable_bytes: usize,
    ) -> anyhow::Result<()> {
        let limits = limits.validate()?;
        self.ram.set_byte_limit(ram_bytes)?;
        self.store.set_work_limits(limits)?;
        self.store.resize_memory(cache_bytes, memtable_bytes)?;
        self.config.limits = limits;
        self.config.fetch_blocks = 1;
        self.decoder.parallelism = 1;
        self.state.set_tweak_workers(1);
        Ok(())
    }

    /// Allow the authoritative tail to reclaim optional serving-cache capacity.
    /// The callback must release the corresponding cache reservation synchronously.
    pub fn set_window_growth(
        &mut self,
        ceiling: usize,
        reclaim: impl Fn(usize) + Send + Sync + 'static,
    ) -> anyhow::Result<()> {
        BufferLimits {
            bytes: ceiling,
            ..self.ram.limits()
        }
        .validate()?;
        anyhow::ensure!(
            ceiling >= self.ram.limits().bytes,
            "window ceiling below current limit"
        );
        self.window_ceiling = ceiling;
        self.window_growth = Some(Box::new(reclaim));
        Ok(())
    }

    fn grow_window(&mut self, required: usize) -> anyhow::Result<bool> {
        let old = self.ram.limits().bytes;
        if required <= old || required > self.window_ceiling {
            return Ok(false);
        }
        let Some(reclaim) = &self.window_growth else {
            return Ok(false);
        };
        // Amortize repeated small growth requests, but never exceed the total pool.
        let new = required
            .max(old.saturating_add(old / 4))
            .min(self.window_ceiling);
        reclaim(new);
        self.ram.set_byte_limit(new)?;
        tracing::info!(
            old_bytes = old,
            new_bytes = new,
            required_bytes = required,
            ceiling_bytes = self.window_ceiling,
            "expanded RAM window reservation"
        );
        Ok(true)
    }

    pub async fn run(&mut self) -> anyhow::Result<()> {
        self.run_inner(None::<fn(&mut Self) -> anyhow::Result<()>>)
            .await
    }

    /// The application supplies its resolved running budget; invoked once when caught up.
    pub async fn run_with_phase_switch(
        &mut self,
        transition: impl FnOnce(&mut Self) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        self.run_inner(Some(transition)).await
    }

    async fn run_inner(
        &mut self,
        transition: Option<impl FnOnce(&mut Self) -> anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        let result = self.run_loop(transition).await;
        self.prefetch.clear().await;
        result
    }

    async fn run_loop(
        &mut self,
        mut transition: Option<impl FnOnce(&mut Self) -> anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        loop {
            if *self.shutdown.borrow() {
                self.prefetch.clear().await;
                // Every committed batch already synced its WAL. Leave SST flushes
                // to RocksDB; the young RAM tail is deliberately replayable.
                return Ok(());
            }
            let best_height = self.source.get_best_height().await?;
            let best_hash = self.source.get_block_hash(best_height).await?;
            self.reconcile_chain(best_height).await?;
            // Index through the current node tip. Only archival maturity is delayed.
            if !self.config.once
                && self.next_height > best_height
                && self
                    .previous_hash
                    .is_some_and(|hash| hash.to_byte_array() == best_hash)
            {
                if let Some(switch) = transition.take() {
                    self.prefetch.clear().await;
                    self.log_sync_complete(best_height);
                    switch(self)?;
                }
            }
            let historical_tip =
                archive_eligible_height(best_height, self.config.reorg_window_blocks);
            let result = if historical_tip.is_some_and(|height| self.next_height <= height) {
                self.process_historical_batch(historical_tip.expect("checked above"))
                    .await
            } else {
                self.process_commit(best_height, false).await
            };
            match result {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => {
                    self.handle_batch_error(error, best_height, best_hash)
                        .await?;
                    continue;
                }
            }
            if self.config.once {
                // Flush every mature block; the young tail stays volatile and replays on restart.
                while self.process_commit(best_height, true).await? {}
                self.prefetch.clear().await;
                self.log_sync_complete(best_height);
                return Ok(());
            }
            let wake = self
                .mature_since
                .map_or(Duration::from_secs(3600), |since| {
                    self.config.commit_interval.saturating_sub(since.elapsed())
                })
                .max(Duration::from_secs(1));
            tokio::select! {
                result=self.watcher.wait_for_tip_change(Some(best_hash)) => {result?;},
                _=tokio::time::sleep(wake)=>{},
                changed=self.shutdown.changed() => {changed.context("shutdown listener stopped")?;},
            }
        }
    }

    async fn handle_batch_error(
        &mut self,
        error: anyhow::Error,
        best_height: u64,
        best_hash: [u8; 32],
    ) -> anyhow::Result<()> {
        self.prefetch.clear().await;
        recover_to_source(
            &self.store,
            &self.archive,
            self.source.as_ref(),
            self.source.get_best_height().await?,
            self.config.reorg_window_blocks,
        )
        .await?;
        // Failed publication stays unavailable until recovery has completed.
        self.archive.begin_recovery()?;
        self.archive.withdraw_manifest()?;
        let current_height = self.source.get_best_height().await?;
        let changed = current_height != best_height
            || self.source.get_block_hash(current_height).await? != best_hash;
        if changed || error.downcast_ref::<ChainMoved>().is_some() {
            // Recheck the durable tip after observing the changed source, before
            // making the recovered publication visible again.
            recover_to_source(
                &self.store,
                &self.archive,
                self.source.as_ref(),
                current_height,
                self.config.reorg_window_blocks,
            )
            .await?;
            self.reset_committed_state(true).await?;
            tracing::warn!(%error,"discarded batch after chain movement");
            return Ok(());
        }
        Err(error)
    }

    /// Admit the largest ordered prefix without downloading rejected blocks again.
    async fn fetch_into_ram(
        &mut self,
        maximum_blocks: usize,
        through_height: u64,
        metrics: &mut BatchMetrics,
    ) -> anyhow::Result<bool> {
        if maximum_blocks == 0 {
            return Ok(false);
        }
        if self.prefetch.decoded.blocks.is_empty() {
            if self.prefetch.task.is_none() {
                self.start_prefetch(through_height, self.config.limits)?;
            }
            self.prefetch.receive().instrument(tracing::debug_span!(target: "btc_data_profile", "wait_prefetch", height = self.next_height)).await?;
        }
        let mut count = 0;
        let mut high = maximum_blocks.min(self.prefetch.decoded.blocks.len());
        while count < high {
            let mid = count + (high - count).div_ceil(2);
            let (bytes, items) = estimate(&self.prefetch.decoded.blocks[..mid])?;
            if self.ram.admit(mid, bytes, items) {
                count = mid;
            } else {
                high = mid - 1;
            }
        }
        if count == 0 {
            tracing::debug!(target: "btc_data_profile", height = self.next_height, "RAM admission deferred");
            return Ok(false);
        }
        let decoded = self.prefetch.decoded.take_prefix(count);
        if let Err(error) =
            validate_decoded_chunk(&decoded.blocks, self.next_height, self.previous_hash)
        {
            // Prefetch may span a tip change before this iteration began.
            // Only classify a continuity failure as reorg-related when a
            // fetched hash actually disagrees with the current source.
            for block in &decoded.blocks {
                if self.source.get_block_hash(block.height).await?
                    != block.block_hash.to_byte_array()
                {
                    return Err(ChainMoved.into());
                }
            }
            return Err(error);
        }
        // A prefetch task receives only the work budget left after the
        // current application and potential commit. Small budgets or heavy
        // chunks fall back to on-demand fetching without discarding data.
        if self.prefetch.decoded.blocks.is_empty() {
            if let Some(limits) = self.overlap_limits(&decoded)? {
                self.start_prefetch(through_height, limits)?;
            }
        }
        let blocks = self.apply_decoded_chunk(decoded, metrics)?;
        for block in blocks {
            self.stage_block(block)?;
        }
        self.sync_blocks += count as u64;
        Ok(true)
    }

    fn log_sync_complete(&self, height: u64) {
        tracing::info!(
            height,
            applied_blocks = self.sync_blocks,
            committed_blocks = self.sync_committed_blocks,
            elapsed_ms = self.sync_started.elapsed().as_millis(),
            blocks_per_sec =
                self.sync_blocks as f64 / self.sync_started.elapsed().as_secs_f64().max(0.001),
            "initial synchronization completed"
        );
    }

    fn overlap_limits(&self, decoded: &DecodedChunk) -> anyhow::Result<Option<PipelineLimits>> {
        if self.config.fetch_blocks == 1 {
            return Ok(None);
        }
        let base = self.config.limits;
        let (apply_bytes, _) = estimate(&decoded.blocks)?;
        // Upper-bound upcoming commit rows (one create and one first-sighting
        // row per output, one delete per input); actual netting can only help.
        let pending_rows = self
            .ram
            .with_pending(|pending| base.estimated_commit_rows(pending))?;
        let new_rows = decoded
            .blocks
            .iter()
            .flat_map(|b| &b.txs)
            .try_fold(0usize, |n, tx| {
                n.checked_add(tx.outputs.len().checked_mul(2)?)?
                    .checked_add(tx.inputs.len())
            })
            .context("overlap row estimate overflow")?;
        let commit_rows = pending_rows
            .saturating_add(new_rows)
            .min(base.items)
            .min(base.batch_bytes.saturating_sub(4096) / 64);
        let commit_bytes = commit_rows.saturating_mul(512);
        let largest_pending = self.ram.memory_sample().2;
        // Retain a scratch floor for archive encoding, plus the larger of the
        // application and native commit estimates (they do not run together).
        let foreground = apply_bytes
            .max(commit_bytes)
            .max(largest_pending)
            .max(64 * MIB);
        let limits = PipelineLimits {
            working_bytes: base.working_bytes.saturating_sub(foreground),
            ..base
        };
        let carry = self.prefetch.retained_bytes()?;
        let worst_decode =
            base.decode_reservation(crate::pipeline_limits::MAX_RAW_BYTES, base.undo_owned_bytes)?;
        if limits.validate().is_err() || carry.saturating_add(worst_decode) > limits.working_bytes {
            return Ok(None);
        }
        Ok(Some(limits))
    }

    fn commit_work_limit(&self) -> anyhow::Result<usize> {
        let reserved = if self.prefetch.task.is_some() {
            self.prefetch.task_work_bytes
        } else {
            self.prefetch.retained_bytes()?
        };
        Ok(self.config.limits.working_bytes.saturating_sub(reserved))
    }

    fn start_prefetch(
        &mut self,
        through_height: u64,
        limits: PipelineLimits,
    ) -> anyhow::Result<()> {
        let height = self.prefetch.next_height.unwrap_or(self.next_height);
        if height > through_height || self.prefetch.task.is_some() {
            return Ok(());
        }
        let count = self
            .config
            .fetch_blocks
            .min(usize::try_from(through_height - height + 1).unwrap_or(usize::MAX));
        self.prefetch.task_work_bytes = limits.working_bytes;
        let pool = self.decoder.clone();
        let source = self.source.clone();
        let undo = self.undo_source.clone();
        let carry = std::mem::take(&mut self.prefetch.carry);
        self.prefetch.task_cancel = Some(carry.cancelled.clone());
        self.prefetch.task = Some(tokio::spawn(async move {
            let mut carry = carry;
            let chunk = fetch_chunk_with_carry(
                &pool,
                source.as_ref(),
                undo.as_ref(),
                height,
                count,
                limits,
                &mut carry,
            )
            .await?;
            anyhow::ensure!(
                !chunk.blocks.is_empty(),
                "one decoded block exceeds pipeline budget"
            );
            Ok((chunk, carry))
        }));
        Ok(())
    }

    async fn process_historical_batch(&mut self, eligible_tip: u64) -> anyhow::Result<bool> {
        let started = Instant::now();
        let mut metrics = BatchMetrics::default();
        let maximum_batch_blocks = HISTORICAL_COMMIT_BLOCKS.min(self.ram.limits().blocks);
        let pending_blocks = self.ram.pending_len();
        let available_blocks = self.ram.limits().blocks.saturating_sub(pending_blocks);
        let batch_room = maximum_batch_blocks.saturating_sub(pending_blocks);
        let remaining_blocks =
            usize::try_from(eligible_tip - self.next_height + 1).unwrap_or(usize::MAX);
        let maximum_fetch_blocks = remaining_blocks
            .min(self.config.fetch_blocks)
            .min(available_blocks)
            .min(batch_room);
        let fetched = self
            .fetch_into_ram(maximum_fetch_blocks, eligible_tip, &mut metrics)
            .await?;
        let blocked_by_memory = !fetched;
        let pending_blocks = self.ram.pending_len();
        anyhow::ensure!(
            pending_blocks > 0 || !blocked_by_memory,
            "one historical block exceeds the RAM budget"
        );
        if pending_blocks == 0 {
            return Ok(fetched);
        }
        let reached_checkpoint = pending_blocks == maximum_batch_blocks
            || self.next_height > eligible_tip
            || blocked_by_memory
            || self.ram.limits().blocks == pending_blocks;
        // A write batch must also fit the RocksDB budget. A limited prefix is
        // committed instead of holding increasingly large pending state.
        let work_limit = self.commit_work_limit()?;
        let fits_write_batch = self
            .ram
            .with_pending(|pending| self.store.fits_commit_with_work_limit(pending, work_limit))?;
        if reached_checkpoint || !fits_write_batch {
            self.commit_pending_prefix(pending_blocks, metrics, started, eligible_tip)
                .await?;
        }
        Ok(true)
    }

    /// Fetch blocks through the node tip into the RAM tail and commit mature ones in batches.
    ///
    /// While catching up, commits carry `commit_blocks` mature blocks. At the tip,
    /// mature blocks accumulate until `tip_commit_blocks` or `commit_interval`
    /// (`force` commits whatever is mature). Returns whether any work was done.
    async fn process_commit(&mut self, best_height: u64, force: bool) -> anyhow::Result<bool> {
        let started = Instant::now();
        let mut metrics = BatchMetrics::default();
        let delay = self.config.reorg_window_blocks;
        let catching_up = self.next_height <= best_height;
        let target = self.config.tip_commit_blocks;
        let mut fetched = false;
        // Keep the entire young window plus at most one mature commit batch.
        // Without this allowance, indexing to the actual tip would force a
        // durable write on every new block instead of preserving the cadence.
        let maximum_pending = self.ram.limits().blocks.min(delay + target - 1);
        let room = maximum_pending.saturating_sub(self.ram.pending_len());
        let eligible_tip = archive_eligible_height(best_height, delay);
        if catching_up && room > 0 {
            let remaining =
                usize::try_from(best_height - self.next_height + 1).unwrap_or(usize::MAX);
            let maximum_fetch_blocks = remaining.min(self.config.fetch_blocks).min(room);
            fetched = self
                .fetch_into_ram(maximum_fetch_blocks, best_height, &mut metrics)
                .await?;
            if !fetched {
                // The rejected decoded block is still prefetched, with no index mutation.
                // Release mature records before transferring any cache budget.
                if let Some(tip) = eligible_tip {
                    let mature = self.eligible_pending_len(tip);
                    if mature > 0 {
                        self.commit_pending_prefix(mature, metrics, started, tip)
                            .await?;
                        return Ok(true);
                    }
                }
                let (bytes, items) = estimate(&self.prefetch.decoded.blocks[..1])?;
                let required = self.ram.admission_bytes(1, bytes, items);
                if let Some(required) = required {
                    if self.grow_window(required)? {
                        return Ok(true);
                    }
                }
                let limits = self.ram.limits();
                anyhow::bail!(
                    "young LightBlock tail exceeds RAM admission: height={}, pending_blocks={}/{}, accounted_bytes={}, incoming_estimate_bytes={}, required_bytes={:?}, byte_limit={}, byte_ceiling={}, accounted_items={}, incoming_items={}, item_limit={}; increase --memory or lower serving reservations; minimum delay is never bypassed",
                    self.next_height, self.ram.pending_len(), limits.blocks,
                    self.ram.accounted_bytes(), bytes, required, limits.bytes,
                    self.window_ceiling.max(limits.bytes), self.ram.accounted_items(), items, limits.items
                );
            }
        }
        let mature = eligible_tip.map_or(0, |height| self.eligible_pending_len(height));
        if mature == 0 {
            self.mature_since = None;
            return Ok(fetched);
        }
        let since = *self.mature_since.get_or_insert_with(Instant::now);
        if !force
            && self.ram.pending_len() < maximum_pending
            && mature < target
            && since.elapsed() < self.config.commit_interval
        {
            return Ok(fetched);
        }
        self.commit_pending_prefix(mature, metrics, started, eligible_tip.unwrap_or(0))
            .await?;
        Ok(true)
    }

    /// Count the pending prefix eligible by absolute best-chain height.
    fn eligible_pending_len(&self, eligible_tip: u64) -> usize {
        let pending_blocks = self.ram.pending_len();
        let first_pending_height = self.next_height.saturating_sub(pending_blocks as u64);
        if first_pending_height > eligible_tip {
            return 0;
        }
        let eligible_blocks = eligible_tip - first_pending_height + 1;
        pending_blocks.min(usize::try_from(eligible_blocks).unwrap_or(usize::MAX))
    }

    /// Validate and publish a prefix using the existing crash-safe commit path.
    async fn commit_pending_prefix(
        &mut self,
        requested_blocks: usize,
        metrics: BatchMetrics,
        started: Instant,
        eligible_tip: u64,
    ) -> anyhow::Result<()> {
        let work_limit = self.commit_work_limit()?;
        let blocks_to_commit = self.ram.with_pending(|pending| {
            let mut low = 0;
            let mut high = requested_blocks;
            while low < high {
                let mid = low + (high - low).div_ceil(2);
                if self
                    .store
                    .fits_commit_with_work_limit(&pending[..mid], work_limit)?
                {
                    low = mid;
                } else {
                    high = mid - 1;
                }
            }
            anyhow::ensure!(low > 0, "one eligible block exceeds commit budget");
            Ok::<_, anyhow::Error>(low)
        })?;
        let pending = self.ram.take_prefix(blocks_to_commit);
        let first_height = pending[0].storage_block.height;
        let last = pending
            .last()
            .ok_or_else(|| anyhow::anyhow!("empty batch"))?;
        if self
            .source
            .get_block_hash(last.storage_block.height)
            .await?
            != last.storage_block.block_hash.to_byte_array()
        {
            return Err(ChainMoved.into());
        }
        if let Some(tip) = self.store.tip()? {
            if self.source.get_block_hash(tip.height).await? != tip.block_hash.to_byte_array() {
                return Err(ChainMoved.into());
            }
        }
        self.commit_batch(first_height, pending, metrics, started)?;
        // Publication is durable before readers stop waiting for the commit.
        self.ram.finish_commit();
        self.mature_since = (self.eligible_pending_len(eligible_tip) > 0).then(Instant::now);
        Ok(())
    }

    fn apply_decoded_chunk(
        &mut self,
        decoded: DecodedChunk,
        metrics: &mut BatchMetrics,
    ) -> anyhow::Result<Vec<AppliedBlock>> {
        let _span = tracing::debug_span!(target: "btc_data_profile", "apply_chunk", first_height = self.next_height, blocks = decoded.blocks.len()).entered();
        metrics.raw_bytes = metrics
            .raw_bytes
            .checked_add(decoded.raw_bytes)
            .ok_or_else(|| anyhow::anyhow!("raw byte counter overflow"))?;
        let spend_outpoints = collect_spend_outpoints(&decoded.blocks);
        let pending_spends = self
            .state
            .take_pending_outpoints(spend_outpoints.iter().copied());
        let pending_keys = pending_spends
            .iter()
            .map(|(outpoint, _)| *outpoint)
            .collect::<HashSet<_>>();
        let (historical_spends, reuse) = lookup_chunk_inputs(
            &self.store,
            &self.state,
            &decoded.blocks,
            spend_outpoints,
            &pending_keys,
        )?;
        let mut lookups =
            ChunkLookups::new(pending_spends.into_iter().chain(historical_spends), reuse);
        let mut applied = Vec::with_capacity(decoded.blocks.len());
        for block in decoded.blocks {
            self.previous_hash = Some(block.block_hash);
            self.next_height = block
                .height
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("block height overflow"))?;
            applied.push(tracing::debug_span!(target: "btc_data_profile", "apply_block", height = block.height).in_scope(|| self.state.apply_block(block, &mut lookups))?);
        }
        self.state.absorb_pending_outpoints(lookups.into_spends());
        Ok(applied)
    }

    fn commit_batch(
        &mut self,
        first_height: u64,
        pending: Vec<AppliedBlock>,
        mut metrics: BatchMetrics,
        started: Instant,
    ) -> anyhow::Result<()> {
        let last = pending
            .last()
            .ok_or_else(|| anyhow::anyhow!("empty commit batch"))?;
        let last_height = last.storage_block.height;
        let last_hash = last.storage_block.block_hash;
        let commit_started = Instant::now();
        let (bitmap_spends, file_syncs, directory_syncs) = self.publish_archive_batch(
            first_height,
            &pending,
            last_height,
            last_hash,
            &mut metrics,
        )?;
        self.evict_committed_state(&pending);
        self.sync_committed_blocks += pending.len() as u64;
        tracing::info!(
            first_height,
            last_height,
            blocks = pending.len(),
            iteration_raw_mb = metrics.raw_bytes / 1024 / 1024,
            archive_mb = metrics.archive_bytes / 1024 / 1024,
            bitmap_spends,
            file_syncs,
            directory_syncs,
            next_tid = self.state.next_tid(),
            recent_reuse_keys = self.state.recent_reuse_key_count(),
            ram_accounted_bytes = self.ram.accounted_bytes(),
            iteration_ms = started.elapsed().as_millis(),
            commit_ms = commit_started.elapsed().as_millis(),
            sync_applied_blocks = self.sync_blocks,
            sync_committed_blocks = self.sync_committed_blocks,
            sync_committed_blocks_per_sec = self.sync_committed_blocks as f64
                / self.sync_started.elapsed().as_secs_f64().max(0.001),
            sync_elapsed_ms = self.sync_started.elapsed().as_millis(),
            sync_blocks_per_sec =
                self.sync_blocks as f64 / self.sync_started.elapsed().as_secs_f64().max(0.001),
            rss_mb = current_rss_mb().unwrap_or(0),
            "indexed finalized range"
        );
        Ok(())
    }
    fn publish_archive_batch(
        &mut self,
        first_height: u64,
        pending: &[AppliedBlock],
        last_height: u64,
        last_hash: BlockHash,
        metrics: &mut BatchMetrics,
    ) -> anyhow::Result<(usize, usize, usize)> {
        // Create only new block paths above the durable tip. Dirty intent and
        // the odd recovery epoch precede writes; the archive durability barrier
        // precedes the database commit and manifest publication.
        if let Some(committed_tip) = self.store.tip()? {
            anyhow::ensure!(
                first_height > committed_tip.height,
                "archive write would replace committed block at height {first_height}"
            );
            self.archive
                .refresh_spentness(self.config.start_height, committed_tip.height)?;
        }
        self.archive.check_spentness_limit(
            pending
                .last()
                .context("empty commit batch")?
                .storage_block
                .next_tid()?,
            last_height,
            self.config.start_height,
        )?;
        let _span = tracing::debug_span!(target: "btc_data_profile", "publish_archive_batch", first_height, last_height).entered();
        tracing::debug_span!(target: "btc_data_profile", "commit_intent")
            .in_scope(|| self.store.begin_commit(&self.archive, pending))?;
        let mut archive_batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
        let mut bitmap_spends = 0;
        for block in pending {
            bitmap_spends += block.spent_utxos.len();
            metrics.archive_bytes += self
                .archive
                .stage_block(&block.storage_block, &mut archive_batch)?;
        }
        let (file_syncs, directory_syncs) = archive_batch
            .sync_all_with_workers(if self.config.fetch_blocks > 1 { 4 } else { 1 })?;
        tracing::debug_span!(target: "btc_data_profile", "append_spentness").in_scope(|| {
            self.archive
                .append_spentness(pending.iter().map(|block| &block.storage_block))
        })?;
        if let Err(error) = tracing::debug_span!(target: "btc_data_profile", "commit_rocksdb")
            .in_scope(|| {
                self.store
                    .commit_applied_blocks(pending, last_height, last_hash)
            })
        {
            self.archive.clear_spentness()?;
            return Err(error);
        }
        log_rocks_memory(&self.store, "committed-before-flush");
        tracing::debug_span!(target: "btc_data_profile", "publish_manifest").in_scope(|| {
            self.archive.write_manifest(&manifest_for_tip(
                self.config.network,
                self.config.start_height,
                last_height,
                last_hash,
            ))
        })?;

        log_rocks_memory(&self.store, "published");
        tracing::info!(target: "btc_data_memory", window_bytes = self.ram.accounted_bytes(), bitmap_bytes = btc_data_archive::bitmap::spentness_bytes(pending.last().context("empty commit batch")?.storage_block.next_tid()?), vm_hwm_bytes = peak_rss_bytes(), "window memory sample");

        Ok((bitmap_spends, file_syncs, directory_syncs))
    }

    fn evict_committed_state(&mut self, pending: &[AppliedBlock]) {
        self.state.evict_committed_outpoints(
            pending
                .iter()
                .flat_map(|block| block.created_utxos.iter().map(|utxo| utxo.outpoint)),
        );
        self.state
            .evict_committed_reuse(pending.iter().flat_map(|b| b.reuse_updates.iter().copied()));
    }
}

/// Repair durable state before indexing. Returns true when RAM/manifest must be rebuilt.
/// A persisted block is no longer canonical. Operators must explicitly resync.
#[derive(Debug, thiserror::Error)]
#[error("fatal deep reorg: {details}")]
pub struct ResyncRequired {
    details: String,
}

async fn recover_to_source(
    store: &RocksIndexStore,
    archive: &Archive,
    source: &dyn BlockSource,
    best: u64,
    reorg_window_blocks: usize,
) -> anyhow::Result<bool> {
    if let Some(tip) = store.tip()? {
        let source_hash = if tip.height <= best {
            Some(source.get_block_hash(tip.height).await?)
        } else {
            None
        };
        if source_hash != Some(tip.block_hash.to_byte_array()) {
            let source_hash = source_hash.map_or_else(
                || "unavailable (source chain is shorter)".to_owned(),
                btc_data_core::hash::to_display_hex,
            );
            return Err(ResyncRequired {
                details: format!(
                    "durable tip {} ({}) differs from source hash {} at that height (best height {}, archive delay {} blocks); index and archive are invalid. Stop serving; delete the index database and archive directory, then resync from the configured origin",
                    tip.height,
                    btc_data_core::hash::to_display_hex(tip.block_hash.to_byte_array()),
                    source_hash,
                    best,
                    reorg_window_blocks,
                ),
            }.into());
        }
    }
    let discarded = store.discard_uncommitted(archive)?;
    if discarded {
        tracing::warn!(
            "interrupted commit; discarded unpublished archive files above the durable tip"
        );
    }
    Ok(discarded)
}

fn repair_manifest(
    archive: &Archive,
    tip: Option<crate::storage::index_store::IndexTip>,
    network: ArchiveNetwork,
    start_height: u64,
) -> anyhow::Result<u32> {
    let next_tid = committed_next_tid(archive, tip)?;
    let Some(tip) = tip else {
        archive.clear_spentness()?;
        archive.withdraw_manifest()?;
        archive.finish_recovery()?;
        return Ok(0);
    };
    archive.refresh_spentness(start_height, tip.height)?;
    archive.write_manifest(&manifest_for_tip(
        network,
        start_height,
        tip.height,
        tip.block_hash,
    ))?;
    Ok(next_tid)
}

fn committed_next_tid(
    archive: &Archive,
    tip: Option<crate::storage::index_store::IndexTip>,
) -> anyhow::Result<u32> {
    let Some(tip) = tip else {
        return Ok(0);
    };
    let (hash, next_tid) = archive.read_block_tip(tip.height)?;
    anyhow::ensure!(
        hash == tip.block_hash,
        "archive and RocksDB tip hashes differ"
    );
    Ok(next_tid)
}

fn manifest_for_tip(
    network: ArchiveNetwork,
    start_height: u64,
    height: u64,
    block_hash: BlockHash,
) -> Manifest {
    Manifest {
        network: network.to_string(),
        start_height,

        tip: Some(ChainTip {
            height,
            block_hash: btc_data_core::hash::to_display_hex(block_hash.to_byte_array()),
        }),
    }
}

fn current_rss_mb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kib = status
        .lines()
        .find(|line| line.starts_with("VmRSS:"))?
        .split_whitespace()
        .nth(1)?
        .parse::<u64>()
        .ok()?;
    Some(kib / 1024)
}

fn collect_spend_outpoints(blocks: &[BlockScanInput]) -> Vec<OutPoint> {
    let mut outpoints = blocks
        .iter()
        .flat_map(|block| &block.txs)
        .flat_map(|tx| &tx.inputs)
        .map(|input| input.previous_output)
        .filter(|outpoint| !outpoint.is_null())
        .collect::<Vec<_>>();
    outpoints.sort_by_key(|outpoint| (outpoint.txid, outpoint.vout));
    outpoints.dedup();
    outpoints
}

type SpendLookups = Vec<(OutPoint, crate::p2tr_indexer::SpendLookup)>;
type ReuseLookups = Vec<([u8; 32], crate::p2tr_indexer::ReuseEntry)>;

/// Perform independent RocksDB lookups in parallel. The results are applied
/// only afterward, in canonical block order, so this does not change tIDs or
/// first-seen reuse classification.
fn lookup_chunk_inputs(
    store: &RocksIndexStore,
    state: &P2trIndexerState,
    blocks: &[BlockScanInput],
    spend_outpoints: Vec<OutPoint>,
    pending_keys: &HashSet<OutPoint>,
) -> anyhow::Result<(SpendLookups, ReuseLookups)> {
    std::thread::scope(|scope| {
        let spend_span = tracing::debug_span!(target: "btc_data_profile", "lookup_outpoints");
        let spend_worker = scope.spawn(move || {
            spend_span.in_scope(|| lookup_spends(store, blocks, spend_outpoints, pending_keys))
        });
        let reuse_result = tracing::debug_span!(target: "btc_data_profile", "lookup_reuse")
            .in_scope(|| lookup_reuse(store, state, blocks));
        let spends = spend_worker
            .join()
            .map_err(|_| anyhow::anyhow!("outpoint lookup worker panicked"))??;
        Ok((spends, reuse_result?))
    })
}

fn lookup_spends(
    store: &RocksIndexStore,
    blocks: &[BlockScanInput],
    mut outpoints: Vec<OutPoint>,
    pending_keys: &HashSet<OutPoint>,
) -> anyhow::Result<Vec<(OutPoint, crate::p2tr_indexer::SpendLookup)>> {
    let created = blocks
        .iter()
        .flat_map(|block| &block.txs)
        .flat_map(|tx| {
            tx.outputs.iter().map(|output| OutPoint {
                txid: tx.txid,
                vout: output.vout,
            })
        })
        .collect::<HashSet<_>>();
    outpoints.retain(|outpoint| !pending_keys.contains(outpoint) && !created.contains(outpoint));
    store.lookup_outpoints(&outpoints)
}

fn lookup_reuse(
    store: &RocksIndexStore,
    state: &P2trIndexerState,
    blocks: &[BlockScanInput],
) -> anyhow::Result<Vec<([u8; 32], crate::p2tr_indexer::ReuseEntry)>> {
    let mut keys = blocks
        .iter()
        .flat_map(|block| block.txs.iter())
        .flat_map(|tx| tx.outputs.iter())
        .map(|output| output.xonly_key)
        .filter(|key| !state.has_recent_reuse_knowledge(key))
        .collect::<Vec<_>>();
    keys.sort_unstable();
    keys.dedup();
    store.lookup_reuse(&keys)
}

#[derive(Default)]
struct DecodedChunk {
    blocks: Vec<BlockScanInput>,
    raw_bytes: usize,
    raw_sizes: Vec<usize>,
}
impl DecodedChunk {
    fn take_prefix(&mut self, count: usize) -> Self {
        let raw_sizes: Vec<_> = self.raw_sizes.drain(..count).collect();
        let raw_bytes = raw_sizes.iter().sum();
        self.raw_bytes -= raw_bytes;
        Self {
            blocks: self.blocks.drain(..count).collect(),
            raw_bytes,
            raw_sizes,
        }
    }
}

#[derive(Default)]
struct FetchCarry {
    frames: VecDeque<FetchedBlock>,
    cancelled: Arc<AtomicBool>,
}

type PrefetchResult = anyhow::Result<(DecodedChunk, FetchCarry)>;
#[derive(Default)]
struct Prefetch {
    task: Option<tokio::task::JoinHandle<PrefetchResult>>,
    task_work_bytes: usize,
    carry: FetchCarry,
    task_cancel: Option<Arc<AtomicBool>>,
    decoded: DecodedChunk,
    next_height: Option<u64>,
}
impl Prefetch {
    async fn receive(&mut self) -> anyhow::Result<()> {
        let task = self.task.as_mut().context("missing prefetch task")?;
        let result = task.await;
        self.task = None;
        self.task_work_bytes = 0;
        self.task_cancel = None;
        let (chunk, carry) = result??;
        self.next_height = Some(
            chunk
                .blocks
                .last()
                .context("empty prefetch")?
                .height
                .checked_add(1)
                .context("height overflow")?,
        );
        self.carry = carry;
        self.decoded = chunk;
        Ok(())
    }
    fn retained_bytes(&self) -> anyhow::Result<usize> {
        let mut bytes = self
            .carry
            .frames
            .iter()
            .try_fold(0usize, |n, f| n.checked_add(f.retained_reserve()))
            .context("retained frame budget overflow")?;
        for block in &self.decoded.blocks {
            bytes = bytes
                .checked_add(crate::tip_buffer::retained_decode_bytes(block)?)
                .context("retained chunk budget overflow")?;
        }
        Ok(bytes)
    }
    async fn clear(&mut self) {
        // Finish the admitted source requests and blocking jobs before a new
        // branch or memory phase may start. Never publish speculative data.
        if let Some(cancelled) = self.task_cancel.take() {
            cancelled.store(true, Ordering::Relaxed);
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        *self = Self::default();
    }
}
impl Drop for Prefetch {
    fn drop(&mut self) {
        if let Some(cancelled) = self.task_cancel.take() {
            cancelled.store(true, Ordering::Relaxed);
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn wait_for_shutdown() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {result=tokio::signal::ctrl_c()=>result, _=term.recv()=>Ok(())}
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}

pub async fn run(args: IndexerConfig, bundle: SourceBundle) -> anyhow::Result<()> {
    let (sender, shutdown) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        if let Err(error) = wait_for_shutdown().await {
            tracing::error!(%error,"shutdown signal registration failed");
            return;
        }
        let _ = sender.send(true);
    });
    if args.bootstrap_check_only {
        let limits = args.work_limits.validate()?;
        let first = args
            .start_height
            .unwrap_or_else(|| args.network.default_start_height());
        let report = check_bootstrap(&bundle, args.network, first, limits).await?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    Indexer::new(args, bundle, shutdown).await?.run().await
}

/// A fetched frame retains its conservative source reservation until admitted
/// to a blocking decode worker. No uncharged raw/undo queue is introduced.
struct FetchedBlock {
    height: u64,
    hash: [u8; 32],
    raw: bytes::Bytes,
    undo: BlockSpentTxOuts,
    undo_bytes: usize,
    reservation: usize,
    item_reservation: usize,
}

impl FetchedBlock {
    fn retained_reserve(&self) -> usize {
        RAW_SOURCE_RESERVE + self.undo_bytes
    }
}

async fn fetch_for_decode(
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    height: u64,
    limits: PipelineLimits,
) -> anyhow::Result<FetchedBlock> {
    let started = Instant::now();
    let mut frame = source
        .get_block_by_height(height)
        .instrument(tracing::debug_span!(target: "btc_data_profile", "fetch_frame", height))
        .await?;
    anyhow::ensure!(frame.height == height, "source frame height mismatch");
    anyhow::ensure!(
        frame.bytes.len() <= crate::pipeline_limits::MAX_RAW_BYTES,
        "oversized raw block"
    );
    if frame.spent_txouts.is_none() {
        frame.spent_txouts = undo_source
            .get_block_spent_txouts(frame.hash)
            .instrument(tracing::debug_span!(target: "btc_data_profile", "fetch_undo", height))
            .await
            .with_context(|| format!("undo source at height {height}"))?;
    }
    let undo = frame
        .spent_txouts
        .take()
        .ok_or_else(|| anyhow::anyhow!("missing undo data at height {height}"))?;
    let undo_bytes = undo_owned_bytes(&undo)?;
    anyhow::ensure!(
        undo_bytes <= limits.undo_owned_bytes,
        "undo owned limit exceeded at height {height}"
    );
    let reservation = limits.admit_decode(0, frame.bytes.len(), undo_bytes)?;
    let item_reservation = limits.decode_item_reservation(frame.bytes.len());
    if started.elapsed() > Duration::from_secs(1) {
        tracing::warn!(
            height,
            elapsed_ms = started.elapsed().as_millis(),
            source = source.name(),
            "slow block/undo fetch"
        );
    }
    Ok(FetchedBlock {
        height,
        hash: frame.hash,
        raw: frame.bytes,
        undo,
        undo_bytes,
        reservation,
        item_reservation,
    })
}

struct DecodedFrame {
    block: BlockScanInput,
    raw_bytes: usize,
    bytes: usize,
    retained_bytes: usize,
    items: usize,
    reservation: usize,
    item_reservation: usize,
}

fn decode_fetched(frame: FetchedBlock, limits: PipelineLimits) -> anyhow::Result<DecodedFrame> {
    let FetchedBlock {
        height,
        hash,
        raw,
        undo,
        undo_bytes,
        reservation,
        item_reservation,
    } = frame;
    let _span = tracing::debug_span!(target: "btc_data_profile", "decode_block", height).entered();
    let raw_bytes = raw.len();
    let block = decode_block_frame(height, hash, raw.as_ref(), Some(&undo))?;
    drop(raw);
    drop(undo);
    let (bytes, items) = limits.charge(std::slice::from_ref(&block))?;
    let retained_bytes = crate::tip_buffer::retained_decode_bytes(&block)?;
    tracing::debug!(target: "btc_data_memory", height, raw_bytes, undo_bytes, decoded_bytes = bytes, retained_bytes, application_reservation_bytes = bytes, "decode memory sample");
    anyhow::ensure!(
        bytes <= reservation && retained_bytes <= bytes && items <= item_reservation,
        "decoded block exceeds reservation"
    );
    Ok(DecodedFrame {
        block,
        raw_bytes,
        bytes,
        retained_bytes,
        items,
        reservation,
        item_reservation,
    })
}

async fn fetch_and_decode_chunk(
    pool: &DecodePool,
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    chunk_start: u64,
    chunk_count: usize,
    limits: PipelineLimits,
) -> anyhow::Result<DecodedChunk> {
    let mut carry = FetchCarry::default();
    fetch_chunk_with_carry(
        pool,
        source,
        undo_source,
        chunk_start,
        chunk_count,
        limits,
        &mut carry,
    )
    .await
}

async fn fetch_chunk_with_carry(
    pool: &DecodePool,
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    chunk_start: u64,
    chunk_count: usize,
    limits: PipelineLimits,
    carry: &mut FetchCarry,
) -> anyhow::Result<DecodedChunk> {
    let cancelled = &carry.cancelled;
    let carry = &mut carry.frames;
    // As in the original ordered source stream, keep independent requests in
    // flight, but charge each before admission. Only the compact decoded prefix
    // leaves this function. Blocking workers retain the lease on cancellation.
    let lease = pool
        .acquire()
        .instrument(tracing::debug_span!(target: "btc_data_profile", "decode_lease_wait"))
        .await?;
    let started = Instant::now();
    let source_reserve = limits.source_reserve()?;
    let expansion = limits
        .decode_reservation(
            crate::pipeline_limits::MAX_RAW_BYTES,
            limits.undo_owned_bytes,
        )?
        .saturating_sub(source_reserve);
    let mut fetches = FuturesOrdered::new();
    let mut decodes = FuturesOrdered::new();
    let mut pending: Option<FetchedBlock> = None;
    let mut blocks = Vec::new();
    let mut raw_bytes = 0usize;
    let mut raw_sizes = Vec::new();
    // Includes both completed prefix and all admitted blocking workers.
    let mut charged = 0usize;
    let mut application_charged = 0usize;
    let source_retained_reserve = RAW_SOURCE_RESERVE + limits.undo_owned_bytes;
    let mut items = 0usize;
    let mut offset = carry.len();
    let reused_fetches = carry.len();
    let mut peak_fetches = 0usize;
    let mut peak_decodes = 0usize;
    let mut admission_wait = Duration::ZERO;
    let result: anyhow::Result<()> = async {
        loop {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            if blocks.len() + decodes.len() == chunk_count {
                if decodes.is_empty() {
                    break;
                }
            } else if pending.is_none() {
                pending = carry.pop_front();
            }
            // Make room for one worst-case source -> decode transition when
            // admitting multiple fetches. A lone fetch can use the remaining
            // source budget and is still checked before decode admission.
            // Each additional request costs the existing full source reserve.
            // Ready-but-not-yet-consumed frames count in FuturesOrdered::len().
            if pending.is_none() && carry.is_empty() {
                while offset < chunk_count
                    && !cancelled.load(Ordering::Relaxed)
                    && charged
                        .checked_add(source_reserve.saturating_mul(fetches.len() + 1))
                        .and_then(|n| n.checked_add(if fetches.is_empty() { 0 } else { expansion }))
                        .is_some_and(|n| n <= limits.working_bytes)
                    && application_charged
                        .checked_add(source_retained_reserve.saturating_mul(fetches.len() + 1))
                        .is_some_and(|n| n <= limits.working_bytes)
                {
                    let height = chunk_start
                        .checked_add(u64::try_from(offset)?)
                        .ok_or_else(|| anyhow::anyhow!("fetch height overflow"))?;
                    fetches.push_back(fetch_for_decode(source, undo_source, height, limits));
                    peak_fetches = peak_fetches.max(fetches.len());
                    offset += 1;
                }
            }
            if let Some(frame) = pending.as_ref() {
                let carried_bytes = carry
                    .iter()
                    .map(FetchedBlock::retained_reserve)
                    .sum::<usize>();
                let fits = charged
                    .checked_add(frame.reservation)
                    .and_then(|n| n.checked_add(source_reserve.saturating_mul(fetches.len())))
                    .and_then(|n| n.checked_add(carried_bytes))
                    .is_some_and(|n| n <= limits.working_bytes)
                    && application_charged
                        .checked_add(frame.reservation)
                        .and_then(|n| n.checked_add(carried_bytes))
                        .and_then(|n| {
                            n.checked_add(source_retained_reserve.saturating_mul(fetches.len()))
                        })
                        .is_some_and(|n| n <= limits.working_bytes)
                    && items
                        .checked_add(frame.item_reservation)
                        .is_some_and(|n| n <= limits.items);
                if fits
                    && decodes.len() < pool.parallelism
                    && blocks.len() + decodes.len() < chunk_count
                {
                    let frame = pending.take().expect("pending frame");
                    charged += frame.reservation;
                    application_charged += frame.reservation;
                    items += frame.item_reservation;
                    decodes.push_back(DecodePool::spawn(lease.clone(), move || {
                        decode_fetched(frame, limits)
                    }));
                    peak_decodes = peak_decodes.max(decodes.len());
                    continue;
                }
                // No worker can release more capacity. Return the admitted
                // prefix; the next chunk starts at the first unprocessed height.
                if decodes.is_empty() {
                    if blocks.is_empty() && !fetches.is_empty() {
                        while let Some(frame) = fetches.next().await {
                            carry.push_back(frame?);
                        }
                        continue;
                    }
                    break;
                }
            }
            if fetches.is_empty() && decodes.is_empty() {
                break;
            }
            let admission_started = Instant::now();
            let waiting_on_admission = pending.is_some();
            tokio::select! {
                frame = fetches.next(), if pending.is_none() && !fetches.is_empty() => {
                    pending = Some(frame.expect("nonempty fetch queue")?);
                }
                result = decodes.next(), if !decodes.is_empty() => {
                    let decoded = result.expect("nonempty decode queue")
                        .map_err(|e| anyhow::anyhow!("decode worker failed: {e}"))??;
                    charged = charged - decoded.reservation + decoded.retained_bytes;
                    application_charged = application_charged - decoded.reservation + decoded.bytes;
                    items = items - decoded.item_reservation + decoded.items;
                    raw_bytes = raw_bytes.checked_add(decoded.raw_bytes)
                        .ok_or_else(|| anyhow::anyhow!("raw byte counter overflow"))?;
                    raw_sizes.push(decoded.raw_bytes);
                    blocks.push(decoded.block);
                }
            }
            if waiting_on_admission {
                admission_wait += admission_started.elapsed();
            }
        }
        Ok(())
    }
    .await;
    // Keep the ordered, already downloaded suffix for the next chunk. Drain
    // all admitted work before returning so source actors cannot leak requests.
    if let Some(frame) = pending.take() {
        carry.push_front(frame);
    }
    let (fetch_result, _) = tokio::join!(
        async {
            let mut error = None;
            while let Some(frame) = fetches.next().await {
                match frame {
                    Ok(frame) => carry.push_back(frame),
                    Err(err) => {
                        error.get_or_insert(err);
                    }
                }
            }
            error.map_or(Ok(()), Err)
        },
        async { while decodes.next().await.is_some() {} }
    );
    result?;
    fetch_result?;
    tracing::debug!(target: "btc_data_profile",
        first_height = chunk_start,
        blocks = blocks.len(),
        peak_fetches,
        peak_decodes,
        reused_fetches,
        buffered_fetches = carry.len(),
        cancelled = cancelled.load(Ordering::Relaxed),
        retained_decode_bytes = charged,
        application_reservation_bytes = application_charged,
        lane_bytes = limits.working_bytes,
        admission_wait_ms = admission_wait.as_millis(),
        elapsed_ms = started.elapsed().as_millis(),
        "fetch/decode chunk"
    );
    Ok(DecodedChunk {
        blocks,
        raw_bytes,
        raw_sizes,
    })
}

fn undo_owned_bytes(undo: &BlockSpentTxOuts) -> anyhow::Result<usize> {
    let mut bytes = undo
        .txs
        .capacity()
        .checked_mul(std::mem::size_of::<Vec<SpentTxOut>>())
        .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
    for tx in &undo.txs {
        bytes = bytes
            .checked_add(
                tx.capacity()
                    .checked_mul(std::mem::size_of::<SpentTxOut>())
                    .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?,
            )
            .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
        for input in tx {
            bytes = bytes
                .checked_add(input.script_pubkey.capacity())
                .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
        }
    }
    Ok(bytes)
}

fn validate_decoded_chunk(
    decoded: &[BlockScanInput],
    expected_start_height: u64,
    expected_previous_hash: Option<BlockHash>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        !decoded.is_empty(),
        "decoded block chunk at height {expected_start_height} is empty"
    );

    let first = &decoded[0];
    anyhow::ensure!(
        first.height == expected_start_height,
        "decoded block chunk starts at height {}, expected {expected_start_height}",
        first.height
    );

    if let Some(expected_previous_hash) = expected_previous_hash {
        anyhow::ensure!(
            first.previous_block_hash == expected_previous_hash,
            "decoded block at height {} does not connect to previous chunk tip",
            first.height
        );
    }

    for pair in decoded.windows(2) {
        let prev = &pair[0];
        let current = &pair[1];
        anyhow::ensure!(
            current.height == prev.height + 1,
            "decoded block heights are not contiguous: {} followed by {}",
            prev.height,
            current.height
        );
        anyhow::ensure!(
            current.previous_block_hash == prev.block_hash,
            "decoded block at height {} does not connect to height {}",
            current.height,
            prev.height
        );
    }

    Ok(())
}

fn decode_block_frame(
    height: u64,
    source_hash: [u8; 32],
    bytes: &[u8],
    spent_txouts: Option<&BlockSpentTxOuts>,
) -> anyhow::Result<BlockScanInput> {
    let block: Block = deserialize(bytes)?;
    let computed_hash = block.block_hash().to_byte_array();
    anyhow::ensure!(
        computed_hash == source_hash,
        "source hash mismatch at height {height}: source={} decoded={}",
        btc_data_core::hash::to_display_hex(source_hash),
        btc_data_core::hash::to_display_hex(computed_hash)
    );

    let mut txs = Vec::with_capacity(block.txdata.len());
    for (tx_index, tx) in block.txdata.iter().enumerate() {
        let txid = tx.compute_txid();
        let undo_inputs = transaction_undo_inputs(tx_index, tx, spent_txouts)?;
        let kinds = undo_inputs.map(|undo| {
            undo.iter()
                .map(|prevout| classify_script(&prevout.script_pubkey))
                .collect::<Vec<_>>()
        });

        let inputs = tx
            .input
            .iter()
            .enumerate()
            .filter_map(|(input_index, input)| {
                let kind = kinds.as_ref()?.get(input_index)?;
                if !matches!(kind, ScriptKind::P2tr { .. }) {
                    return None;
                }
                Some(TxInputScan {
                    previous_output: input.previous_output,
                    spends_script_path: is_p2tr_script_path_spend_parts(
                        input.witness.len(),
                        input.witness.iter().last(),
                    ),
                })
            })
            .collect::<Vec<_>>();

        let outputs = tx
            .output
            .iter()
            .enumerate()
            .filter_map(|(vout, output)| {
                extract_p2tr_xonly(output.script_pubkey.as_bytes()).map(|xonly_key| {
                    Ok(TxOutputScan {
                        vout: u32::try_from(vout)?,
                        xonly_key,
                    })
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let deferred_tweak_inputs = if outputs.is_empty() {
            None
        } else {
            kinds.map(|kinds| PreparedScanInputs::from_transaction(tx, kinds))
        };
        if !inputs.is_empty() || !outputs.is_empty() {
            txs.push(TxScanInput {
                txid,
                inputs,
                outputs,
                silent_payment_tweak: None,
                deferred_tweak_inputs,
            });
        }
    }

    Ok(BlockScanInput {
        height,
        block_hash: BlockHash::from_byte_array(source_hash),
        previous_block_hash: block.header.prev_blockhash,
        txs,
    })
}

fn transaction_undo_inputs<'a>(
    tx_index: usize,
    tx: &Transaction,
    spent_txouts: Option<&'a BlockSpentTxOuts>,
) -> anyhow::Result<Option<&'a [SpentTxOut]>> {
    if tx_index == 0 {
        return Ok(None);
    }

    let spent_txouts = spent_txouts.ok_or_else(|| {
        anyhow::anyhow!(
            "missing spenttxouts undo data for tx_index={tx_index}; light-indexer requires /rest/spenttxouts"
        )
    })?;
    let undo_inputs = spent_txouts.txs.get(tx_index).ok_or_else(|| {
        anyhow::anyhow!("spenttxouts missing undo tx entry for tx_index={tx_index}")
    })?;
    anyhow::ensure!(
        undo_inputs.len() == tx.input.len(),
        "spenttxouts input count mismatch for tx_index={tx_index}: undo={} tx={}",
        undo_inputs.len(),
        tx.input.len()
    );
    Ok(Some(undo_inputs))
}

fn peak_rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines().find_map(|line| {
                line.strip_prefix("VmHWM:")?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()?
                    .checked_mul(1024)
            })
        })
        .unwrap_or(0)
}

fn log_rocks_memory(store: &RocksIndexStore, phase: &str) {
    match store.memory_usage() {
        Ok(usage) => tracing::info!(
            phase,
            cache_usage_bytes = usage.cache_usage_bytes,
            vm_hwm_bytes = peak_rss_bytes(),
            cache_pinned_bytes = usage.cache_pinned_bytes,
            write_buffer_manager_bytes = usage.write_buffer_manager_bytes,
            memtable_bytes = usage.memtable_bytes,
            table_reader_bytes = usage.table_reader_bytes,
            "RocksDB memory sample (approximate, shared cache counted once)"
        ),
        Err(error) => tracing::warn!(%error, "could not sample RocksDB memory"),
    }
}

#[cfg(test)]
mod tests;
