//! Archive-owned immutable block records, spend history and global bitmaps.
use crate::{
    bitmap::{SpendRange, SpendState, SpentnessStore},
    encoding::capnp,
    layout::ArchiveLayout,
    limits::ArchiveReadLimits,
    manifest::{self, Manifest, Publication},
    model::StoredLightBlock,
    recovery,
    write_batch::ArchiveWriteBatch,
};
use anyhow::{ensure, Context};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, RwLock},
    time::Instant,
};

#[derive(Debug, Clone)]
pub struct Archive {
    layout: ArchiveLayout,
    limits: ArchiveReadLimits,
    spentness: Arc<RwLock<SpentnessStore>>,
    spentness_limit: usize,
}

/// Request-local pin to the published committed bitmap.
#[derive(Debug)]
pub struct SpentnessSnapshot {
    committed_tip: u64,
}

impl Archive {
    fn read_spentness(&self) -> anyhow::Result<std::sync::RwLockReadGuard<'_, SpentnessStore>> {
        self.spentness
            .read()
            .map_err(|_| anyhow::anyhow!("spentness lock poisoned"))
    }

    fn write_spentness(&self) -> anyhow::Result<std::sync::RwLockWriteGuard<'_, SpentnessStore>> {
        self.spentness
            .write()
            .map_err(|_| anyhow::anyhow!("spentness lock poisoned"))
    }

    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            layout: ArchiveLayout::new(root),
            limits: ArchiveReadLimits::default(),
            spentness: Arc::default(),
            spentness_limit: crate::bitmap::MAX_SPENTNESS_BYTES,
        }
    }
    pub fn with_read_limits(mut self, limits: ArchiveReadLimits) -> anyhow::Result<Self> {
        self.limits = limits.validate()?;
        Ok(self)
    }
    /// Set before sharing the archive or initializing its spentness.
    pub fn with_spentness_limit(mut self, bytes: usize) -> anyhow::Result<Self> {
        ensure!(
            bytes <= crate::bitmap::MAX_SPENTNESS_BYTES,
            "invalid spentness memory limit"
        );
        let (next_tid, height, start_height) = {
            let state = self.read_spentness()?;
            (
                state.next_tid(),
                state.tip.unwrap_or(0),
                state.start_height.unwrap_or(0),
            )
        };
        self.spentness_limit = bytes;
        self.check_spentness_limit(next_tid, height, start_height)?;
        Ok(self)
    }

    pub fn check_spentness_limit(
        &self,
        next_tid: u32,
        height: u64,
        start_height: u64,
    ) -> anyhow::Result<()> {
        let required = crate::bitmap::spentness_bytes(next_tid);
        if required <= self.spentness_limit {
            return Ok(());
        }
        // Sample up to one year of canonical issuance. Only perform the extra
        // disk read on the error path, never during ordinary indexing.
        const BLOCKS_PER_YEAR: u64 = 365 * 144;
        let anchor = height.saturating_sub(BLOCKS_PER_YEAR - 1).max(start_height);
        let (sample_start, first_tid) = self
            .read_spend_block(anchor)
            .ok()
            .filter(|block| block.first_tid <= next_tid)
            .map_or((start_height, 0), |block| (anchor, block.first_tid));
        let sample_blocks = height.saturating_sub(sample_start).saturating_add(1);
        let annual_growth =
            (u64::from(next_tid - first_tid) * BLOCKS_PER_YEAR).div_ceil(sample_blocks);
        let projected = u64::from(next_tid) + 2 * annual_growth;
        let target = projected.min(u64::from(u32::MAX)) as u32;
        let memory_gib = (crate::bitmap::spentness_bytes(target) as u64 * 16)
            .div_ceil(1024 * 1024 * 1024)
            .max(1);
        let cap = (self.spentness_limit as u64 / 16 * 64).min(u64::from(u32::MAX));
        let exhaustion = if projected > u64::from(u32::MAX) {
            "; projected growth exceeds u32 tID space (memory alone cannot fix this)"
        } else {
            ""
        };
        anyhow::bail!(
            "spentness bitmap cap reached: current tID count {next_tid}, cap {cap} tIDs ({} bytes); \
             observed annualized growth {annual_growth} tIDs over {sample_blocks} blocks; \
             increase --memory to {memory_gib}GiB for approximately two years of growth{exhaustion}",
            self.spentness_limit
        )
    }

    pub fn limits(&self) -> &ArchiveReadLimits {
        &self.limits
    }
    pub fn blocks_dir(&self) -> PathBuf {
        self.layout.blocks_dir()
    }
    pub fn manifest_path(&self) -> PathBuf {
        self.layout.manifest_path()
    }
    pub fn block_path(&self, height: u64) -> PathBuf {
        self.layout.block_path(height)
    }
    pub fn read_recovery_epoch(&self) -> anyhow::Result<u64> {
        recovery::read_epoch(&self.layout)
    }
    pub fn begin_recovery(&self) -> anyhow::Result<()> {
        recovery::begin(&self.layout)
    }
    pub fn finish_recovery(&self) -> anyhow::Result<()> {
        recovery::finish(&self.layout)
    }

    /// Remove unpublished immutable files after an interrupted database commit.
    pub fn remove_files_above(&self, bound: Option<u64>) -> anyhow::Result<()> {
        let dir = self.blocks_dir();
        if dir.exists() {
            for entry in fs::read_dir(&dir)? {
                let entry = entry?;
                let path = entry.path();
                if !entry.file_type()?.is_file()
                    || path.extension().is_none_or(|ext| ext != "capnp")
                {
                    continue;
                }
                let height = path
                    .file_stem()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.parse::<u64>().ok());
                if height.is_some_and(|height| bound.is_none_or(|b| height > b)) {
                    fs::remove_file(path)?;
                }
            }
            crate::sync_dir(&dir)?;
        }
        Ok(())
    }
    pub fn withdraw_manifest(&self) -> anyhow::Result<()> {
        match fs::remove_file(self.manifest_path()) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
    fn read_block_bytes(&self, height: u64) -> anyhow::Result<Vec<u8>> {
        crate::limits::read_bounded(&self.block_path(height), self.limits.block_bytes)
            .with_context(|| format!("failed to read stored block {height}"))
    }
    pub fn read_block(&self, height: u64) -> anyhow::Result<StoredLightBlock> {
        let bytes = self.read_block_bytes(height)?;
        decode_block(&bytes, height, &self.limits)
    }
    /// Pin the mutable publication metadata. An epoch change during the read
    /// means a writer or recovery has raced this snapshot.
    pub fn read_publication(&self) -> anyhow::Result<Publication> {
        let epoch = self.read_recovery_epoch()?;
        recovery::ensure_idle(epoch)?;
        let manifest = self.read_manifest()?;
        ensure!(
            self.read_recovery_epoch()? == epoch,
            "archive publication changed during read"
        );
        Ok(Publication { manifest, epoch })
    }

    /// Recheck once at the end of a response, not for each immutable block.
    pub fn ensure_publication(&self, publication: &Publication) -> anyhow::Result<()> {
        ensure!(
            self.read_publication()? == *publication,
            "archive publication changed during read"
        );
        Ok(())
    }

    fn read_spend_block(&self, height: u64) -> anyhow::Result<capnp::StoredSpendBlock> {
        let bytes = self.read_block_bytes(height)?;
        let block = capnp::decode_stored_spend_block(&bytes, self.limits.unpacked_bytes)?;
        ensure!(
            block.height == height,
            "stored spending block height mismatch"
        );
        Ok(block)
    }

    /// Read the block hash and next tID without materializing outputs or spends.
    pub fn read_block_tip(&self, height: u64) -> anyhow::Result<(bitcoin::BlockHash, u32)> {
        let bytes = self.read_block_bytes(height)?;
        let header = capnp::decode_stored_header(&bytes, self.limits.unpacked_bytes)?;
        ensure!(header.height == height, "stored block height mismatch");
        Ok((header.block_hash, header.next_tid))
    }

    /// Forward the existing key-path stream without filtering or re-encoding.
    pub fn read_spends(&self, height: u64) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
        let bytes = self.read_block_bytes(height)?;
        let block = capnp::decode_stored_key_spends(&bytes, self.limits.unpacked_bytes)?;
        ensure!(
            block.height == height,
            "stored spending block height mismatch"
        );
        // Validate the public stream before forwarding it. The private
        // script-path stream is checked at staging/reconstruction, not here.
        crate::elias_delta::visit_spent_tids(&block.spent_tids, self.limits.record_items, |tid| {
            ensure!(tid < block.next_tid, "spend outside canonical tID boundary");
            Ok(())
        })?;
        Ok((block.block_hash, block.spent_tids))
    }

    /// Reconstruct committed spentness or catch up to a newly published tip.
    /// A process that already has the tip does no block I/O here.
    pub fn refresh_spentness(&self, start_height: u64, tip: u64) -> anyhow::Result<()> {
        ensure!(
            start_height <= tip && tip <= u64::from(u32::MAX),
            "invalid committed spentness height range"
        );
        {
            let state = self.read_spentness()?;
            if state.start_height == Some(start_height) && state.tip == Some(tip) {
                return Ok(());
            }
        }
        let mut state = self.write_spentness()?;
        let acquired = Instant::now();
        if state.start_height == Some(start_height) && state.tip == Some(tip) {
            return Ok(());
        }
        ensure!(
            state.tip.is_none_or(|cached| cached <= tip),
            "committed spentness snapshot changed"
        );
        let rebuilding = state.tip.is_none();
        let blocks = (tip + 1).saturating_sub(state.tip.map_or(start_height, |height| height + 1));
        let result = self.extend_spentness(&mut state, start_height, tip);
        if result.is_err() {
            *state = SpentnessStore::default();
        }
        let tids = state.next_tid();
        drop(state);
        let seconds = acquired.elapsed().as_secs_f64();
        tracing::info!(target: "btc_data_archive::spentness", rebuilding, blocks, tids,
            seconds, write_lock_seconds = seconds, success = result.is_ok(), "spentness reconstruction/extension");
        result
    }

    fn extend_spentness(
        &self,
        state: &mut SpentnessStore,
        start_height: u64,
        tip: u64,
    ) -> anyhow::Result<()> {
        ensure!(
            state
                .start_height
                .is_none_or(|origin| origin == start_height),
            "archive origin changed"
        );
        let first = state.tip.map_or(start_height, |height| height + 1);
        let count = tip - first + 1;
        let workers = (self.limits.workers as u64).min(count);
        let (_, next_tid) = self.read_block_tip(tip)?;
        let previous_next_tid = state.next_tid();
        self.check_spentness_limit(next_tid, tip, start_height)?;
        state.grow(next_tid)?;
        let range_size = count.div_ceil(workers);
        let ranges = std::thread::scope(|scope| {
            let mut tasks = Vec::new();
            let shared = &*state;
            for worker in 0..workers {
                let begin = first + worker * range_size;
                if begin > tip {
                    break;
                }
                let end = tip.min(begin + range_size - 1);
                tasks.push(scope.spawn(move || -> anyhow::Result<(u32, u32)> {
                    let mut first_tid = None;
                    let mut next_tid = None;
                    for height in begin..=end {
                        let block = self.read_spend_block(height)?;
                        if let Some(expected) = next_tid {
                            ensure!(
                                block.first_tid == expected,
                                "noncontiguous archive tID range at height {height}"
                            );
                        }
                        first_tid.get_or_insert(block.first_tid);
                        next_tid = Some(block.next_tid);
                        block
                            .visit_spends(self.limits.record_items, |spend| shared.record(spend))?;
                    }
                    Ok((
                        first_tid.context("empty spend reconstruction range")?,
                        next_tid.context("empty spend reconstruction range")?,
                    ))
                }));
            }
            tasks
                .into_iter()
                .map(|task| {
                    task.join()
                        .map_err(|_| anyhow::anyhow!("spentness worker panicked"))?
                })
                .collect::<anyhow::Result<Vec<_>>>()
        })?;
        let mut previous = state.tip.map(|_| previous_next_tid);
        for (first_tid, next_tid) in ranges {
            ensure!(
                previous.is_none_or(|expected| expected == first_tid),
                "noncontiguous archive tID ranges"
            );
            previous = Some(next_tid);
        }
        state.start_height = Some(start_height);
        state.tip = Some(tip);
        Ok(())
    }

    /// Publish newly finalized blocks in memory without rereading their files.
    /// The caller holds the odd publication epoch until the database and
    /// manifest commits finish. On error the disposable cache is cleared.
    pub fn append_spentness<'a>(
        &self,
        mut blocks: impl DoubleEndedIterator<Item = &'a StoredLightBlock>,
    ) -> anyhow::Result<()> {
        let Some(last) = blocks.next_back() else {
            return Ok(());
        };
        let new_next_tid = last.next_tid()?;
        if crate::bitmap::spentness_bytes(new_next_tid) > self.spentness_limit {
            let start_height = self.read_spentness()?.start_height.unwrap_or(last.height);
            self.check_spentness_limit(new_next_tid, last.height, start_height)?;
        }
        let mut state = self.write_spentness()?;
        let acquired = Instant::now();
        let previous_tip = state.tip;
        let mut count = 0u64;
        let result = (|| {
            let mut next_tid = state.next_tid();
            state.grow(new_next_tid)?;
            for block in blocks.chain(std::iter::once(last)) {
                count += 1;
                if let Some(tip) = state.tip {
                    ensure!(
                        tip.checked_add(1) == Some(block.height) && next_tid == block.first_tid,
                        "noncontiguous committed spend update"
                    );
                } else {
                    state.start_height = Some(block.height);
                }
                next_tid = block.next_tid()?;
                block.visit_spends(self.limits.record_items, |spend| state.record(spend))?;
                state.tip = Some(block.height);
            }
            ensure!(
                next_tid == state.next_tid(),
                "committed spend boundary mismatch"
            );
            Ok(())
        })();
        if result.is_err() {
            *state = SpentnessStore::default();
        }
        let tids = state.next_tid();
        drop(state);
        tracing::info!(target: "btc_data_archive::spentness", blocks = count, tids, ?previous_tip,
            tip = last.height, write_lock_seconds = acquired.elapsed().as_secs_f64(),
            success = result.is_ok(), "spentness append");
        result
    }

    pub fn clear_spentness(&self) -> anyhow::Result<()> {
        *self.write_spentness()? = SpentnessStore::default();
        Ok(())
    }

    pub fn read_spend_range(&self, first_tid: u32, count: u32) -> anyhow::Result<SpendRange> {
        self.read_spentness()?.read_range(first_tid, count)
    }

    /// Warm a standalone server's cache before accepting requests.
    pub fn initialize_spentness(&self) -> anyhow::Result<()> {
        let publication = self.read_publication()?;
        let manifest = &publication.manifest;
        if let Some(tip) = &manifest.tip {
            let (block_hash, _) = self.read_block_tip(tip.height)?;
            ensure!(
                block_hash.to_string() == tip.block_hash,
                "manifest and archive tip hashes disagree"
            );
            self.refresh_spentness(manifest.start_height, tip.height)?;
        }
        self.ensure_publication(&publication)
    }

    /// Prepare the current committed bitmap for an entire response. The caller must
    /// pin and recheck the manifest/publication epoch before returning the result.
    pub fn prepare_spentness_snapshot(
        &self,
        manifest: &Manifest,
        served_tip: u64,
    ) -> anyhow::Result<SpentnessSnapshot> {
        let committed_tip = manifest
            .tip
            .as_ref()
            .context("archive has no committed tip")?
            .height;
        ensure!(
            served_tip == committed_tip,
            "historical spentness is not supported; retry at the latest tip"
        );
        self.refresh_spentness(manifest.start_height, committed_tip)?;
        Ok(SpentnessSnapshot { committed_tip })
    }

    pub fn snapshot_states(
        &self,
        block: &StoredLightBlock,
        snapshot: &SpentnessSnapshot,
    ) -> anyhow::Result<Vec<SpendState>> {
        ensure!(
            block.height <= snapshot.committed_tip,
            "spentness snapshot outside committed chain"
        );
        let range = self.snapshot_range(block.first_tid, block.p2tr_output_count, snapshot)?;
        block
            .outputs
            .iter()
            .map(|output| range.get(output.tid))
            .collect()
    }

    /// Read exactly the bits for a canonical tID range at the pinned tip.
    pub fn snapshot_range(
        &self,
        first_tid: u32,
        count: u32,
        snapshot: &SpentnessSnapshot,
    ) -> anyhow::Result<SpendRange> {
        let state = self.read_spentness()?;
        ensure!(
            state.tip == Some(snapshot.committed_tip),
            "committed spentness snapshot changed"
        );
        state.read_range(first_tid, count)
    }

    /// Copy only the public spent bitmap under the committed snapshot lock.
    /// A start above the committed boundary yields no bytes (the live tail may
    /// own that range); the serving layer validates against the served boundary.
    pub fn snapshot_bitmap(
        &self,
        start: u32,
        max_bits: u32,
        snapshot: &SpentnessSnapshot,
    ) -> anyhow::Result<(u32, Vec<u8>)> {
        let state = self.read_spentness()?;
        ensure!(
            state.tip == Some(snapshot.committed_tip),
            "committed spentness snapshot changed"
        );
        let next = state.next_tid();
        let count = next.saturating_sub(start).min(max_bits);
        let bytes = if count == 0 {
            Vec::new()
        } else {
            state.packed_spent(start, count)?
        };
        Ok((next, bytes))
    }

    /// Single-block convenience API. Range callers prepare once and reuse.
    pub fn read_snapshot_states(
        &self,
        block: &StoredLightBlock,
        served_tip: u64,
        committed_tip: u64,
    ) -> anyhow::Result<Vec<SpendState>> {
        let publication = self.read_publication()?;
        let manifest = &publication.manifest;
        ensure!(
            manifest
                .tip
                .as_ref()
                .is_some_and(|tip| tip.height == committed_tip),
            "committed spentness snapshot changed"
        );
        let snapshot = self.prepare_spentness_snapshot(manifest, served_tip)?;
        let result = self.snapshot_states(block, &snapshot)?;
        self.ensure_publication(&publication)?;
        Ok(result)
    }
    /// Create an unpublished immutable block, including both authoritative spend streams.
    /// The indexer must persist commit intent first and sync the batch before
    /// publishing the durable tip. Existing block paths are never overwritten.
    pub fn stage_block(
        &self,
        block: &StoredLightBlock,
        batch: &mut ArchiveWriteBatch,
    ) -> anyhow::Result<usize> {
        let encoded =
            tracing::debug_span!(target: "btc_data_profile", "encode_block", height = block.height)
                .in_scope(|| capnp::encode_stored_light_block(block, self.limits.record_items))?;
        tracing::debug_span!(target: "btc_data_profile", "write_archive", height = block.height)
            .in_scope(|| batch.create_block(&self.layout.block_path(block.height), &encoded))?;
        Ok(encoded.len())
    }
    pub fn read_manifest(&self) -> anyhow::Result<Manifest> {
        manifest::read_manifest(&self.manifest_path(), self.limits.manifest_bytes)
    }
    pub fn write_manifest(&self, manifest: &Manifest) -> anyhow::Result<()> {
        fs::create_dir_all(self.layout.root())?;
        manifest::write_manifest(&self.manifest_path(), manifest)?;
        self.finish_recovery()
    }
}

