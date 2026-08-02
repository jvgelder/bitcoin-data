//! Single-writer near-tip records and bounded unpublished commit overlay.
//! Durable DB tip remains the authority; no RAM record is a commit or serving tip.
use crate::p2tr_indexer::{AppliedBlock, BlockScanInput};
use btc_data_archive::{bitmap::SpendState, model::StoredLightBlock};
use btc_data_core::output_status::OutputStatus;
/// Result of reading a volatile block while a prefix may be committing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RamLookup<T> {
    Found(T),
    Committing,
    Missing,
}
use std::{collections::BTreeMap, mem::size_of};
/// Largest commit batch held beyond the archive delay.
pub const MAX_COMMIT_BLOCKS: usize = 1024;
pub const TIP_BUFFER_BLOCKS: usize = MAX_REORG_WINDOW_BLOCKS + 64 + MAX_COMMIT_BLOCKS;
pub const TIP_BUFFER_BYTES: usize = 32 * 1024 * 1024 * 1024;
pub const TIP_BUFFER_ITEMS: usize = 64_000_000;
pub const MIN_REORG_WINDOW_BLOCKS: usize = 144;
pub const MAX_REORG_WINDOW_BLOCKS: usize = 4032;

#[derive(Debug, Clone, Copy)]
pub struct BufferLimits {
    pub blocks: usize,
    pub bytes: usize,
    pub items: usize,
}
impl Default for BufferLimits {
    fn default() -> Self {
        Self {
            blocks: 432 + 16,
            bytes: 1024 * 1024 * 1024,
            items: 16_000_000,
        }
    }
}
impl BufferLimits {
    pub fn validate(self) -> anyhow::Result<()> {
        anyhow::ensure!(
            (1..=TIP_BUFFER_BLOCKS).contains(&self.blocks),
            "RAM block limit must be 1..5120"
        );
        anyhow::ensure!(
            self.bytes > 0 && self.bytes <= TIP_BUFFER_BYTES,
            "RAM byte limit must be 1..32768 MiB"
        );
        anyhow::ensure!(
            self.items > 0 && self.items <= TIP_BUFFER_ITEMS,
            "RAM item limit must be 1..64000000"
        );
        Ok(())
    }
}
#[derive(Debug)]
pub struct TipBuffer {
    limits: BufferLimits,
    pending: Vec<AppliedBlock>,
    recent_spends: BTreeMap<u32, OutputStatus>,
    bytes: usize,
    items: usize,
    /// Heights taken for the commit in progress: no longer in RAM, not yet
    /// published on disk.
    committing: Option<(u64, u64)>,
}
fn stored_weight(b: &StoredLightBlock) -> usize {
    b.tweaks.capacity() * size_of::<btc_data_archive::model::TweakEntry>()
        + b.outputs.capacity() * size_of::<btc_data_archive::model::StoredOutputEntry>()
        + b.spent_tids.len()
        + b.script_spent_tids.len()
}
fn applied_weight(b: &AppliedBlock) -> usize {
    // Charge owned vectors plus conservative allowance for serial pending lookup copies.
    stored_weight(&b.storage_block)
        + size_of::<AppliedBlock>()
        + b.reuse_updates.capacity() * size_of::<([u8; 32], crate::p2tr_indexer::ReuseEntry)>()
        + b.created_utxos.capacity() * size_of::<crate::p2tr_indexer::CreatedUtxo>()
        + b.spent_utxos.capacity() * size_of::<crate::p2tr_indexer::SpentUtxo>()
        + b.spent_utxos.len() * 64
        + b.created_utxos.len() * 256
        + b.reuse_updates.len() * 256
}
fn applied_items(b: &AppliedBlock) -> usize {
    b.storage_block.tweaks.len()
        + b.storage_block.outputs.len()
        + btc_data_archive::elias_delta::spent_tid_count(&b.storage_block.spent_tids)
            .expect("valid indexed spend stream")
        + btc_data_archive::elias_delta::spent_tid_count(&b.storage_block.script_spent_tids)
            .expect("valid indexed script spend stream")
        + b.created_utxos.len()
        + b.spent_utxos.len()
        + b.reuse_updates.len()
}
/// Retained scan data only: inline transaction fields, vector capacities and
/// prepared key allocations. This excludes decoder temporaries, allocator
/// overhead and the separate conservative application reservation below.
pub fn retained_decode_bytes(block: &BlockScanInput) -> anyhow::Result<usize> {
    use crate::p2tr_indexer::{TxInputScan, TxOutputScan, TxScanInput};
    let mut bytes = size_of::<BlockScanInput>()
        .checked_add(
            block
                .txs
                .capacity()
                .checked_mul(size_of::<TxScanInput>())
                .ok_or_else(|| anyhow::anyhow!("retained scan size overflow"))?,
        )
        .ok_or_else(|| anyhow::anyhow!("retained scan size overflow"))?;
    for tx in &block.txs {
        bytes = bytes
            .checked_add(
                tx.inputs
                    .capacity()
                    .checked_mul(size_of::<TxInputScan>())
                    .ok_or_else(|| anyhow::anyhow!("retained scan size overflow"))?,
            )
            .and_then(|n| {
                n.checked_add(
                    tx.outputs
                        .capacity()
                        .checked_mul(size_of::<TxOutputScan>())?,
                )
            })
            .ok_or_else(|| anyhow::anyhow!("retained scan size overflow"))?;
        if let Some(inputs) = &tx.deferred_tweak_inputs {
            bytes = bytes
                .checked_add(
                    inputs
                        .heap_bytes()
                        .ok_or_else(|| anyhow::anyhow!("retained keys size overflow"))?,
                )
                .ok_or_else(|| anyhow::anyhow!("retained scan size overflow"))?;
        }
    }
    Ok(bytes)
}

