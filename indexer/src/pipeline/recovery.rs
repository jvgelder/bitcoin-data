//! Durable-tip reconciliation, interrupted commit repair and volatile replay.
use super::{ChainMoved, Indexer};
use crate::p2tr_indexer::P2trIndexerState;
use crate::storage::index_store::RocksIndexStore;
use bitcoin::hashes::Hash as BitcoinHash;
use bitcoin::BlockHash;
use btc_data_archive::manifest::{ChainTip, Manifest};
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_sources::source::BlockSource;

/// Repair durable state before indexing. Returns true when RAM/manifest must be rebuilt.
/// A persisted block is no longer canonical. Operators must explicitly resync.
#[derive(Debug, thiserror::Error)]
#[error("fatal deep reorg: {details}")]
pub struct ResyncRequired {
    details: String,
}

pub(super) async fn recover_to_source(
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

pub(super) fn repair_manifest(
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

pub(super) fn committed_next_tid(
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

pub(super) fn manifest_for_tip(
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

impl Indexer {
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

    pub(super) async fn reconcile_chain(&mut self, best_height: u64) -> anyhow::Result<()> {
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

    pub(super) async fn handle_batch_error(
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
}