fn decode_block(
    bytes: &[u8],
    expected_height: u64,
    limits: &ArchiveReadLimits,
) -> anyhow::Result<StoredLightBlock> {
    let block = capnp::decode_stored_light_block_with_limits(
        bytes,
        limits.unpacked_bytes,
        limits.record_items,
    )?;
    ensure!(
        block.height == expected_height,
        "stored block height {} does not match requested height {expected_height}",
        block.height
    );
    Ok(block)
}

#[cfg(test)]
mod spentness_budget_tests {
    use super::*;
    use bitcoin::hashes::Hash;

    #[test]
    fn public_spends_validate_only_the_forwarded_stream() {
        use crate::stored_light_capnp::stored_light_block;
        use ::capnp::message::Builder;
        let root = crate::test_support::TestDir::new("public-spends");
        let archive = Archive::new(root.path());
        let path = archive.block_path(2);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let public = crate::elias_delta::encode_spent_tids([1]).unwrap();
        let mut message = Builder::new_default();
        {
            let mut block = message.init_root::<stored_light_block::Builder>();
            block.set_height(2);
            block.set_block_hash(&[2; 32]);
            block.set_first_tid(2);
            block.set_spent_tids(&public);
            // Deliberately malformed private stream, as if disk corruption
            // occurred after publication; the public route doesn't inspect it.
            block.set_script_spent_tids(&[1]);
        }
        fs::write(
            &path,
            crate::encoding::shared::packed_message(&message).unwrap(),
        )
        .unwrap();
        assert_eq!(archive.read_spends(2).unwrap().1, public);
        assert!(archive
            .read_spend_block(2)
            .unwrap()
            .visit_spends(100, |_| Ok(()))
            .is_err());
        for invalid in [
            vec![1].into_boxed_slice(),
            crate::elias_delta::encode_spent_tids([2]).unwrap(),
        ] {
            message
                .get_root::<stored_light_block::Builder>()
                .unwrap()
                .set_spent_tids(&invalid);
            fs::write(
                &path,
                crate::encoding::shared::packed_message(&message).unwrap(),
            )
            .unwrap();
            assert!(archive.read_spends(2).is_err());
        }
    }