/// Conservative pre-mutation admission, including Vec growth and lookup copies.
pub fn estimate(blocks: &[BlockScanInput]) -> anyhow::Result<(usize, usize)> {
    let mut bytes = 0usize;
    let mut items = 0usize;
    for b in blocks {
        bytes = bytes
            .checked_add(4096)
            .and_then(|n| n.checked_add(b.txs.capacity() * 256))
            .ok_or_else(|| anyhow::anyhow!("RAM estimate overflow"))?;
        items = items
            .checked_add(b.txs.len())
            .ok_or_else(|| anyhow::anyhow!("RAM item overflow"))?;
        for tx in &b.txs {
            bytes = bytes
                .checked_add(
                    tx.outputs
                        .capacity()
                        .checked_mul(1024)
                        .ok_or_else(|| anyhow::anyhow!("RAM estimate overflow"))?,
                )
                .and_then(|n| n.checked_add(tx.inputs.capacity().checked_mul(512)?))
                .ok_or_else(|| anyhow::anyhow!("RAM estimate overflow"))?;
            if let Some(inputs) = &tx.deferred_tweak_inputs {
                bytes = bytes
                    .checked_add(
                        inputs
                            .heap_bytes()
                            .ok_or_else(|| anyhow::anyhow!("deferred input capacity overflow"))?,
                    )
                    .ok_or_else(|| anyhow::anyhow!("deferred input size overflow"))?;
            }
            items = items
                .checked_add(
                    tx.outputs
                        .len()
                        .checked_mul(8)
                        .ok_or_else(|| anyhow::anyhow!("RAM item overflow"))?,
                )
                .and_then(|n| n.checked_add(tx.inputs.len().checked_mul(4)?))
                .ok_or_else(|| anyhow::anyhow!("RAM item overflow"))?;
        }
    }
    Ok((bytes, items))
}
impl TipBuffer {
    pub fn new(limits: BufferLimits) -> anyhow::Result<Self> {
        limits.validate()?;
        Ok(Self {
            limits,
            pending: Vec::new(),
            recent_spends: BTreeMap::new(),
            bytes: 0,
            items: 0,
            committing: None,
        })
    }
    pub fn limits(&self) -> BufferLimits {
        self.limits
    }
    fn set_byte_limit(&mut self, bytes: usize) -> anyhow::Result<()> {
        let limits = BufferLimits {
            bytes,
            ..self.limits
        };
        limits.validate()?;
        anyhow::ensure!(
            self.bytes
                .saturating_add(2 * limits.blocks * size_of::<AppliedBlock>())
                <= bytes,
            "running RAM budget is smaller than the retained window"
        );
        self.limits = limits;
        Ok(())
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }
    pub fn accounted_bytes(&self) -> usize {
        self.bytes + self.pending.capacity() * size_of::<AppliedBlock>()
    }
    pub fn pending(&self) -> &[AppliedBlock] {
        &self.pending
    }
    /// Required byte limit, including admission overhead. None means a non-byte limit blocks admission.
    fn admission_bytes(&self, count: usize, bytes: usize, items: usize) -> Option<usize> {
        if count > self.limits.blocks.saturating_sub(self.pending.len())
            || self.items.checked_add(items)? > self.limits.items
        {
            return None;
        }
        let overhead = 2 * self.limits.blocks * size_of::<AppliedBlock>();
        self.bytes.checked_add(bytes)?.checked_add(overhead)
    }
    pub fn admit(&mut self, count: usize, bytes: usize, items: usize) -> bool {
        self.admission_bytes(count, bytes, items)
            .is_some_and(|required| required <= self.limits.bytes)
    }
    pub fn stage(&mut self, block: AppliedBlock) -> anyhow::Result<()> {
        let bytes = applied_weight(&block);
        let items = applied_items(&block);
        anyhow::ensure!(
            self.admit(1, bytes, items),
            "RAM buffer admission exceeded; discard and replay from durable tip"
        );
        if let Some(last) = self.pending.last() {
            anyhow::ensure!(
                block.storage_block.height
                    == last
                        .storage_block
                        .height
                        .checked_add(1)
                        .ok_or_else(|| anyhow::anyhow!("height overflow"))?
                    && block.storage_block.previous_block_hash == last.storage_block.block_hash
                    && block.storage_block.first_tid == last.storage_block.next_tid()?,
                "RAM overlay continuity mismatch"
            );
        }
        // A single sparse overlay covers outputs created in RAM and on disk.
        for spend in &block.spent_utxos {
            anyhow::ensure!(
                self.recent_spends.insert(spend.tid, spend.status).is_none(),
                "duplicate spend in RAM overlay"
            );
        }
        self.bytes += bytes;
        self.items += items;
        self.pending.push(block);
        Ok(())
    }
    pub fn read(&self, height: u64) -> Option<&StoredLightBlock> {
        let first_height = self.pending.first()?.storage_block.height;
        let index = usize::try_from(height.checked_sub(first_height)?).ok()?;
        if let Some(b) = self
            .pending
            .get(index)
            .filter(|b| b.storage_block.height == height)
        {
            return Some(&b.storage_block);
        }
        None
    }
    pub fn spend_state(&self, tid: u32, served_tip: Option<u64>) -> SpendState {
        match self.recent_spends.get(&tid) {
            Some(status)
                if served_tip.is_none_or(|tip| u64::from(status.spent_height()) <= tip) =>
            {
                if status.is_script_path_spent() {
                    SpendState::ScriptPath
                } else {
                    SpendState::KeyPath
                }
            }
            _ => SpendState::Unspent,
        }
    }
    /// Drain a mature prefix, retaining the younger tail and its RAM-only spend overlay.
    pub fn take_prefix(&mut self, count: usize) -> Vec<AppliedBlock> {
        let result: Vec<_> = self.pending.drain(..count).collect();
        for b in &result {
            self.bytes -= applied_weight(b);
            self.items -= applied_items(b);
            for spend in &b.spent_utxos {
                self.recent_spends.remove(&spend.tid);
            }
        }
        self.committing = result
            .first()
            .zip(result.last())
            .map(|(a, b)| (a.storage_block.height, b.storage_block.height));
        result
    }
    /// The taken prefix is now published on disk (or the commit was abandoned).
    pub fn finish_commit(&mut self) {
        self.committing = None;
    }
    pub fn take_pending(&mut self) -> Vec<AppliedBlock> {
        self.take_prefix(self.pending.len())
    }
    /// Discard all volatile records after a fork/failure.
    pub fn clear(&mut self) {
        self.pending = Vec::new();
        self.recent_spends.clear();
        self.bytes = 0;
        self.items = 0;
        self.committing = None;
    }
}

