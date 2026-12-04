//! Mature-prefix admission and crash-safe archive/database publication.
use super::memory::{current_rss_mb, log_rocks_memory, peak_rss_bytes};
use super::recovery::manifest_for_tip;
use super::{BatchMetrics, ChainMoved, Indexer};
use crate::p2tr_indexer::AppliedBlock;
use anyhow::Context;
use bitcoin::hashes::Hash as BitcoinHash;
use bitcoin::BlockHash;
use std::time::Instant;

impl Indexer {
    pub(super) fn stage_block(&mut self, block: AppliedBlock) -> anyhow::Result<()> {
        self.archive.check_spentness_limit(
            block.storage_block.next_tid()?,
            block.storage_block.height,
            self.config.start_height,
        )?;
        self.ram.stage(block)
    }

    /// Count the pending prefix eligible by absolute best-chain height.
    pub(super) fn eligible_pending_len(&self, eligible_tip: u64) -> usize {
        let pending_blocks = self.ram.pending_len();
        let first_pending_height = self.next_height.saturating_sub(pending_blocks as u64);
        if first_pending_height > eligible_tip {
            return 0;
        }
        let eligible_blocks = eligible_tip - first_pending_height + 1;
        pending_blocks.min(usize::try_from(eligible_blocks).unwrap_or(usize::MAX))
    }

    /// Validate and publish a prefix using the existing crash-safe commit path.
    pub(super) async fn commit_pending_prefix(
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

    pub(super) fn commit_batch(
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