    #[test]
    fn cap_error_projects_two_years_at_observed_issuance_rate() {
        let root = crate::test_support::TestDir::new("spentness-growth");
        let archive = Archive::new(root.path())
            .with_spentness_limit(128 * 1024 * 1024)
            .unwrap();
        let anchor = StoredLightBlock {
            height: 100_000 - (365 * 144 - 1),
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::all_zeros(),
            first_tid: 500_000_000,
            p2tr_output_count: 0,
            tweaks: vec![],
            outputs: vec![],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        };
        let mut batch = ArchiveWriteBatch::new();
        archive.stage_block(&anchor, &mut batch).unwrap();
        batch.sync_all().unwrap();
        let error = archive
            .check_spentness_limit(600_000_000, 100_000, 0)
            .unwrap_err()
            .to_string();
        assert!(error.contains("current tID count 600000000"));
        assert!(error.contains("cap 536870912 tIDs"));
        assert!(error.contains("growth 100000000 tIDs over 52560 blocks"));
        assert!(error.contains("--memory to 3GiB"));
        let error = archive
            .check_spentness_limit(u32::MAX, 100_000, 0)
            .unwrap_err()
            .to_string();
        assert!(error.contains("--memory to 16GiB"));
        assert!(error.contains("memory alone cannot fix this"));
    }