/// A batch of eligible outpoints tied to the exact indexed chain view.
#[derive(Debug)]
pub struct PendingOutpoints {
    pub tip: Option<(u64, bitcoin::BlockHash)>,
    pub revision: u64,
    pub spends: Vec<(bitcoin::OutPoint, u32)>,
}

/// The indexer's single RAM tail, shared with a reader that answers block
/// requests from an embedding server. The indexer is the only writer; locks are
/// held only for the in-memory operation, never across I/O or awaits.
#[derive(Debug, Clone)]
pub struct SharedTipBuffer(
    std::sync::Arc<std::sync::RwLock<TipBuffer>>,
    tokio::sync::watch::Sender<u64>,
    std::sync::Arc<std::sync::atomic::AtomicU64>,
);

impl SharedTipBuffer {
    pub fn new(buffer: TipBuffer) -> Self {
        Self(
            std::sync::Arc::new(std::sync::RwLock::new(buffer)),
            tokio::sync::watch::channel(0).0,
            Default::default(),
        )
    }
    fn read_lock(&self) -> std::sync::RwLockReadGuard<'_, TipBuffer> {
        btc_data_core::sync::read_unpoisoned(&self.0)
    }
    fn write_lock(&self) -> std::sync::RwLockWriteGuard<'_, TipBuffer> {
        btc_data_core::sync::write_unpoisoned(&self.0)
    }
    pub fn limits(&self) -> BufferLimits {
        self.read_lock().limits()
    }
    pub fn pending_len(&self) -> usize {
        self.read_lock().pending_len()
    }
    pub fn accounted_bytes(&self) -> usize {
        self.read_lock().accounted_bytes()
    }
    pub fn memory_sample(&self) -> (usize, usize, usize) {
        let buffer = self.read_lock();
        (
            buffer.accounted_bytes(),
            buffer.pending.len(),
            buffer.pending.iter().map(applied_weight).max().unwrap_or(0),
        )
    }
    pub fn set_byte_limit(&self, bytes: usize) -> anyhow::Result<()> {
        self.write_lock().set_byte_limit(bytes)
    }

    pub(crate) fn admission_bytes(
        &self,
        count: usize,
        bytes: usize,
        items: usize,
    ) -> Option<usize> {
        self.read_lock().admission_bytes(count, bytes, items)
    }
    pub(crate) fn accounted_items(&self) -> usize {
        self.read_lock().items
    }
    pub fn admit(&self, count: usize, bytes: usize, items: usize) -> bool {
        self.write_lock().admit(count, bytes, items)
    }
    pub fn stage(&self, block: AppliedBlock) -> anyhow::Result<()> {
        self.write_lock().stage(block)
    }
    pub fn take_prefix(&self, count: usize) -> Vec<AppliedBlock> {
        let mut buffer = self.write_lock();
        let blocks = buffer.take_prefix(count);
        if !blocks.is_empty() {
            self.1
                .send_modify(|generation| *generation = generation.wrapping_add(1));
        }
        blocks
    }
    pub fn take_pending(&self) -> Vec<AppliedBlock> {
        let mut buffer = self.write_lock();
        let blocks = buffer.take_pending();
        if !blocks.is_empty() {
            self.1
                .send_modify(|generation| *generation = generation.wrapping_add(1));
        }
        blocks
    }
    pub fn finish_commit(&self) {
        self.write_lock().finish_commit();
        self.1
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }
    /// Look up an in-memory block, reporting whether its height is currently committing.
    pub fn lookup<T>(&self, height: u64, f: impl FnOnce(&StoredLightBlock) -> T) -> RamLookup<T> {
        let buffer = self.read_lock();
        if let Some(block) = buffer.read(height) {
            return RamLookup::Found(f(block));
        }
        match buffer.committing {
            Some((first, last)) if (first..=last).contains(&height) => RamLookup::Committing,
            _ => RamLookup::Missing,
        }
    }
    pub fn lookup_with_spend_states(
        &self,
        height: u64,
        served_tip: Option<u64>,
    ) -> RamLookup<(StoredLightBlock, Vec<SpendState>)> {
        let buffer = self.read_lock();
        if let Some(block) = buffer.read(height) {
            let states = block
                .outputs
                .iter()
                .map(|output| buffer.spend_state(output.tid, served_tip))
                .collect();
            return RamLookup::Found((block.clone(), states));
        }
        if buffer
            .committing
            .is_some_and(|(first, last)| (first..=last).contains(&height))
        {
            RamLookup::Committing
        } else {
            RamLookup::Missing
        }
    }
    pub fn clear(&self) {
        let mut buffer = self.write_lock();
        buffer.clear();
        self.2.fetch_add(2, std::sync::atomic::Ordering::SeqCst);
        self.1
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }
    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.1.subscribe()
    }
    pub fn revision(&self) -> u64 {
        self.2.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// Overlay only spends of the requested creation block, at a pinned live tip.
    /// A caller must retry if publication is in progress or the branch changed.
    pub fn recent_spends(
        &self,
        first_tid: u32,
        next_tid: u32,
        tip: u64,
    ) -> RamLookup<Vec<(u32, OutputStatus)>> {
        let buffer = self.read_lock();
        if buffer.committing.is_some() {
            return RamLookup::Committing;
        }
        RamLookup::Found(
            buffer
                .recent_spends
                .range(first_tid..next_tid)
                .filter(|(_, status)| u64::from(status.spent_height()) <= tip)
                .map(|(&tid, &status)| (tid, status))
                .collect(),
        )
    }
    /// Capture the publication generation only outside an in-progress commit.
    pub fn outpoint_lookup_generation(&self) -> anyhow::Result<u64> {
        let buffer = self.read_lock();
        anyhow::ensure!(
            buffer.committing.is_none(),
            "index commit in progress; retry template lookup"
        );
        Ok(*self.1.borrow())
    }

    /// Overlay matching pending creations and remove pending spends. A single
    /// pass over the existing RAM tail avoids a second persistent lookup map.
    pub fn overlay_outpoint_lookup(
        &self,
        generation: u64,
        expected_tip: (u64, bitcoin::BlockHash),
        durable_tip: Option<(u64, bitcoin::BlockHash)>,
        points: &[bitcoin::OutPoint],
        durable: Vec<(bitcoin::OutPoint, crate::p2tr_indexer::SpendLookup)>,
    ) -> anyhow::Result<PendingOutpoints> {
        let requested: std::collections::HashSet<_> = points.iter().copied().collect();
        let mut found: BTreeMap<_, _> = durable.into_iter().collect();
        let buffer = self.read_lock();
        anyhow::ensure!(
            buffer.committing.is_none() && *self.1.borrow() == generation,
            "index publication changed during template lookup"
        );
        let tip = buffer
            .pending
            .last()
            .map(|block| (block.storage_block.height, block.storage_block.block_hash))
            .or(durable_tip);
        anyhow::ensure!(
            tip.is_none_or(
                |(height, hash)| height < expected_tip.0 || (height, hash) == expected_tip
            ),
            "indexed tip is ahead of or conflicts with template tip"
        );
        for block in &buffer.pending {
            for created in &block.created_utxos {
                if requested.contains(&created.outpoint) {
                    found.insert(created.outpoint, created.lookup);
                }
            }
        }
        let spends = found
            .into_iter()
            .filter_map(|(point, lookup)| {
                (lookup.eligible && !buffer.recent_spends.contains_key(&lookup.tid))
                    .then_some((point, lookup.tid))
            })
            .collect();
        Ok(PendingOutpoints {
            tip,
            revision: self.revision(),
            spends,
        })
    }

    pub fn with_pending<T>(&self, f: impl FnOnce(&[AppliedBlock]) -> T) -> T {
        f(self.read_lock().pending())
    }
}

#[cfg(test)]
#[path = "tip_buffer_tests.rs"]
mod tests;
