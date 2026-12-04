//! Read-only live index access, including bounded outpoint lookup.
use super::Indexer;
use crate::tip_buffer::SharedTipBuffer;
use anyhow::Context;
use bitcoin::hashes::Hash as BitcoinHash;
use bitcoin::{BlockHash, OutPoint};
use btc_data_archive::manifest::{ChainTip, Manifest};
use btc_data_archive::model::StoredLightBlock;
use std::sync::Arc;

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

impl Indexer {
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
}