    #[test]
    fn bitmap_budget_bounds_growth_and_startup_reconstruction() {
        let root = crate::test_support::TestDir::new("spentness-budget");
        let archive = Archive::new(root.path()).with_spentness_limit(16).unwrap();
        let mut block = StoredLightBlock {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::all_zeros(),
            first_tid: 0,
            p2tr_output_count: 64,
            tweaks: vec![],
            outputs: vec![],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        };
        archive.append_spentness([&block].into_iter()).unwrap();
        let mut batch = ArchiveWriteBatch::new();
        archive.stage_block(&block, &mut batch).unwrap();
        batch.sync_all().unwrap();
        block.height = 2;
        block.first_tid = 64;
        block.p2tr_output_count = 1;
        assert!(archive
            .append_spentness([&block].into_iter())
            .unwrap_err()
            .to_string()
            .contains("increase --memory"));
        assert!(archive.read_spend_range(0, 64).is_ok());
        let mut batch = ArchiveWriteBatch::new();
        archive.stage_block(&block, &mut batch).unwrap();
        batch.sync_all().unwrap();
        let restarted = Archive::new(root.path()).with_spentness_limit(16).unwrap();
        assert!(restarted.refresh_spentness(1, 2).is_err());
        let restarted = Archive::new(root.path()).with_spentness_limit(32).unwrap();
        restarted.refresh_spentness(1, 2).unwrap();
        assert_eq!(
            restarted.read_spend_range(64, 1).unwrap().get(64).unwrap(),
            SpendState::Unspent
        );
    }
}
